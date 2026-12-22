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
