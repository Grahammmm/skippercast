"""Open Waters after the cutover (AGE-5531): names, call signs and types are kept, and trips, activity and matching read its store.

Everything is synthetic and offline: a fake socket, a made-up MMSI (999xxxxxx) and a fake Worker. Frames follow the
event documented at https://openwaters.io/api/ais/ (read 2026-12-22), which has no ``attribution`` field.
"""
import asyncio
from contextlib import closing
from dataclasses import replace
from datetime import datetime, timezone
import json
from pathlib import Path
import tempfile
import unittest
from unittest import mock
from zoneinfo import ZoneInfo

from skippercast.fleet.ais import label, match, process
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


def local_day(ms):
    """The region-local day a scan files this time under."""
    return datetime.fromtimestamp(ms / 1000, ZoneInfo(REGION.timezone)).date().isoformat()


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

    def both(self, mine, theirs):
        """aisstream's store and the Open Waters store, each with its own ``(seconds after T0, metres north)`` reports."""
        at = lambda s, north, cls, **more: cls(**{**vars(track()[0]), 'ts': T0 + round(s * 1000), 'lat': 35.36 + north / 111_200, **more})
        self.incumbent.write(positions=[at(s, n, AisPosition) for s, n in mine])
        OpenWatersStore(self.incumbent).write(positions=[at(s, n, OpenWatersPosition, source='aishub', station='s', attribution='')
                                                         for s, n in theirs])

    def test_a_report_both_sources_heard_counts_once_and_every_other_report_counts(self):
        alike = [(0, 0), (30, 50), (60, 100)]
        moored = [(s, 0) for s in (0, 180, 360)]
        for name, mine, theirs, expected in (
                ('identical', alike, alike, 3),
                ('stamped seconds apart, rounded differently', alike, [(s + 4, n + .5) for s, n in alike], 3),
                ('disjoint', [(0, 0), (30, 50)], [(300, 400), (330, 450)], 4),
                ('interleaved', [(0, 0), (60, 100)], [(30, 50), (90, 150)], 4),
                ('partly shared', alike, [(62, 100), (90, 150)], 4),
                ('one of two reports from a still boat', [(0, 0)], [(2, 0), (40, 0)], 2),
                ('a still boat, both heard all', moored, [(s + 3, 0) for s, _ in moored], 3),
                ('the same place much later', [(0, 0)], [(180, 0)], 2)):
            for order in (('aisstream', 'open-waters'), ('open-waters', 'aisstream')):
                with self.subTest(name=name, order=order), tempfile.TemporaryDirectory() as tmp:
                    self.root = Path(tmp) / 'CA' / 'ais'
                    self.incumbent = AisStore(self.root)
                    self.both(mine, theirs)
                    for source in (*order, order[0]):
                        with closing(process.State(self.root / 'state.sqlite')) as state:
                            seen = self.scan(source, state=state).seen('2026-01-01')
                    self.assertEqual(seen[MMSI].positions_30d, expected)

    def test_a_shared_report_on_a_slice_edge_counts_once_whichever_source_reads_it_first(self):
        first = self.now - match.SETTLE_MS - int(REGION.thresholds['retention']['discovery_days']) * 24 * HOUR
        edge = (first + 4 * match.SCAN_SLICE_MS * 5 - T0) / 1000     # a slice of both scans ends here
        self.both([(edge - 1, 0)], [(edge + 1, 0)])
        # Each scan has read up to between the two stamps when the other one starts.
        middle = T0 + round(edge * 1000) + match.SETTLE_MS
        for now in (middle, middle + HOUR):
            for source in ('aisstream', 'open-waters'):
                state = self.scan(source, now)
        self.assertEqual(state.seen('2026-01-01')[MMSI].positions_30d, 1)

    def test_a_report_the_other_source_never_scanned_is_counted(self):
        day = 24 * HOUR
        self.both([(-20 * day / 1000, 0)], [(-20 * day / 1000, 0)])     # before aisstream's first scan looked
        self.assertEqual(self.scan('aisstream').seen('2026-01-01'), {})
        self.assertEqual(self.scan('open-waters').seen('2026-01-01')[MMSI].positions_30d, 1)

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

    def test_counts_survive_the_upgrade_and_a_rollback(self):
        """The earlier processor reads ``match_days`` and ``match_scanned_ms``; both must stay as it left and expects them."""
        def as_before():
            with closing(process.State(self.root / 'state.sqlite')) as state:
                return (state.db.execute('SELECT mmsi, SUM(positions) FROM match_days WHERE day>=? GROUP BY mmsi',
                                         ('2026-01-01',)).fetchall(), state.get('match_scanned_ms'))
        self.both([(0, 0), (60, 100)], [(1, 0), (90, 150), (120, 200)])
        cursor = self.now - match.SETTLE_MS
        with closing(process.State(self.root / 'state.sqlite')) as state:   # as the earlier processor leaves it: 2 counted
            state.db.executescript("""CREATE TABLE match_days (mmsi INTEGER NOT NULL, day TEXT NOT NULL, positions INTEGER NOT NULL,
              PRIMARY KEY (mmsi, day));
              CREATE TABLE match_seen (mmsi INTEGER PRIMARY KEY, first_ms INTEGER NOT NULL, last_ms INTEGER NOT NULL, last_source TEXT);""")
            state.db.execute('INSERT INTO match_days VALUES(?,?,2)', (MMSI, local_day(T0)))
            state.db.execute('INSERT INTO match_days VALUES(?,?,1)', (MMSI + 1, local_day(T0 - 24 * HOUR)))   # it had begun by then
            state.db.execute("INSERT INTO match_seen VALUES(?,?,?,'aisstream')", (MMSI, T0, T0 + 60_000))
            state.put('match_scanned_ms', cursor)
        self.assertEqual(self.scan('aisstream').seen('2026-01-01')[MMSI].positions_30d, 2, 'upgrade: kept, nothing read again')
        self.assertEqual(as_before(), ([(MMSI, 2), (MMSI + 1, 1)], cursor))
        self.assertEqual(self.scan('open-waters').seen('2026-01-01')[MMSI].positions_30d, 4, 'the switch adds its own two')
        self.assertEqual(as_before(), ([(MMSI, 4), (MMSI + 1, 1)], cursor), 'rollback: every count is there, and its own cursor')
        self.assertEqual(self.scan('open-waters').seen('2026-01-01')[MMSI].positions_30d, 4, 'and upgrading again adds nothing')

    def earlier(self, state, sightings, names=()):
        """The state file as the earlier processor leaves it: one count for each ``(mmsi, ts)``, and no scan start.

        ``names`` are statics it filled in for the watch list. They are sightings too, but no position was scanned then."""
        match.MatchState(state)
        for mmsi, ts in sightings:
            state.db.execute('INSERT INTO match_days VALUES(?,?,1)', (mmsi, local_day(ts)))
        for mmsi, ts in (*sightings, *names):
            state.db.execute("INSERT INTO match_seen VALUES(?,?,?,'aisstream')", (mmsi, ts, ts))
        state.put('match_scanned_ms', self.now - match.SETTLE_MS)

    def test_a_switch_from_the_earlier_processor_counts_reports_from_before_it_started(self):
        day, other = 24 * HOUR, MMSI + 1
        old, new = -20 * day / 1000, -5 * day / 1000        # it started seven days ago: it counted the second one only
        # A name filled in from before that scan is no sign of what the scan read.
        for first, names in ((f, n) for f in ('open-waters', 'aisstream') for n in ((), ((MMSI + 2, T0 - 25 * day),))):
            # The switch may come at once or after a run on the old source.
            with self.subTest(first=first, names=names), tempfile.TemporaryDirectory() as tmp:
                self.root = Path(tmp) / 'CA' / 'ais'
                self.incumbent = AisStore(self.root)
                self.both([(old, 0), (new, 0)], [(old + 2, 0), (new + 2, 0)])
                with closing(process.State(self.root / 'state.sqlite')) as state:
                    # Another boat's count shows how far back that scan had read.
                    self.earlier(state, [(other, T0 - 7 * day), (MMSI, T0 - 5 * day)], names)
                    for source in (first, 'open-waters', 'aisstream', 'open-waters'):
                        seen = self.scan(source, state=state).seen('2026-01-01')
                        if source == 'open-waters':
                            self.assertEqual(seen[MMSI].positions_30d, 2, 'each report once, the old one included')
                    begun = state.get('match_scanned_from:aisstream')
                    self.assertEqual((local_day(begun - 1), local_day(begun)), (local_day(T0 - 7 * day), local_day(T0 - 6 * day)), 'the end of its first day')

    def test_a_report_from_the_earlier_scans_first_day_may_count_twice_but_never_goes_missing(self):
        self.both([(0, 0)], [(2, 0)])
        with closing(process.State(self.root / 'state.sqlite')) as state:
            self.earlier(state, [(MMSI, T0)])       # the hour it began that day is not known
            self.assertEqual(self.scan('open-waters', state=state).seen('2026-01-01')[MMSI].positions_30d, 2)

    def test_an_earlier_scan_whose_start_cannot_be_known_never_hides_a_report(self):
        day = 24 * HOUR
        with closing(process.State(self.root / 'state.sqlite')) as state:
            # Open Waters ran first, then a rollback let the earlier processor scan aisstream.
            self.scan('open-waters', now=T0 - HOUR, state=state)
            self.earlier(state, [(MMSI + 1, T0 - 25 * day)])
            self.both([(0, 0)], [(2, 0)])
            self.assertEqual(self.scan('open-waters', state=state).seen('2026-01-01')[MMSI].positions_30d, 1)
        with closing(process.State(Path(self.root) / 'nothing.sqlite')) as state:   # it ran but heard nothing at all
            self.earlier(state, [])
            self.assertEqual(self.scan('open-waters', state=state).seen('2026-01-01')[MMSI].positions_30d, 1)

    def test_label_export_follows_the_regions_primary_source(self):
        self.fill('station:example')
        for primary, vessels in (('open-waters', 1), ('aisstream', 0), ('local-nmea', 0)):
            region = replace(REGION, ais=replace(REGION.ais, source=primary, sources=(primary,)))
            out = self.root / primary
            with self.subTest(primary=primary), mock.patch.object(label, '_out_dir', return_value=out):
                counts = label.export(region, 'out', root=self.root, now_ms=self.now)
                self.assertEqual((counts['vessels'], bool(counts['written'])), (vessels, bool(vessels)))

    def test_open_waters_ranks_after_aisstream_and_before_the_backfill(self):
        order = process.SOURCE_PRECEDENCE
        self.assertLess(order.index('aisstream'), order.index('open-waters'))
        self.assertLess(order.index('open-waters'), order.index('marinecadastre'))
        self.assertEqual(set(process.STORES) - set(order), set(), 'every source the processor reads has a rank')

    LIVE, DEAD = '2026-10-05T11:59:00Z', '2026-10-05T06:00:00Z'

    def region(self, primary):
        return replace(REGION, ais=replace(REGION.ais, source=primary, sources=(primary,)))

    def beat(self, source='aisstream', **changes):
        """The listener's file: its own clock is live, whatever its feeds say."""
        self.root.mkdir(parents=True, exist_ok=True)
        (self.root / 'heartbeat.json').write_text(json.dumps({'source': source, 'written_at': self.LIVE, 'started_at': self.DEAD,
            'connected': True, 'paused': False, 'last_message_at': self.LIVE, 'messages_per_min': 40.0, **changes}))

    def health(self, primary, **options):
        """What one run for a region with this trip feed tells the health check: (last message, connected, paused)."""
        worker = FakeWorker()
        process.run(self.region(primary), worker, root=self.root, now_ms=self.now, hook_table={}, **options)
        sent = worker.posts('heartbeat')[0]['heartbeat']
        return sent.get('last_message_at'), sent['connected'], sent['paused']

    def test_the_health_clock_is_the_trip_feeds_own_and_never_another_feeds(self):
        live, dead, unknown = (self.LIVE, True, False), (self.DEAD, False, False), (None, False, False)
        a = {'connected': False, 'messages': 5, 'reconnects': 0, 'last_message_at': self.DEAD}
        w = {'connected': True, 'messages': 9, 'reconnects': 0, 'last_message_at': self.LIVE}
        both = {'aisstream': a, 'open-waters': w}
        for name, primary, changes, expected in (
                ('one feed, the trip feed', 'aisstream', {}, live),
                ('one feed, the trip feed is Open Waters', 'open-waters', {'source': 'open-waters'}, live),
                ('one feed, not the trip feed', 'open-waters', {}, unknown),
                ('one feed after a roll back', 'aisstream', {'source': 'open-waters'}, unknown),
                ('one paused feed, not the trip feed', 'open-waters', {'paused': True}, unknown),
                ('one feed without a name', 'aisstream', {'source': None}, unknown),
                ('two feeds', 'aisstream', {'sources': both}, dead),
                ('two feeds, the live one', 'open-waters', {'sources': both}, live),
                ('two feeds without the trip feed', 'open-waters', {'sources': {'aisstream': w, 'datalastic': w}}, unknown),
                ('no feeds', 'aisstream', {'sources': {}}, unknown),
                ('broken feeds', 'aisstream', {'sources': 'broken'}, unknown),
                ('null feeds', 'aisstream', {'sources': None}, unknown),
                ('a broken trip feed', 'aisstream', {'sources': {**both, 'aisstream': 'broken'}}, unknown),
                ('a trip feed that never spoke', 'open-waters', {'sources': {**both, 'open-waters': {'connected': True, 'last_message_at': None}}}, (None, True, False))):
            with self.subTest(name):
                self.beat(**changes)
                self.assertEqual(self.health(primary), expected)

    def test_a_feeds_own_pause_still_counts(self):
        self.beat(paused=True, connected=False)
        self.assertEqual(self.health('aisstream'), (self.LIVE, False, True))

    def test_a_manual_run_of_another_feed_never_changes_the_shared_health_record(self):
        self.fill('aishub')     # Open Waters has rows; aisstream, the trip feed, is silent
        self.beat(sources={'aisstream': {'connected': False, 'last_message_at': self.DEAD}, 'open-waters': {'connected': True, 'last_message_at': self.LIVE}})
        region = self.region('aisstream')
        for order in ((None, 'open-waters'), ('open-waters', None), ('marinecadastre', None, 'open-waters')):
            worker = FakeWorker()
            for source in order:
                process.run(region, worker, root=self.root, now_ms=self.now, hook_table={}, source=source)
            with self.subTest(order=order):
                posts = worker.posts('heartbeat')
                self.assertEqual(len(posts), len(order))
                for post in posts:
                    self.assertEqual((post['heartbeat']['last_message_at'], post['heartbeat']['connected']), (self.DEAD, False))
                    self.assertEqual((post['messages_24h'], sum(h['messages'] for h in post['hours'])), (0, 0), 'the counts are the trip feed\'s too')
                self.assertEqual(len(worker.posts('activity', 'processed')), 1, 'only the scheduled run says trips were processed')

    def test_a_file_from_before_a_restart_with_another_feed_is_unknown_until_the_new_listener_writes(self):
        self.beat(reconnects=7)
        self.assertEqual(self.health('aisstream'), (self.LIVE, True, False))
        self.assertEqual(self.health('open-waters'), (None, False, False), 'the config has switched, the file has not')
        self.beat('open-waters', started_at=self.LIVE, last_message_at=None, connected=False)
        self.assertEqual(self.health('open-waters'), (None, False, False), 'restarted, nothing heard yet')
        self.beat('open-waters', started_at=self.LIVE)
        self.assertEqual(self.health('open-waters'), (self.LIVE, True, False))
        # The same feed restarted: an old file keeps its old times, so the check goes stale by age.
        self.beat('open-waters', written_at=self.DEAD, last_message_at=self.DEAD)
        self.assertEqual(self.health('open-waters')[0], self.DEAD)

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
                    mock.patch('skippercast.fleet.erase.run', return_value={}), \
                    mock.patch.object(process.time, 'time', return_value=self.now / 1000):
                (self.root / 'state.sqlite').unlink(missing_ok=True)
                self.assertEqual(process.main(['--region', 'CA', *argv]), 0)
                self.assertEqual({t['source'] for b in worker.posts('activity', 'trips') for t in b['trips']}, {expected})


if __name__ == '__main__':
    unittest.main()
