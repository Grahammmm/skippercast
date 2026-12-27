"""GEFS cache reuse requires matching points for the same cycle and readable data (offline, synthetic)."""
from datetime import datetime, timedelta, timezone
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from skippercast.forecast import ensemble

CYCLE = datetime(2026, 9, 27, 0, tzinfo=timezone.utc)
NOW = datetime(2026, 9, 27, 5, tzinfo=timezone.utc)
OLDER = CYCLE - timedelta(hours=6)
LATEST_CYCLE = ensemble.latest_cycle
NAN, INF = float('nan'), float('inf')


class Collector:
    """Stands in for the GRIB collector: records calls, labels samples with the requested coordinates."""

    def __init__(self, fail=None):
        self.calls, self.fail = [], fail

    def __call__(self, cycle, points, http=None, workers=32, log=None):
        self.calls.append(list(points))
        if self.fail:
            raise RuntimeError(self.fail)
        samples = [{'latitude': lat, 'longitude': lon, 'grid': [lat, lon], 'distance_km': 0.0,
                    'wind_speed_10m': [[1.0]] * ensemble.MEMBERS, 'wind_gusts_10m': [[2.0]] * ensemble.MEMBERS} for lat, lon in points]
        return samples, {'messages': 7, 'missing': []}


class ReuseTests(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp())
        self.addCleanup(lambda: __import__('shutil').rmtree(self.tmp, ignore_errors=True))
        self.collector = Collector()
        for target, value in (('latest_cycle', lambda now, **_: CYCLE), ('collect', self.collector),
                              ('STEPS', (0,)), ('MEMBERS', 1)):
            patcher = patch.object(ensemble, target, value)
            patcher.start()
            self.addCleanup(patcher.stop)
        self.published = self.tmp / 'published'

    def build(self, regions, out='out', previous=True, force=False):
        return ensemble.build(self.tmp / out, self.published if previous else None, force, now=NOW,
                              regions=regions, log=lambda *_: None)

    def first(self, regions):
        status = self.build(regions, out='published', previous=False)
        self.assertEqual(status['state'], 'built')
        self.collector.calls.clear()

    def region_file(self, root, region_id='a'):
        return Path(self.tmp, root, 'ncep_gefs025', 'regions', f'{region_id}.json')

    def saved(self, root, region_id='a'):
        return [(p['latitude'], p['longitude']) for p in json.loads(self.region_file(root, region_id).read_text())['points']]

    def test_same_cycle_moved_point_rebuilds(self):
        self.first({'a': [(35.5, -121.0), (35.6, -121.1)]})
        status = self.build({'a': [(35.5, -121.0), (35.7, -121.1)]})
        self.assertEqual((status['status'], status['state']), ('ok', 'built'))
        self.assertEqual(len(self.collector.calls), 1)
        self.assertEqual(self.saved('out'), [(35.5, -121.0), (35.7, -121.1)])

    def test_same_cycle_reordered_added_removed_points_rebuild(self):
        base = [(35.5, -121.0), (35.6, -121.1)]
        cases = (('reorder', base, base[::-1]), ('append', base, base + [(35.7, -121.2)]), ('remove', base, base[:1]),
                 ('duplicate added', base, base + [base[0]]), ('duplicate removed', base + [base[0]], base))
        for name, prior, changed in cases:
            with self.subTest(name):
                shutil_rm(self.tmp)
                self.first({'a': prior})
                status = self.build({'a': changed})
                self.assertEqual(status['state'], 'built')
                self.assertEqual(len(self.collector.calls), 1)
                self.assertEqual(self.saved('out'), changed)  # order and multiplicity preserved
                self.collector.calls.clear()

    def test_identical_points_reuse_without_collection(self):
        self.first({'a': [(35.5, -121.0), (35.5, -121.0)], 'b': [(36, -122)]})
        before = self.region_file('published', 'b').read_bytes()
        status = self.build({'b': [(36.0, -122.0)], 'a': [(35.5, -121.0), (35.5, -121.0)]})
        self.assertEqual((status['status'], status['state']), ('ok', 'current'))
        self.assertEqual(self.collector.calls, [])
        self.assertEqual(self.region_file('out', 'b').read_bytes(), before)

    def test_unreadable_or_malformed_prior_points_rebuild(self):
        pt = {'latitude': 35.5, 'longitude': -121.0}
        cases = {
            'absent file': None,
            'broken json': '{not json',
            'not an object': '[]',
            'missing points': {},
            'points not a list': {'points': {'latitude': 35.5}},
            'too few': {'points': []},
            'too many': {'points': [pt, pt]},
            'point not object': {'points': [[35.5, -121.0]]},
            'missing lon': {'points': [{'latitude': 35.5}]},
            'missing lat': {'points': [{'longitude': -121.0}]},
            'string lat': {'points': [{'latitude': '35.5', 'longitude': -121.0}]},
            'string lon': {'points': [{'latitude': 35.5, 'longitude': '-121.0'}]},
            'bool lat': {'points': [{'latitude': True, 'longitude': -121.0}]},
            'bool lon': {'points': [{'latitude': 35.5, 'longitude': False}]},
            'nan': {'points': [{'latitude': NAN, 'longitude': -121.0}]},
            'inf': {'points': [{'latitude': 35.5, 'longitude': INF}]},
            'oversized int lat': {'points': [{'latitude': 10**400, 'longitude': -121.0}]},
            'oversized int lon': {'points': [{'latitude': 35.5, 'longitude': -(10**400)}]},
            'null': {'points': [{'latitude': None, 'longitude': -121.0}]},
        }
        for name, content in cases.items():
            with self.subTest(name):
                shutil_rm(self.tmp)
                self.first({'a': [(35.5, -121.0)]})
                path = self.region_file('published')
                if content is None:
                    path.unlink()
                else:
                    path.write_text(content if isinstance(content, str) else json.dumps(content))
                status = self.build({'a': [(35.5, -121.0)]})
                self.assertEqual((status['status'], status['state']), ('ok', 'built'))
                self.assertEqual(len(self.collector.calls), 1)
                self.assertEqual(self.saved('out'), [(35.5, -121.0)])
                self.collector.calls.clear()

    def test_unreadable_same_cycle_rebuilds_with_matching_points(self):
        points = {'a': [(35.5, -121.0)]}
        cases = {
            'initialization': lambda data: data.update(cycle=int(OLDER.timestamp())),
            'units': lambda data: data.update(units={'wind_speed_10m': 'kn'}),
            'empty time axis': lambda data: data.update(times=[]),
            'missing member': lambda data: data['points'][0]['wind_speed_10m'].pop(),
        }
        for name, damage in cases.items():
            with self.subTest(name):
                self.first(points)
                file = self.region_file('published')
                good = file.read_bytes()
                data = json.loads(good)
                damage(data)
                file.write_text(json.dumps(data))
                status = self.build(points)
                self.assertEqual((status.get('state'), status.get('cycle')), ('built', ensemble.stamp(CYCLE)))
                self.assertEqual(self.collector.calls, [points['a']])
                self.assertEqual(self.region_file('out').read_bytes(), good)

    def test_failed_same_cycle_repair_preserves_prior_in_place(self):
        points = {'a': [(35.5, -121.0)]}
        self.first(points)
        file = self.region_file('published')
        data = json.loads(file.read_text())
        data['times'] = []
        file.write_text(json.dumps(data))
        manifest = self.published / ensemble.MODEL_ID / 'manifest.json'
        before = file.read_bytes(), manifest.read_bytes()
        self.collector.fail = 'boom'
        status = self.build(points, out='published')
        self.assertEqual((status['status'], status['kept_previous']), ('failed', True))
        self.assertIn('boom', status['issue'])
        self.assertNotIn('state', status)
        self.assertEqual(self.collector.calls, [points['a']])
        self.assertEqual((file.read_bytes(), manifest.read_bytes()), before)

    def test_changed_points_failed_collection_is_failed_with_previous(self):
        self.first({'a': [(35.5, -121.0)]})
        before = self.region_file('published').read_bytes()
        self.collector.fail = 'boom'
        status = self.build({'a': [(35.9, -121.0)]})
        self.assertEqual((status['status'], status['kept_previous']), ('failed', True))
        self.assertIn('boom', status['issue'])
        self.assertNotIn('state', status)
        self.assertEqual(self.region_file('out').read_bytes(), before)
        self.assertEqual(self.saved('out'), [(35.5, -121.0)])  # old labels are not rewritten

    def test_force_rebuilds_identical_points(self):
        self.first({'a': [(35.5, -121.0)]})
        self.assertEqual(self.build({'a': [(35.5, -121.0)]}, force=True)['state'], 'built')
        self.assertEqual(len(self.collector.calls), 1)

    def test_changed_region_ids_still_rebuild(self):
        self.first({'a': [(35.5, -121.0)]})
        self.assertEqual(self.build({'a': [(35.5, -121.0)], 'b': [(36.0, -122.0)]})['state'], 'built')
        self.assertEqual(len(self.collector.calls), 1)

    def test_an_older_cycle_never_replaces_the_published_one(self):
        points = {'a': [(35.5, -121.0)]}
        # The same points, moved points and an added region: a changed map waits for the next run too.
        for regions in (points, {'a': [(35.9, -121.0)]}, {**points, 'b': [(36.0, -122.0)]}):
            for force in (False, True):
                with self.subTest(regions=regions, force=force):
                    shutil_rm(self.tmp)
                    self.first(points)
                    before = self.region_file('published').read_bytes()
                    with patch.object(ensemble, 'latest_cycle', lambda now, **_: OLDER):
                        status = self.build(regions, force=force)
                    self.assertEqual((status['status'], status['state'], status['cycle']), ('ok', 'current', ensemble.stamp(CYCLE)))
                    self.assertEqual(self.collector.calls, [])
                    self.assertEqual(self.region_file('out').read_bytes(), before)

    def test_gaps_that_the_app_can_show_allow_same_and_newer_cycle_reuse(self):
        # A point on land has no grid cell and no values. One missing member or gust leaves the rest usable.
        points = {'a': [(35.5, -121.0), (35.6, -120.0)]}
        with patch.object(ensemble, 'MEMBERS', 2):
            self.first(points)
            file = self.region_file('published')
            saved = json.loads(file.read_text())
            saved['points'][0].update(wind_speed_10m=[[None], [4.0]], wind_gusts_10m=[[None], [None]])
            saved['points'][1].update(grid=None, distance_km=None, wind_speed_10m=[[None]] * 2, wind_gusts_10m=[[None]] * 2)
            file.write_text(json.dumps(saved))
            for cycle in (CYCLE, OLDER):
                with self.subTest(cycle=cycle), patch.object(ensemble, 'latest_cycle', return_value=cycle):
                    status = self.build(points)
                    self.assertEqual((status['state'], status['cycle']), ('current', ensemble.stamp(CYCLE)))
                    self.assertEqual(self.collector.calls, [])

    def test_a_partly_published_newest_run_does_not_bring_back_an_older_one(self):
        # The control member of the newest run is up and the last one is not, so the search falls back six hours.
        points = {'a': [(35.5, -121.0)]}
        partial = lambda url: ensemble.cycle_prefix(OLDER) in url or url.startswith(ensemble.gefs_url(CYCLE, 0, 0))
        for force in (False, True):
            with self.subTest(force=force):
                shutil_rm(self.tmp)
                with patch.object(ensemble, 'MEMBERS', 2):
                    self.first(points)
                    with patch.object(ensemble, 'latest_cycle', LATEST_CYCLE):
                        self.assertEqual(LATEST_CYCLE(NOW, exists=partial), OLDER)
                        status = ensemble.build(self.tmp / 'out', self.published, force, now=NOW, regions=points, exists=partial,
                                                log=lambda *_: None)
                self.assertEqual((status['state'], status['cycle']), ('current', ensemble.stamp(CYCLE)))
                self.assertEqual(self.collector.calls, [])

    def test_an_older_cycle_replaces_a_damaged_or_future_one(self):
        # Nothing usable is published, so an older run is better than none.
        points = {'a': [(35.5, -121.0)], 'b': [(36.0, -122.0), (36.1, -122.1)]}
        start = int(CYCLE.timestamp())
        region = {  # name: what to change in region b's file; a function changes its last point
            'other run': {'cycle': 1}, 'no run': {'cycle': None},
            'no points': {'points': []}, 'points missing': {'points': None}, 'point not an object': {'points': [[36.0, -122.0]]},
            'members': {'members': 30}, 'no members': {'members': None}, 'units': {'units': {'wind_speed_10m': 'kn'}}, 'no units': {'units': None},
            'no times': {'times': []}, 'times missing': {'times': None}, 'late first time': {'times': [start + 3600]},
            'uneven times': {'times': [start, start + 3600]}, 'times are text': {'times': [str(start)]},
            'no wind': lambda p: p.pop('wind_speed_10m'), 'no gusts': lambda p: p.pop('wind_gusts_10m'),
            'wind is null': lambda p: p.update(wind_speed_10m=None), 'a member short': lambda p: p.update(wind_speed_10m=[]),
            'an hour short': lambda p: p.update(wind_gusts_10m=[[]]), 'only empty values': lambda p: p.update(wind_speed_10m=[[None]]),
            'values are text': lambda p: p.update(wind_speed_10m=[['1.0']]), 'no grid': lambda p: p.pop('grid'),
            'no latitude': lambda p: p.pop('latitude'), 'longitude is text': lambda p: p.update(longitude='-122.1')}
        manifest = {'no meta': {'meta': None}, 'meta is a list': {'meta': [1]}, 'other model': {'model': 'gfs_global'}, 'no model': {'model': None},
                    'meta of another run': {'meta': {'last_run_initialisation_time': 1}}, 'upstream is a list': {'upstream': [1]},
                    'newer than its files': {'cycle': start + 3600}}

        def damaged(path, change):
            document = json.loads(path.read_text())
            change(document['points'][-1]) if callable(change) else document.update(change)
            path.write_text(json.dumps(document))

        cases = {'absent': lambda file, _: file.unlink(), 'broken': lambda file, _: file.write_text('{not json'),
                 'not an object': lambda file, _: file.write_text('[]'),
                 **{name: lambda file, _, change=change: damaged(file, change) for name, change in region.items()},
                 **{name: lambda _, file, change=change: damaged(file, change) for name, change in manifest.items()}}
        for name, damage in cases.items():
            for force in (False, True):
                with self.subTest(name, force=force):
                    shutil_rm(self.tmp)
                    self.first(points)
                    damage(self.region_file('published', 'b'), self.published / 'ncep_gefs025' / 'manifest.json')
                    with patch.object(ensemble, 'latest_cycle', lambda now, **_: OLDER):
                        status = self.build(points, force=force)
                    self.assertEqual((status.get('state'), status.get('cycle')), ('built', ensemble.stamp(OLDER)))
        shutil_rm(self.tmp)
        future = NOW + timedelta(hours=7)
        with patch.object(ensemble, 'latest_cycle', lambda now, **_: future):
            self.first({'a': [(35.5, -121.0)]})
        self.assertEqual(self.build({'a': [(35.5, -121.0)]})['cycle'], ensemble.stamp(CYCLE))


def shutil_rm(root):
    import shutil
    for child in Path(root).iterdir():
        shutil.rmtree(child, ignore_errors=True)


if __name__ == '__main__':
    unittest.main()
