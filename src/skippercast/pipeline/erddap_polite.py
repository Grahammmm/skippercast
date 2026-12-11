"""Polite reads of the public US-government / IOOS ERDDAP hosts the owner approved on 2026-12-10.

Owner decision (card 21, verbatim): "Yes: fetch the public US-government ERDDAP ocean data even where robots.txt says no
(low rate, cached)". Scope (spec fb-feed-intake-erddap-1210, AGE-2685): only the ERDDAP paths (``/erddap/``) of the
hosts in ``HOSTS`` (NOAA CoastWatch, CeNCOOS, IOOS glider DAC) skip robots.txt. Every other host, and every other path
on those hosts, keeps the fleet session's robots.txt rules (``FleetSession``: fail closed when robots.txt is
unreachable or erroring), on the first URL and on every redirect hop, from any thread.

For every host this session touches, shared by every thread and region of the process:

- one connection at a time, and the next starts at least ``INTERVAL`` seconds after the previous one ended, counted per
  hop (retries, redirects and robots.txt reads included). The per-host gate is held from the wait through the end of
  the hop, so a thread that wakes late cannot overlap or crowd another;
- a user agent naming SkipperCast, its about page and the rate (``USER_AGENT``);
- 429 and 5xx retried by the shared HTTP layer (``Retry-After`` honoured up to its cap, else backoff with jitter); a
  read that still ends in 429 or 503 leaves the host that answered it (the redirect target, if any) alone for the rest
  of the process. That is checked inside the gate right before each connection, so a request that was already waiting,
  or a redirect onto that host, is refused too (``Skipped`` reason ``backoff`` / ``backoff-redirect``). robots.txt
  reads count too: a lookup whose last hop ends in 429/503 cools the host that answered it, and a lookup never
  connects to a cooled host or to a host another thread's request is holding after a 429/503 (it fails closed for
  that request, reason ``backoff``, and is not cached);
- a read that fails after one of its connections took at least ``SLOW_FAILURE`` seconds (a timeout, or errors
  answered slowly) cools the host of that slow connection the same way (on a redirect, the slow host, not a target
  that then fails fast or a redirect this session refuses), so a host that stops answering costs one slow read per
  run, not one per region (on 2026-12-10 every coastwatch.noaa.gov read from CI failed after about 30 s, about 2
  minutes per region, and the daily run hit its 25-minute limit before publishing); a fast failure (a 404 for one
  dataset) does not. A slow connection
  holds its host for the asking request until it ends, as a 429/503 does, so the request's own retries are the only
  further reads of that host meanwhile. A request that holds a host is refused (``backoff``) rather than wait for
  another request's hold;
- successful plain GETs kept for the process (every region reads the same dataset metadata once), on top of the
  shared conditional-GET cache (``SKIPPERCAST_HTTP_CACHE``).

``FleetSession`` keeps per-request robots state on the instance; here it is per thread (``_checked``,
``_internal_robots``) and robots.txt lookups are serialised, so one thread's lookup can never let another thread's
redirect skip its robots check.
"""
from __future__ import annotations

import threading
from contextlib import contextmanager
from typing import Any, Callable, Iterable, Iterator
from urllib.parse import urlsplit

from .. import __version__, http
from ..fleet.net import FleetSession, Skipped, _DenySession, _HopRefused

HOSTS = frozenset({"coastwatch.noaa.gov", "coastwatch.pfeg.noaa.gov", "erddap.cencoos.org", "gliders.ioos.us"})
ERDDAP_PATH = "/erddap/"
INTERVAL = 5.0  # seconds from the end of one request to a host to the start of the next
BACKOFF_STATUSES = frozenset({429, 503})
SLOW_FAILURE = 15.0  # seconds a failed read's connection took before it cools the host; the collector's timeout is 25 s
USER_AGENT = (f"SkipperCast/{__version__} "
              "(+https://skippercast.com/about; public ocean data intake, at most 1 request per 5 s per host)")
MEMO_MAX_BYTES = 20_000_000  # bodies kept for the process, in total


def robots_exempt(url: str) -> bool:
    """True only for an ERDDAP path on an approved host (the owner's 2026-12-10 yes)."""
    parts = urlsplit(url)
    return (parts.hostname or "").lower() in HOSTS and parts.path.startswith(ERDDAP_PATH)


def _host(url: str) -> str:
    return (urlsplit(url).hostname or "").lower()


class _GatedSession(_DenySession):
    """Each hop: the robots check first (no lock held), then the connection inside the host's gate."""

    def __init__(self, off_limits: Iterable[str], before_hop, gate, **options: Any):
        super().__init__(off_limits, before_hop, **options)
        self.gate = gate

    def _hop(self, method, url, *args, **kwargs):
        self.before_hop(url)
        with self.gate(url) as answered:
            hop = http.Session._hop(self, method, url, *args, **kwargs)
            answered(hop.status)
            return hop


class PoliteSession(FleetSession):
    """``FleetSession`` with the approved ERDDAP exemption, a per-host gate (one connection at a time, ``interval``
    seconds apart), a process memo and a 429/503 cool-off, safe to share between threads. ``extra_hosts`` are other
    hosts it may read; they keep robots.txt."""

    def __init__(self, extra_hosts=(), *, interval: float = INTERVAL, budget: int = 300,
                 slow_failure: float = SLOW_FAILURE, **options: Any):
        self._tls = threading.local()  # before FleetSession.__init__, which sets _checked / _internal_robots
        self.slow_failure = slow_failure
        self._lock = threading.Lock()  # memo, budget counters, cooled hosts, gate table
        self._gates: dict[str, threading.Lock] = {}
        self._cond = threading.Condition(self._lock)  # 429/503 holds: host -> the thread whose request got one
        self._held: dict[str, int] = {}
        self._robots_lock = threading.RLock()
        options.setdefault("user_agent", USER_AGENT)
        options.setdefault("cache", http.default_session().cache)
        super().__init__(HOSTS | {h.lower() for h in extra_hosts}, (), budget=budget, interval=interval, **options)
        self._memo: dict[str, http.Response] = {}
        self._memo_bytes = 0
        self.cooled: set[str] = set()

    # FleetSession's per-request robots state, kept per thread.
    @property
    def _checked(self) -> str | None:
        return getattr(self._tls, "checked", None)

    @_checked.setter
    def _checked(self, value: str | None) -> None:
        self._tls.checked = value

    @property
    def _internal_robots(self) -> bool:
        return getattr(self._tls, "internal_robots", False)

    @_internal_robots.setter
    def _internal_robots(self, value: bool) -> None:
        self._tls.internal_robots = value

    def _make_session(self, off_limits: Iterable[str], **options: Any) -> _DenySession:
        return _GatedSession(off_limits, self._before_hop, self._gate, **options)

    def _robots_allows(self, url: str, host: str) -> bool:
        if robots_exempt(url):
            return True
        with self._robots_lock:
            self._tls.robots_backoff = False
            allowed = super()._robots_allows(url, host)
            if self._tls.robots_backoff:  # refused for a 429/503 hold or cooling: fail closed now, ask again later
                self._robots.pop(host, None)
            return allowed

    def _robots_reason(self, host: str) -> str:
        if host in self.cooled or getattr(self._tls, "robots_backoff", False):
            return "backoff"
        return super()._robots_reason(host)

    def _fetch_robots(self, host: str) -> Any:
        """``FleetSession`` reads robots.txt with ``raise_for_status=False``: a lookup whose last hop still answers
        429/503 after the HTTP layer's retries cools the host that answered it (the redirect target, if any)."""
        self._tls.robots_hop = None
        try:
            return super()._fetch_robots(host)
        finally:
            last = self._tls.robots_hop
            if last is not None and last[1] in BACKOFF_STATUSES:
                with self._lock:
                    self.cooled.add(last[0])

    def _before_hop(self, url: str) -> None:
        """Robots for a redirect target (fail closed); budget, back-off and interval are enforced in ``_gate``."""
        host = _host(url)
        if not self._internal_robots and url != self._checked and not self._robots_allows(url, host):
            raise _HopRefused(self._robots_reason(host), f"robots.txt disallows {url}")

    def _refuse(self, url: str, reason: str, detail: str) -> Exception:
        if self._internal_robots and reason == "backoff":
            self._tls.robots_backoff = True
        if getattr(self._tls, "hops", 0) == 0 and not self._internal_robots:
            return self._skip(getattr(self._tls, "url", url), reason, detail)  # the request's first connection
        return _HopRefused(reason, detail)  # a redirect hop (reported as <reason>-redirect) or a robots.txt read

    def _enter_gate(self, host: str) -> threading.Lock:
        """The host's gate, acquired once no other thread holds the host after a 429/503 (see ``_gate``)."""
        me = threading.get_ident()
        with self._lock:
            gate = self._gates.setdefault(host, threading.Lock())
        while True:
            gate.acquire()
            with self._cond:
                if self._held.get(host, me) == me:
                    return gate
                holding = me in self._held.values()
            gate.release()  # the holder's retry needs the gate
            if self._internal_robots:  # a robots.txt read may run under _robots_lock: never wait there, refuse
                raise self._refuse(f"https://{host}/robots.txt", "backoff", f"{host} answered 429/503 just now")
            if holding:  # a request holding one host never waits for another's hold (two would wait on each other)
                raise self._refuse(f"https://{host}/", "backoff", f"{host} is held by another request's retry")
            with self._cond:
                self._cond.wait_for(lambda: self._held.get(host, me) == me)

    @contextmanager
    def _gate(self, url: str) -> Iterator[Callable[[int], None]]:
        """One connection to the host at a time, ``interval`` seconds after the previous one ended. A 429/503 answer
        holds the host for the asking thread until its request ends (its own retry may go on); when that request
        ends in 429/503 the host is cooled, so every thread that waited is refused without connecting."""
        host = _host(url)
        gate = self._enter_gate(host)
        try:
            for check in range(2):  # before the wait and again right before connecting
                if host in self.cooled:
                    raise self._refuse(url, "backoff", f"{host} answered 429/503 earlier in this run")
                if check:
                    break
                ready = self._next.get(host)
                while ready is not None and ready > self.clock():  # a sleep that wakes early sleeps again
                    self.sleep(ready - self.clock())
            if not self._internal_robots:  # our own robots.txt lookups are uncounted, as in FleetSession
                with self._lock:
                    if self.used.get(host, 0) >= self.budget:
                        raise self._refuse(url, "budget", f"{self.budget} requests to {host} this run")
                    self.used[host] = self.used.get(host, 0) + 1
                self._tls.hops = getattr(self._tls, "hops", 0) + 1
            self._tls.host = host

            def answered(status: int) -> None:
                if self._internal_robots:
                    self._tls.robots_hop = (host, status)  # the last one is the lookup's final answer
                if status in BACKOFF_STATUSES:
                    with self._cond:
                        self._held[host] = threading.get_ident()

            started = self.clock()
            try:
                yield answered
            finally:
                ended = self.clock()
                self._next[host] = ended + self.interval
                if not self._internal_robots and ended - started >= self.slow_failure:
                    # A slow connection (see SLOW_FAILURE): this host, not the hop that fails, is cooled if the
                    # request fails, and it is held for this request until then (its retries go on, others wait).
                    self._tls.slow_hosts.add(host)
                    with self._cond:
                        self._held[host] = threading.get_ident()
        finally:
            gate.release()

    def _release_holds(self) -> None:
        me = threading.get_ident()
        with self._cond:
            for host in [h for h, owner in self._held.items() if owner == me]:
                del self._held[host]
            self._cond.notify_all()

    def _request(self, method: str, url: str, **options: Any) -> http.Response:
        host = _host(url)
        if host in self.cooled:
            raise self._skip(url, "backoff", f"{host} answered 429/503 earlier in this run")
        plain = method == "GET" and not options.keys() - {"headers", "timeout", "max_bytes", "attempts",
                                                          "retry_statuses", "cache"}
        if plain:
            with self._lock:
                remembered = self._memo.get(url)
            if remembered is not None:
                return remembered
        self._tls.url, self._tls.hops, self._tls.host, self._tls.slow_hosts = url, 0, host, set()
        try:
            response = super()._request(method, url, **options)
        except Exception as error:  # a SourceError, or a refused hop the fleet session turned into Skipped
            cool = set(self._tls.slow_hosts)  # every host whose connection was slow in this request
            if isinstance(error, http.HTTPStatusError) and error.status in BACKOFF_STATUSES:
                cool.add(self._tls.host)  # the host of the last hop: the one that answered 429/503
            if cool:
                with self._lock:
                    self.cooled |= cool
            raise
        finally:
            self._release_holds()  # after cooling, so threads that waited on the hold see it
        if plain and 200 <= response.status < 300:
            with self._lock:
                if url not in self._memo and self._memo_bytes + len(response.body or b"") <= MEMO_MAX_BYTES:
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
