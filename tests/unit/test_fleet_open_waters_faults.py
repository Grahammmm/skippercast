"""Open Waters failure modes before the aisstream cutover (AGE-5531): refusals, limits, silence, bad frames, clocks and restarts.

A fake server on 127.0.0.1 speaks the real handshake and frames to the real WebSocket client, adapter, listener and
store. Nothing leaves this machine: the address check and TLS are replaced, the token is synthetic, MMSIs are 999xxxxxx.
Expected behaviour is from https://openwaters.io/api/ais/ (read 2026-12-22): 401 for a bad token, 429 with Retry-After
for too many connects, an error frame then close 1008 for a bad token or too many streams, 1008 for a slow client.
"""
import asyncio
from datetime import datetime, timedelta, timezone
import json
from pathlib import Path
import re
import socket
import tempfile
import unittest
from unittest import mock

from skippercast.fleet.ais import listener as listener_module
from skippercast.fleet.ais import process, ws
from skippercast.fleet.ais.listener import Geofence, Listener, Settings
from skippercast.fleet.ais.sources.aisstream import AISSTREAM_PAUSE_AT
from skippercast.fleet.ais.sources.open_waters import OpenWatersSource
from skippercast.fleet.ais.store import AisStore, RetentionLimits
from skippercast.fleet.ais.watch import WatchFile, write_watch

BBOX = ((34.0, -122.0), (36.0, -119.0))
HARBOR = Geofence(((-120.95, 35.33), (-120.85, 35.33), (-120.85, 35.39), (-120.95, 35.39), (-120.95, 35.33)))
NOW = datetime(2026, 7, 4, 18, 23, tzinfo=timezone.utc)
WATCHED = 999000101
TOKEN = 'ak1.synthetic'
WELCOME = {'type': 'welcome', 'role': 'personal', 'limits': {'conns': 2, 'rate': 50, 'area': 400, 'connects_per_min': 20}}


def event(seconds=0, **changes):
    when = (NOW + timedelta(seconds=seconds)).strftime('%Y-%m-%dT%H:%M:%S.%fZ')
    return {'type': 'event', 'time': when, 'mmsi': WATCHED, 'msg_type': 'PositionReport', 'lat': 35.36, 'lon': -120.9,
            'message': {'Sog': 4.2}, 'source': 'aishub', 'station': 'aishub/1', 'attribution': 'Synthetic', **changes}


def text(document):
    payload = (document if isinstance(document, str) else json.dumps(document)).encode()
    size = bytes([len(payload)]) if len(payload) < 126 else bytes([126]) + len(payload).to_bytes(2, 'big')
    return bytes([0x81]) + size + payload


def close(code, reason=''):
    payload = code.to_bytes(2, 'big') + reason.encode()
    return bytes([0x88, len(payload)]) + payload


class Stop(Exception):
    """Ends the reader from inside the injected sleep."""


class Server:
    """Answers each connection with the next plan: an HTTP refusal (str) or frames after the upgrade (list; 'hang' stays open)."""

    def __init__(self, *plans):
        self.plans, self.requests, self.received, self.open = list(plans), [], [], 0

    async def __aenter__(self):
        self.server = await asyncio.start_server(self._serve, '127.0.0.1', 0)
        self.port = self.server.sockets[0].getsockname()[1]
        real = asyncio.open_connection

        async def plain(host, port, **_options):
            return await real('127.0.0.1', self.port)

        async def local(_host, _port):
            return [(socket.AF_INET, socket.SOCK_STREAM, 6, '', ('127.0.0.1', self.port))]
        self.patches = [mock.patch.object(ws, '_resolve_public', local), mock.patch.object(ws.asyncio, 'open_connection', plain),
                        mock.patch('skippercast.http.tls_context', lambda: None)]
        for patch in self.patches:
            patch.start()
        return self

    async def __aexit__(self, *_exc):
        for patch in self.patches:
            patch.stop()
        self.server.close()

    async def _serve(self, reader, writer):
        self.open += 1
        try:
            head = (await reader.readuntil(b'\r\n\r\n')).decode()
            self.requests.append(head)
            plan = self.plans.pop(0) if self.plans else 'HTTP/1.1 503 Service Unavailable\r\n\r\n'
            if isinstance(plan, str):
                writer.write(plan.encode())
                return
            key = re.search(r'Sec-WebSocket-Key: (\S+)', head)[1]
            writer.write((f'HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n'
                          f'Sec-WebSocket-Accept: {ws.accept_key(key)}\r\n\r\n').encode() + text(WELCOME))
            self.received.append(await reader.read(4096))
            for step in plan:
                if step == 'hang':
                    await reader.read()   # until the client goes away
                else:
                    writer.write(step if isinstance(step, bytes) else text(step))
            await writer.drain()
        except (ConnectionError, asyncio.IncompleteReadError):
            pass
        finally:
            self.open -= 1
            writer.close()


class OpenWatersFaults(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root, self.now, self.delays = Path(temporary.name), NOW.timestamp(), []

    def listener(self, *, stop_after=1, primary=None, **settings):
        async def sleep(seconds):
            self.delays.append(seconds)
            if len(self.delays) >= stop_after:
                raise Stop()
        store = AisStore(self.root)
        write_watch(self.root / 'watch.json', 'CA', [WATCHED])
        source = OpenWatersSource(url='wss://example.test/v1/stream', token_env='T', environ={'T': TOKEN})
        built = Listener(region='CA', sources=[*([primary] if primary else []), source], store=store, bbox=BBOX, geofences=[HARBOR],
                         retention=RetentionLimits(raw_days=30, discovery_days=7, static_days=90),
                         watch=WatchFile(self.root / 'watch.json', 'CA'), heartbeat_path=self.root / 'heartbeat.json',
                         settings=Settings(**{'idle_seconds': 5, **settings}), clock=lambda: self.now, sleep=sleep, jitter=lambda _low, high: high)
        built.reload_watch()
        source.on_malformed = built.on_malformed
        self.source = source
        return built

    def read(self, server, built):
        """Run the Open Waters reader until the injected sleep stops it, then store what was queued."""
        async def scenario():
            async with server:
                with self.assertLogs(listener_module.log, level='INFO') as logs, self.assertRaises(Stop):
                    await built.read_forever(self.source)
                self.assertNotIn(TOKEN, str(logs.output))
                await built.flush()
        asyncio.run(asyncio.wait_for(scenario(), 20))
        self.assertNotIn(TOKEN, json.dumps(built.write_heartbeat()))
        return list(built.open_waters_store.read_positions(0, 2**53))

    def test_the_request_carries_the_token_and_the_identification_the_provider_requires(self):
        server = Server([event()])
        self.assertEqual(len(self.read(server, self.listener())), 1)
        self.assertIn(f'Authorization: Bearer {TOKEN}\r\n', server.requests[0])
        self.assertTrue(server.requests[0].startswith('GET /v1/stream HTTP/1.1\r\n'), 'the token is never in the URL')
        self.assertRegex(server.requests[0], r'\r\nUser-Agent: \w+/\d[\w.]* \(\+https://\S+; [^)]+\)\r\n')   # name/version and a URL

    def test_a_refused_token_is_named_in_the_heartbeat_and_keeps_backing_off(self):
        refusal = 'HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\n\r\n'
        built = self.listener(stop_after=3)
        self.assertEqual(self.read(Server(refusal, refusal, refusal), built), [])
        self.assertEqual(self.delays, [1, 2, 4])
        self.assertEqual((built.last_error, built.connected), ('HandshakeError 401', False))

    def test_a_connect_limit_waits_as_long_as_the_server_asks(self):
        limited = 'HTTP/1.1 429 Too Many Requests\r\nRetry-After: {}\r\n\r\n'
        built = self.listener(stop_after=4)
        self.read(Server(limited.format(45), limited.format('Wed, 21 Oct 2026 07:28:00 GMT'), limited.format(99999), [close(1000)]), built)
        self.assertEqual(self.delays, [45, 2, 300, 8], 'seconds are honoured up to the five-minute cap, a date falls back to the backoff')

    def test_a_retry_after_of_any_length_waits_the_cap_not_the_backoff(self):
        limited = 'HTTP/1.1 429 Too Many Requests\r\nRetry-After: {}\r\n\r\n'
        waits = [('999999', 300), ('1000000', 300), ('9' * 20, 300), ('9' * 400, 300), ('0000045', 45), ('-1000000', 0), ('1000000.5', 0)]
        built = self.listener(stop_after=len(waits))
        built.jitter = lambda low, high: 0.0   # the shortest backoff: only the server's own wait is left
        self.read(Server(*(limited.format(value) for value, _ in waits)), built)
        self.assertEqual(self.delays, [seconds for _, seconds in waits], 'only a whole number of seconds is a wait')

    def test_a_policy_close_is_told_apart_from_a_dropped_connection(self):
        for plan, reason in (([{'type': 'error', 'error': 'too many concurrent connections'}, close(1008)], 'ProtocolError'),
                             ([event(), close(1008, 'client too slow')], 'ConnectionClosed 1008'),
                             ([event()], 'ConnectionClosed'),
                             ([event(), close(1011)], 'ConnectionClosed')):
            with self.subTest(reason=reason):
                self.delays = []
                built = self.listener()
                self.read(Server(plan), built)
                self.assertEqual((built.last_error, built.connected), (reason, False))

    def test_an_open_but_silent_stream_is_dropped_and_its_stream_slot_released(self):
        server, built = Server(['hang'], [event()]), self.listener(stop_after=2, idle_seconds=0.05)
        self.assertEqual(len(self.read(server, built)), 1)
        self.assertEqual(built.counters.idle_reconnects, 1)
        self.assertEqual(server.open, 0, 'no connection left holding one of the two streams')

    def test_a_stream_of_frames_that_carry_no_position_counts_as_silent(self):
        noise = [{'type': 'ack', 'n': 0}, event(msg_type='BaseStationReport'), event(lat=40.0)]
        built = self.listener(idle_seconds=0.05)
        self.assertEqual(self.read(Server([*noise, 'hang']), built), [])
        self.assertEqual((built.counters.idle_reconnects, built.last_message_at), (1, None))

    def test_bad_frames_are_counted_and_the_good_ones_around_them_kept(self):
        bad = ['not json', '[]', '{"type":"event","msg_type":"PositionReport"}', event(1, lat=None), event(2, lon=181), event(3, mmsi='999000101'),
               event(4, time='2026-07-04T18:23:00'), event(5, time=None), event(6, source='')]
        built = self.listener()
        rows = self.read(Server([event(-9), *bad, event(-3)]), built)
        self.assertEqual([row.ts for row in rows], [int((self.now - 9) * 1000), int((self.now - 3) * 1000)])
        self.assertEqual(built.counters.malformed, len(bad))

    def test_late_and_repeated_frames_are_stored_once_in_time_order(self):
        built = self.listener()
        rows = self.read(Server([event(-3), event(-9), event(-3), event(-6), event(-9)]), built)
        self.assertEqual([round(row.ts / 1000 - self.now) for row in rows], [-9, -6, -3])

    def test_a_wrong_clock_never_stores_a_position_but_the_messages_show_as_stale(self):
        built = self.listener()
        self.assertEqual(self.read(Server([event(3 * 3600), event(-40 * 86400)]), built), [])
        self.assertEqual(built.counters.stale, 2)
        self.assertEqual(built.heartbeat()['written'], {'positions': 0, 'discovery': 0, 'statics': 0})

    def test_the_same_vessel_from_both_feeds_never_mixes_the_two_stores(self):
        built = self.listener(primary=mock.Mock(id='aisstream'))
        rows = self.read(Server([event(-3, source='aisstream'), event(-3, source='aishub')]), built)
        self.assertEqual([row.source for row in rows], ['aishub', 'aisstream'])
        self.assertEqual(list(built.store.read_positions(0, 2**53)), [])

    def test_a_stop_during_a_long_backoff_ends_the_run_at_once_and_the_next_start_reads_again(self):
        async def scenario():
            built = self.listener()
            built.sleep = asyncio.sleep
            async with Server('HTTP/1.1 429 Too Many Requests\r\nRetry-After: 300\r\n\r\n', [event(-3), 'hang']) as server:
                stop = asyncio.Event()
                run = asyncio.create_task(built.run(stop))
                while not built.delays:
                    await asyncio.sleep(0.01)
                self.assertEqual(built.last_error, 'HandshakeError 429')
                stop.set()
                await asyncio.wait_for(run, 5)
                again, stop = self.listener(), asyncio.Event()
                again.sleep = asyncio.sleep
                run = asyncio.create_task(again.run(stop))
                while not again.counters.interval_messages:
                    await asyncio.sleep(0.01)
                stop.set()
                await asyncio.wait_for(run, 5)
                for _ in range(100):
                    if not server.open:
                        break
                    await asyncio.sleep(0.01)
                self.assertEqual((len(server.requests), server.open), (2, 0))
                self.assertEqual(len(list(again.open_waters_store.read_positions(0, 2**53))), 1)
        asyncio.run(asyncio.wait_for(scenario(), 20))

    def test_after_the_aisstream_pause_a_dead_open_waters_reader_is_not_reported_as_a_planned_pause(self):
        self.now = AISSTREAM_PAUSE_AT + 3 * 3600
        alone = Listener(region='CA', source=mock.Mock(id='aisstream'), store=AisStore(self.root), bbox=BBOX, geofences=[HARBOR],
                         retention=RetentionLimits(raw_days=30, discovery_days=7, static_days=90),
                         watch=WatchFile(self.root / 'watch.json', 'CA'), heartbeat_path=self.root / 'heartbeat.json', clock=lambda: self.now)
        self.assertTrue(alone.heartbeat()['paused'], 'nothing is being read')
        both = self.listener(primary=mock.Mock(id='aisstream'))
        beat = both.write_heartbeat()
        self.assertEqual((beat['paused'], beat['connected'], beat['last_message_at']), (False, False, None))
        self.assertTrue(process.live_positions_paused(self.root, int(self.now * 1000)), 'the aisstream history is still kept')


if __name__ == '__main__':
    unittest.main()
