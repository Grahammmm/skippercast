"""The always-on AIS listener (design.md section 10).

``python -m skippercast.fleet.ais listen --region CA`` runs it under the user
systemd unit (CF-42). Four asyncio tasks share one ``Listener``:

- **reader**: ``source.stream(bbox, mmsis)`` (one bbox subscription; with
  ``ais.mmsi_filter`` the watched MMSIs only), routes each record (below) and
  puts it on a bounded queue (``QUEUE_MAX``) without ever waiting on the
  database. Shedding: at ``SHED_DISCOVERY`` (80%) full, discovery positions are
  dropped; at ``SHED_STATICS`` (90%) statics too; watched positions only when
  the queue is full. Every drop is counted by table. A dropped connection, an
  error frame or ``IDLE_SECONDS`` (120 s) without a record reconnects after a
  delay drawn with full jitter from ``[0, min(BACKOFF_MAX, BACKOFF_INITIAL *
  2**attempt)]`` (1 s growing to 5 min); ``attempt`` resets only once a
  connection has been receiving for ``STABLE_SECONDS`` (60 s) or delivered
  ``STABLE_RECORDS`` (100) records, so a server that accepts and then drops
  every connection still backs off.
  With more than one configured source (``ais.sources``) there is one reader
  task per source (``ais-reader-<id>``; a single source keeps the name
  ``ais-reader``), each with its own backoff and attempt counter, all feeding the same
  queue. ``NotConfigured`` from the primary (first) source is fatal; from a
  secondary it is logged and that source stays idle while the primary keeps
  running. Open Waters positions go to a separate comparison store so a
  relayed position never replaces the incumbent's copy. The store's key is
  ``(mmsi, ts, source)``, so the same fix from two sources is two rows and the same
  fix twice from one source is one; no extra de-duplication is done here.
- **writer**: commits the queue every ``BATCH_SECONDS`` (1 s) or
  ``BATCH_ROWS`` (1,000) rows through ``AisStore.write`` in a worker thread.
  One flush writes at most the rows queued when it started, so a busy feed
  cannot keep the writer from reaching retention; each batch is re-checked
  against retention with the clock at write time.
  ``AisStore.write`` opens each day file for one batch and closes it, so no day
  file is held open between batches. Hourly retention (``thresholds.retention``)
  runs in the same task between batches, so a write never overlaps retention.
  A record whose day its table's retention has already expired (or more than
  ``FUTURE_SLACK_MS`` in the future) is never queued, so the writer cannot
  recreate a day file retention removed.
- **watch**: re-reads ``ais/watch.json`` (``watch.py``) every
  ``RELOAD_SECONDS`` (10 min); with ``mmsi_filter`` a changed list makes the
  reader resubscribe.
- **heartbeat**: every ``HEARTBEAT_SECONDS`` (60 s) atomically writes
  ``ais/heartbeat.json`` (format below).

Routing (design.md section 5): a position from a watched MMSI goes to
``positions``. A position from any other vessel goes to ``discovery`` only when
it lies inside the region's AIS bbox and inside a harbor geofence of one of the
region's ports; everything else is never written. Statics go to ``statics``
for every vessel the subscription delivers, de-duplicated in memory: a static
is queued only when its content or UTC day differs from the last one queued
for that MMSI and source. A failed batch forgets its static markers that have
not been superseded, so an unchanged later transmission can be queued again.

``heartbeat.json`` (version 1)::

    {"schema_version": 1, "region": "XX", "source": "aisstream",
     "written_at": "...Z", "started_at": "...Z", "git_sha": "abc123" | null,
     "interval_s": 60.0, "connected": true, "paused": false,
     "resume_live": false, "last_message_at": "...Z" | null,
     "messages_per_min": 412.0, "watched_messages_per_min": 9.0, "vessels": 218,
     "reconnects": 2, "idle_reconnects": 0, "last_error": "..." | null,
     "drops": {"positions": 0, "discovery": 0, "statics": 0, "write_error": 0},
     "written": {"positions": 0, "discovery": 0, "statics": 0},
     "ignored": 0, "stale": 0, "malformed": 0,
     "queue_depth": 3, "queue_max": 50000,
     "watch_size": 41, "watch_generated_at": "...Z" | null, "watch_errors": 0,
     "retention_at": "...Z" | null}

With more than one source configured the document also has ``"sources":
{"<id>": {"connected": bool, "messages": n_since_start, "reconnects": n,
"last_message_at": "...Z" | null}}`` (``connected`` above is true when any is);
a single-source document has no ``sources`` key.

``paused`` is true only when nothing is being read, so the health check still raises
an alarm for a silent Open Waters reader after aisstream's pause. The processor keeps
aisstream's raw history through its own check (``process.live_positions_paused``).

Rates and ``vessels`` (distinct MMSIs heard) cover the interval since the
previous heartbeat; the other counters run since ``started_at``. ``git_sha`` is
``$SKIPPERCAST_GIT_SHA`` (the deploy sets it), else ``null``. The processor
pushes this file to the Worker (CF-45); CF-42's install checks it.
"""
from __future__ import annotations

import argparse
import asyncio
from collections import deque
from dataclasses import astuple, dataclass, field, replace
from datetime import datetime, timezone
import logging
import os
from pathlib import Path
import random
import signal
import time
from typing import Awaitable, Callable, Iterable, Sequence, cast

from ..config import point_in_polygon
from . import ws
from .sources.aisstream import AISSTREAM_PAUSE_AT, FUTURE_SLACK_MS, MAX_MMSI_FILTER, AisstreamError
from .sources.base import AisMessage, AisPosition, AisSource, AisStatic, Bbox, NotConfigured, bbox_contains
from .sources.open_waters import OpenWatersPosition, OpenWatersSource, OpenWatersStatic
from .store import AisStore, OpenWatersStore, RetentionLimits, day_of
from .watch import RELOAD_SECONDS, WatchFile, atomic_write_json

__all__ = ["QUEUE_MAX", "SHED_DISCOVERY", "SHED_STATICS", "BATCH_ROWS", "BATCH_SECONDS", "BACKOFF_INITIAL",
           "BACKOFF_MAX", "IDLE_SECONDS", "STABLE_SECONDS", "STABLE_RECORDS", "HEARTBEAT_SECONDS", "RETENTION_SECONDS", "HEARTBEAT_VERSION",
           "Geofence", "Router", "Settings", "Listener", "backoff_ceiling", "main"]

QUEUE_MAX = 50_000
SHED_DISCOVERY = 0.8
SHED_STATICS = 0.9
BATCH_ROWS = 1_000
BATCH_SECONDS = 1.0
BACKOFF_INITIAL = 1.0
BACKOFF_MAX = 300.0
IDLE_SECONDS = 120.0
STABLE_SECONDS = 60.0
STABLE_RECORDS = 100
HEARTBEAT_SECONDS = 60.0
RETENTION_SECONDS = 3_600.0
HEARTBEAT_VERSION = 1
TABLES = ("positions", "discovery", "statics")
AISSTREAM_STOP_SECONDS = 2 * 3600

log = logging.getLogger("skippercast.fleet.ais.listener")


def _connection_reason(error: Exception) -> str:
    """Limit provider and transport diagnostics to known categories in logs and heartbeats.

    A refusal keeps its number, so a bad token (HTTP 401, close 1008) or a limit (429, 1008) can be told from an outage.
    """
    if isinstance(error, ws.HandshakeError) and error.status is not None:
        return f"HandshakeError {error.status}"
    if isinstance(error, ws.ConnectionClosed) and error.code == 1008:   # policy: token, stream limit or a slow client
        return "ConnectionClosed 1008"
    for kind in (AisstreamError, ws.ConnectionClosed, ws.HandshakeError, ws.ProtocolError,
                 ConnectionRefusedError, ConnectionError, OSError):
        if isinstance(error, kind):
            return kind.__name__
    return "stream error"


def backoff_ceiling(attempt: int, initial: float = BACKOFF_INITIAL, cap: float = BACKOFF_MAX) -> float:
    """The upper bound of the jittered delay before reconnect ``attempt`` (0-based)."""
    return min(cap, initial * 2 ** min(attempt, 32))


def _iso(epoch_s: float | None) -> str | None:
    if epoch_s is None:
        return None
    return datetime.fromtimestamp(epoch_s, timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


@dataclass(frozen=True)
class Geofence:
    """A harbor polygon (closed ring of (lon, lat)) with its bounding box for a cheap first test."""
    ring: tuple[tuple[float, float], ...]
    south: float = field(init=False)
    west: float = field(init=False)
    north: float = field(init=False)
    east: float = field(init=False)

    def __post_init__(self):
        lons = [p[0] for p in self.ring]
        lats = [p[1] for p in self.ring]
        object.__setattr__(self, "south", min(lats))
        object.__setattr__(self, "north", max(lats))
        object.__setattr__(self, "west", min(lons))
        object.__setattr__(self, "east", max(lons))

    def contains(self, lat: float, lon: float) -> bool:
        if not (self.south <= lat <= self.north and self.west <= lon <= self.east):
            return False
        return point_in_polygon(lon, lat, self.ring)


class Router:
    """Decides which table, if any, a record goes to (module docstring)."""

    def __init__(self, bbox: Bbox, geofences: Sequence[Geofence], retention: RetentionLimits):
        self.bbox = bbox
        self.geofences = tuple(geofences)
        self.table_days = retention.table_days()
        self._statics: dict[tuple[int, str], tuple[int, tuple, AisStatic]] = {}

    def in_harbor(self, lat: float, lon: float) -> bool:
        return bbox_contains(self.bbox, lat, lon) and any(g.contains(lat, lon) for g in self.geofences)

    def expired(self, table: str, ts: int, now_ms: int) -> bool:
        """True when ``ts`` is too old for ``table``'s retention, or implausibly far ahead of ``now_ms``."""
        if ts > now_ms + FUTURE_SLACK_MS:
            return True
        return (day_of(now_ms) - day_of(ts)).days > self.table_days[table]

    def route(self, record: AisMessage, watched) -> str | None:
        if isinstance(record, AisPosition):
            if record.mmsi in watched:
                return "positions"
            return "discovery" if self.in_harbor(record.lat, record.lon) else None
        if isinstance(record, AisStatic):
            return "statics"
        return None

    def static_is_new(self, record: AisStatic) -> bool:
        key = (record.mmsi, record.source)
        content = astuple(record)[2:]          # everything but mmsi and ts
        seen = self._statics.get(key)
        return seen is None or seen[1] != content or seen[0] != day_of(record.ts).toordinal()

    def remember_static(self, record: AisStatic) -> None:
        self._statics[(record.mmsi, record.source)] = (day_of(record.ts).toordinal(), astuple(record)[2:], record)

    def forget_failed_static(self, record: AisMessage) -> None:
        key = (record.mmsi, record.source)
        seen = self._statics.get(key)
        if seen is not None and seen[2] is record:
            del self._statics[key]


@dataclass
class Settings:
    queue_max: int = QUEUE_MAX
    shed_discovery: float = SHED_DISCOVERY
    shed_statics: float = SHED_STATICS
    batch_rows: int = BATCH_ROWS
    batch_seconds: float = BATCH_SECONDS
    backoff_initial: float = BACKOFF_INITIAL
    backoff_max: float = BACKOFF_MAX
    idle_seconds: float = IDLE_SECONDS
    stable_seconds: float = STABLE_SECONDS
    stable_records: int = STABLE_RECORDS
    reload_seconds: float = RELOAD_SECONDS
    heartbeat_seconds: float = HEARTBEAT_SECONDS
    retention_seconds: float = RETENTION_SECONDS

    def __post_init__(self):
        if not 0 < self.shed_discovery <= self.shed_statics <= 1:
            raise ValueError("shedding thresholds must satisfy 0 < discovery <= statics <= 1")
        if self.queue_max < 1 or self.batch_rows < 1:
            raise ValueError("queue_max and batch_rows must be positive")


@dataclass
class Counters:
    reconnects: int = 0
    idle_reconnects: int = 0
    ignored: int = 0
    stale: int = 0
    malformed: int = 0
    drops: dict = field(default_factory=lambda: {"positions": 0, "discovery": 0, "statics": 0, "write_error": 0})
    written: dict = field(default_factory=lambda: {t: 0 for t in TABLES})
    # since the last heartbeat
    interval_messages: int = 0
    interval_watched: int = 0
    interval_vessels: set = field(default_factory=set)


class _Resubscribe(Exception):
    pass


@dataclass
class SourceState:
    """One source's reader state (the heartbeat's ``sources`` entry)."""
    source: AisSource
    connected: bool = False
    messages: int = 0
    reconnects: int = 0
    last_message_at: float | None = None
    resubscribe: asyncio.Event = field(default_factory=asyncio.Event)


class Listener:
    """One region's listener. Everything time- or chance-dependent is injectable for tests."""

    def __init__(self, *, region: str, source: AisSource | None = None,
                 sources: Sequence[AisSource] | None = None, store: AisStore, bbox: Bbox,
                 geofences: Iterable[Geofence], retention: RetentionLimits, watch: WatchFile,
                 heartbeat_path: Path, mmsi_filter: bool = False, settings: Settings | None = None,
                 clock: Callable[[], float] = time.time,
                 sleep: Callable[[float], Awaitable[None]] = asyncio.sleep,
                 jitter: Callable[[float, float], float] = random.uniform,
                 git_sha: str | None = None, resume_live: bool = False):
        sources = tuple(sources) if sources else ((source,) if source is not None else ())
        if not sources:
            raise ValueError("a listener needs at least one source")
        self.region = region
        self.sources = sources
        self.source = sources[0]                 # the primary
        self.states = {src.id: SourceState(src) for src in sources}
        if len(self.states) != len(sources):
            raise ValueError("duplicate AIS source ids")
        self.store = store
        self.open_waters_store = OpenWatersStore(store) if OpenWatersSource.id in self.states else None
        self.bbox = bbox
        self.retention = retention
        self.router = Router(bbox, list(geofences), retention)
        self.watch = watch
        self.heartbeat_path = Path(heartbeat_path)
        self.mmsi_filter = mmsi_filter
        self.settings = settings or Settings()
        self.clock = clock
        self.sleep = sleep
        self.jitter = jitter
        self.git_sha = git_sha
        self.resume_live = resume_live
        self.pause_marker = self.heartbeat_path.parent / "aisstream-paused.json"
        self.failed_since: float | None = None
        self.queue: deque[tuple[str, AisMessage]] = deque()
        self.counters = Counters()
        self.started_at = clock()
        self.last_message_at: float | None = None
        self.last_error: str | None = None
        self.last_retention_at: float | None = None
        self.delays: list[float] = []          # reconnect delays drawn, newest last (kept short)
        self._heartbeat_at = self.started_at
        self._batch_ready = asyncio.Event()
        self._resubscribe = self.states[self.source.id].resubscribe

    @property
    def connected(self) -> bool:
        return any(state.connected for state in self.states.values())

    def paused(self) -> bool:
        """Pause the configured aisstream feed, including after a listener restart."""
        return self.source.id == "aisstream" and self._aisstream_paused()

    def _aisstream_paused(self) -> bool:
        return not self.resume_live and (self.clock() >= AISSTREAM_PAUSE_AT or self.pause_marker.exists())

    # ----- reader -----

    def subscription_mmsis(self) -> set[int] | None:
        """``None`` (every vessel in the bbox) unless ``mmsi_filter`` is on and the list fits aisstream's filter."""
        if not self.mmsi_filter:
            return None
        watched = set(self.watch.current.watched)
        if len(watched) > MAX_MMSI_FILTER:
            log.warning("watch list of %d is over the %d-MMSI filter; subscribing to the whole bbox",
                        len(watched), MAX_MMSI_FILTER)
            return None
        return watched

    def accept(self, record: AisMessage) -> str | None:
        """Route and queue one record; returns the table it was queued for, or ``None``."""
        now = self.clock()
        self.last_message_at = now
        self.counters.interval_messages += 1
        self.counters.interval_vessels.add(record.mmsi)
        table = self.router.route(record, self.watch.current.watched)
        if table is None:
            self.counters.ignored += 1
            return None
        if table == "positions":
            self.counters.interval_watched += 1
        if self.router.expired(table, record.ts, int(now * 1000)):
            self.counters.stale += 1
            return None
        if isinstance(record, AisStatic) and not self.router.static_is_new(record):
            return None
        depth, cap = len(self.queue), self.settings.queue_max
        if depth >= cap or (table == "discovery" and depth >= cap * self.settings.shed_discovery) or (
                table == "statics" and depth >= cap * self.settings.shed_statics):
            self.counters.drops[table] += 1
            return None
        if isinstance(record, AisStatic):
            # Each enqueue has its own identity, even if the input object was reused.
            record = replace(record)
            self.router.remember_static(record)
        self.queue.append((table, record))
        if len(self.queue) >= self.settings.batch_rows:
            self._batch_ready.set()
        return table

    async def _next(self, stream, resubscribe: asyncio.Event, *, aisstream_cutoff: bool):
        """The next record, or ``asyncio.TimeoutError`` after ``idle_seconds``; ``_Resubscribe`` on a watch change."""
        step = asyncio.ensure_future(anext(stream))
        change = asyncio.ensure_future(resubscribe.wait())
        try:
            timeout = self.settings.idle_seconds
            if aisstream_cutoff and not self.resume_live:
                timeout = min(timeout, max(0, AISSTREAM_PAUSE_AT - self.clock()))
            done, _ = await asyncio.wait({step, change}, timeout=timeout,
                                         return_when=asyncio.FIRST_COMPLETED)
        except BaseException:   # cancelled: settle the read before the stream is closed
            await self._settle(step, change)
            raise
        if step in done:
            change.cancel()
            return step.result()
        await self._settle(step, change)
        if change in done:
            raise _Resubscribe()
        raise asyncio.TimeoutError()

    @staticmethod
    async def _settle(*futures) -> None:
        for future in futures:
            future.cancel()
        await asyncio.gather(*futures, return_exceptions=True)

    async def read_forever(self, source: AisSource | None = None) -> None:
        """Connect, read and reconnect until cancelled. ``NotConfigured`` (no API key) is fatal.

        ``source`` defaults to the primary; each source has its own backoff ``attempt``.
        """
        source = source or self.source
        state = self.states[source.id]
        aisstream_cutoff = self.source.id == "aisstream"
        if self.open_waters_store is not None:
            # Opting into a comparison never resumes aisstream, nor does its pause stop the new reader.
            aisstream_cutoff = source.id == "aisstream" or (aisstream_cutoff and source.id != OpenWatersSource.id)
        attempt = 0
        while True:
            if aisstream_cutoff and self._aisstream_paused():
                await self.sleep(self.settings.heartbeat_seconds)
                continue
            mmsis = self.subscription_mmsis()
            if mmsis is not None and not mmsis:
                # watched-only mode with nothing to watch: wait for the list to fill
                state.resubscribe.clear()
                await self.sleep(self.settings.reload_seconds)
                continue
            state.resubscribe.clear()
            stream = source.stream(self.bbox, mmsis)
            reason = None
            wait = 0.0   # what the server asked for (Retry-After), at most backoff_max
            first_at, delivered = None, 0
            try:
                while True:
                    if aisstream_cutoff and self._aisstream_paused():
                        break
                    record = await self._next(stream, state.resubscribe, aisstream_cutoff=aisstream_cutoff)
                    if aisstream_cutoff and self._aisstream_paused():
                        break
                    if not state.connected:
                        state.connected = True
                        first_at = self.clock()
                        log.info("receiving AIS", extra={"region": self.region, "source_id": source.id})
                    delivered += 1
                    if source is self.source:
                        self.failed_since = None
                    if attempt and (delivered >= self.settings.stable_records
                                    or self.clock() - first_at >= self.settings.stable_seconds):
                        attempt = 0   # the connection proved stable
                    state.messages += 1
                    state.last_message_at = self.clock()
                    self.accept(record)
            except _Resubscribe:
                reason = None
            except NotConfigured:
                raise
            except StopAsyncIteration:
                reason = "stream ended"
            except asyncio.TimeoutError:
                if aisstream_cutoff and self._aisstream_paused():
                    continue
                self.counters.idle_reconnects += 1
                reason = f"no message for {self.settings.idle_seconds:g} s"
            except asyncio.CancelledError:
                raise
            except Exception as error:   # connection errors, error frames, protocol errors
                reason = _connection_reason(error)
                wait = min(getattr(error, "retry_after", None) or 0.0, self.settings.backoff_max)
            finally:
                state.connected = False
                try:
                    await stream.aclose()
                except Exception:
                    pass
            if aisstream_cutoff and self._aisstream_paused():
                continue
            if reason is None:
                log.info("watch list changed; resubscribing", extra={"region": self.region})
                continue
            if source is self.source and source.id == "aisstream" and not self.resume_live:
                now = self.clock()
                if self.failed_since is None:
                    self.failed_since = now
                if now - self.failed_since >= AISSTREAM_STOP_SECONDS:
                    atomic_write_json(self.pause_marker, {"reason": "feed stopped", "paused_at": _iso(now)})
                    continue
            self.counters.reconnects += 1
            state.reconnects += 1
            self.last_error = reason
            delay = self.jitter(0.0, backoff_ceiling(attempt, self.settings.backoff_initial, self.settings.backoff_max))
            delay = max(delay, wait)
            attempt += 1
            self.delays = (self.delays + [delay])[-20:]
            log.warning("AIS connection lost (%s); reconnecting in %.1f s", reason, delay,
                        extra={"region": self.region, "source_id": source.id})
            if source.id == "aisstream" and not self.resume_live:
                delay = min(delay, max(0, AISSTREAM_PAUSE_AT - self.clock()))
            await self.sleep(delay)

    async def _read_secondary(self, source: AisSource) -> None:
        """A non-primary reader: ``NotConfigured`` is logged and the reader idles (it must not end the run)."""
        try:
            await self.read_forever(source)
        except NotConfigured:
            self.last_error = f"{source.id}: not configured"
            log.warning("AIS source %s is not configured", source.id,
                        extra={"region": self.region, "source_id": source.id})
            await asyncio.Event().wait()

    # ----- writer -----

    def take_batch(self, limit: int | None = None) -> dict[str, list[AisMessage]]:
        """Up to ``batch_rows`` (and ``limit``) queued records, minus any retention has expired since queueing."""
        batch = {t: [] for t in TABLES}
        now_ms = int(self.clock() * 1000)
        count = min(len(self.queue), self.settings.batch_rows, len(self.queue) if limit is None else limit)
        for _ in range(count):
            table, record = self.queue.popleft()
            if self.router.expired(table, record.ts, now_ms):
                self.counters.stale += 1
                continue
            batch[table].append(record)
        if len(self.queue) < self.settings.batch_rows:
            self._batch_ready.clear()
        return batch

    async def flush(self) -> int:
        """Write the records queued when the flush started, a batch at a time; returns rows handed to the store."""
        handed = 0
        remaining = len(self.queue)
        while remaining > 0 and self.queue:
            before = len(self.queue)
            batch = self.take_batch(remaining)
            remaining -= before - len(self.queue)
            rows = sum(len(v) for v in batch.values())
            if not rows:
                continue
            handed += rows
            jobs = [(self.store, batch)]
            if self.open_waters_store is not None:
                jobs.append((self.open_waters_store, {
                    t: [r for r in batch[t] if isinstance(r, (OpenWatersPosition, OpenWatersStatic))] for t in TABLES
                }))
                for t in TABLES:
                    batch[t] = [r for r in batch[t] if not isinstance(r, (OpenWatersPosition, OpenWatersStatic))]
            writes = {
                asyncio.ensure_future(asyncio.to_thread(store.write,
                    cast(list[AisPosition], records["positions"]), cast(list[AisPosition], records["discovery"]),
                    cast(list[AisStatic], records["statics"]))): records
                for store, records in jobs if any(records.values())
            }
            try:
                await asyncio.wait(writes)
            except asyncio.CancelledError:
                # The threads still write on shutdown; settle both stores before the final flush.
                await asyncio.wait(writes)
                self._record_batch_writes(writes)
                raise
            self._record_batch_writes(writes)
        return handed

    def _record_batch_writes(self, writes) -> None:
        for write, batch in writes.items():
            self._record_write(write, sum(len(v) for v in batch.values()), batch["statics"])

    def _record_write(self, write: asyncio.Future, rows: int, statics: Sequence[AisMessage]) -> None:
        try:
            counts = write.result()
        except Exception as error:   # disk full, a locked or corrupt day file
            for record in statics:
                self.router.forget_failed_static(record)
            self.counters.drops["write_error"] += rows
            self.last_error = f"write failed: {type(error).__name__}: {str(error)[:200]}"
            log.error("AIS batch of %d rows not written: %s", rows, error, extra={"region": self.region})
            return
        for table in TABLES:
            self.counters.written[table] += getattr(counts, table)

    async def retain(self) -> None:
        now = self.clock()
        today = datetime.fromtimestamp(now, timezone.utc).date()
        stores: list[tuple[AisStore, Callable[[], bool] | None]] = [(self.store, self.paused)]
        if self.open_waters_store is not None:
            # Candidate-only mode must not touch incumbent history. Comparison respects the incumbent cutoff.
            stores = [(self.open_waters_store, None)]
            if len(self.sources) > 1:
                stop = self._aisstream_paused if "aisstream" in self.states else self.paused
                if not stop():
                    stores.append((self.store, stop))
        try:
            for store, stop in stores:
                # Check the incumbent pause before each day: it can arrive mid-pass.
                result = await asyncio.to_thread(store.apply_retention, self.retention, today, stop=stop)
                if result.deleted_files or result.emptied:
                    log.info("AIS retention deleted %d day files, emptied %d", len(result.deleted_files),
                             len(result.emptied), extra={"region": self.region})
        except Exception as error:
            self.last_error = f"retention failed: {type(error).__name__}: {str(error)[:200]}"
            log.error("AIS retention failed: %s", error, extra={"region": self.region})

        self.last_retention_at = now

    async def write_forever(self) -> None:
        while True:
            if (not self.paused() or self.open_waters_store is not None) and (
                    self.last_retention_at is None or self.clock() - self.last_retention_at >= self.settings.retention_seconds):
                await self.retain()
            try:
                await asyncio.wait_for(self._batch_ready.wait(), self.settings.batch_seconds)
            except asyncio.TimeoutError:
                pass
            await self.flush()

    # ----- watch and heartbeat -----

    async def watch_forever(self) -> None:
        while True:
            await self.sleep(self.settings.reload_seconds)
            self.reload_watch()

    def reload_watch(self) -> bool:
        changed = self.watch.poll()
        if changed:
            log.info("watch list now %d MMSIs", len(self.watch.current), extra={"region": self.region})
            if self.mmsi_filter:
                for state in self.states.values():
                    state.resubscribe.set()
        if self.watch.last_error:
            log.warning("watch.json rejected, keeping %d MMSIs: %s", len(self.watch.current), self.watch.last_error,
                        extra={"region": self.region})
        return changed

    def heartbeat(self) -> dict:
        now = self.clock()
        minutes = max(now - self._heartbeat_at, 1e-9) / 60
        c = self.counters
        document = {
            "schema_version": HEARTBEAT_VERSION, "region": self.region, "source": self.source.id,
            "written_at": _iso(now), "started_at": _iso(self.started_at), "git_sha": self.git_sha,
            "interval_s": round(now - self._heartbeat_at, 3), "connected": self.connected,
            "paused": self.paused() and self.open_waters_store is None, "resume_live": self.resume_live,
            "last_message_at": _iso(self.last_message_at),
            "messages_per_min": round(c.interval_messages / minutes, 2),
            "watched_messages_per_min": round(c.interval_watched / minutes, 2),
            "vessels": len(c.interval_vessels), "reconnects": c.reconnects, "idle_reconnects": c.idle_reconnects,
            "last_error": self.last_error, "drops": dict(c.drops), "written": dict(c.written),
            "ignored": c.ignored, "stale": c.stale, "malformed": c.malformed,
            "queue_depth": len(self.queue), "queue_max": self.settings.queue_max,
            "watch_size": len(self.watch.current), "watch_generated_at": self.watch.current.generated_at,
            "watch_errors": self.watch.errors, "retention_at": _iso(self.last_retention_at),
        }
        if len(self.sources) > 1:
            document["sources"] = {sid: {"connected": st.connected, "messages": st.messages,
                                         "reconnects": st.reconnects, "last_message_at": _iso(st.last_message_at)}
                                   for sid, st in self.states.items()}
        return document

    def write_heartbeat(self) -> dict:
        document = self.heartbeat()
        atomic_write_json(self.heartbeat_path, document)
        self._heartbeat_at = self.clock()
        self.counters.interval_messages = 0
        self.counters.interval_watched = 0
        self.counters.interval_vessels = set()
        return document

    async def heartbeat_forever(self) -> None:
        while True:
            try:
                self.write_heartbeat()
            except OSError as error:
                log.error("heartbeat not written: %s", error, extra={"region": self.region})
            await self.sleep(self.settings.heartbeat_seconds)

    # ----- the service -----

    def on_malformed(self, error: Exception) -> None:
        self.counters.malformed += 1

    async def run(self, stop: asyncio.Event | None = None) -> None:
        """Run until ``stop`` is set (or a task fails), then flush the queue and write a last heartbeat."""
        stop = stop or asyncio.Event()
        for source in self.sources:
            if hasattr(source, "on_malformed") and getattr(source, "on_malformed") is None:
                source.on_malformed = self.on_malformed
        self.reload_watch()
        if len(self.sources) == 1:
            readers = [("ais-reader", self.read_forever())]
        else:
            readers = [(f"ais-reader-{src.id}", self.read_forever() if src is self.source else self._read_secondary(src))
                       for src in self.sources]
        tasks = [asyncio.create_task(coro, name=name) for name, coro in (
            *readers, ("ais-writer", self.write_forever()),
            ("ais-watch", self.watch_forever()), ("ais-heartbeat", self.heartbeat_forever()))]
        stopper = asyncio.create_task(stop.wait(), name="ais-stop")
        failure = None
        try:
            done, _ = await asyncio.wait([*tasks, stopper], return_when=asyncio.FIRST_COMPLETED)
            for task in done:
                if task is not stopper and not task.cancelled() and task.exception() is not None:
                    failure = task.exception()
        finally:
            for task in (*tasks, stopper):
                task.cancel()
            await asyncio.gather(*tasks, stopper, return_exceptions=True)
            await self.flush()
            try:
                self.write_heartbeat()
            except OSError:
                pass
        if failure is not None:
            raise failure


def geofences_of(region) -> list[Geofence]:
    return [Geofence(tuple(tuple(p) for p in port.geofence)) for port in region.ports]


def build_listener(region_id: str, var: Path | None = None, environ=None, **overrides) -> Listener:
    """A listener for the sources selected in ``regions/<region_id>/fleet.json``."""
    from ..config import load_region
    from .sources import get_source
    from .sources.base import bbox_of
    from .store import retention_limits

    environ = os.environ if environ is None else environ
    region = load_region(region_id)
    sources = []
    for source_id in region.ais.sources:
        source_options = {"message_types": region.ais.message_types}
        if source_id == "aisstream":
            source_options["api_key"] = environ.get("AISSTREAM_API_KEY", "").strip() or None
        elif source_id == OpenWatersSource.id:
            if region.ais.open_waters is None:
                raise NotConfigured("missing Open Waters connection settings")
            source_options = {**source_options, **region.ais.open_waters, "environ": environ}
        sources.append(get_source(source_id, **source_options))
    store = AisStore.for_region(region.id, var)
    return Listener(region=region.id, sources=sources, store=store, bbox=bbox_of(region.ais),
                    geofences=geofences_of(region), retention=retention_limits(region),
                    watch=WatchFile(store.root / "watch.json", region.id),
                    heartbeat_path=store.root / "heartbeat.json", mmsi_filter=region.ais.mmsi_filter,
                    git_sha=(environ.get("SKIPPERCAST_GIT_SHA") or "").strip() or None,
                    resume_live=environ.get("SKIPPERCAST_AIS_RESUME") == "1", **overrides)


async def _serve(listener: Listener) -> None:
    stop = asyncio.Event()
    loop = asyncio.get_running_loop()
    for signum in (signal.SIGTERM, signal.SIGINT):
        try:
            loop.add_signal_handler(signum, stop.set)
        except (NotImplementedError, RuntimeError):   # not on this platform
            pass
    await listener.run(stop)


def main(argv: Sequence[str] | None = None) -> int:
    from ... import log as joblog

    parser = argparse.ArgumentParser(prog="python -m skippercast.fleet.ais listen",
                                     description="Run the always-on AIS listener for one fleet region.")
    parser.add_argument("--region", required=True, help="fleet region id, e.g. CA")
    args = parser.parse_args(argv)
    joblog.configure(job="fleet-ais-listener", region=args.region)
    try:
        listener = build_listener(args.region)
        if not listener.paused() and hasattr(listener.source, "subscription"):
            listener.source.subscription(listener.bbox)   # fail now, not after start, without a key
    except NotConfigured:
        log.error("Primary AIS source is not configured")
        return 2
    log.info("AIS listener starting", extra={"region": listener.region, "source_id": listener.source.id})
    try:
        asyncio.run(_serve(listener))
    except NotConfigured:
        log.error("Primary AIS source is not configured")
        return 2
    return 0
