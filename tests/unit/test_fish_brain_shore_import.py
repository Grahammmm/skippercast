"""Fish Brain wave 2 public shore importer (scripts/advisor/import-fish-brain-shore.py; AGE-2378, WAVE2-PLAN.md slice a).

The importer reads saved public responses that are not committed, so these tests drive its place logic with a small
synthetic coast. Contracts: a place keeps only original ESI vertices of beach or natural rocky runs near an open public
approach; riprap and closed approaches never make a place; a long walk from a dune car park reaches its beach but never
crosses a bay to another shore; the hand-reviewed beaches are never indexed twice; approaches sharing a run become one
place; access keeps factual fields only and says it was not reviewed by hand; a saved response must match its receipt.
Offline.
"""
import hashlib
import importlib.util
import json

import pytest

from tests._support import ROOT

spec = importlib.util.spec_from_file_location('fb_shore_import', ROOT / 'scripts/advisor/import-fish-brain-shore.py')
imp = importlib.util.module_from_spec(spec)
spec.loader.exec_module(imp)

LAT = 35.0
M_LAT, M_LON = 1 / 110_540, 1 / 91_190   # degrees per metre at 35 N (close enough for the importer's metres())


def at(x_m, y_m, lon0=-120.6):
    """[lon, lat] x metres east and y metres north of (lon0, 35 N)."""
    return [round(lon0 + x_m * M_LON, 7), round(LAT + y_m * M_LAT, 7)]


def run(oid, x, ys, esi='3A', seaward=''):
    """A north-south ESI run at x metres east, one vertex per y."""
    return {'type': 'Feature', 'geometry': {'type': 'LineString', 'coordinates': [at(x, y) for y in ys]},
            'properties': {'OBJECTID': oid, 'ESI': esi, 'Seaward_shoretype1': seaward, 'LINE': 'S'}}


def approach(oid, name, x, y, sandy='No', closed=' '):
    return {'type': 'Feature', 'geometry': {'type': 'Point', 'coordinates': at(x, y)},
            'properties': {'OBJECTID': oid, 'Name': name, 'O_PUBLIC': 'Yes', 'AccessType': 'Beach Access', 'Archived': ' ',
                           'Date_Closd': closed, 'ClosureCom': ' ', 'SNDY_BEACH': sandy, 'Description': 'private words',
                           'PHONE_NMBR': '555', 'Photo_1': 'x.jpg'}}


STEP = list(range(0, 1001, 100))


@pytest.fixture
def coast(tmp_path):
    (tmp_path / 'regions/morro-bay').mkdir(parents=True)
    (tmp_path / 'catalog/shore-habitat').mkdir(parents=True)
    (tmp_path / imp.REGION_JSON).write_text(json.dumps({'forecast_points': [
        {'id': 'north', 'name': 'North point', 'latitude': LAT + 20_000 * M_LAT, 'longitude': -120.6},
        {'id': 'south', 'name': 'South point', 'latitude': LAT, 'longitude': -120.6},
        {'id': 'offshore-0-0', 'name': 'Offshore', 'latitude': LAT, 'longitude': -121.0, 'offshore': True}]}))
    reviewed_run = [at(0, 30_000 + y) for y in STEP]
    (tmp_path / imp.REVIEWED).write_text(json.dumps({'type': 'FeatureCollection', 'features': [
        {'type': 'Feature', 'geometry': {'type': 'LineString', 'coordinates': reviewed_run},
         'properties': {'id': 'reviewed-beach', 'access': [{'id': 'ccc-90'}]}}]}))
    noaa = {'type': 'FeatureCollection', 'features': [
        run(1, 0, STEP),                                            # open sand beach beside approaches 11 and 12
        run(2, 0, [5_000 + y for y in STEP], esi='6B'),             # riprap: never a place
        run(3, 0, [10_000 + y for y in STEP], esi='8B'),            # harbour wall nearest the bay approach
        run(4, 500, [10_000 + y for y in STEP]),                    # sand across the bay, 500 m away
        run(5, 0, [15_000 + y for y in STEP]),                      # dune beach 1 km from its car park
        run(6, 0, [30_000 + y for y in STEP]),                      # the reviewed beach's own vertices
        run(7, 0, [40_000 + y for y in STEP], esi='5/2A', seaward='2A: Exposed, wave-cut platforms in bedrock'),
    ]}
    access = {'type': 'FeatureCollection', 'features': [
        approach(11, 'North Stairs', -100, 800), approach(12, 'South Stairs', -100, 300),
        approach(13, 'Riprap Overlook', -100, 5_500),
        approach(14, 'Harbour Front', -100, 10_500, sandy='Yes'),
        approach(15, 'Dune Car Park', -1_000, 15_500, sandy='Yes'),
        approach(16, 'Reviewed Beach Path', -100, 30_500),
        approach(17, 'Closed Stairs', -100, 40_300, closed='2020-01-01'),
        approach(18, 'Platform Path', -100, 40_700),
    ]}
    receipts = {'noaa': {'url': imp.URLS['noaa'], 'fetchedAt': '2026-12-09T15:00:00.000Z', 'responseSha256': 'x', 'bytes': 1},
                'access': {'url': imp.URLS['access'], 'fetchedAt': '2026-12-09T15:00:01.000Z', 'responseSha256': 'y', 'bytes': 1}}
    return tmp_path, {'noaa': noaa, 'access': access}, receipts


def test_places_follow_open_approaches_to_beach_or_natural_rock_runs(coast):
    root, bodies, receipts = coast
    doc = imp.build(bodies, receipts, root=root)
    by = {f['properties']['id']: f['properties'] for f in doc['features']}
    assert sorted(by) == ['dune-car-park', 'north-stairs-to-south-stairs', 'platform-path']
    assert by['north-stairs-to-south-stairs']['name'] == 'North Stairs to South Stairs', 'approaches on one run make one place'
    assert [a['id'] for a in by['north-stairs-to-south-stairs']['access']] == ['ccc-11', 'ccc-12']
    assert by['platform-path']['substrate'] == 'rocky', 'the seaward class decides the kind'
    assert by['platform-path']['shoreClass'].startswith('NOAA ESI 2A')
    assert [a['id'] for a in by['platform-path']['access']] == ['ccc-18'], 'a closed approach adds nothing'
    assert by['dune-car-park']['sourceObjectIds'] == [5], 'a dune car park reaches its own beach'
    assert all(4 not in p['sourceObjectIds'] for p in by.values()), 'a long reach never crosses a bay to another shore'
    assert all(2 not in p['sourceObjectIds'] and 6 not in p['sourceObjectIds'] for p in by.values()), 'no riprap, no reviewed beach twice'


def test_kept_vertices_are_original_and_access_is_factual_and_unreviewed(coast):
    root, bodies, receipts = coast
    doc = imp.build(bodies, receipts, root=root)
    originals = {tuple(c) for f in bodies['noaa']['features'] for c in f['geometry']['coordinates']}
    for f in doc['features']:
        p = f['properties']
        assert all(tuple(c) in originals for line in f['geometry']['coordinates'] for c in line), p['id']
        assert all(len(line) >= 2 for line in f['geometry']['coordinates'])
        assert p['accessReviewed'] is False
        for a in p['access']:
            assert sorted(a) == ['checkedAt', 'coordinates', 'id', 'name', 'note', 'publicAccess'], p['id']
            assert a['checkedAt'] == receipts['access']['fetchedAt']
    text = imp.render(doc)
    assert 'private words' not in text and '555' not in text and 'x.jpg' not in text
    assert {f['properties']['forecastPoint']['id'] for f in doc['features']} <= {'north', 'south'}, 'never an offshore point'
    assert doc['builtAt'] == receipts['access']['fetchedAt'], 'dated by the source fetch, not the build clock'
    assert imp.render(imp.build(bodies, receipts, root=root)) == text, 'deterministic'


def test_a_saved_response_must_match_its_receipt(tmp_path):
    body = b'{"type": "FeatureCollection", "features": []}'
    receipts = {k: {'url': u, 'fetchedAt': '2026-12-09T15:00:00.000Z', 'responseSha256': hashlib.sha256(body).hexdigest(), 'bytes': len(body)}
                for k, u in imp.URLS.items()}
    for k in imp.URLS:
        (tmp_path / f'{k}.json').write_bytes(body)
    (tmp_path / 'receipts.json').write_text(json.dumps(receipts))
    bodies, kept = imp.load(tmp_path)
    assert bodies['noaa']['features'] == [] and kept['access']['bytes'] == len(body)
    (tmp_path / 'access.json').write_bytes(body + b' ')
    with pytest.raises(SystemExit):
        imp.load(tmp_path)
    receipts['noaa']['url'] = imp.URLS['noaa'] + '&x=1'
    (tmp_path / 'access.json').write_bytes(body)
    (tmp_path / 'receipts.json').write_text(json.dumps(receipts))
    with pytest.raises(SystemExit):
        imp.load(tmp_path)
