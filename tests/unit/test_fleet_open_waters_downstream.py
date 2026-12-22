"""Open Waters after the cutover (AGE-5531): names, call signs and types are kept, and trips, activity and matching read its store.

Everything is synthetic and offline: a fake socket, a made-up MMSI (999xxxxxx) and a fake Worker. Frames follow the
event documented at https://openwaters.io/api/ais/ (read 2026-12-22), which has no ``attribution`` field.
"""
import asyncio
from dataclasses import replace
from datetime import datetime, timezone
import json
from pathlib import Path
import tempfile
import unittest
from unittest import mock

from skippercast.fleet.ais import match, process
from skippercast.fleet.ais.listener import Listener, Settings
from skippercast.fleet.ais.sources.base import AisPosition, AisStatic
from skippercast.fleet.ais.sources.open_waters import OpenWatersPosition, OpenWatersSource
from skippercast.fleet.ais.store import AisStore, OpenWatersFeed, OpenWatersStore, RetentionLimits
from skippercast.fleet.ais.watch import WatchFile, write_watch
from skippercast.fleet.ops import id32
from tests.unit.test_fleet_process import HOUR, MMSI, REGION, T0, VESSEL, FakeWorker, track

BBOX = ((34.0, -122.0), (36.0, -119.0))
NOW = datetime(2026, 7, 4, 18, 23, tzinfo=timezone.utc)
AT = '2026-07-04T18:22:%02d.5Z'
SHIP = {'Name': 'TEST BOAT@@@@', 'CallSign': 'WTS1234', 'ImoNumber': 0, 'Type': 30, 'Valid': True,
        'Dimension': {'A': 12, 'B': 6, 'C': 3, 'D': 3}}
PART_A = {'PartNumber': False, 'Valid': True, 'ReportA': {'Valid': True, 'Name': 'TEST BOAT'}}
PART_B = {'PartNumber': True, 'Valid': True, 'ReportB': {'Valid': True, 'CallSign': 'WTS1234', 'ShipType': 30,
                                                          'Dimension': {'A': 12, 'B': 6, 'C': 3, 'D': 3}}}


def event(second, kind='PositionReport', body=None, **changes):
    frame = {'type': 'event', 'time': AT % second, 'source': 'aishub', 'station': 'aishub/1', 'channel': 'A', 'nmea': [],
             'mmsi': MMSI, 'msg_type': kind, 'lat': 35.36, 'lon': -120.9, 'synthesized': False,
             'message': {'UserID': MMSI, 'Valid': True, 'Sog': 4.2} if body is None else {'UserID': MMSI, **body}}
    return {key: value for key, value in {**frame, **changes}.items() if value is not None}


class Socket:
    def __init__(self, frames):
        self.frames = [json.dumps(f) for f in [{'type': 'welcome'}, *frames]]

    async def send(self, _text):
        pass

    async def recv(self):
        if not self.frames:
            raise ConnectionError('end of the fixture')
        return self.frames.pop(0)

    async def close(self):
        pass


def read(frames, **options):
    """Every record the real adapter yields for these frames, and how many it called malformed."""
    source, bad = OpenWatersSource(url='wss://example.test/v1/stream', token_env='X', environ={'X': 't'}), []
    source.on_malformed = bad.append

    async def run():
        out = []
        with mock.patch.object(source, '_open', mock.AsyncMock(return_value=Socket(frames))):
            try:
                async for record in source.stream(BBOX, **options):
                    out.append(record)
            except ConnectionError:
                return out
    return asyncio.run(run()), len(bad)


class AdapterTests(unittest.TestCase):
    def test_the_documented_event_without_a_credit_line_is_kept(self):
        records, bad = read([event(1)])
        self.assertEqual((len(records), bad), (1, 0))
        self.assertEqual((records[0].source, records[0].station, records[0].attribution), ('aishub', 'aishub/1', ''))

    def test_names_call_signs_types_and_sizes_are_kept(self):
        records, bad = read([event(1, 'ShipStaticData', SHIP), event(2, 'StaticDataReport', PART_A),
                             event(3, 'StaticDataReport', PART_B),
                             event(4, 'ExtendedClassBPositionReport', {'Name': 'TEST BOAT', 'Type': 30, 'Sog': 4.2})])
        self.assertEqual(bad, 0)
        statics = [r for r in records if isinstance(r, AisStatic)]
        self.assertEqual([(s.name, s.call_sign, s.ship_type, s.dim_bow, s.ais_class) for s in statics],
                         [('TEST BOAT', 'WTS1234', 30, 12, 'A'), ('TEST BOAT', None, None, None, 'B'),
                          (None, 'WTS1234', 30, 12, 'B'), ('TEST BOAT', None, 30, None, 'B')])
        self.assertEqual({s.source for s in statics}, {'open-waters'})
        self.assertEqual(statics[0].ts, 1_783_189_321_500)
        self.assertEqual(sum(isinstance(r, AisPosition) for r in records), 1, 'the extended Class B report is both')

    def test_a_static_is_dropped_when_empty_unwatched_outside_the_box_or_without_a_source(self):
        self.assertEqual(read([event(1, 'ShipStaticData', {'Name': '', 'Type': 0})]), ([], 0))
        self.assertEqual(read([event(1, 'ShipStaticData', SHIP)], mmsis={999000999}), ([], 0))
        self.assertEqual(read([event(1, 'ShipStaticData', SHIP, lon=-100)]), ([], 0))
        self.assertEqual(read([event(1, 'ShipStaticData', SHIP, source=None)]), ([], 1))
        self.assertEqual(read([event(1, 'ShipStaticData', SHIP, time='yesterday')]), ([], 1))
        self.assertEqual(len(read([event(1, 'ShipStaticData', SHIP, lat=None, lon=None)])[0]), 1, 'no known position yet')


    def test_an_extended_class_b_report_keeps_whichever_half_is_good(self):
        extended, body = 'ExtendedClassBPositionReport', {'Name': 'TEST BOAT', 'Type': 30, 'Sog': 4.2}
        for changes, statics, positions, malformed in (
                ({}, 1, 1, 0),
                ({'lat': None, 'lon': None}, 1, 0, 0),                 # no position heard yet: not an error
                ({'lat': None}, 1, 0, 1), ({'lat': 95.0}, 1, 0, 1),    # a broken position
                ({'message': 'broken'}, 0, 1, 1),                      # a broken static
                ({'message': 'broken', 'lat': 95.0}, 0, 0, 1), ({'source': None}, 0, 0, 1)):
            with self.subTest(changes=changes):
                records, bad = read([event(1, extended, body, **changes), event(2)])
                kept = records[:-1]      # the event after it is always read
                self.assertEqual((sum(isinstance(r, AisStatic) for r in kept), sum(isinstance(r, AisPosition) for r in kept), bad),
                                 (statics, positions, malformed))
                self.assertEqual([r.name for r in kept if isinstance(r, AisStatic)], ['TEST BOAT'] * statics)
        self.assertEqual(read([event(1, extended, {'Name': ''}, lat=None, lon=None)]), ([], 0))
        self.assertEqual(read([event(1, lat=None, lon=None)]), ([], 1), 'a plain position report needs its position')


class ListenerTests(unittest.TestCase):
    def test_statics_go_to_the_open_waters_store_only(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp) / 'CA' / 'ais'
            store = AisStore(root)
            source = OpenWatersSource(url='wss://example.test/v1/stream', token_env='X', environ={'X': 't'})
            write_watch(root / 'watch.json', 'CA', [MMSI])
            built = Listener(region='CA', source=source, store=store, bbox=BBOX, geofences=(),
                             retention=RetentionLimits(30, 7, 90), watch=WatchFile(root / 'watch.json', 'CA'),
                             heartbeat_path=root / 'heartbeat.json', settings=Settings(), clock=NOW.timestamp)
            built.reload_watch()
            for record in read([event(1), event(2, 'ShipStaticData', SHIP)])[0]:
                built.accept(record)
            self.assertEqual(asyncio.run(built.flush()), 2)
            span = (0, round(NOW.timestamp() * 1000))
            self.assertEqual([s.name for s in OpenWatersStore(store).read_statics(*span)], ['TEST BOAT'])
            self.assertEqual(list(store.read_statics(*span)), [], 'the incumbent store is untouched')


class ProcessorTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name) / 'CA' / 'ais'
        self.incumbent = AisStore(self.root)
        self.now = T0 + 6 * HOUR

    def fill(self, *feeds):
        """The same trip in the Open Waters store, heard by each native feed."""
        OpenWatersStore(self.incumbent).write(
            positions=[OpenWatersPosition(**{**vars(p), 'source': feed}, station=f'{feed}/1', attribution='')
                       for feed in feeds for p in track()],
            statics=[AisStatic(MMSI, T0 + 1000, 'TEST BOAT', 'WTS1234', None, 30, 12, 6, 3, 3, 'A', 'open-waters')])

    def run_once(self, **options):
        worker = FakeWorker()
        process.run(REGION, worker, root=self.root, now_ms=self.now, **{'hook_table': {}, **options})
        return worker

    def test_trips_and_activity_come_from_the_open_waters_store(self):
        self.fill('aishub')
        body, = self.run_once(source='open-waters').posts('activity', 'trips')
        trip, = body['trips']
        self.assertEqual((body['source'], trip['source'], trip['rights'], trip['vessel_id']),
                         ('open-waters', 'open-waters', 'internal-only', VESSEL))
        self.assertEqual(trip['id'], id32(str(MMSI), trip['departed_at'], 'open-waters'))
        self.assertTrue(body['segments'] and body['events'])
        self.assertEqual({e['source'] for e in body['events']}, {'open-waters'})

    def test_a_report_two_feeds_heard_counts_once(self):
        self.fill('aishub')
        one = self.run_once(source='open-waters').posts('activity', 'trips')[0]['trips']
        self.fill('peer:example')
        self.assertEqual(self.run_once(source='open-waters', window=(T0, self.now)).posts('activity', 'trips')[0]['trips'], one)
        positions = list(OpenWatersFeed(self.root).read_positions(T0, self.now))
        self.assertEqual(len(positions), len(track()))
        self.assertEqual({p.source for p in positions}, {'open-waters'})

    def test_a_trip_both_feeds_heard_counts_once_in_the_aggregates(self):
        self.incumbent.write(positions=track())
        before = self.run_once().posts('activity', 'aggregates')
        self.assertTrue(before and before[0]['aggregates']['cells'])
        self.fill('aishub')
        self.assertEqual(self.run_once(source='open-waters').posts('activity', 'aggregates'), [], 'no cell changed')

    def test_a_vessel_is_matched_by_the_name_open_waters_sent(self):
        self.fill('aishub')
        seen = {}

        def hook(ctx):
            state = match.MatchState(ctx.state)
            match.scan(ctx, state)
            seen.update(static=state.statics()[MMSI], sighting=state.seen('2026-01-01')[MMSI])
            return {}
        self.run_once(source='open-waters', hook_table={'match': hook})
        self.assertEqual((seen['static'].name, seen['static'].call_sign, seen['static'].ship_type, seen['static'].source),
                         ('TEST BOAT', 'WTS1234', 30, 'open-waters'))
        self.assertGreater(seen['sighting'].positions_30d, 0)
        self.assertEqual(match.SOURCE_URLS['open-waters'], 'https://openwaters.io/ais/')

    def scan(self, source, now=None, state=None):
        """One matcher scan of ``source``'s store on the region's state file; the matcher's state after it."""
        opened = state or process.State(self.root / 'state.sqlite')
        if state is None:
            self.addCleanup(opened.close)
        ctx = process.Context(REGION, None, process.STORES[source](self.root), opened, self.root, now or self.now, source, 'run')
        mstate = match.MatchState(opened)
        match.scan(ctx, mstate)
        return mstate

    def test_a_switch_reads_what_open_waters_stored_before_it(self):
        other, day = MMSI + 1, 24 * HOUR
        old = [OpenWatersPosition(**{**vars(p), 'mmsi': m, 'ts': p.ts - back, 'source': 'aishub'}, station='s', attribution='')
               for m, back in ((MMSI, 0), (other, 9 * day)) for p in track()]
        OpenWatersStore(self.incumbent).write(positions=old, statics=[
            AisStatic(other, T0 - 9 * day, 'ONLY HERE', 'WTS9', None, 30, 12, 6, 3, 3, 'A', 'open-waters')])
        before = self.scan('aisstream')
        self.assertEqual((before.statics(), before.seen('2026-01-01')), ({}, {}), 'the old source heard neither boat')
        after = self.scan('open-waters', self.now + HOUR)
        self.assertEqual(after.statics()[other].name, 'ONLY HERE')
        self.assertEqual(set(after.seen('2026-01-01')), {MMSI, other})
        self.assertTrue(after.presence('2026-01-01')[other], 'harbour sightings too')
        # Back to aisstream: its own cursor stands, so nothing is read twice.
        self.assertEqual(self.scan('aisstream', self.now + HOUR).seen('2026-01-01'), after.seen('2026-01-01'))

    def test_a_newer_name_from_the_old_source_is_not_replaced_by_an_older_one(self):
        name = lambda ts, text, call, source: AisStatic(MMSI, ts, text, call, None, None, None, None, None, None, 'A', source)
        self.incumbent.write(statics=[name(T0 + HOUR, 'NEW NAME', None, 'aisstream')])
        OpenWatersStore(self.incumbent).write(statics=[name(T0, 'OLD NAME', 'WTS1234', 'open-waters')])
        self.scan('aisstream')
        static = self.scan('open-waters').statics()[MMSI]
        self.assertEqual((static.name, static.call_sign), ('NEW NAME', 'WTS1234'), 'the older one only fills the gap')

    def test_reports_both_sources_heard_are_counted_once(self):
        self.incumbent.write(positions=track())
        self.fill('aishub')
        once = self.scan('aisstream').seen('2026-01-01')[MMSI].positions_30d
        self.assertEqual(once, len(track()))
        self.assertEqual(self.scan('open-waters').seen('2026-01-01')[MMSI].positions_30d, once)

    def test_a_slice_is_never_counted_twice_by_a_retry_or_a_second_run(self):
        self.fill('aishub')
        crashed = process.State(self.root / 'state.sqlite')
        self.addCleanup(crashed.close)
        # A run that dies while it writes leaves neither counts nor cursor.
        with mock.patch.object(match.MatchState, '_merged', side_effect=RuntimeError('crash')), self.assertRaises(RuntimeError):
            self.scan('open-waters', state=crashed)
        self.assertIsNone(crashed.get('match_scanned_ms:open-waters'))
        # A second run finishes the whole scan while the first is about to write its first slice.
        rival = process.State(self.root / 'state.sqlite')
        self.addCleanup(rival.close)
        add, raced = match.MatchState.add, []

        def late(mstate, *args):
            if not raced:
                raced.append(True)
                self.scan('open-waters', state=rival)
            return add(mstate, *args)
        with mock.patch.object(match.MatchState, 'add', late):
            state = self.scan('open-waters', state=crashed)
        self.assertEqual(state.seen('2026-01-01')[MMSI].positions_30d, len(track()))
        self.assertEqual(self.scan('open-waters').seen('2026-01-01')[MMSI].positions_30d, len(track()))

    def test_a_state_from_before_the_change_keeps_its_counts_and_cursor(self):
        self.incumbent.write(positions=track())
        state = process.State(self.root / 'state.sqlite')
        state.db.executescript('CREATE TABLE match_days (mmsi INTEGER NOT NULL, day TEXT NOT NULL, positions INTEGER NOT NULL, PRIMARY KEY (mmsi, day))')
        state.db.execute("INSERT INTO match_days VALUES(?, ?, 5)", (MMSI, datetime.fromtimestamp(T0 / 1000, timezone.utc).date().isoformat()))
        state.db.execute('CREATE TABLE IF NOT EXISTS match_seen (mmsi INTEGER PRIMARY KEY, first_ms INTEGER NOT NULL, last_ms INTEGER NOT NULL, last_source TEXT)')
        state.db.execute("INSERT INTO match_seen VALUES(?, 1, 2, 'aisstream')", (MMSI,))
        state.put('match_scanned_ms', self.now - match.SETTLE_MS)
        state.close()
        for _ in range(2):
            self.assertEqual(self.scan('aisstream').seen('2026-01-01')[MMSI].positions_30d, 5, 'kept once, and nothing scanned again')

    def test_open_waters_ranks_after_aisstream_and_before_the_backfill(self):
        order = process.SOURCE_PRECEDENCE
        self.assertLess(order.index('aisstream'), order.index('open-waters'))
        self.assertLess(order.index('open-waters'), order.index('marinecadastre'))
        self.assertEqual(set(process.STORES) - set(order), set(), 'every source the processor reads has a rank')

    def test_the_scheduled_run_follows_the_regions_primary_source(self):
        self.fill('aishub')
        self.incumbent.write(positions=track())
        for primary, argv, expected in (('aisstream', [], 'aisstream'), ('open-waters', [], 'open-waters'),
                                        ('local-nmea', [], 'aisstream'), ('open-waters', ['--source', 'aisstream'], 'aisstream')):
            region, worker = replace(REGION, ais=replace(REGION.ais, source=primary, sources=(primary,))), FakeWorker()
            with self.subTest(primary=primary, argv=argv), \
                    mock.patch.object(process, 'load_region', return_value=region), \
                    mock.patch.object(process, 'Worker', return_value=worker), mock.patch.object(process, 'hooks', return_value={}), \
                    mock.patch.object(process, 'ais_root', return_value=self.root), mock.patch('builtins.print'), \
                    mock.patch.object(process.time, 'time', return_value=self.now / 1000):
                (self.root / 'state.sqlite').unlink(missing_ok=True)
                self.assertEqual(process.main(['--region', 'CA', *argv]), 0)
                self.assertEqual({t['source'] for b in worker.posts('activity', 'trips') for t in b['trips']}, {expected})


if __name__ == '__main__':
    unittest.main()
