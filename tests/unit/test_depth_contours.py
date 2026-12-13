"""Shelf depth contours (CI6-13): the tracer, the check, the overview and the publish step, offline."""
import json
import subprocess
import sys

import pytest

from skippercast.platform import depth_contours as dc
from skippercast.platform.contracts import OWNER_DISPLAY_BASIS
from tests._support import ROOT

REGION = {'id': 'test-bay', 'bounds': [-121.2, 35.0, -120.7, 35.6],
          'source_bindings': {'bathymetry': ['survey-a', 'survey-b']}}
SOURCES = {
    'survey-a': {'review_status': 'approved', 'needs': ['bathymetry'], 'reviewed_at': '2026-09-26T00:00:00Z'},
    'survey-b': {'review_status': 'approved', 'needs': ['bathymetry'], 'reviewed_at': '2026-10-01'},
    'survey-c': {'review_status': 'candidate', 'needs': ['bathymetry'], 'reviewed_at': '2026-10-01'},
}
SHA = 'a' * 64


def collection(features=None, sources=('survey-a',)):
    features = features if features is not None else [
        {'type': 'Feature', 'id': 'survey-a-30ft', 'geometry': {'type': 'MultiLineString', 'coordinates': [[[-121.0, 35.2], [-120.95, 35.25], [-120.9, 35.3]]]},
         'properties': {'kind': 'contour', 'depth_ft': 30, 'index': False, 'source_id': 'survey-a', 'survey_date': '2008', 'vertical_datum': dc.UNVERIFIED_DATUM}},
        {'type': 'Feature', 'id': 'survey-a-150ft', 'geometry': {'type': 'LineString', 'coordinates': [[-121.1, 35.2], [-121.05, 35.3]]},
         'properties': {'kind': 'contour', 'depth_ft': 150, 'index': True, 'source_id': 'survey-a', 'survey_date': '2008', 'vertical_datum': dc.UNVERIFIED_DATUM}},
        {'type': 'Feature', 'id': 'survey-a-edge', 'geometry': {'type': 'MultiLineString', 'coordinates': [[[-121.15, 35.1], [-121.15, 35.5]]]},
         'properties': {'kind': 'survey-edge', 'source_id': 'survey-a', 'survey_date': '2008', 'vertical_datum': dc.UNVERIFIED_DATUM}},
    ]
    return {'type': 'FeatureCollection', 'schema_version': dc.SCHEMA_VERSION, 'features': features, 'provenance': {
        'region_id': 'test-bay', 'units': 'ft', 'interval_ft': dc.INTERVAL_FT, 'index_ft': dc.INDEX_FT, 'shelf_limit_ft': dc.SHELF_LIMIT_FT,
        'bounds': REGION['bounds'], 'features': len(features),
        'sources': [{'source_id': s, 'sha256': SHA, 'survey_date': '2008', 'vertical_datum': dc.UNVERIFIED_DATUM} for s in sources]}}


def test_levels_are_interval_multiples_on_the_shelf():
    assert dc.levels(0, 100) == [30, 60, 90]
    assert dc.levels(31, 61) == [60]
    assert dc.levels(550, 900) == [570, 600], 'never past the shelf limit'
    assert dc.levels(0, 20) == []


def test_trace_a_slope_gives_one_straight_line_per_depth():
    # Depth rises 10 ft per column: the 30 ft line crosses each row halfway between columns 2 and 4.
    grid = [[c * 10 + 5 for c in range(8)] for _ in range(4)]
    lines = dc.trace(grid, [30, 60])
    assert len(lines[30]) == 1 and len(lines[60]) == 1
    xs = {round(x, 6) for x, _ in lines[30][0]}
    assert xs == {2.5}, 'linear interpolation along the edge'
    assert sorted(y for _, y in lines[30][0]) == [0, 1, 2, 3], 'the line spans every row'


def test_trace_stops_at_a_gap_and_never_bridges_it():
    grid = [[c * 10 + 5 for c in range(8)] for _ in range(5)]
    grid[2] = [None] * 8
    lines = dc.trace(grid, [30])[30]
    assert len(lines) == 2, 'one line above the gap row, one below'
    for line in lines:
        ys = [y for _, y in line]
        assert not (min(ys) < 2 < max(ys)), 'no line runs through the missing row'
        assert 2 not in ys


def test_trace_a_pit_is_a_closed_ring_and_a_saddle_splits_by_the_mean():
    pit = [[0, 0, 0], [0, 50, 0], [0, 0, 0]]
    ring = dc.trace(pit, [30])[30]
    assert len(ring) == 1 and ring[0][0] == ring[0][-1] and len(ring[0]) == 5
    # Opposite corners deep: mean 40 >= 30, so the deep corners join through the centre and two lines cut off the shallow ones.
    saddle = [[50, 10], [10, 70]]
    lines = dc.trace(saddle, [30])[30]
    assert len(lines) == 2 and all(len(line) == 2 for line in lines)


def test_check_accepts_a_complete_contour_set():
    dc.check_contours(collection(), REGION, SOURCES)


@pytest.mark.parametrize('edit, message', [
    (lambda c: c['provenance'].update(region_id='other'), 'not its FeatureCollection'),
    (lambda c: c['provenance'].update(units='m'), 'feet'),
    (lambda c: c['provenance'].update(interval_ft=20), 'incomplete provenance'),
    (lambda c: c['provenance'].update(features=99), 'incomplete provenance'),
    (lambda c: c['provenance']['sources'][0].update(sha256='nope'), 'grid hash'),
    (lambda c: c['provenance']['sources'][0].update(vertical_datum=''), 'datum'),
    (lambda c: c['features'][0]['properties'].update(vertical_datum='MLLW'), 'survey date or datum'),
    (lambda c: c['features'][0]['properties'].update(survey_date='2019'), 'survey date or datum'),
    (lambda c: c['features'][0]['properties'].update(depth_ft=45), 'shelf contour'),
    (lambda c: c['features'][0]['properties'].update(depth_ft=630), 'shelf contour'),
    (lambda c: c['features'][1]['properties'].update(index=False), 'shelf contour'),
    (lambda c: c['features'][0]['properties'].update(kind='sounding'), 'unlisted source'),
    (lambda c: c['features'][0].update(geometry={'type': 'LineString', 'coordinates': [[-122.0, 35.2], [-121.0, 35.2]]}), 'inside'),
])
def test_check_rejects_gaps(edit, message):
    c = collection()
    edit(c)
    with pytest.raises(ValueError, match=message):
        dc.check_contours(c, REGION, SOURCES)


def test_check_rejects_a_source_that_is_not_an_approved_binding():
    with pytest.raises(ValueError, match='approved bathymetry binding'):
        dc.check_contours(collection(sources=('survey-a', 'survey-c')), REGION, SOURCES)
    unbound = {**REGION, 'source_bindings': {'bathymetry': ['survey-b']}}
    with pytest.raises(ValueError, match='approved bathymetry binding'):
        dc.check_contours(collection(), unbound, SOURCES)


@pytest.fixture
def owner_selected_contours():
    ident = 'survey-c'  # Candidate and deliberately absent from the static binding.
    doc = collection(sources=(ident,))
    for feature in doc['features']:
        feature['properties']['source_id'] = ident
    sources = {**SOURCES, ident: {**SOURCES[ident], 'publication_allowed': False,
                                'rights': {'public_display': 'allowed', 'owner_public_display': {
                                    'decision': 'allowed', 'basis': OWNER_DISPLAY_BASIS}}}}
    return doc, sources, ident


def test_owner_cleared_selection_does_not_change_repo_channel(owner_selected_contours):
    # R5b can use attested selection in place of static binding; R10 must not follow it.
    doc, sources, ident = owner_selected_contours
    dc.check_selected_contours(doc, REGION, sources, {ident})
    with pytest.raises(ValueError, match='approved bathymetry binding'):
        dc.check_contours(doc, REGION, sources)


@pytest.mark.parametrize('case, reason', [
    ('missing-marker', 'approved bathymetry binding'),
    ('wrong-basis', 'approved bathymetry binding'),
    ('approved-but-denied', 'not cleared for public display'),
    ('private', 'not cleared for public display'),
    ('excluded', 'not cleared for public display'),
    ('no-display', 'not cleared for public display'),
    ('not-selected', 'approved bathymetry binding'),
    ('not-bathymetry', 'approved bathymetry binding'),
])
def test_selected_contour_validator_refuses_ineligible_provenance(owner_selected_contours, case, reason):
    # A selection ID or a lookalike owner marker cannot override any other gate.
    doc, sources, ident = owner_selected_contours
    selected = {ident}
    source, rights = sources[ident], sources[ident]['rights']
    if case in ('missing-marker', 'approved-but-denied'):
        del rights['owner_public_display']
        if case == 'approved-but-denied':
            source['review_status'] = 'approved'
    elif case == 'wrong-basis':
        rights['owner_public_display']['basis'] = 'unrelated decision'
    elif case in ('private', 'excluded'):
        rights['public_display'] = case
    elif case == 'no-display':
        del rights['public_display']
    elif case == 'not-selected':
        selected.clear()
    elif case == 'not-bathymetry':
        source['needs'] = ['imagery']
    with pytest.raises(ValueError, match=reason):
        dc.check_selected_contours(doc, REGION, sources, selected)


def test_selected_contours_keep_publication_hold(owner_selected_contours):
    # Even a false-valued nested hold marker prevents export, as for R10.
    doc, sources, ident = owner_selected_contours
    doc['features'][0]['properties']['publication_held'] = False
    with pytest.raises(dc._ContoursHeld):
        dc.check_selected_contours(doc, REGION, sources, {ident})


def test_selected_contour_omissions_follow_selection_not_static_bindings(owner_selected_contours):
    # Reusing the repo-channel omission list would include an unrelated static survey.
    doc, sources, ident = owner_selected_contours
    provenance = doc['provenance']
    provenance['sources_omitted'] = [{'source_id': 'survey-a', 'review_status': 'approved'}]
    dc.check_selected_contours(doc, REGION, sources, {ident, 'survey-a'})
    provenance['sources_omitted'].append({'source_id': 'survey-b', 'review_status': 'approved'})
    with pytest.raises(ValueError, match='omitted bound surveys'):
        dc.check_selected_contours(doc, REGION, sources, {ident, 'survey-a'})


def test_review_expires_is_a_year_after_the_oldest_review():
    c = collection(sources=('survey-a', 'survey-b'))
    assert dc.review_expires(c, SOURCES) == '2027-09-26'
    with pytest.raises(ValueError, match='no review date'):
        dc.review_expires(c, {**SOURCES, 'survey-a': {}})


def test_overview_drops_short_lines_and_keeps_properties():
    c = collection()
    light = dc.overview_contours(c)
    ids = [f['id'] for f in light['features']]
    assert 'survey-a-30ft' in ids and 'survey-a-edge' in ids
    assert light['provenance']['overview']['max_zoom'] == dc.OVERVIEW_MAX_ZOOM
    assert light['provenance']['features'] == len(light['features'])
    for f in light['features']:
        assert f['properties'] == next(g for g in c['features'] if g['id'] == f['id'])['properties']
    stub = collection(features=[{**c['features'][0], 'geometry': {'type': 'LineString', 'coordinates': [[-121.0, 35.2], [-121.0001, 35.2001]]}}])
    assert dc.overview_contours(stub)['features'] == [], 'a stub shorter than the minimum span is left out'


def test_publish_writes_both_forms_with_the_age_limit_and_enforces_the_budget(tmp_path, monkeypatch):
    root, out = tmp_path / 'root', tmp_path / 'out'
    (root / 'catalog/depth-contours').mkdir(parents=True)
    out.mkdir()
    assert dc.publish_depth_contours(root, REGION, out, SOURCES) is None, 'no import: nothing published'
    (root / 'catalog/depth-contours/test-bay.geojson').write_text(json.dumps(collection()))
    paths = dc.publish_depth_contours(root, REGION, out, SOURCES)
    assert paths == ('regions/test-bay/depth-contours.geojson', 'regions/test-bay/depth-contours-overview.geojson')
    full = json.loads((out / 'depth-contours.geojson').read_text())
    assert full['provenance']['review_expires'] == '2027-09-26' and full['provenance']['review_days'] == 365
    assert json.loads((out / 'depth-contours-overview.geojson').read_text())['provenance']['review_expires'] == '2027-09-26'
    monkeypatch.setattr(dc, 'MAX_BYTES', 100)
    fresh = tmp_path / 'fresh'
    with pytest.raises(ValueError, match='over its 100-byte budget'):
        dc.publish_depth_contours(root, REGION, fresh, SOURCES)
    assert not (fresh / 'depth-contours.geojson').exists(), 'an over-budget form is not left behind'
    (root / 'catalog/depth-contours/test-bay.geojson').unlink()
    assert dc.publish_depth_contours(root, REGION, out, SOURCES) is None
    assert not (out / 'depth-contours.geojson').exists() and not (out / 'depth-contours-overview.geojson').exists(), 'stale copies removed'


def test_publish_bytes_do_not_depend_on_where_the_catalog_puts_the_stamped_keys(tmp_path):
    # NB-SC-09: the builder writes sources_omitted right after `sources`; older catalog files have none. Both, and a
    # catalog carrying stale stamped keys first, publish the same bytes, with the three stamped keys last in fixed order.
    base = collection()
    prov = base['provenance']
    omitted = dc.omitted_sources(REGION, SOURCES, ['survey-a'])
    after_sources = {**prov, 'sources_omitted': omitted}
    stale_first = {'review_days': 1, 'sources_omitted': omitted, 'review_expires': '1999-01-01', **prov}
    published = []
    for provenance in (prov, after_sources, stale_first):
        root, out = tmp_path / str(len(published)) / 'root', tmp_path / str(len(published)) / 'out'
        (root / 'catalog/depth-contours').mkdir(parents=True)
        out.mkdir()
        (root / 'catalog/depth-contours/test-bay.geojson').write_text(json.dumps({**base, 'provenance': provenance}))
        dc.publish_depth_contours(root, REGION, out, SOURCES)
        published.append(((out / 'depth-contours.geojson').read_bytes(), (out / 'depth-contours-overview.geojson').read_bytes()))
    assert published[1] == published[0] and published[2] == published[0], 'published bytes follow the catalog key order'
    full = json.loads(published[0][0])['provenance']
    assert list(full)[-3:] == ['review_expires', 'review_days', 'sources_omitted']
    assert full['sources_omitted'] == [{'source_id': 'survey-b', 'review_status': 'approved'}]
    assert (full['review_expires'], full['review_days']) == ('2027-09-26', 365), 'stale stamped values are replaced'


def test_the_committed_morro_bay_publication_is_within_budget_and_says_its_datum():
    root = ROOT
    detail = json.loads((root / 'dist/regions/morro-bay/depth-contours.geojson').read_text())
    # The publisher's own limits for the committed set (ft-v1 1 MB / 64 KB; ft-v2/v3 3 MB / 300 KB), never a looser pair.
    full_max, overview_max = dc.size_budgets(detail)
    for name, budget in (('depth-contours.geojson', full_max), ('depth-contours-overview.geojson', overview_max)):
        path = root / 'dist/regions/morro-bay' / name
        assert path.stat().st_size <= budget, name
        data = json.loads(path.read_text())
        kind = data['provenance'].get('set')
        assert kind == detail['provenance'].get('set')
        assert data['provenance']['units'] == ('m' if kind == dc.M_V1 else 'ft')
        if kind == dc.M_V1:
            assert data['provenance']['shelf_limit_m'] == dc.M_SHELF_LIMIT and 'shelf_limit_ft' not in data['provenance']
            view = dc.v3_view(data['provenance']['contours'])
            assert all(dc.metre_rule(f['properties'], view) for f in data['features'])
            assert any(f['properties']['kind'] == 'contour' for f in data['features'])
            if 'overview' in name:
                assert data == dc.overview_contours(detail)
        if kind in (dc.FT_V3, dc.M_V1):
            # Every feature names a datum its sources state.
            assert data['provenance'].get('interval_ft') is None and data['provenance']['contours'], name
            stated = {s['vertical_datum'] for s in data['provenance']['sources']}
            datums = {f['properties']['vertical_datum'] for f in data['features']}
            assert datums and datums <= stated, name
        else:
            assert data['provenance']['interval_ft'] == dc.INTERVAL_FT
            assert {f['properties']['vertical_datum'] for f in data['features']} == {dc.UNVERIFIED_DATUM}
        assert 'Not for navigation' in data['provenance']['limitations']


def test_omitted_sources_names_morro_bays_approved_but_untraced_bag_survey():
    from skippercast.platform.contracts import load_catalogs, load_region
    traced = ['usgs-point-buchon', 'usgs-morro-bay', 'usgs-point-estero']
    assert dc.omitted_sources(load_region('morro-bay'), load_catalogs()[1], traced) == \
        [{'source_id': 'noaa-bag', 'review_status': 'approved'}]
    with pytest.raises(ValueError, match='not in the source catalog'):
        dc.omitted_sources(REGION, {'survey-a': SOURCES['survey-a']}, ['survey-a'])


@pytest.mark.parametrize('omitted', [[], [{'source_id': 'survey-b', 'review_status': 'candidate'}]])
def test_check_rejects_a_misstated_omitted_list_and_accepts_none(omitted):
    c = collection()
    dc.check_contours(c, REGION, SOURCES)
    c['provenance']['sources_omitted'] = omitted
    with pytest.raises(ValueError, match='misstate the omitted bound surveys'):
        dc.check_contours(c, REGION, SOURCES)


def test_publish_records_the_omitted_bound_surveys_in_both_forms(tmp_path):
    (tmp_path / 'catalog/depth-contours').mkdir(parents=True)
    (tmp_path / 'catalog/depth-contours/test-bay.geojson').write_text(json.dumps(collection()))
    dc.publish_depth_contours(tmp_path, REGION, tmp_path, SOURCES)
    for name in ('depth-contours.geojson', 'depth-contours-overview.geojson'):
        provenance = json.loads((tmp_path / name).read_text())['provenance']
        assert provenance['sources_omitted'] == [{'source_id': 'survey-b', 'review_status': 'approved'}], name


def test_the_committed_morro_bay_publication_names_its_omitted_survey():
    # ft-v1 traced the three USGS 2008 grids and omits the approved NOAA BAG; Morro v2 (ft-v3) omits the 2015 USACE
    # NCMP lidar, still a candidate (C8 exclusion), and credits only the 2022 NOAA lidar and BlueTopo.
    for name in ('depth-contours.geojson', 'depth-contours-overview.geojson'):
        provenance = json.loads((ROOT / 'dist/regions/morro-bay' / name).read_text())['provenance']
        if provenance.get('set') == dc.M_V1:
            # The metre replacement must keep the old sources, add Central CoNED,
            # and account explicitly for every selected family that did not draw.
            pointer = json.loads((ROOT / 'catalog/relief/morro-bay.json').read_text())
            admitted = {s['id'] for s in pointer['sources']}
            traced = {s['source_id'] for s in provenance['sources']}
            assert admitted == {'noaa-morro-bay-topobathy-2022-9630', 'noaa-bluetopo',
                                'usace-ncmp-ca-8482', 'usgs-coned-ca-8657'}
            folder = ROOT / 'dist/regions/morro-bay'
            if 'contour_reference' in json.loads((folder / 'region.json').read_text()):
                # Overlapping grids need not both trace a line. For this replacement
                # CoNED won every primary line. Check both original NOAA sources
                # on the actual prior pair without crediting them on metre lines.
                old = json.loads((folder / name.replace('contours', 'reference')).read_text())['provenance']
                assert old['set'] == dc.FT_V3
                assert [s['source_id'] for s in old['sources']] == [
                    'noaa-morro-bay-topobathy-2022-9630', 'noaa-bluetopo']
                assert old['sources_omitted'] == [{'source_id': 'usace-ncmp-ca-8482', 'review_status': 'candidate'}]
                assert traced == {'usgs-coned-ca-8657'}
            else:
                assert {'noaa-morro-bay-topobathy-2022-9630', 'usgs-coned-ca-8657'} <= traced <= admitted
            assert 'usace-ncmp-ca-8482' not in traced  # no reviewed original spacing
            assert provenance['sources_omitted'] == [
                {'source_id': ident, 'review_status': 'candidate'} for ident in sorted(admitted - traced)], name
        elif provenance.get('set') == dc.FT_V3:
            assert provenance['sources_omitted'] == [{'source_id': 'usace-ncmp-ca-8482', 'review_status': 'candidate'}], name
            assert [s['source_id'] for s in provenance['sources']] == ['noaa-morro-bay-topobathy-2022-9630', 'noaa-bluetopo'], name
        else:
            assert provenance['sources_omitted'] == [{'source_id': 'noaa-bag', 'review_status': 'approved'}], name


@pytest.mark.parametrize('where', ['collection', 'provenance', 'feature properties'])
def test_check_refuses_a_held_collection_wherever_it_is_marked(where):
    c = collection()
    target = {'collection': c, 'provenance': c['provenance'], 'feature properties': c['features'][0]['properties']}[where]
    target['publication_held'] = True
    with pytest.raises(ValueError, match='are held and cannot be published'):
        dc.check_contours(c, REGION, SOURCES)


def test_held_check_accepts_a_held_candidate_set_that_publication_refuses():
    region = {**REGION, 'source_bindings': {'bathymetry': ['survey-a', 'survey-c']}}
    c = collection(sources=('survey-a', 'survey-c'))
    with pytest.raises(ValueError, match='approved bathymetry binding'):
        dc.check_contours(c, region, SOURCES)
    c['provenance'].update(publication_held=True, held_sources=[{'source_id': 'survey-c', 'review_status': 'candidate'}])
    dc.check_held_contours(c, region, SOURCES)
    with pytest.raises(ValueError, match='are held and cannot be published'):
        dc.check_contours(c, region, SOURCES)
    for wrong in ([], [{'source_id': 'survey-c', 'review_status': 'approved'}]):
        with pytest.raises(ValueError, match='publication hold and held sources'):
            dc.check_held_contours({**c, 'provenance': {**c['provenance'], 'held_sources': wrong}}, region, SOURCES)
    restricted = {**SOURCES, 'survey-c': {**SOURCES['survey-c'], 'review_status': 'restricted'}}
    with pytest.raises(ValueError, match='approved bathymetry binding'):
        dc.check_held_contours(c, region, restricted)


def _square(x, y, side):
    return [[[x, y], [x + side, y], [x + side, y + side], [x, y + side], [x, y]]]


def ec_collection(*areas):
    """The default set plus a filled run and EC5 unresolved areas (side in degrees, about 90 km per degree here)."""
    c = collection()
    run = {**c['features'][0], 'id': 'survey-a-30ft-filled', 'properties': {**c['features'][0]['properties'], 'provenance': 'filled'}}
    common = {k: c['features'][0]['properties'][k] for k in ('source_id', 'survey_date', 'vertical_datum')}
    c['features'] += [run] + [{'type': 'Feature', 'id': f'survey-a-unresolved-{i}', 'geometry': {
        'type': 'MultiPolygon', 'coordinates': [_square(-121.0, 35.3, side)]}, 'properties': {
        'kind': 'unresolved-area', 'reason': 'conflict', 'blocks': 1, 'shoal_hint_ft': 10, **common}} for i, side in enumerate(areas)]
    c['provenance']['features'] = len(c['features'])
    c['provenance']['sources'][0].update(ec_version='1.0', provenance_counts={'measured': 9, 'filled': 1, 'verified': 0, 'unresolved': 2})
    return c


def test_check_accepts_provenance_runs_and_unresolved_areas_and_the_overview_keeps_only_wide_areas():
    c = ec_collection(0.01, 0.001)                  # about 900 m and 90 m across
    dc.check_contours(c, REGION, SOURCES)
    light = dc.overview_contours(c)
    areas = [f for f in light['features'] if f['properties']['kind'] == 'unresolved-area']
    assert [f['id'] for f in areas] == ['survey-a-unresolved-0'] and areas[0]['geometry']['type'] == 'MultiPolygon'
    dc.check_contours(light, REGION, SOURCES)


@pytest.mark.parametrize('edit, message', [
    (lambda f: f.update(geometry={'type': 'LineString', 'coordinates': [[-121.0, 35.3], [-120.9, 35.3]]}), 'not a polygon'),
    (lambda f: f['geometry'].update(coordinates=[_square(-122.0, 35.3, 0.01)]), 'not a polygon inside'),
    (lambda f: f['geometry'].update(coordinates=[[[[-121.0, 35.3], [-120.9, 35.3], [-121.0, 35.3]]]]), 'not a polygon'),
    (lambda f: f['properties'].update(reason='foo'), 'known reason'),
    (lambda f: f['properties'].update(reason='hole'), 'shoal hint'),
    (lambda f: f['properties'].update(shoal_hint_ft=9.8), 'shoal hint'),
    (lambda f: f['properties'].update(blocks=0), 'block count'),
    (lambda f: f['properties'].update(blocks=True), 'block count'),
    (lambda f: f['properties'].update(provenance='guessed'), 'unknown provenance class'),
])
def test_check_refuses_a_malformed_unresolved_area(edit, message):
    c = ec_collection(0.01)
    edit(c['features'][-1])
    with pytest.raises(ValueError, match=message):
        dc.check_contours(c, REGION, SOURCES)


@pytest.mark.parametrize('index, edit, message', [
    (0, lambda f: f.update(geometry={'type': 'MultiPolygon', 'coordinates': [_square(-121.0, 35.3, 0.01)]}), 'not a line'),
    (3, lambda f: f['properties'].update(provenance='guessed'), 'unknown provenance class'),
    (3, lambda f: f['properties'].update(provenance='measured'), 'does not name its provenance'),   # id says filled
    (3, lambda f: f['properties'].pop('provenance'), 'does not name its provenance'),
    (0, lambda f: f['properties'].update(provenance='verified'), 'does not name its provenance'),   # id says measured
    (None, lambda c: c['provenance']['sources'][0].update(provenance_counts={'guessed': 1}), 'class counts'),
    (None, lambda c: c['provenance']['sources'][0].update(ec_version=1.0), 'error-correction version'),
])
def test_check_refuses_a_contour_whose_geometry_or_provenance_misstates_it(index, edit, message):
    c = ec_collection()
    edit(c if index is None else c['features'][index])
    with pytest.raises(ValueError, match=message):
        dc.check_contours(c, REGION, SOURCES)


def test_feet_factor_keeps_its_historical_five_decimals():
    from skippercast.util import units
    assert type(dc.FEET_PER_M) is float and dc.FEET_PER_M == 3.28084 == round(units.FT_PER_M, 5) != units.FT_PER_M


def test_feet_factor_reads_the_shared_owner_on_first_import():
    child = ('import skippercast.util.units as u; u.FT_PER_M = 2.123456789\n'
             'from skippercast.platform import depth_contours as dc; print(repr(dc.FEET_PER_M))')
    done = subprocess.run([sys.executable, '-B', '-c', child], capture_output=True, text=True, cwd=ROOT, check=True,
                          env={'PYTHONPATH': str(ROOT / 'src'), 'PYTHONDONTWRITEBYTECODE': '1'})
    assert done.stdout.strip() == '2.12346'


def _dated(value, **kw):
    c = collection(**kw)
    for f in c['features']:
        f['properties']['survey_date'] = value
    for s in c['provenance']['sources']:
        s['survey_date'] = value
    return c


BAD_DATES = ['2026-02-29', '1900-02-29', '2026-04-31', '2026-01-00', '2026-01-32', '0000', '0000-01', '0000-01-01',
             '2026-00', '2026-13', 2008, True, None, '\u0662\u0660\u0660\u0668', '2026-1', '2026-01-1', '2026-W05-3',
             ' 2008', '2008 ', '2008\n', '2008-01-01\r\n', '2008-01-01T00:00:00Z', '200', '20080', 'unstated']
GOOD_DATES = ['0001', '9999', '2008', '2026-02', '2000-02-29', '2024-02-29']


@pytest.mark.parametrize('value', BAD_DATES)
def test_check_refuses_an_impossible_or_non_canonical_survey_date(value):
    with pytest.raises(ValueError, match='survey date or datum'):
        dc.check_contours(_dated(value), REGION, SOURCES)


@pytest.mark.parametrize('value', BAD_DATES[:3] + ['0000-01-01', 'unstated'])
def test_held_check_has_the_same_calendar_gate(value):
    region = {**REGION, 'source_bindings': {'bathymetry': ['survey-a', 'survey-c']}}
    c = _dated(value, sources=('survey-a', 'survey-c'))
    c['provenance'].update(publication_held=True, held_sources=[{'source_id': 'survey-c', 'review_status': 'candidate'}])
    with pytest.raises(ValueError, match='survey date or datum'):
        dc.check_held_contours(c, region, SOURCES)
    ok = _dated('2024-02-29', sources=('survey-a', 'survey-c'))
    ok['provenance'].update(publication_held=True, held_sources=[{'source_id': 'survey-c', 'review_status': 'candidate'}])
    dc.check_held_contours(ok, region, SOURCES)
    with pytest.raises(ValueError, match='are held and cannot be published'):
        dc.check_contours(ok, region, SOURCES)


@pytest.mark.parametrize('value', GOOD_DATES)
def test_check_keeps_valid_partial_survey_dates_verbatim(value):
    c = _dated(value)
    dc.check_contours(c, REGION, SOURCES)
    assert c['provenance']['sources'][0]['survey_date'] == value
    assert {f['properties']['survey_date'] for f in c['features']} == {value}


@pytest.mark.parametrize('value', [None, 'Unstated', 'unstated ', '2023-02-29'])
def test_selected_contours_refuse_missing_or_invalid_survey_dates(value):
    # R5b allows only the exact token, not arbitrary placeholders or malformed dates.
    sources = {**SOURCES, 'survey-a': {**SOURCES['survey-a'], 'rights': {'public_display': 'allowed'}}}
    with pytest.raises(ValueError, match='survey date or datum'):
        dc.check_selected_contours(_dated(value), REGION, sources, {'survey-a'})


def test_valid_but_unequal_feature_and_source_dates_still_hit_the_feature_error():
    c = _dated('2008')
    c['features'][0]['properties']['survey_date'] = '2009'
    with pytest.raises(ValueError, match="lacks its source's survey date"):
        dc.check_contours(c, REGION, SOURCES)


def test_publish_refuses_an_impossible_date_before_writing_either_form(tmp_path):
    root, out, fresh = tmp_path / 'root', tmp_path / 'out', tmp_path / 'fresh'
    (root / 'catalog/depth-contours').mkdir(parents=True)
    out.mkdir()
    fresh.mkdir()
    (out / 'depth-contours.geojson').write_text('full-sentinel')
    (out / 'depth-contours-overview.geojson').write_text('overview-sentinel')
    (root / 'catalog/depth-contours/test-bay.geojson').write_text(json.dumps(_dated('2026-02-29')))
    for target in (out, fresh):
        with pytest.raises(ValueError, match='survey date or datum'):
            dc.publish_depth_contours(root, REGION, target, SOURCES)
    assert (out / 'depth-contours.geojson').read_text() == 'full-sentinel'
    assert (out / 'depth-contours-overview.geojson').read_text() == 'overview-sentinel'
    assert list(fresh.iterdir()) == []


def _v2_collection():
    c = collection()
    p = c['provenance']
    p.pop('interval_ft')
    p.pop('index_ft')
    p.update(set='ft-v2', shelf_limit_ft=300, index_depths_ft=[60, 150, 300], intervals=[
        {'minzoom': 8, 'depths_ft': [60, 120, 180, 240, 300]},
        {'minzoom': 11, 'depths_ft': [30, 90, 150, 210, 270]},
        {'minzoom': 13, 'depths_ft': [10, 20, 40, 50, 70, 80, 100]},
        {'minzoom': 15, 'depths_ft': [5, 15, 25], 'native_max_cell_m': 2},
    ])
    p['sources'][0]['native_cell_m'] = 2
    c['features'][0]['properties'].update(minzoom=11, estimated=True, maxzoom=14)
    c['features'][1]['properties'].update(minzoom=11, estimated=True)
    c['features'][2]['properties'].update(minzoom=8, index=False)
    native = {**c['features'][0], 'id': 'survey-a-5ft-native', 'properties': {
        **c['features'][0]['properties'], 'depth_ft': 5, 'minzoom': 15}}
    native['properties'].pop('maxzoom')
    c['features'].append(native)
    p['features'] += 1
    return c


def test_publish_v2_preserves_the_zoom_contract_and_leaves_native_detail_out_of_overview(tmp_path):
    c = _v2_collection()
    (tmp_path / 'catalog/depth-contours').mkdir(parents=True)
    (tmp_path / 'catalog/depth-contours/test-bay.geojson').write_text(json.dumps(c))
    dc.publish_depth_contours(tmp_path, REGION, tmp_path, SOURCES)
    full = json.loads((tmp_path / 'depth-contours.geojson').read_text())
    overview = json.loads((tmp_path / 'depth-contours-overview.geojson').read_text())
    assert full['features'] == c['features']
    assert [f['properties'] for f in overview['features']] == [f['properties'] for f in c['features'][:-1]]
    for form in (full, overview):
        assert form['provenance']['set'] == 'ft-v2' and form['provenance']['intervals'] == c['provenance']['intervals']
        assert form['provenance']['review_expires'] == '2027-09-26'


@pytest.mark.parametrize('edit,message', [
    (lambda c: c['provenance'].update(set='ft-v4'), 'unknown contour set'),
    (lambda c: c['provenance']['intervals'].pop(), 'incomplete provenance'),
    (lambda c: c['features'][0]['properties'].update(depth_ft=330), 'invalid ft-v2'),
    (lambda c: c['features'][0]['properties'].update(maxzoom=15), 'invalid ft-v2'),
    (lambda c: c['features'][1]['properties'].update(index=False), 'invalid ft-v2'),
    (lambda c: c['features'][-1]['properties'].update(minzoom=13), 'invalid ft-v2'),
    (lambda c: c['features'][-1]['properties'].update(estimated=False), 'invalid ft-v2'),
    (lambda c: c['provenance']['sources'][0].update(native_cell_m=5), 'invalid ft-v2'),
])
def test_v2_check_refuses_misleading_depth_or_zoom_metadata(edit, message):
    c = _v2_collection()
    edit(c)
    with pytest.raises(ValueError, match=message):
        dc.check_contours(c, REGION, SOURCES)
