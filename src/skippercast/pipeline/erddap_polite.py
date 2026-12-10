"""Polite reads of the public US-government / IOOS ERDDAP hosts the owner approved on 2026-12-10.

Owner decision (card 21, verbatim): "Yes: fetch the public US-government ERDDAP ocean data even where robots.txt says no
(low rate, cached)". Scope (spec fb-feed-intake-erddap-1210, AGE-2685): only the ERDDAP paths (``/erddap/``) of the
hosts in ``HOSTS`` (NOAA CoastWatch, CeNCOOS, IOOS glider DAC) skip robots.txt. Every other host, and every other path
on those hosts, keeps the fleet session's robots.txt rules (``FleetSession``: fail closed when robots.txt is
unreachable or erroring).

For every host this session touches:

- at most one request per ``INTERVAL`` seconds, counted per hop (retries and redirects included) and shared by every
  thread and region of the process;
- a user agent naming SkipperCast, its about page and the rate (``USER_AGENT``);
- 429 and 5xx retried by the shared HTTP layer (``Retry-After`` honoured up to its cap, else backoff with jitter); a
  read that still ends in 429 or 503 leaves the host alone for the rest of the process (``Skipped`` reason
  ``backoff``);
- successful plain GETs kept for the process (every region reads the same dataset metadata once), on top of the
  shared conditional-GET cache (``SKIPPERCAST_HTTP_CACHE``).
"""
from __future__ import annotations

import threading
from typing import Any
from urllib.parse import urlsplit

from .. import __version__, http
from ..fleet.net import FleetSession, Skipped, _HopRefused

HOSTS = frozenset({"coastwatch.noaa.gov", "coastwatch.pfeg.noaa.gov", "erddap.cencoos.org", "gliders.ioos.us"})
ERDDAP_PATH = "/erddap/"
INTERVAL = 5.0  # seconds between requests to one host
BACKOFF_STATUSES = frozenset({429, 503})
USER_AGENT = (f"SkipperCast/{__version__} "
              "(+https://skippercast.com/about; public ocean data intake, at most 1 request per 5 s per host)")
MEMO_MAX_BYTES = 20_000_000  # bodies kept for the process, in total


def robots_exempt(url: str) -> bool:
    """True only for an ERDDAP path on an approved host (the owner's 2026-12-10 yes)."""
    parts = urlsplit(url)
    return (parts.hostname or "").lower() in HOSTS and parts.path.startswith(ERDDAP_PATH)


class PoliteSession(FleetSession):
    """``FleetSession`` with the approved ERDDAP exemption, a thread-safe per-host interval, a process memo and a
    429/503 cool-off. ``extra_hosts`` are other hosts it may read; they keep robots.txt."""

    def __init__(self, extra_hosts=(), *, interval: float = INTERVAL, budget: int = 300, **options: Any):
        options.setdefault("user_agent", USER_AGENT)
        options.setdefault("cache", http.default_session().cache)
        super().__init__(HOSTS | {h.lower() for h in extra_hosts}, (), budget=budget, interval=interval, **options)
        self._lock = threading.Lock()
        self._memo: dict[str, http.Response] = {}
        self._memo_bytes = 0
        self.cooled: set[str] = set()
        self._hop = threading.local()  # host of this thread's latest hop

    def _wait(self, host: str) -> None:
        with self._lock:
            now = self.clock()
            ready = self._next.get(host, now)
            self._next[host] = max(now, ready) + self.interval
        if ready > now:
            self.sleep(ready - now)

    def _robots_allows(self, url: str, host: str) -> bool:
        return robots_exempt(url) or super()._robots_allows(url, host)

    def _before_hop(self, url: str) -> None:
        # The host of this hop (a redirect may move a read to another host): a cooled host is not contacted, and a
        # 429/503 cools the host that answered it, not the one first asked.
        host = (urlsplit(url).hostname or "").lower()
        if host in self.cooled:
            raise _HopRefused("backoff", f"{host} answered 429/503 earlier in this run")
        self._hop.host = host
        super()._before_hop(url)

    def _request(self, method: str, url: str, **options: Any) -> http.Response:
        host = (urlsplit(url).hostname or "").lower()
        if host in self.cooled:
            raise self._skip(url, "backoff", f"{host} answered 429/503 earlier in this run")
        plain = method == "GET" and not options.keys() - {"headers", "timeout", "max_bytes", "attempts",
                                                          "retry_statuses", "cache"}
        if plain and url in self._memo:
            return self._memo[url]
        self._hop.host = host
        try:
            response = super()._request(method, url, **options)
        except http.HTTPStatusError as error:
            if error.status in BACKOFF_STATUSES:
                self.cooled.add(self._hop.host)
            raise
        if plain and 200 <= response.status < 300 and self._memo_bytes + len(response.body or b"") <= MEMO_MAX_BYTES:
            self._memo[url] = response
            self._memo_bytes += len(response.body or b"")
        return response


_DEFAULT: PoliteSession | None = None
_DEFAULT_LOCK = threading.Lock()


def default_session() -> PoliteSession:
    """The process-wide polite session, so the interval and memo hold across every region of a run."""
    global _DEFAULT
    with _DEFAULT_LOCK:
        if _DEFAULT is None:
            _DEFAULT = PoliteSession()
        return _DEFAULT


__all__ = ["HOSTS", "INTERVAL", "PoliteSession", "Skipped", "default_session", "robots_exempt"]
