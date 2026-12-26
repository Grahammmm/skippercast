"""The fleet HTTP session (design section 6).

Wraps ``skippercast.http.Session`` (HTTPS only, public addresses, size caps,
backoff, conditional-GET cache) and adds, for every fleet fetch:

- an allowlist: hosts named in the region's bindings plus operator websites
  added with ``allow_host`` (stored website facts);
- a hard deny of ``catalog/fleet/off-limits.json`` hosts, checked on the first
  URL and on every redirect hop before a connection is made (a redirect to a
  host off the allowlist is refused the same way);
- robots.txt per host for the ``SkipperCast`` user agent (``urllib.robotparser``,
  cached 24 h), checked for the first URL and every redirect target. A transport
  error, timeout, 401/403, 429 or 5xx means disallowed; a 404 or other 4xx means no
  robots.txt (allowed). After three 401/403 responses with backoff, a plain GET
  may reuse a verified cache entry up to 14 days old without contacting the
  content endpoint. A parsed Disallow rule never permits that fallback. A 429
  (still rate-limited after the HTTP layer's bounded retries) is not evidence of
  "no rules": the host's content is skipped with reason
  ``robots-rate-limited`` and the lookup is retried only after ``ROBOTS_LIMITED_TTL``
  seconds, not cached for 24 h. Redirects are followed by hand, at most 5 hops, and only
  to ``https`` ``/robots.txt`` on an allowlisted host; a redirect anywhere else
  (an ``http://`` error page, another path or host) means no robots.txt, as a 4xx;
  more than 5 hops fails closed;
- at least ``interval`` seconds between requests to one host and a per-run
  request budget per host (default 600), both counted per hop, redirects included.

``post`` sends a form body under the same rules (the PSIX export form).

A refused URL raises ``Skipped`` and is appended to ``skips`` so the step can
record it in its report; adapters catch ``Skipped`` and move on.
"""
from __future__ import annotations

import time
from datetime import datetime
from typing import Any, Callable, Iterable
from urllib.parse import urljoin, urlsplit
from urllib.robotparser import RobotFileParser

from .. import http
from .config import FleetRegion, off_limits_host

ROBOTS_AGENT = "SkipperCast"
ROBOTS_TTL = 24 * 3600
ROBOTS_HOPS = 5  # redirects followed for robots.txt
ROBOTS_LIMITED_TTL = 300  # seconds a rate-limited (429) robots lookup stays unavailable before one retry
ROBOTS_CACHE_MAX_AGE = 14 * 86400


class OffLimits(http.DisallowedHost):
    """The URL (or a redirect target) is on an off-limits host (decision D7)."""


class _HopRefused(http.DisallowedHost):
    def __init__(self, reason: str, detail: str):
        super().__init__(detail)
        self.reason = reason


class Skipped(Exception):
    def __init__(self, url: str, reason: str, detail: str = ""):
        super().__init__(f"{reason}: {url}" + (f" ({detail})" if detail else ""))
        self.url, self.reason, self.detail = url, reason, detail

    def as_dict(self) -> dict:
        return {"url": self.url, "reason": self.reason, "detail": self.detail}


class _DenySession(http.Session):
    """A Session that refuses off-limits hosts in its per-hop URL check and runs a hook before each hop."""

    def __init__(self, off_limits: Iterable[str], before_hop: Callable[[str], None], **options: Any):
        super().__init__(**options)
        self.off_limits = tuple(off_limits)
        self.before_hop = before_hop

    def check_url(self, url, allowlist=None, allowed_prefixes=None):
        blocked = off_limits_host(url, self.off_limits)
        if blocked:
            raise OffLimits(f"Off-limits host {blocked}: {url}")
        return super().check_url(url, allowlist, allowed_prefixes)

    def _hop(self, method, url, *args, **kwargs):
        self.before_hop(url)
        return super()._hop(method, url, *args, **kwargs)


def binding_hosts(region: FleetRegion) -> set[str]:
    hosts = set()
    for binding in region.sources:
        for value in binding.params.values():
            if isinstance(value, str) and value.startswith("https://"):
                hosts.add(urlsplit(value).hostname or "")
    hosts.update(urlsplit(x.website).hostname or "" for x in region.landings if x.website)
    return {h.lower() for h in hosts if h}


class FleetSession:
    def __init__(self, hosts: Iterable[str], off_limits: Iterable[str], *, budget: int = 600,
                 interval: float = 1.0, sleep: Callable[[float], None] = time.sleep,
                 clock: Callable[[], float] = time.monotonic, **session_options: Any):
        self.session = self._make_session(off_limits, allowed_hosts=(), sleep=sleep, clock=clock, **session_options)
        self.hosts = {h.lower() for h in hosts}
        self.budget, self.interval = budget, interval
        self.sleep, self.clock = sleep, clock
        self.used: dict[str, int] = {}
        self.skips: list[dict] = []
        self._next: dict[str, float] = {}
        self._robots: dict[str, tuple[float, RobotFileParser | None]] = {}
        self._robots_limited: set[str] = set()  # hosts whose last robots lookup ended in a 429
        self._robots_unavailable: set[str] = set()  # three 401/403 responses, not a parsed Disallow rule
        self._checked: str | None = None  # the URL whose robots.txt get() already checked
        self._internal_robots = False  # True only while _fetch_robots runs its own policy lookup

    def _make_session(self, off_limits: Iterable[str], **options: Any) -> _DenySession:
        return _DenySession(off_limits, self._before_hop, **options)

    @classmethod
    def for_region(cls, region: FleetRegion, **options: Any) -> "FleetSession":
        return cls(binding_hosts(region), region.off_limits, **options)

    def allow_host(self, host: str) -> None:
        self.hosts.add(host.lower())

    def _skip(self, url: str, reason: str, detail: str = "") -> Skipped:
        error = Skipped(url, reason, detail)
        self.skips.append(error.as_dict())
        return error

    def _wait(self, host: str) -> None:
        now = self.clock()
        ready = self._next.get(host, now)
        if ready > now:
            self.sleep(ready - now)
        self._next[host] = max(now, ready) + self.interval

    def _before_hop(self, url: str) -> None:
        """Every connection: robots for a redirect target, the host budget, then the host interval."""
        host = (urlsplit(url).hostname or "").lower()
        if not self._internal_robots:  # only our own policy lookup is uncounted, never a content /robots.txt
            if url != self._checked and not self._robots_allows(url, host):
                raise _HopRefused(self._robots_reason(host), f"robots.txt disallows {url}")
            if self.used.get(host, 0) >= self.budget:
                raise _HopRefused("budget", f"{self.budget} requests to {host} this run")
            self.used[host] = self.used.get(host, 0) + 1
        self._wait(host)

    def _robots_target(self, location: str, current: str) -> str | None:
        """A redirect target worth following for robots.txt: https /robots.txt on an allowlisted host."""
        target = urljoin(current, location)
        try:
            parts = urlsplit(target)
            host = (parts.hostname or "").lower()
        except ValueError:
            return None
        if (parts.scheme != "https" or parts.path != "/robots.txt" or not host or host not in self.hosts
                or off_limits_host(target, self.session.off_limits)):
            return None
        return target

    def _fetch_robots(self, host: str) -> RobotFileParser | None:
        """The parsed robots.txt for ``host``; None means fail closed (unreachable or erroring)."""
        previous, self._internal_robots = self._internal_robots, True
        try:
            return self._fetch_robots_hops(host)
        finally:
            self._internal_robots = previous

    def _fetch_robots_hops(self, host: str) -> RobotFileParser | None:
        parser = RobotFileParser()
        current = f"https://{host}/robots.txt"
        refusals = 0
        for _hop in range(ROBOTS_HOPS + 1):
            try:
                while True:
                    response = self.session.get(current, allowed_hosts=self.hosts, raise_for_status=False,
                                                max_bytes=500_000, follow_redirects="return")
                    if response.status not in (401, 403):
                        break
                    refusals += 1
                    if refusals == 3:
                        self._robots_unavailable.add(host)
                        return None  # no content requests, regardless of cache availability
                    wait = http.parse_retry_after(response.headers.get("Retry-After"), now=self.session.wall_clock())
                    self.sleep(max(2 ** (refusals - 1), min(wait or 0, self.session.retry_after_cap)))
            except (http.SourceError, OSError):
                return None  # transport error or timeout: fail closed for this run
            location = response.headers.get("Location")
            if response.status in http.REDIRECT_STATUSES and location:
                target = self._robots_target(location, current)
                if target is None:  # redirected off robots.txt (an error page): no robots.txt, as a 4xx
                    parser.allow_all = True
                    return parser
                current = target
                continue
            if response.status == 429:  # rate-limited, not "no rules": unavailable, retried after a cooldown
                self._robots_limited.add(host)
                return None
            if response.status >= 500:
                parser.disallow_all = True
            elif response.status >= 400:
                parser.allow_all = True
            else:
                parser.parse((response.body or b"").decode("utf-8", "replace").splitlines())
            return parser
        return None  # too many redirects: fail closed

    def _robots_reason(self, host: str) -> str:
        return "robots-rate-limited" if host in self._robots_limited else "robots"

    def _robots_allows(self, url: str, host: str) -> bool:
        cached = self._robots.get(host)
        ttl = ROBOTS_LIMITED_TTL if host in self._robots_limited else ROBOTS_TTL
        if cached is None or self.clock() - cached[0] > ttl:
            self._robots_limited.discard(host)
            self._robots_unavailable.discard(host)
            parser = self._fetch_robots(host)  # may sleep through HTTP retries: stamp after it, not before
            cached = self._robots[host] = (self.clock(), parser)
        return cached[1] is not None and cached[1].can_fetch(ROBOTS_AGENT, url)

    def _cached_after_robots_refusal(self, url: str, options: dict[str, Any]) -> http.Response | None:
        # Only ordinary full-body GETs. In particular, do not bypass a caller's
        # URL prefix policy, range/streaming contract, or cache opt-out.
        if options.keys() - {"timeout", "max_bytes"} or self.session.cache is None:
            return None
        cache = self.session.cache
        meta = cache.lookup(url)
        if meta is None:
            return None
        try:
            stored = datetime.fromisoformat(meta["stored_at"])
            if stored.tzinfo is None or not 0 <= self.session.wall_clock() - stored.timestamp() <= ROBOTS_CACHE_MAX_AGE:
                return None
            limit = options.get("max_bytes", self.session.max_bytes)
            body = cache.body(url, meta, self.session.max_bytes if limit is ... else limit)
        except (KeyError, TypeError, ValueError, OverflowError, OSError):
            return None  # malformed metadata or a body outside the requested size cap
        if body is None:
            return None
        headers = http.Headers((name, meta[key]) for name, key in (
            ("Content-Type", "content_type"), ("Last-Modified", "last_modified"), ("ETag", "etag"))
            if isinstance(meta.get(key), str))
        receipt = http.Receipt(url, final_url=url, status=200, bytes=len(body), sha256=meta["sha256"],
                               from_cache=True, content_type=headers.get("Content-Type"),
                               last_modified=headers.get("Last-Modified"), etag=headers.get("ETag"))
        self._skip(url, f"robots-unavailable-used-cache {stored.date().isoformat()}")
        return http.Response(url, url, 200, headers, body, receipt)

    def get(self, url: str, **options: Any) -> http.Response:
        """Fetch ``url`` under the fleet rules; raises Skipped for a refused URL or redirect."""
        return self._request("GET", url, **options)

    def post(self, url: str, data: bytes, **options: Any) -> http.Response:
        """POST a form body to ``url`` under the same rules as ``get`` (robots, budget, interval, deny)."""
        return self._request("POST", url, data=data, **options)

    def _request(self, method: str, url: str, **options: Any) -> http.Response:
        try:
            host, _port = self.session.check_url(url, http.Allowlist(self.hosts))
        except OffLimits as error:
            raise self._skip(url, "off-limits", str(error)) from None
        except http.PausedHost as error:
            raise self._skip(url, "paused", str(error)) from None
        except http.DisallowedHost as error:
            raise self._skip(url, "not-allowlisted", str(error)) from None
        if self.used.get(host, 0) >= self.budget:
            raise self._skip(url, "budget", f"{self.budget} requests to {host} this run")
        if not self._robots_allows(url, host):
            if method == "GET" and host in self._robots_unavailable:
                cached = self._cached_after_robots_refusal(url, options)
                if cached is not None:
                    return cached
            raise self._skip(url, self._robots_reason(host), host)
        self._checked = url
        try:
            return self.session.request(method, url, allowed_hosts=self.hosts, **options)
        except _HopRefused as error:  # on a redirect hop
            raise self._skip(url, error.reason + "-redirect", str(error)) from None
        except OffLimits as error:  # a redirect pointed at an off-limits host; refused before connecting
            raise self._skip(url, "off-limits-redirect", str(error)) from None
        except http.DisallowedHost as error:  # the first URL passed, so this is a redirect off the allowlist
            raise self._skip(url, "not-allowlisted-redirect", str(error)) from None
        finally:
            self._checked = None
