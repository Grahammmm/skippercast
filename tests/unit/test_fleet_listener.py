"""skippercast.fleet.ais listener, watch list and WebSocket client (CF-41, design.md section 10).

Everything runs offline: the aisstream source is given a fake socket factory,
time and sleep are injected, and the WebSocket framing is checked against an
in-memory stream. MMSIs are synthetic (999xxxxxx); geofences are made up.
"""
import asyncio
from contextlib import closing
from dataclasses import replace
from datetime import datetime, timezone
import json
import os
from pathlib import Path
import sqlite3
import struct
import tempfile
import threading
import time
import unittest
from unittest import mock

from skippercast.fleet.ais import listener as listener_module
from skippercast.fleet.ais import watch as watch_module
from skippercast.fleet.ais import ws
from skippercast.fleet.ais.listener import Geofence, Listener, Settings, backoff_ceiling, build_listener
from skippercast.fleet.ais.sources.aisstream import AisstreamError, AisstreamSource
from skippercast.fleet.ais.sources.base import AisPosition, AisStatic, NotConfigured
from skippercast.fleet.ais.sources.datalastic import DatalasticSource
from skippercast.fleet.ais.sources.open_waters import OpenWatersPosition
from skippercast.fleet.ais.store import AisStore, RetentionLimits
from skippercast.fleet.ais.watch import WatchFile, WatchFileError, parse_watch, read_watch, write_watch
from tests._support import FIXTURES

AIS_FIXTURES = FIXTURES / 'fleet' / 'ais' / 'aisstream'
BBOX = ((34.0, -122.0), (36.0, -119.0))
# A made-up harbor box around (35.36, -120.9); ring is (lon, lat).
HARBOR = Geofence(((-120.95, 35.33), (-120.85, 35.33), (-120.85, 35.39), (-120.95, 35.39), (-120.95, 35.33)))
RETENTION = RetentionLimits(raw_days=30, discovery_days=7, static_days=90)
NOW = datetime(2026, 7, 4, 18, 23, tzinfo=timezone.utc).timestamp()


def unchanged_file_stat(info):
    # Reading a file may refresh st_atime (relatime) across a second boundary,
    # so "the file is unchanged" compares identity, size and modification only.
    return (info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns, info.st_ctime_ns)
WATCHED = 999000101
OTHER = 999000202


def ms(epoch_s):
    return int(epoch_s * 1000)


def position(mmsi=WATCHED, lat=35.36, lon=-120.9, ts=None):
    ts = ms(NOW) - 5_000 if ts is None else ts
    return AisPosition(mmsi=mmsi, ts=ts, lat=lat, lon=lon, sog=1.0, cog=10.0, heading=10, nav_status=0,
                       msg_type='PositionReport', source='aisstream', received_at=ts + 300)


def static(mmsi=OTHER, name='EXAMPLE TWO', ts=None):
    return AisStatic(mmsi=mmsi, ts=ms(NOW) if ts is None else ts, name=name, call_sign=None, imo=None,
                     ship_type=37, dim_bow=6, dim_stern=4, dim_port=2, dim_starboard=2, ais_class='B',
                     source='aisstream')


def envelope(mmsi=WATCHED, lat=35.36, lon=-120.9):
    doc = json.loads((AIS_FIXTURES / 'position-report.json').read_text(encoding='utf-8'))
    doc['MetaData']['MMSI'] = mmsi
    body = doc['Message']['PositionReport']
    body.update(UserID=mmsi, Latitude=lat, Longitude=lon)
    return json.dumps(doc)


class Stop(Exception):
    """Ends a loop under test from inside the injected sleep."""


class FakeClock:
    def __init__(self, start=NOW):
        self.now = start

    def __call__(self):
        return self.now


class FakeSocket:
    """Plays a script: strings and bytes are messages, exceptions are raised, 'hang' waits forever."""

    def __init__(self, script):
        self.script = list(script)
        self.sent = []
        self.closed = False

    async def send(self, text):
        self.sent.append(text)

    async def recv(self):
        if not self.script:
            raise ws.ConnectionClosed(1006, 'script over')
        item = self.script.pop(0)
        if item == 'hang':
            await asyncio.Event().wait()
        if isinstance(item, BaseException):
            raise item
        return item

    async def close(self):
        self.closed = True


class Connector:
    """A fake ``connect``: each call takes the next socket script, or raises the next exception."""

    def __init__(self, *plans):
        self.plans = list(plans)
        self.sockets = []
        self.calls = 0

    async def __call__(self, url):
        self.calls += 1
        plan = self.plans.pop(0) if self.plans else ConnectionRefusedError('no route')
        if isinstance(plan, BaseException):
            raise plan
        sock = FakeSocket(plan)
        self.sockets.append(sock)
        return sock


def make_listener(tmp, connector=None, *, watched=(WATCHED,), settings=None, clock=None, sleep=None,
                  jitter=None, mmsi_filter=False, source=None):
    root = Path(tmp) / 'CA' / 'ais'
    if watched is not None:
        write_watch(root / 'watch.json', 'CA', watched)
    watch = WatchFile(root / 'watch.json', 'CA')
    watch.poll()
    return Listener(region='CA', source=source or AisstreamSource(api_key='test-key', connect=connector or Connector()),
                    store=AisStore(root), bbox=BBOX, geofences=[HARBOR], retention=RETENTION, watch=watch,
                    heartbeat_path=root / 'heartbeat.json', mmsi_filter=mmsi_filter,
                    settings=settings or Settings(), clock=clock or FakeClock(),
                    sleep=sleep or asyncio.sleep, jitter=jitter or (lambda low, high: high), git_sha='abc1234')


def recording_sleep(limit, delays, on_sleep=None):
    async def sleep(seconds):
        delays.append(seconds)
        if on_sleep:
            on_sleep(seconds)
        if len(delays) >= limit:
            raise Stop()
        await asyncio.sleep(0)
    return sleep


def rows(store, table):
    out = []
    for day in store.days():
        with closing(sqlite3.connect(store.day_path(day))) as conn:
            out += conn.execute(f'SELECT mmsi, ts FROM {table} ORDER BY mmsi, ts').fetchall()
    return out


class ReconnectTest(unittest.TestCase):
    def test_backoff_ceiling_grows_and_caps(self):
        self.assertEqual([backoff_ceiling(a) for a in range(5)], [1, 2, 4, 8, 16])
        self.assertEqual(backoff_ceiling(9), 300)
        self.assertEqual(backoff_ceiling(500), 300)

    def test_failed_connections_reconnect_with_growing_delay(self):
        with tempfile.TemporaryDirectory() as tmp:
            delays = []
            connector = Connector()   # every call refuses
            listener = make_listener(tmp, connector, sleep=recording_sleep(6, delays))
            with self.assertRaises(Stop):
                asyncio.run(listener.read_forever())
            self.assertEqual(delays, [1, 2, 4, 8, 16, 32])
            self.assertEqual(connector.calls, 6)
            self.assertEqual(listener.counters.reconnects, 6)
            self.assertIn('ConnectionRefusedError', listener.last_error)

    def test_source_failure_uses_bounded_diagnostics_in_logs_and_saved_heartbeat(self):
        marker = 'synthetic provider detail'
        for plan, expected in (
            ([json.dumps({'error': {'detail': marker}})], 'AisstreamError'),
            ([ws.ConnectionClosed(1006, marker)], 'ConnectionClosed'),
            (ConnectionRefusedError(marker), 'ConnectionRefusedError'),
            (ws.HandshakeError(marker), 'HandshakeError'),
            (ws.ProtocolError(marker), 'ProtocolError'),
            (OSError(marker), 'OSError'),
            (RuntimeError(marker), 'stream error'),
        ):
            with self.subTest(reason=expected), tempfile.TemporaryDirectory() as tmp:
                delays = []
                listener = make_listener(tmp, Connector(plan), sleep=recording_sleep(1, delays))
                with self.assertLogs(listener_module.log, level='WARNING') as logs, self.assertRaises(Stop):
                    asyncio.run(listener.read_forever())
                listener.write_heartbeat()
                beat = json.loads(listener.heartbeat_path.read_text(encoding='utf-8'))
                self.assertEqual(beat['last_error'], expected)
                self.assertEqual((beat['reconnects'], delays), (1, [1]))
                self.assertIn(expected, logs.output[0])
                self.assertNotIn(marker, str(logs.output))
                self.assertNotIn(marker, str(beat))

    def test_configuration_diagnostic_keeps_exit_status_without_exception_detail(self):
        with mock.patch('skippercast.log.configure'), mock.patch.object(
            listener_module, 'build_listener', side_effect=NotConfigured('synthetic setup detail')
        ), self.assertLogs(listener_module.log, level='ERROR') as logs:
            self.assertEqual(listener_module.main(['--region', 'CA']), 2)
        self.assertIn('not configured', logs.output[0])
        self.assertNotIn('synthetic setup detail', str(logs.output))

    def test_full_jitter_draws_below_the_ceiling(self):
        with tempfile.TemporaryDirectory() as tmp:
            delays, bounds = [], []
            listener = make_listener(tmp, Connector(), sleep=recording_sleep(4, delays),
                                     jitter=lambda low, high: bounds.append((low, high)) or high / 2)
            with self.assertRaises(Stop):
                asyncio.run(listener.read_forever())
            self.assertEqual(bounds, [(0.0, 1), (0.0, 2), (0.0, 4), (0.0, 8)])
            self.assertEqual(delays, [0.5, 1, 2, 4])

    def test_short_lived_connections_keep_backing_off(self):
        with tempfile.TemporaryDirectory() as tmp:
            delays = []
            connector = Connector(ConnectionRefusedError('down'), ConnectionRefusedError('down'),
                                  [envelope()], [envelope()])
            listener = make_listener(tmp, connector, sleep=recording_sleep(4, delays))
            with self.assertRaises(Stop):
                asyncio.run(listener.read_forever())
            # refused, refused, then two sessions that each delivered one record and dropped at once
            self.assertEqual(delays, [1, 2, 4, 8])
            first = json.loads(connector.sockets[0].sent[0])
            self.assertEqual(first['APIKey'], 'test-key')
            self.assertEqual(first['BoundingBoxes'], [[[34.0, -122.0], [36.0, -119.0]]])
            self.assertNotIn('FiltersShipMMSI', first)
            self.assertTrue(all(s.closed for s in connector.sockets))

    def test_a_stable_connection_resets_the_backoff(self):
        with tempfile.TemporaryDirectory() as tmp:
            delays = []
            connector = Connector(ConnectionRefusedError('down'), ConnectionRefusedError('down'),
                                  [envelope(), envelope(lat=35.361)], [envelope()])
            listener = make_listener(tmp, connector, sleep=recording_sleep(4, delays),
                                     settings=Settings(stable_records=2))
            with self.assertRaises(Stop):
                asyncio.run(listener.read_forever())
            self.assertEqual(delays, [1, 2, 1, 2])   # two records proved the third connection stable

    def test_a_long_lived_connection_resets_the_backoff(self):
        with tempfile.TemporaryDirectory() as tmp:
            delays = []
            clock = FakeClock()
            original = FakeSocket.recv

            async def slow_recv(sock):
                clock.now += 61   # each record arrives a minute after the last
                return await original(sock)
            connector = Connector(ConnectionRefusedError('down'), [envelope(), envelope(lat=35.361)])
            listener = make_listener(tmp, connector, clock=clock, sleep=recording_sleep(3, delays))
            with mock.patch.object(FakeSocket, 'recv', slow_recv), self.assertRaises(Stop):
                asyncio.run(listener.read_forever())
            self.assertEqual(delays, [1, 1, 2])

    def test_idle_connection_is_dropped_and_reopened(self):
        with tempfile.TemporaryDirectory() as tmp:
            delays = []
            listener = make_listener(tmp, Connector(['hang']), sleep=recording_sleep(1, delays),
                                     settings=Settings(idle_seconds=0.05))
            with self.assertRaises(Stop):
                asyncio.run(listener.read_forever())
            self.assertEqual(listener.counters.idle_reconnects, 1)
            self.assertEqual(listener.counters.reconnects, 1)
            self.assertEqual(delays, [1])

    def test_error_frame_reconnects_and_missing_key_is_fatal(self):
        error = (AIS_FIXTURES / 'error.json').read_text(encoding='utf-8')
        with tempfile.TemporaryDirectory() as tmp:
            delays = []
            listener = make_listener(tmp, Connector([error]), sleep=recording_sleep(1, delays))
            with self.assertRaises(Stop):
                asyncio.run(listener.read_forever())
            self.assertIn('AisstreamError', listener.last_error)
            keyless = make_listener(tmp, source=AisstreamSource(api_key=None, connect=Connector()))
            with self.assertRaises(NotConfigured):
                asyncio.run(keyless.read_forever())
            stub = make_listener(tmp, source=DatalasticSource())
            with self.assertRaises(NotConfigured):
                asyncio.run(stub.read_forever())


class PauseTest(unittest.TestCase):
    def test_hanging_stream_is_closed_at_deadline_without_retry(self):
        with tempfile.TemporaryDirectory() as tmp:
            connector = Connector(['hang'])
            # asyncio waits in real time here, so the cutoff is set on the monotonic clock (no wall clock read).
            listener = make_listener(tmp, connector, clock=time.monotonic, settings=Settings(idle_seconds=10))
            async def scenario():
                task = asyncio.create_task(listener.read_forever())
                await asyncio.sleep(0.6)
                self.assertTrue(listener.paused())
                self.assertTrue(connector.sockets[0].closed)
                self.assertEqual(connector.calls, 1)
                self.assertEqual(listener.counters.reconnects, 0)
                task.cancel()
                await asyncio.gather(task, return_exceptions=True)
            with mock.patch.object(listener_module, 'AISSTREAM_PAUSE_AT', time.monotonic() + 0.25):
                asyncio.run(scenario())

    def test_cutoff_pauses_without_connect_and_resume_switch_reopens(self):
        with tempfile.TemporaryDirectory() as tmp:
            clock = FakeClock(listener_module.AISSTREAM_PAUSE_AT)
            connector, delays = Connector(), []
            listener = make_listener(tmp, connector, clock=clock, sleep=recording_sleep(1, delays))
            with self.assertRaises(Stop):
                asyncio.run(listener.read_forever())
            self.assertEqual(connector.calls, 0)
            self.assertTrue(listener.heartbeat()['paused'])
            listener.resume_live = True
            with self.assertRaises(Stop):
                asyncio.run(listener.read_forever())
            self.assertEqual(connector.calls, 1)
            self.assertFalse(listener.heartbeat()['paused'])

    def test_stop_latches_after_two_hours_and_survives_restart(self):
        with tempfile.TemporaryDirectory() as tmp:
            clock = FakeClock()
            connector, delays = Connector(), []
            listener = make_listener(tmp, connector, clock=clock,
                                     sleep=recording_sleep(3, delays, lambda _: setattr(clock, 'now', clock.now + 3600)))
            with self.assertRaises(Stop):
                asyncio.run(listener.read_forever())
            self.assertEqual(connector.calls, 3)
            self.assertTrue(listener.pause_marker.exists())
            restarted = make_listener(tmp, connector, clock=clock, sleep=recording_sleep(1, []))
            with self.assertRaises(Stop):
                asyncio.run(restarted.read_forever())
            self.assertEqual(connector.calls, 3)
            self.assertTrue(restarted.heartbeat()['paused'])
            restarted.resume_live = True
            self.assertFalse(restarted.paused())

    def test_stream_closes_at_cutoff_without_accepting_late_position(self):
        with tempfile.TemporaryDirectory() as tmp:
            clock = FakeClock(listener_module.AISSTREAM_PAUSE_AT - 1)
            connector = Connector([envelope()])
            listener = make_listener(tmp, connector, clock=clock, sleep=recording_sleep(1, []))
            original = FakeSocket.recv
            async def after_cutoff(sock):
                clock.now = listener_module.AISSTREAM_PAUSE_AT
                return await original(sock)
            with mock.patch.object(FakeSocket, 'recv', after_cutoff), self.assertRaises(Stop):
                asyncio.run(listener.read_forever())
            self.assertEqual(connector.calls, 1)
            self.assertTrue(connector.sockets[0].closed)
            self.assertEqual(len(listener.queue), 0)
            self.assertEqual(listener.counters.reconnects, 0)


class QueueTest(unittest.TestCase):
    def test_full_queue_keeps_watched_positions_over_discovery_and_statics(self):
        with tempfile.TemporaryDirectory() as tmp:
            listener = make_listener(tmp, settings=Settings(queue_max=10, batch_rows=100))
            for i in range(8):                                   # 80% full with watched positions
                self.assertEqual(listener.accept(position(ts=ms(NOW) - 60_000 + i * 1000)), 'positions')
            self.assertIsNone(listener.accept(position(mmsi=OTHER)))              # discovery shed at 80%
            self.assertEqual(listener.accept(static(mmsi=OTHER)), 'statics')       # statics still fit below 90%
            self.assertIsNone(listener.accept(static(mmsi=999000303)))           # statics shed at 90%
            self.assertEqual(listener.accept(position(ts=ms(NOW) - 1000)), 'positions')   # watched fills to 100%
            self.assertIsNone(listener.accept(position(ts=ms(NOW) - 500)))       # only now are watched dropped
            self.assertEqual(len(listener.queue), 10)
            self.assertEqual(listener.counters.drops, {'positions': 1, 'discovery': 1, 'statics': 1, 'write_error': 0})
            kinds = [table for table, _ in listener.queue]
            self.assertEqual(kinds.count('positions'), 9)
            self.assertNotIn('discovery', kinds)
            listener.write_heartbeat()
            beat = json.loads(listener.heartbeat_path.read_text())
            self.assertEqual(beat['drops']['discovery'], 1)
            self.assertEqual(beat['queue_depth'], 10)

    def test_writer_batches_by_rows(self):
        with tempfile.TemporaryDirectory() as tmp:
            listener = make_listener(tmp, settings=Settings(batch_rows=3))
            for i in range(7):
                listener.accept(position(ts=ms(NOW) - 60_000 + i * 1000))
            self.assertTrue(listener._batch_ready.is_set())
            batch = listener.take_batch()
            self.assertEqual(len(batch['positions']), 3)
            self.assertEqual(asyncio.run(listener.flush()), 4)
            self.assertEqual(len(rows(listener.store, 'positions')), 4)   # the batch taken by hand was not written
            self.assertFalse(listener.queue)


class RoutingTest(unittest.TestCase):
    def test_unwatched_positions_outside_geofences_are_never_written(self):
        with tempfile.TemporaryDirectory() as tmp:
            listener = make_listener(tmp)
            records = [
                position(),                                       # watched, in harbor
                position(lat=34.5, lon=-121.5, ts=ms(NOW) - 4000),  # watched, at sea: kept
                position(mmsi=OTHER),                             # unwatched, in harbor: discovery
                position(mmsi=999000303, lat=34.5, lon=-121.5),   # unwatched, at sea: never written
                position(mmsi=999000404, lat=40.0, lon=-125.0),   # unwatched, outside the bbox
                static(),                                         # statics for every vessel
            ]
            tables = [listener.accept(r) for r in records]
            self.assertEqual(tables, ['positions', 'positions', 'discovery', None, None, 'statics'])
            asyncio.run(listener.flush())
            store = listener.store
            self.assertEqual({m for m, _ in rows(store, 'positions')}, {WATCHED})
            self.assertEqual(len(rows(store, 'positions')), 2)
            self.assertEqual({m for m, _ in rows(store, 'discovery')}, {OTHER})
            self.assertEqual({m for m, _ in rows(store, 'statics')}, {OTHER})
            everywhere = {m for t in ('positions', 'discovery', 'statics') for m, _ in rows(store, t)}
            self.assertNotIn(999000303, everywhere)
            self.assertNotIn(999000404, everywhere)
            self.assertEqual(listener.counters.ignored, 2)
            self.assertEqual(listener.counters.written, {'positions': 2, 'discovery': 1, 'statics': 1})

    def test_a_geofence_point_outside_the_bbox_is_not_discovery(self):
        with tempfile.TemporaryDirectory() as tmp:
            listener = make_listener(tmp)
            listener.router.bbox = ((35.37, -122.0), (36.0, -119.0))   # bbox now excludes the harbor's south half
            self.assertIsNone(listener.accept(position(mmsi=OTHER, lat=35.35)))

    def test_statics_are_deduplicated_in_memory(self):
        with tempfile.TemporaryDirectory() as tmp:
            listener = make_listener(tmp)
            self.assertEqual(listener.accept(static()), 'statics')
            self.assertIsNone(listener.accept(static(ts=ms(NOW) + 1000)))                 # same content
            self.assertEqual(listener.accept(static(name='RENAMED', ts=ms(NOW) + 2000)), 'statics')
            next_day = ms(datetime(2026, 7, 5, 0, 0, 1, tzinfo=timezone.utc).timestamp())
            listener.clock.now = next_day / 1000
            self.assertEqual(listener.accept(static(name='RENAMED', ts=next_day)), 'statics')   # new day file

    def test_records_for_expired_days_or_far_future_are_not_queued(self):
        with tempfile.TemporaryDirectory() as tmp:
            listener = make_listener(tmp)
            eight_days = ms(NOW) - 8 * 86_400_000
            self.assertIsNone(listener.accept(position(mmsi=OTHER, ts=eight_days)))       # discovery keeps 7
            self.assertEqual(listener.accept(position(ts=eight_days)), 'positions')        # positions keep 30
            self.assertIsNone(listener.accept(position(ts=ms(NOW) - 31 * 86_400_000)))
            self.assertIsNone(listener.accept(position(ts=ms(NOW) + 600_000)))
            self.assertEqual(listener.counters.stale, 3)


class FlushTest(unittest.TestCase):
    def test_one_flush_writes_only_what_was_queued_when_it_started(self):
        with tempfile.TemporaryDirectory() as tmp:
            listener = make_listener(tmp, settings=Settings(batch_rows=2))
            for i in range(5):
                listener.accept(position(ts=ms(NOW) - 60_000 + i * 1000))
            real_write = listener.store.write
            arrivals = iter(range(100))

            def write_and_receive_more(*args):
                for _ in range(3):   # the feed outpaces the writer
                    listener.accept(position(ts=ms(NOW) - 30_000 + next(arrivals)))
                return real_write(*args)
            listener.store.write = write_and_receive_more
            self.assertEqual(asyncio.run(listener.flush()), 5)
            self.assertEqual(len(listener.queue), 9)

    def test_records_expired_while_queued_are_not_written(self):
        with tempfile.TemporaryDirectory() as tmp:
            clock = FakeClock()
            listener = make_listener(tmp, clock=clock)
            self.assertEqual(listener.accept(position(mmsi=OTHER)), 'discovery')
            self.assertEqual(listener.accept(position()), 'positions')
            clock.now += 8 * 86_400            # discovery keeps 7 days, positions 30
            self.assertEqual(asyncio.run(listener.flush()), 1)
            self.assertEqual(rows(listener.store, 'discovery'), [])
            self.assertEqual(listener.counters.stale, 1)


class DayFileTest(unittest.TestCase):
    def test_no_day_file_is_held_open_and_retention_runs_between_batches(self):
        with tempfile.TemporaryDirectory() as tmp:
            listener = make_listener(tmp)
            store = listener.store
            old_day = datetime(2026, 3, 1, tzinfo=timezone.utc).date()   # past all three limits
            store.connect(old_day).close()
            listener.accept(position())
            asyncio.run(listener.flush())
            fd_dir = Path('/proc/self/fd')
            if fd_dir.is_dir():
                open_files = set()
                for entry in fd_dir.iterdir():
                    try:
                        open_files.add(os.readlink(entry))
                    except OSError:
                        pass
                # Only this test's own directory: another test in the same process may
                # leave a day file open under its own (already removed) temp directory.
                mine = os.path.realpath(tmp) + os.sep
                self.assertFalse([p for p in open_files if p.startswith(mine) and '/ais/raw/' in p], open_files)
            asyncio.run(listener.retain())
            self.assertFalse(store.day_path(old_day).exists())
            self.assertTrue(store.day_path(datetime(2026, 7, 4).date()).exists())
            self.assertIsNotNone(listener.last_retention_at)

    def test_retention_leaves_the_next_day_once_the_cutoff_passes_mid_pass(self):
        cutoff = datetime(2026, 12, 31, tzinfo=timezone.utc).timestamp()
        first, second = datetime(2026, 3, 1).date(), datetime(2026, 3, 2).date()   # past all three limits
        for crosses in (False, True):
            with self.subTest(crosses=crosses), tempfile.TemporaryDirectory() as tmp:
                gone = []   # filled once the store exists: the first day's path

                def clock():   # the cutoff passes while the first expired day is being deleted
                    return cutoff + 2 if crosses and gone and not gone[0].exists() else cutoff - 2
                listener = make_listener(tmp, clock=clock)
                for day in (first, second):
                    listener.store.connect(day).close()
                gone.append(listener.store.day_path(first))
                self.assertFalse(listener.paused())
                asyncio.run(listener.retain())
                self.assertFalse(listener.store.day_path(first).exists(), 'a day already started finishes')
                self.assertEqual(listener.store.day_path(second).exists(), crosses,
                                 'after the cutoff the next expired day stays')

    def test_write_failures_are_counted_not_raised(self):
        with tempfile.TemporaryDirectory() as tmp:
            listener = make_listener(tmp)

            def broken(*args):
                raise sqlite3.OperationalError('disk I/O error')
            listener.store.write = broken
            listener.accept(position())
            asyncio.run(listener.flush())
            self.assertEqual(listener.counters.drops['write_error'], 1)
            self.assertIn('disk I/O error', listener.last_error)


class HeartbeatTest(unittest.TestCase):
    def test_heartbeat_updates_every_interval(self):
        with tempfile.TemporaryDirectory() as tmp:
            clock = FakeClock()
            beats, delays = [], []
            listener = None

            def tick(seconds):
                beats.append(json.loads(listener.heartbeat_path.read_text()))
                for i in range(30):   # 30 records per interval, 6 of them watched
                    listener.accept(position(mmsi=WATCHED if i < 6 else OTHER, ts=ms(clock.now) - 1000 - i)
                                    if i < 12 else static(mmsi=999000500 + i, ts=ms(clock.now)))
                clock.now += seconds

            listener = make_listener(tmp, clock=clock, sleep=recording_sleep(3, delays, tick))
            with self.assertRaises(Stop):
                asyncio.run(listener.heartbeat_forever())
            self.assertEqual(delays, [60.0, 60.0, 60.0])
            self.assertEqual(len(beats), 3)
            self.assertEqual([b['written_at'] for b in beats],
                             ['2026-07-04T18:23:00Z', '2026-07-04T18:24:00Z', '2026-07-04T18:25:00Z'])
            last = beats[-1]
            self.assertEqual(last['messages_per_min'], 30.0)
            self.assertEqual(last['watched_messages_per_min'], 6.0)
            self.assertEqual(last['vessels'], 20)
            self.assertEqual(last['started_at'], '2026-07-04T18:23:00Z')
            self.assertEqual(last['git_sha'], 'abc1234')
            self.assertEqual(last['watch_size'], 1)
            self.assertEqual(last['region'], 'CA')
            self.assertEqual(last['schema_version'], 1)
            self.assertNotIn('test-key', json.dumps(beats))
            self.assertEqual([p.name for p in listener.heartbeat_path.parent.iterdir() if p.name.endswith('.tmp')], [])


class WatchTest(unittest.TestCase):
    @staticmethod
    def stat_failure(path, error):
        real_stat = Path.stat

        def stat(candidate, *args, **kwargs):
            if candidate == path:
                raise error
            return real_stat(candidate, *args, **kwargs)

        return mock.patch.object(Path, 'stat', stat)

    def test_stat_error_keeps_last_watch_and_counts_failure(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / 'watch.json'
            write_watch(path, 'CA', [WATCHED])
            watch = WatchFile(path, 'CA')
            self.assertTrue(watch.poll())
            current = watch.current
            for count, error in enumerate((PermissionError(13, 'private detail', str(path)),
                                           OSError(5, 'private detail', str(path))), 1):
                with self.subTest(error=type(error).__name__), self.stat_failure(path, error):
                    self.assertFalse(watch.poll())
                    self.assertIs(watch.current, current)
                    self.assertTrue(watch._loaded)
                    self.assertEqual(watch.errors, count)
                    self.assertEqual(watch.last_error,
                                     f'watch.json metadata cannot be read: {type(error).__name__}')

    def test_initial_stat_error_recovers_without_replacement(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / 'watch.json'
            write_watch(path, 'CA', [WATCHED])
            stamp = path.stat()
            watch = WatchFile(path, 'CA')
            current = watch.current
            with self.stat_failure(path, PermissionError('private detail')):
                self.assertFalse(watch.poll())
                self.assertIs(watch.current, current)
                self.assertFalse(watch._loaded)
                self.assertEqual(watch.errors, 1)
            self.assertTrue(watch.poll())
            self.assertEqual(watch.current.watched, {WATCHED})
            self.assertTrue(watch._loaded)
            self.assertIsNone(watch.last_error)
            self.assertEqual(unchanged_file_stat(path.stat()), unchanged_file_stat(stamp))

    def test_stat_error_retries_unchanged_good_file(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / 'watch.json'
            write_watch(path, 'CA', [WATCHED])
            stamp = path.stat()
            watch = WatchFile(path, 'CA')
            self.assertTrue(watch.poll())
            current = watch.current
            with self.stat_failure(path, PermissionError('private detail')):
                for count in (1, 2):
                    self.assertFalse(watch.poll())
                    self.assertEqual(watch.errors, count)
                    self.assertIs(watch.current, current)
            with mock.patch.object(watch_module, 'read_watch', wraps=read_watch) as read:
                self.assertFalse(watch.poll())
                read.assert_called_once_with(path, 'CA')
                self.assertFalse(watch.poll())
                self.assertEqual(read.call_count, 1)
            self.assertIsNone(watch.last_error)
            self.assertEqual(watch.errors, 2)
            self.assertEqual(unchanged_file_stat(path.stat()), unchanged_file_stat(stamp))

    def test_reload_watch_stat_error_keeps_routing_and_heartbeat(self):
        with tempfile.TemporaryDirectory() as tmp:
            listener = make_listener(tmp, source=FakeSource('aisstream'), mmsi_filter=True)
            current = listener.watch.current
            with self.stat_failure(listener.watch.path, PermissionError('private detail')):
                with self.assertLogs(listener_module.log, level='WARNING') as logs:
                    self.assertFalse(listener.reload_watch())
                self.assertTrue(all(record.exc_info is None for record in logs.records))
                self.assertNotIn('private detail', '\n'.join(logs.output))
                self.assertIs(listener.watch.current, current)
                self.assertTrue(all(not state.resubscribe.is_set() for state in listener.states.values()))
                self.assertEqual(listener.accept(position(lat=34.5, lon=-121.5)), 'positions')
                self.assertIsNone(listener.accept(position(mmsi=OTHER, lat=34.5, lon=-121.5)))
                listener.clock.now += 60
                listener.write_heartbeat()
                beat = json.loads(listener.heartbeat_path.read_text())
                self.assertEqual(beat['watch_errors'], 1)
                self.assertEqual(beat['watch_size'], 1)
            self.assertFalse(listener.reload_watch())
            self.assertIsNone(listener.watch.last_error)
            self.assertTrue(all(not state.resubscribe.is_set() for state in listener.states.values()))
            write_watch(listener.watch.path, 'CA', [OTHER])
            self.assertTrue(listener.reload_watch())
            self.assertTrue(all(state.resubscribe.is_set() for state in listener.states.values()))
            self.assertEqual(listener.accept(position(mmsi=OTHER, lat=34.5, lon=-121.5)), 'positions')
            self.assertIsNone(listener.accept(position(lat=34.5, lon=-121.5)))

    def test_format_round_trip_and_rejections(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / 'watch.json'
            self.assertEqual(len(read_watch(path, 'CA')), 0)    # missing file: empty list
            written = write_watch(path, 'CA', [999000202, 999000101, 999000101],
                                  generated_at=datetime(2026, 8, 1, 12, 3, 11, tzinfo=timezone.utc))
            doc = json.loads(path.read_text())
            self.assertEqual(doc, {'schema_version': 1, 'region': 'CA', 'generated_at': '2026-08-01T12:03:11Z',
                                   'watched': [999000101, 999000202]})
            self.assertEqual(read_watch(path, 'CA'), written)
            good = {'schema_version': 1, 'region': 'CA', 'generated_at': None, 'watched': [1]}
            for bad in ({**good, 'region': 'OR'}, {**good, 'schema_version': 2}, {**good, 'watched': [0]},
                        {**good, 'watched': [True]}, {**good, 'watched': [5, 5]}, {**good, 'extra': 1}, []):
                with self.assertRaises(WatchFileError):
                    parse_watch(bad, 'CA')

    def test_bad_file_keeps_the_previous_list(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / 'watch.json'
            write_watch(path, 'CA', [WATCHED])
            watch = WatchFile(path, 'CA')
            self.assertTrue(watch.poll())
            self.assertFalse(watch.poll())     # unchanged file is not re-read as a change
            path.write_text('{not json')
            self.assertFalse(watch.poll())
            self.assertEqual(watch.current.watched, {WATCHED})
            self.assertEqual(watch.errors, 1)
            write_watch(path, 'CA', [WATCHED, OTHER])
            self.assertTrue(watch.poll())
            self.assertIsNone(watch.last_error)
            path.unlink()                      # a vanished file is not an empty list
            self.assertFalse(watch.poll())
            self.assertEqual(watch.current.watched, {WATCHED, OTHER})
            self.assertEqual(watch.errors, 2)
            self.assertIn('missing', watch.last_error)
            self.assertFalse(watch.poll())     # counted once per disappearance
            self.assertEqual(watch.errors, 2)
            write_watch(path, 'CA', [OTHER])
            self.assertTrue(watch.poll())
            self.assertEqual(watch.current.watched, {OTHER})

    def test_reload_changes_routing_and_resubscribes_in_filter_mode(self):
        with tempfile.TemporaryDirectory() as tmp:
            delays = []
            connector = Connector([envelope(), 'hang'], [envelope(mmsi=OTHER)])
            listener = make_listener(tmp, connector, mmsi_filter=True, sleep=recording_sleep(1, delays),
                                     settings=Settings(idle_seconds=5))

            async def scenario():
                reader = asyncio.ensure_future(listener.read_forever())
                for _ in range(20):
                    await asyncio.sleep(0)
                write_watch(listener.watch.path, 'CA', [WATCHED, OTHER])
                self.assertTrue(listener.reload_watch())
                for _ in range(20):
                    await asyncio.sleep(0)
                with self.assertRaises(Stop):
                    await reader

            asyncio.run(scenario())
            first, second = (json.loads(s.sent[0]) for s in connector.sockets)
            self.assertEqual(first['FiltersShipMMSI'], ['999000101'])
            self.assertEqual(second['FiltersShipMMSI'], ['999000101', '999000202'])
            self.assertEqual(listener.counters.reconnects, 1)   # the resubscribe itself is not a failure
            self.assertEqual([t for t, _ in listener.queue], ['positions', 'positions'])


class RunTest(unittest.TestCase):
    def test_run_reads_writes_and_stops_cleanly(self):
        with tempfile.TemporaryDirectory() as tmp:
            static_frame = (AIS_FIXTURES / 'ship-static-data.json').read_bytes()
            frames = [envelope(), envelope(mmsi=OTHER), envelope(mmsi=999000303, lat=34.5, lon=-121.5),
                      static_frame, 'not json', 'hang']
            # the static fixture was received at 18:25:00, so the clock reads just after it
            listener = make_listener(tmp, Connector(frames), settings=Settings(batch_seconds=0.01),
                                     clock=FakeClock(NOW + 180))

            async def scenario():
                stop = asyncio.Event()
                runner = asyncio.ensure_future(listener.run(stop))
                for _ in range(200):
                    await asyncio.sleep(0.005)
                    if listener.counters.written['positions']:
                        break
                stop.set()
                await runner

            asyncio.run(scenario())
            self.assertEqual({m for m, _ in rows(listener.store, 'positions')}, {WATCHED})
            self.assertEqual({m for m, _ in rows(listener.store, 'discovery')}, {OTHER})
            self.assertEqual(len(rows(listener.store, 'statics')), 1)
            self.assertEqual(listener.counters.malformed, 1)
            beat = json.loads(listener.heartbeat_path.read_text())
            self.assertEqual(beat['queue_depth'], 0)
            self.assertEqual(beat['written']['positions'], 1)

    def test_a_stop_during_a_write_still_counts_the_batch(self):
        with tempfile.TemporaryDirectory() as tmp:
            listener = make_listener(tmp, Connector([envelope(), 'hang']), settings=Settings(batch_seconds=0.01),
                                     clock=FakeClock(NOW + 180))
            real_write = listener.store.write
            started, release = threading.Event(), threading.Event()

            def held_write(*args):
                started.set()
                release.wait(5)
                return real_write(*args)
            listener.store.write = held_write

            async def scenario():
                stop = asyncio.Event()
                runner = asyncio.ensure_future(listener.run(stop))
                self.assertTrue(await asyncio.to_thread(started.wait, 5))
                writer = next(t for t in asyncio.all_tasks() if t.get_name() == 'ais-writer')
                stop.set()
                while not writer.cancelling():   # the stop lands while the batch is still in the store
                    await asyncio.sleep(0.001)
                release.set()
                await runner

            asyncio.run(scenario())
            self.assertEqual({m for m, _ in rows(listener.store, 'positions')}, {WATCHED})
            beat = json.loads(listener.heartbeat_path.read_text())
            self.assertEqual(beat['queue_depth'], 0)
            self.assertEqual(beat['written']['positions'], 1)

    def test_build_listener_reads_the_region_config(self):
        with tempfile.TemporaryDirectory() as tmp:
            built = build_listener('CA', var=Path(tmp), environ={'AISSTREAM_API_KEY': 'secret-key-value',
                                                                  'SKIPPERCAST_GIT_SHA': 'deadbeef'})
            self.assertEqual(built.heartbeat_path, Path(tmp) / 'CA' / 'ais' / 'heartbeat.json')
            self.assertEqual(built.watch.path, Path(tmp) / 'CA' / 'ais' / 'watch.json')
            self.assertEqual(built.git_sha, 'deadbeef')
            self.assertGreater(len(built.router.geofences), 1)
            self.assertNotIn('secret-key-value', repr(built.source))
            self.assertEqual(json.loads(json.dumps(built.source.subscription(built.bbox)))['APIKey'], 'secret-key-value')
            keyless = build_listener('CA', var=Path(tmp), environ={})
            with self.assertRaises(NotConfigured):
                keyless.source.subscription(keyless.bbox)


class WebSocketTest(unittest.TestCase):
    @staticmethod
    def server_frame(opcode, payload=b'', fin=True, masked=False):
        head = bytes([(0x80 if fin else 0) | opcode])
        if len(payload) < 126:
            head += bytes([(0x80 if masked else 0) | len(payload)])
        else:
            head += bytes([(0x80 if masked else 0) | 126]) + struct.pack('!H', len(payload))
        return head + (b'\0\0\0\0' if masked else b'') + payload

    class Writer:
        def __init__(self):
            self.data = bytearray()
            self.closed = False

        def write(self, chunk):
            self.data += chunk

        async def drain(self):
            pass

        def close(self):
            self.closed = True

    def open_socket(self, *frames):
        async def build():
            reader = asyncio.StreamReader()
            for frame in frames:
                reader.feed_data(frame)
            reader.feed_eof()
            writer = self.Writer()
            return ws.WebSocket(reader, writer), writer
        return build

    def test_accept_key_matches_rfc_example(self):
        self.assertEqual(ws.accept_key('dGhlIHNhbXBsZSBub25jZQ=='), 's3pPLMBiTxaQ9kYGzzhZRbK+xOo=')

    def test_client_frames_are_masked(self):
        frame = ws.encode_frame(ws.OP_TEXT, b'Hi', mask=b'\x01\x02\x03\x04')
        self.assertEqual(frame, bytes([0x81, 0x82, 1, 2, 3, 4, ord('H') ^ 1, ord('i') ^ 2]))
        long = ws.encode_frame(ws.OP_TEXT, b'x' * 300, mask=b'\0\0\0\0')
        self.assertEqual(long[1], 0x80 | 126)
        self.assertEqual(struct.unpack('!H', long[2:4])[0], 300)

    def test_messages_ping_fragments_and_close(self):
        async def scenario():
            sock, writer = await self.open_socket(
                self.server_frame(ws.OP_PING, b'p'),
                self.server_frame(ws.OP_BINARY, b'{"a":', fin=False),
                self.server_frame(ws.OP_CONT, b'1}'),
                self.server_frame(ws.OP_TEXT, 'é'.encode()),
                self.server_frame(ws.OP_CLOSE, struct.pack('!H', 1001) + b'bye'))()
            self.assertEqual(await sock.recv(), b'{"a":1}')
            self.assertEqual(writer.data[0], 0x80 | ws.OP_PONG)
            self.assertEqual(await sock.recv(), 'é')
            with self.assertRaises(ws.ConnectionClosed) as caught:
                await sock.recv()
            self.assertEqual(caught.exception.code, 1001)
            self.assertTrue(writer.closed)
        asyncio.run(scenario())

    def test_protocol_errors_and_eof(self):
        async def first_error(*frames):
            sock, _ = await self.open_socket(*frames)()
            try:
                await sock.recv()
            except ConnectionError as error:
                return error
        self.assertIsInstance(asyncio.run(first_error(self.server_frame(ws.OP_TEXT, b'x', masked=True))),
                              ws.ProtocolError)
        self.assertIsInstance(asyncio.run(first_error(bytes([0xC1, 0x01]) + b'x')), ws.ProtocolError)   # RSV1
        self.assertIsInstance(asyncio.run(first_error(self.server_frame(ws.OP_CONT, b'x'))), ws.ProtocolError)
        self.assertIsInstance(asyncio.run(first_error(self.server_frame(ws.OP_TEXT, b'\xff'))), ws.ProtocolError)
        self.assertIsInstance(asyncio.run(first_error(b'\x81')), ws.ConnectionClosed)

    def test_handshake_checks_the_accept_key(self):
        key = 'dGhlIHNhbXBsZSBub25jZQ=='

        def check(response):
            async def run():
                reader = asyncio.StreamReader()
                reader.feed_data(response.encode())
                reader.feed_eof()
                await ws.handshake_response(reader, key)
            asyncio.run(run())

        good = ('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n'
                'Sec-WebSocket-Accept: s3pPLMBiTxaQ9kYGzzhZRbK+xOo=\r\n\r\n')
        check(good)
        for bad in (good.replace('101 Switching Protocols', '401 Unauthorized'),
                    good.replace('s3pPLMBiTxaQ9kYGzzhZRbK+xOo=', 'wrong='),
                    good.replace('\r\n\r\n', '\r\nSec-WebSocket-Extensions: permessage-deflate\r\n\r\n'),
                    'HTTP/1.1 101'):
            with self.assertRaises(ws.HandshakeError):
                check(bad)

    def test_resolution_strips_scope_and_refuses_private_addresses(self):
        def resolve(*addresses):
            async def getaddrinfo(self, host, port, **kwargs):
                return [(10, 1, 6, '', (a, port, 0, 0)) for a in addresses]
            with mock.patch.object(asyncio.BaseEventLoop, 'getaddrinfo', getaddrinfo):
                return asyncio.run(ws._resolve_public('stream.example', 443))
        self.assertEqual(len(resolve('2606:4700::1%eth0', '2606:4700::2')), 2)
        with self.assertRaises(ws.HandshakeError):
            resolve('2606:4700::1', 'fe80::1%eth0')

    def test_connect_tries_each_resolved_address(self):
        infos = [(2, 1, 6, '', ('203.0.113.1', 443)), (2, 1, 6, '', ('203.0.113.2', 443))]
        tried = []

        async def resolve(host, port):
            return infos

        async def open_connection(host, port, **kwargs):
            tried.append(host)
            if host == '203.0.113.1':
                raise ConnectionRefusedError('down')
            reader = asyncio.StreamReader()
            outer = self

            class Writer(outer.Writer):
                def write(self, chunk):
                    super().write(chunk)
                    text = chunk.decode('latin-1')
                    if text.startswith('GET '):
                        key = text.split('Sec-WebSocket-Key: ')[1].split('\r\n')[0]
                        reader.feed_data(('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\n'
                                          'Connection: Upgrade\r\nSec-WebSocket-Accept: '
                                          f'{ws.accept_key(key)}\r\n\r\n').encode())
            return reader, Writer()

        with mock.patch.object(ws, '_resolve_public', resolve), \
                mock.patch.object(ws.asyncio, 'open_connection', open_connection):
            sock = asyncio.run(ws.connect('wss://stream.example/v0/stream', ssl_context=object()))
        self.assertIsInstance(sock, ws.WebSocket)
        self.assertEqual(tried, ['203.0.113.1', '203.0.113.2'])

        async def all_down(host, port, **kwargs):
            raise ConnectionRefusedError(host)
        with mock.patch.object(ws, '_resolve_public', resolve), \
                mock.patch.object(ws.asyncio, 'open_connection', all_down), self.assertRaises(ConnectionRefusedError):
            asyncio.run(ws.connect('wss://stream.example/v0/stream', ssl_context=object()))

    def test_connect_refuses_plain_ws(self):
        with self.assertRaises(ValueError):
            asyncio.run(ws.connect('ws://stream.aisstream.io/v0/stream'))


class FakeSource:
    """A scripted AIS source: each stream() call plays the next plan (records, exceptions, 'hang')."""

    def __init__(self, source_id, *plans):
        self.id = source_id
        self.plans = list(plans)
        self.calls = []

    async def stream(self, bbox, mmsis=None):
        self.calls.append(mmsis)
        plan = self.plans.pop(0) if self.plans else ['hang']
        for item in plan:
            if item == 'hang':
                await asyncio.Event().wait()
            if isinstance(item, BaseException):
                raise item
            if isinstance(item, asyncio.Event):
                item.set()
                continue
            yield item


def position_from(source_id, mmsi=WATCHED, ts=None):
    return replace(position(mmsi=mmsi, ts=ts), source=source_id)


def stored(listener, table='positions'):
    out = []
    for day in listener.store.days():
        with closing(sqlite3.connect(listener.store.day_path(day))) as conn:
            out += conn.execute(f'SELECT mmsi, ts, source FROM {table} ORDER BY source, mmsi, ts').fetchall()
    return out


def run_until(listener, done, limit=400):
    async def scenario():
        stop = asyncio.Event()
        runner = asyncio.ensure_future(listener.run(stop))
        try:
            for _ in range(limit):
                await asyncio.sleep(0.005)
                if done():
                    break
        finally:
            stop.set()
        await runner
    asyncio.run(scenario())


def region_root(tmp, mutate):
    """A repo-shaped root whose regions/CA/fleet.json is the real one after ``mutate(doc)``."""
    from tests._support import ROOT
    root = Path(tmp)
    for name in ('catalog', 'schemas'):
        (root / name).symlink_to(ROOT / name)
    (root / 'regions').mkdir()
    for child in (ROOT / 'regions').iterdir():
        if child.name != 'CA':
            (root / 'regions' / child.name).symlink_to(child)
    (root / 'regions' / 'CA').mkdir()
    for child in (ROOT / 'regions' / 'CA').iterdir():
        if child.name != 'fleet.json':
            (root / 'regions' / 'CA' / child.name).symlink_to(child)
    doc = json.loads((ROOT / 'regions' / 'CA' / 'fleet.json').read_text())
    mutate(doc)
    (root / 'regions' / 'CA' / 'fleet.json').write_text(json.dumps(doc))
    return root


TODAY_KEYS = {'schema_version', 'region', 'source', 'written_at', 'started_at', 'git_sha', 'interval_s', 'connected', 'paused', 'resume_live',
              'last_message_at', 'messages_per_min', 'watched_messages_per_min', 'vessels', 'reconnects',
              'idle_reconnects', 'last_error', 'drops', 'written', 'ignored', 'stale', 'malformed', 'queue_depth',
              'queue_max', 'watch_size', 'watch_generated_at', 'watch_errors', 'retention_at'}


class MultiSourceConfigTest(unittest.TestCase):
    def test_ca_config_is_the_same_single_source_run(self):
        from skippercast.fleet.config import load_region
        self.assertEqual(load_region('CA').ais.sources, ('aisstream',))
        with tempfile.TemporaryDirectory() as tmp:
            built = build_listener('CA', var=Path(tmp), environ={'AISSTREAM_API_KEY': 'k'})
            self.assertEqual([s.id for s in built.sources], ['aisstream'])
            self.assertIs(built.source, built.sources[0])
            self.assertEqual(set(built.heartbeat()), TODAY_KEYS)

    def test_sources_builds_one_source_per_id_and_primary_is_first(self):
        from skippercast.fleet import config
        with tempfile.TemporaryDirectory() as tmp, tempfile.TemporaryDirectory() as var:
            root = region_root(tmp, lambda d: d['ais'].update(sources=['aisstream', 'local-nmea']))
            real = config.load_region
            with mock.patch.object(config, 'load_region', lambda ident: real(ident, root)):
                built = build_listener('CA', var=Path(var), environ={'AISSTREAM_API_KEY': 'k'})
            self.assertEqual([s.id for s in built.sources], ['aisstream', 'local-nmea'])
            self.assertEqual(built.source.id, 'aisstream')
            self.assertEqual(set(built.heartbeat()) - TODAY_KEYS, {'sources'})


class MultiSourceRunTest(unittest.TestCase):
    def test_open_waters_v1_keeps_native_provenance_without_counting_relays(self):
        from skippercast.fleet import config

        def opt_in(doc):
            doc['ais'].update(sources=['aisstream', 'open-waters'], mmsi_filter=True,
                              open_waters={'url': 'wss://example.test/v1/stream', 'token_env': 'OPEN_WATERS_TEST_TOKEN'})

        event = {
            'type': 'event', 'time': '2026-07-04T18:22:55.123456789Z', 'mmsi': WATCHED,
            'msg_type': 'PositionReport', 'lat': 35.36, 'lon': -120.9,
            'message': {'Sog': 4.2}, 'station': 'example-receiver', 'attribution': 'Synthetic credit',
        }
        independent = dict(event, source='peer:example-hub', mmsi=OTHER, time='2026-07-04T18:22:57Z',
                           station='example-peer-receiver', attribution='Synthetic peer credit')
        socket = FakeSocket([json.dumps(frame) for frame in [
            {'type': 'welcome', 'role': 'viewer', 'limits': {'publish': True}},
            dict(event, source='aisstream'),
            dict(event, source='aisstream:example-hub'),
            event,  # A missing source must not be credited as independent coverage.
            independent,
            dict(independent, lon=-100, time='2026-07-04T18:22:58Z'),  # Outside the configured box.
            dict(independent, msg_type='ShipStaticData'),
        ]])

        async def after_disconnect(_):
            raise Stop()

        def token_free_env(name, default=None):
            if name == 'OPEN_WATERS_TEST_TOKEN':
                raise AssertionError('the offline fixture must not read a token')
            return default

        async def exercise(built):
            source = built.sources[1]
            self.assertEqual(source.url, 'wss://example.test/v1/stream')
            self.assertEqual(source.token_env, 'OPEN_WATERS_TEST_TOKEN')
            # A listening transport supplies fixture frames only; use the real reader and writer.
            with mock.patch.object(source, '_open', new=mock.AsyncMock(return_value=socket)):
                source.on_malformed = built.on_malformed
                with self.assertRaises(Stop):
                    await built.read_forever(source)
                self.assertEqual(await built.flush(), 3)
            self.assertTrue(socket.closed)
            (south, west), (north, east) = built.bbox
            self.assertEqual([json.loads(frame) for frame in socket.sent], [
                {'type': 'subscribe', 'bbox': [[south, west, north, east]]}
            ])

        with tempfile.TemporaryDirectory() as tmp, tempfile.TemporaryDirectory() as var:
            root = region_root(tmp, opt_in)
            real = config.load_region
            env = mock.Mock()
            env.get.side_effect = token_free_env
            with mock.patch.object(config, 'load_region', lambda ident: real(ident, root)):
                built = build_listener('CA', var=Path(var), environ=env, clock=FakeClock(), sleep=after_disconnect)
            write_watch(built.watch.path, 'CA', [WATCHED, OTHER])
            built.reload_watch()
            incumbent = position(ts=ms(NOW) - 4877)
            built.store.write(positions=[incumbent])
            asyncio.run(exercise(built))

            from skippercast.fleet.ais.__main__ import main
            start, end = ms(NOW) - 10_000, ms(NOW) + 1
            self.assertEqual(list(built.store.read_positions(start, end)), [incumbent])
            assert built.open_waters_store is not None
            candidate = list(built.open_waters_store.read_positions(start, end))
            provenance = set()
            for record in candidate:
                assert isinstance(record, OpenWatersPosition)
                provenance.add((record.source, record.station, record.attribution))
            self.assertEqual(provenance, {
                ('aisstream', 'example-receiver', 'Synthetic credit'),
                ('aisstream:example-hub', 'example-receiver', 'Synthetic credit'),
                ('peer:example-hub', 'example-peer-receiver', 'Synthetic peer credit'),
            })
            self.assertEqual(candidate[0].ts, incumbent.ts)
            self.assertEqual(built.counters.malformed, 1)
            with mock.patch('builtins.print') as output:
                self.assertEqual(main(['compare-sources', '--region', 'CA', '--var', var,
                                       '--start-ms', str(start), '--end-ms', str(end)]), 0)
            self.assertEqual(json.loads(output.call_args.args[0]), {
                'aisstream': {'positions': 1, 'vessels': 1},
                'open-waters': {'positions': 1, 'vessels': 1},
            })
            with mock.patch('builtins.print') as output:
                self.assertEqual(main(['compare-sources', '--region', 'CA', '--var', var,
                                       '--start-ms', str(start), '--end-ms', str(ms(NOW) - 4_000)]), 0)
            self.assertEqual(json.loads(output.call_args.args[0])['open-waters'], {'positions': 0, 'vessels': 0})

    def _listener(self, tmp, primary, secondary, **kw):
        base = make_listener(tmp, **{**dict(settings=Settings(batch_seconds=0.01, idle_seconds=5),
                                            clock=FakeClock(NOW + 60)), **kw})
        return Listener(region='CA', sources=[primary, secondary], store=base.store, bbox=BBOX, geofences=[HARBOR],
                        retention=RETENTION, watch=base.watch, heartbeat_path=base.heartbeat_path,
                        mmsi_filter=base.mmsi_filter, settings=base.settings, clock=base.clock, sleep=base.sleep,
                        jitter=base.jitter, git_sha='abc1234')

    def test_both_sources_reach_the_store_and_the_key_is_mmsi_ts_source(self):
        with tempfile.TemporaryDirectory() as tmp:
            ts = ms(NOW) - 5_000
            primary = FakeSource('aisstream', [position_from('aisstream', ts=ts), position_from('aisstream', ts=ts), 'hang'])
            secondary = FakeSource('local-nmea', [position_from('local-nmea', ts=ts), 'hang'])
            listener = self._listener(tmp, primary, secondary)
            run_until(listener, lambda: listener.counters.written['positions'] >= 2)
            self.assertEqual(stored(listener), [(WATCHED, ts, 'aisstream'), (WATCHED, ts, 'local-nmea')])
            beat = json.loads(listener.heartbeat_path.read_text())
            self.assertEqual(beat['sources']['aisstream']['messages'], 2)
            self.assertEqual(beat['sources']['local-nmea']['messages'], 1)
            self.assertEqual(beat['source'], 'aisstream')
            self.assertTrue(beat['sources']['local-nmea']['last_message_at'])

    def test_one_reader_task_per_source_named_by_id(self):
        with tempfile.TemporaryDirectory() as tmp:
            listener = self._listener(tmp, FakeSource('aisstream'), FakeSource('local-nmea'))
            names = []

            async def scenario():
                stop = asyncio.Event()
                runner = asyncio.ensure_future(listener.run(stop))
                await asyncio.sleep(0.02)
                names.extend(t.get_name() for t in asyncio.all_tasks())
                stop.set()
                await runner
            asyncio.run(scenario())
            self.assertIn('ais-reader-aisstream', names)
            self.assertIn('ais-reader-local-nmea', names)
            self.assertNotIn('ais-reader', names)

    def test_single_source_keeps_the_reader_name_and_has_no_sources_key(self):
        with tempfile.TemporaryDirectory() as tmp:
            listener = make_listener(tmp, Connector(['hang']))
            names = []

            async def scenario():
                stop = asyncio.Event()
                runner = asyncio.ensure_future(listener.run(stop))
                await asyncio.sleep(0.02)
                names.extend(t.get_name() for t in asyncio.all_tasks())
                stop.set()
                await runner
            asyncio.run(scenario())
            self.assertIn('ais-reader', names)
            self.assertEqual(set(json.loads(listener.heartbeat_path.read_text())), TODAY_KEYS)

    def test_secondary_not_configured_leaves_the_primary_reading(self):
        with tempfile.TemporaryDirectory() as tmp:
            from skippercast.fleet.ais.sources.local_nmea import LocalNmeaSource
            primary = FakeSource('aisstream', [position_from('aisstream'), 'hang'])
            with mock.patch.dict(os.environ):
                os.environ.pop('SKIPPERCAST_AIS_NMEA_URL', None)
                listener = self._listener(tmp, primary, LocalNmeaSource())
                run_until(listener, lambda: listener.counters.written['positions'] >= 1)
            beat = json.loads(listener.heartbeat_path.read_text())
            self.assertEqual(stored(listener)[0][2], 'aisstream')
            self.assertFalse(beat['sources']['local-nmea']['connected'])
            self.assertEqual(beat['sources']['local-nmea']['messages'], 0)
            self.assertIn('local-nmea', beat['last_error'])

    def test_secondary_configuration_diagnostic_drops_provider_text(self):
        with tempfile.TemporaryDirectory() as tmp:
            primary = FakeSource('aisstream', [position_from('aisstream'), 'hang'])
            secondary = FakeSource('local-nmea', [NotConfigured('synthetic setup detail')])
            listener = self._listener(tmp, primary, secondary)
            with self.assertLogs(listener_module.log, level='WARNING') as logs:
                run_until(listener, lambda: listener.counters.written['positions'] >= 1)
            beat = json.loads(listener.heartbeat_path.read_text(encoding='utf-8'))
            self.assertEqual(beat['last_error'], 'local-nmea: not configured')
            self.assertNotIn('synthetic setup detail', str(logs.output))

    def test_primary_not_configured_is_fatal(self):
        with tempfile.TemporaryDirectory() as tmp:
            primary = FakeSource('aisstream', [NotConfigured('no key')])
            listener = self._listener(tmp, primary, FakeSource('local-nmea'))
            with self.assertRaises(NotConfigured):
                asyncio.run(asyncio.wait_for(listener.run(), 5))

    def test_a_secondary_dropping_does_not_reset_or_grow_the_primarys_backoff(self):
        with tempfile.TemporaryDirectory() as tmp:
            delays = []
            go = asyncio.Event()
            boom = ConnectionResetError('dropped')
            secondary = FakeSource('local-nmea', [boom], [boom], [boom], [go, 'hang'])
            primary = FakeSource('aisstream', [])

            async def primary_stream(bbox, mmsis=None):
                primary.calls.append(mmsis)
                if len(primary.calls) == 1:
                    yield position_from('aisstream')
                    await go.wait()
                    raise boom
                await asyncio.Event().wait()
                yield  # pragma: no cover
            primary.stream = primary_stream
            listener = self._listener(tmp, primary, secondary, sleep=recording_sleep(4, delays))

            async def both():
                await asyncio.wait_for(asyncio.gather(listener.read_forever(primary),
                                                      listener.read_forever(secondary)), 5)
            with self.assertRaises(Stop):
                asyncio.run(both())
            self.assertEqual(delays, [1.0, 2.0, 4.0, 1.0])   # the primary's own first retry waits 1 s, not 8 s
            self.assertEqual(listener.states['aisstream'].reconnects, 1)
            self.assertEqual(listener.states['local-nmea'].reconnects, 3)

    def test_mmsi_filter_resubscribes_every_reader(self):
        with tempfile.TemporaryDirectory() as tmp:
            primary, secondary = FakeSource('aisstream'), FakeSource('local-nmea')
            listener = self._listener(tmp, primary, secondary, mmsi_filter=True)

            async def scenario():
                readers = [asyncio.ensure_future(listener.read_forever(s)) for s in (primary, secondary)]
                for _ in range(20):
                    await asyncio.sleep(0)
                write_watch(listener.watch.path, 'CA', [WATCHED, OTHER])
                self.assertTrue(listener.reload_watch())
                for _ in range(20):
                    await asyncio.sleep(0)
                for reader in readers:
                    reader.cancel()
                await asyncio.gather(*readers, return_exceptions=True)
            asyncio.run(scenario())
            for source in (primary, secondary):
                self.assertEqual(source.calls, [{WATCHED}, {WATCHED, OTHER}], source.id)


if __name__ == '__main__':
    unittest.main()
