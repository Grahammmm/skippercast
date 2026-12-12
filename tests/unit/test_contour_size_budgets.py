"""The relief stage and platform publisher enforce the same set-aware byte limits."""
import json
import math
from collections import defaultdict
from types import SimpleNamespace

import pytest

from skippercast import style
from skippercast.platform import depth_contours as dc
from skippercast.relief import contour_detail, contours, receipts


def _encoded(value):
    return (json.dumps(value, ensure_ascii=False, separators=(',', ':')) + '\n').encode()


def _pair(contour_set, full_bytes, overview_bytes):
    provenance = {'bounds': [0, 0, 1, 1], 'features': 2}
    if contour_set is not None:
        provenance['set'] = contour_set
    # Only the first feature survives projection: the second is both short (v1)
    # and detail-only (v2/v3). Pad synthetic properties, not expensive geometry.
    visible = {'type': 'Feature', 'properties': {'minzoom': 11, 'padding': ''},
               'geometry': {'type': 'LineString', 'coordinates': [[0, 0], [1, 1]]}}
    detail = {'type': 'Feature', 'properties': {'minzoom': 15, 'padding': ''},
              'geometry': {'type': 'LineString', 'coordinates': [[0, 0], [0.0001, 0.0001]]}}
    full = {'type': 'FeatureCollection', 'provenance': provenance, 'features': [visible, detail]}
    visible['properties']['padding'] = 'x' * (overview_bytes - len(_encoded(dc.overview_contours(full))))
    detail['properties']['padding'] = 'x' * (full_bytes - len(_encoded(full)))
    return full, dc.overview_contours(full)


@pytest.fixture(params=['relief', 'platform'])
def writer(request, tmp_path, monkeypatch):
    if request.param == 'platform':
        paths = tuple(tmp_path / name for name in ('depth-contours.geojson', 'depth-contours-overview.geojson'))

        def publish(full, light):
            dc._stage_and_replace(paths[0], paths[1], full, light, 'synthetic-bay')

        return publish, paths, ValueError, '{name} for synthetic-bay is {size} bytes, over its {budget}-byte budget'

    paths = tuple(tmp_path / name for name in ('contours.geojson', 'contours-overview.geojson'))
    monkeypatch.setattr(dc, 'check_selected_contours', lambda *args, **kwargs: None)
    ctx = SimpleNamespace(contour_job=(None, {}, {}, [({'source_id': 'synthetic'},)]),
                          contour_view=None, contour_style=None)

    def write(full, _light):
        # Stand in for tracing only; exercise real projection, serialization and budget checks.
        if full['provenance'].get('set') == dc.FT_V3:
            ctx.contour_view = object()
            monkeypatch.setattr(contours, 'trace_v3', lambda *_: full)
        else:
            monkeypatch.setattr(contours, 'trace', lambda _: (full, {}))
        contours.build(ctx, tmp_path)

    return write, paths, receipts.ReceiptError, '{name} exceeds its byte budget ({size} bytes, budget {budget} bytes)'


@pytest.mark.parametrize(('contour_set', 'sizes', 'refusal'), [
    (dc.FT_V2, (1_600_000, 110_000), None),
    (dc.FT_V3, (1_600_000, 110_000), None),
    (None, (1_600_000, 110_000), (0, 1_000_000)),
    (None, (1_000_000, 110_000), (1, 64_000)),
    (None, (1_000_000, 64_000), None),
    (dc.FT_V2, (3_000_001, 300_000), (0, 3_000_000)),
    (dc.FT_V2, (3_000_000, 300_001), (1, 300_000)),
], ids=['v2', 'v3', 'legacy-full', 'legacy-overview', 'legacy-inclusive', 'v2-full', 'v2-overview'])
def test_contour_writer_applies_set_budget(writer, contour_set, sizes, refusal):
    # Catch either writer using unconditional legacy caps, relaxing legacy caps,
    # or skipping either limit. At the legacy boundary, output bytes stay unchanged.
    write, paths, error, message = writer
    pair = _pair(contour_set, *sizes)
    expected = tuple(_encoded(value) for value in pair)
    assert tuple(map(len, expected)) == sizes
    if refusal is None:
        write(*pair)
        assert tuple(path.read_bytes() for path in paths) == expected
    else:
        index, budget = refusal
        with pytest.raises(error) as exc:
            write(*pair)
        assert str(exc.value) == message.format(name=paths[index].name, size=sizes[index], budget=budget)


@pytest.fixture
def morro_pair(tmp_path, monkeypatch):
    view = style.load('nearshore-v1.0.0').view('contours')
    region = {'id': 'morro-bay', 'bounds': [0, 0, 1, 1]}
    sources = {ident: {'needs': ['bathymetry'], 'review_status': 'approved',
                       'rights': {'public_display': 'allowed'}} for ident in ('a', 'b')}
    common = {'survey_date': '2020', 'vertical_datum': 'MLLW'}
    tiers = list(dc.v3_tiers(view, 1, certified=True))
    low, detail, pier = tiers[0], tiers[-2], tiers[-1]
    wide = [[0.1123456789, 0.1], [0.4123456789, 0.1]]
    narrow = [[0.1123456789, 0.7], [0.2123456789, 0.7]]

    def feature(ident, source, tier_rule):
        tier, stop = tier_rule
        depth, index = next(iter(dc.v3_levels(tier).items()))
        return {'type': 'Feature', 'id': ident,
                'geometry': {'type': 'MultiLineString', 'coordinates': [narrow, wide]},
                'properties': {**common, 'kind': 'contour', 'estimated': True, 'native_cell_m': 1,
                               'source_id': source, 'tier': tier['name'], 'depth_ft': depth, 'index': index,
                               'minzoom': tier['min_zoom'], **({'maxzoom': stop} if stop is not None else {})}}

    features = [feature('z', 'a', low), feature('b', 'b', low), feature('a', 'a', low),
                feature('detail', 'a', detail), feature('pier', 'a', pier)]
    full = {'type': 'FeatureCollection', 'features': features, 'provenance': {
        'region_id': region['id'], 'bounds': region['bounds'], 'units': 'ft', 'set': dc.FT_V3,
        'contours': view.digest('contours'), 'shelf_limit_ft': dc.V2_SHELF_LIMIT_FT, 'features': len(features),
        'sources': [{**common, 'source_id': ident, 'sha256': '0' * 64, 'name': 'Côte'} for ident in sources]}}
    expected = {**full, 'features': [
        {**f, 'geometry': {**f['geometry'], 'coordinates': [wide]}} if f['id'] != 'pier' else f
        for f in features[1:]], 'provenance': {**full['provenance'], 'features': 4}}
    ctx = SimpleNamespace(contour_view=view, contour_style={},
                          contour_job=(None, region, sources, [({'source_id': ident},) for ident in sources]))
    monkeypatch.setattr(contours, 'trace_v3', lambda *_: full)
    return ctx, full, expected


@pytest.mark.parametrize('mode', ['overflow', 'inclusive', 'foreign', 'missing-group', 'protected'])
def test_morro_writer_whole_line_budget(morro_pair, mode, tmp_path, monkeypatch):
    # At the real writer, catch re-drawn/rounded lines, lost groups or pier
    # components, non-deterministic ties, and accidental thinning elsewhere.
    ctx, original, compacted = morro_pair
    result = original if mode == 'inclusive' else compacted
    expected = tuple(map(_encoded, (result, dc.overview_contours(result))))
    full_cap, overview_cap = map(len, expected)
    if mode == 'foreign':
        ctx.contour_job[1]['id'] = original['provenance']['region_id'] = 'other-bay'
    if mode == 'missing-group':
        overview_cap -= 1  # both low groups' shortest whole parts need the last byte (LF)
    if mode == 'protected':
        full_cap = len(_encoded({**compacted, 'features': [compacted['features'][-1]],
                                'provenance': {**compacted['provenance'], 'features': 1}})) - 1
    monkeypatch.setattr(dc, 'size_budgets', lambda _: (full_cap, overview_cap))
    errors = {'foreign': r'contours\.geojson exceeds its byte budget',
              'missing-group': r'contours-overview\.geojson exceeds its byte budget.*cannot retain group',
              'protected': r'contours\.geojson exceeds its byte budget.*protected.*pier'}
    if mode in errors:
        with pytest.raises(receipts.ReceiptError, match=errors[mode]):
            contours.build(ctx, tmp_path)
        if mode != 'foreign':
            assert not list(tmp_path.iterdir())
        return

    paths = tuple(tmp_path / name for name in ('contours.geojson', 'contours-overview.geojson'))
    for _ in range(2):
        metrics = contours.build(ctx, tmp_path)
        assert tuple(path.read_bytes() for path in paths) == expected
        assert dc.overview_contours(json.loads(paths[0].read_bytes())) == json.loads(paths[1].read_bytes())
        assert metrics['compacted'] is (mode == 'overflow')
        for name, lines, groups in (('full', 10, 4), ('overview', 6, 2)):
            stats = metrics[name]
            assert stats['original_groups'] == stats['retained_groups'] == groups
            assert stats['original_lines'] == lines
            assert stats['retained_lines'] == (groups + (name == 'full') if mode == 'overflow' else lines)
            assert sum(row['dropped'] for row in stats['dropped_lines_by_group']) == lines - stats['retained_lines']


@pytest.mark.parametrize('region_id', sorted(contours.WHOLE_LINE_BUDGET_REGIONS - {'morro-bay'}))
def test_central_coast_regions_get_the_same_whole_line_budget(morro_pair, region_id, tmp_path, monkeypatch):
    # An overflowing Central Coast pair must be fitted exactly as Morro's is, not stop the release chain.
    ctx, original, compacted = morro_pair
    ctx.contour_job[1]['id'] = region_id
    original['provenance']['region_id'] = compacted['provenance']['region_id'] = region_id
    expected = tuple(map(_encoded, (compacted, dc.overview_contours(compacted))))
    # The Arena band floor precedes the best-effort group pass; allow enough
    # room for both here while still requiring the writer to compact.
    caps = (tuple(len(_encoded(item)) - 1 for item in (original, dc.overview_contours(original)))
            if region_id in contours.COVERAGE_FIT_REGIONS else tuple(map(len, expected)))
    monkeypatch.setattr(dc, 'size_budgets', lambda _: caps)
    metrics = contours.build(ctx, tmp_path)
    assert metrics['compacted'] is True
    actual = tuple((tmp_path / n).read_bytes() for n in ('contours.geojson', 'contours-overview.geojson'))
    if region_id in contours.COVERAGE_FIT_REGIONS:
        full, overview = map(json.loads, actual)
        assert all(len(value) <= cap for value, cap in zip(actual, caps))
        assert dc.overview_contours(full) == overview
        assert contours._line_counts(full).keys() == contours._line_counts(original).keys()
        original_lines = [line for f in original['features'] for line in f['geometry']['coordinates']]
        assert all(line in original_lines for f in full['features'] for line in f['geometry']['coordinates'])
    else:
        assert actual == expected


def test_every_staged_region_gets_the_whole_line_fit():
    # A region the stage preview can carry must not stop its release chain at `contours` once its source
    # originals have reviewed native resolutions (Fort Bragg traced 103 MB against a 3 MB budget).
    from scripts.relief import morro_stage_preview as preview
    assert set(preview.REGIONS) <= contours.WHOLE_LINE_BUDGET_REGIONS


def _metre_feature(feature, zoom):
    props = feature['properties']
    del props['depth_ft']
    props.pop('maxzoom', None)
    props.update(tier='metre', depth_m=5, index=True, minzoom=zoom)
    return feature


def test_metre_preserves_a_previous_view_when_the_whole_line_only_fits_detail(morro_pair, monkeypatch):
    ctx, original, _ = morro_pair
    early, previous = original['features'][:2]
    _metre_feature(early, 8)
    # Both lines have their midpoint in the same overview cell. Only the first fits there.
    short = [[.101, .101], [.107, .101]]
    local = [[round(.101 + k * .001, 3), .13] for k in range(40)]
    early['geometry']['coordinates'] = [short, local]
    previous['properties'].pop('maxzoom', None)
    previous['geometry']['coordinates'] = [[[.103, .1301], [.136, .1301]]]
    prior = contours._with_features(original, [previous])
    full = contours._with_features(original, [early])
    full['provenance'].update(set=dc.M_V1, units='m')
    before = _encoded(full)
    frozen = contours._with_features(full, [{**early, 'geometry': {**early['geometry'], 'coordinates': [short]}}])
    stamp = contours._stamp_bytes(full)
    max_overview = len(_encoded(dc.overview_contours(frozen))) + stamp
    monkeypatch.setattr(dc, 'size_budgets', lambda _: (5000, max_overview))
    args = full, ctx.contour_job[1], ctx.contour_view
    assert contours._selected_pair(*args)[0] == frozen
    fitted, overview, _, metrics = contours._selected_pair(*args, prior=prior)
    assert dc.overview_contours(fitted) == overview == dc.overview_contours(frozen)
    first, later = fitted['features']
    assert first == frozen['features'][0] and later['id'] != first['id']
    assert later['properties'] == {**early['properties'], 'minzoom': dc.OVERVIEW_MAX_ZOOM + 1}
    assert later['geometry']['coordinates'] == [local]
    assert metrics['full']['retained_lines'] == 2 and not metrics['full']['dropped_lines_by_group']
    assert metrics['full']['deferred_lines'] == 1
    assert _encoded(full) == before
    for _ in range(2):
        assert contours._selected_pair(*args, prior=prior)[:2] == (fitted, overview)
    monkeypatch.setattr(dc, 'size_budgets', lambda _: (len(_encoded(fitted)) + stamp - 1, max_overview))
    assert contours._selected_pair(*args, prior=prior)[0] == frozen


def test_metre_prioritises_local_detail_without_promoting_a_spacing_exclusion(morro_pair, monkeypatch):
    ctx, original, _ = morro_pair
    feature, previous = original['features'][:2]
    _metre_feature(feature, 18)
    feature['properties'].update(depth_m=80, index=True)
    stub = [[.11, .1], [.12, .1]]
    long = [[.1, .1], [.3, .2], [.5, .1]]
    local = [[.2, .4], [.25, .403], [.3, .4]]
    feature['geometry']['coordinates'] = [stub, long, local]
    previous['properties'].pop('maxzoom', None)
    previous['geometry'] = {'type': 'LineString', 'coordinates': [[.24, .403], [.26, .403]]}
    prior = contours._with_features(original, [previous])
    full = contours._with_features(original, [feature])
    full['provenance'].update(set=dc.M_V1, units='m')
    wanted = contours._with_features(full, [{**feature, 'geometry': {**feature['geometry'], 'coordinates': [stub, local]}}])
    cap = len(_encoded(wanted)) + contours._stamp_bytes(full)
    monkeypatch.setattr(dc, 'size_budgets', lambda _: (cap, cap))
    args = full, ctx.contour_job[1], ctx.contour_view
    assert contours._selected_pair(*args)[0] != wanted
    assert contours._selected_pair(*args, prior=prior)[0] == wanted
    previous['properties']['maxzoom'] = 18
    assert contours._selected_pair(*args, prior=prior) == contours._selected_pair(*args)
    previous['properties'].pop('maxzoom')
    feature['properties']['minzoom'] = 19
    assert contours._selected_pair(*args, prior=prior) == contours._selected_pair(*args)


def test_metre_fits_a_crossing_between_tile_centres_and_ignores_pier_lines(morro_pair, monkeypatch):
    ctx, original, _ = morro_pair
    feature, previous = original['features'][:2]
    _metre_feature(feature, 18)
    feature['properties']['depth_m'] = 25
    # At this longitude a line is 256 CSS px from the nearest tile centre,
    # beyond a 390 px wide window. The whole line is available during a pan.
    boundary = 360 * 64 / 2**17
    stub = [[.1, .1], [.1, .2]]
    other = [[.4, .2], [.6, .4], [.8, .5]]
    local = [[boundary, .45], [boundary, .46], [boundary, .47]]
    feature['geometry']['coordinates'] = [stub, other, local]
    previous['properties'].pop('maxzoom', None)
    previous['geometry']['coordinates'] = [[[boundary, .45], [boundary, .47]]]
    prior = contours._with_features(original, [previous])
    full = contours._with_features(original, [feature])
    full['provenance'].update(set=dc.M_V1, units='m')
    wanted = contours._with_features(full, [{**feature, 'geometry': {**feature['geometry'], 'coordinates': [stub, local]}}])
    cap = len(_encoded(wanted)) + contours._stamp_bytes(full)
    monkeypatch.setattr(dc, 'size_budgets', lambda _: (cap, cap))
    params = full, ctx.contour_job[1], ctx.contour_view
    before = contours._selected_pair(*params)
    assert before[0] != wanted
    assert contours._selected_pair(*params, prior=prior)[0] == wanted
    previous['properties']['tier'] = ctx.contour_view['pier_view']['contours_tier']
    assert contours._selected_pair(*params, prior=prior) == before


def test_metre_keeps_an_option_just_below_18_and_rewards_distinct_shallow_depths(morro_pair):
    ctx, original, _ = morro_pair
    latest, earlier, first, next_depth, prior = original['features']
    line = [[.243, .401], [.248, .401]]
    for feature, depth, level in ((latest, 80, 18), (earlier, 40, 17), (first, 8, 15), (next_depth, 9, 15)):
        _metre_feature(feature, level)
        feature['properties']['depth_m'] = depth
        feature['geometry']['coordinates'] = [line]
    prior['properties'].update(tier='z13', minzoom=13)
    prior['properties'].pop('maxzoom', None)
    prior['geometry']['coordinates'] = [line]
    old = contours._with_features(original, [prior])
    features = [latest, earlier, first, next_depth]
    pier = ctx.contour_view['pier_view']['contours_tier']
    # The last zoom is covered by a part that must stay hidden until then.
    # At 17.99 the only eligible candidate remains worth keeping.
    kept = {(0, 0)}
    bands = {0: [(0, 0), (1, 0)]}
    assert list(contour_detail.preferred(old, pier, features, bands, kept, lambda *_: 100, 500)) == [(1, 0)]
    # A duplicate at a covered depth should not replace the next 1 m step,
    # even if the duplicate takes fewer bytes.
    for f in (first, next_depth):
        f['geometry']['coordinates'] = [[[.243, .101], [.248, .101]]]
    features.append(first)
    bands[0].extend([(2, 0), (3, 0), (4, 0)])
    kept.add((2, 0))
    order = contour_detail.preferred(old, pier, features, bands, kept, lambda i, j: 100 if i == 4 else 200, 500)
    assert list(order) == [(1, 0), (3, 0)]


def test_metre_keeps_a_line_at_the_same_phone_centre_between_16_and_18(morro_pair, monkeypatch):
    ctx, original, _ = morro_pair
    earlier, middle, final, other, previous = original['features']
    # A z18 tile centre lands between z17 centres. The first line leaves
    # the screen before the final line is eligible. The middle one crosses
    # this same camera at 17 but it is already off screen by 17.99.
    unit = 360 / (512 * 2**17)
    centre = (64.5 * 512) * unit

    def segment(dx):
        x = centre + dx * unit
        return [[x, .4], [x, .401]]

    stub = [[.1, .1], [.1, .2]]
    local = segment(-310)
    for f, depth, level, lines in ((earlier, 60, 16, [segment(620)]),
                                   (middle, 80, 17, [stub, local]),
                                   (final, 50, 18, [segment(0)]),
                                   (other, 5, 18, [stub, segment(4864)])):
        _metre_feature(f, level)
        f['properties']['depth_m'] = depth
        f['geometry']['coordinates'] = lines
    previous['properties'].update(tier='z13', minzoom=13)
    previous['properties'].pop('maxzoom', None)
    previous['geometry']['coordinates'] = [segment(0), segment(4864)]
    prior = contours._with_features(original, [previous])
    full = contours._with_features(original, [earlier, middle, final, other])
    full['provenance'].update(set=dc.M_V1, units='m')
    # Freeze the earlier whole-line fit. Its last slot can hold one of the
    # two optional lines. A shallow line is useful, but loses the zoom step.
    monkeypatch.setattr(contours, '_metre_order', lambda *_: [(1, 1), (3, 1)])
    slot = min(len(_encoded(f['geometry']['coordinates'][1])) for f in (middle, other))
    cap = len(_encoded(full)) + contours._stamp_bytes(full) - slot
    monkeypatch.setattr(dc, 'size_budgets', lambda _: (cap, cap))
    args = full, ctx.contour_job[1], ctx.contour_view
    held = contours._selected_pair(*args)
    result, overview, *_ = contours._selected_pair(*args, prior=prior)

    def visible(document, zoom):
        return [p['depth_m'] for f in document['features'] if (p := f['properties'])['minzoom'] <= zoom
                for line in f['geometry']['coordinates'] if abs(line[0][0] - centre) < 195 * unit * 2**(18 - zoom)]

    assert overview == held[1]
    assert [visible(held[0], z) for z in (16, 17, 18)] == [[60], [80], [50]]
    assert [visible(result, z) for z in (16, 17, 18)] == [[60], [80], [50]]
    assert result == held[0] and len(_encoded(result)) + contours._stamp_bytes(full) <= cap


def test_metre_tight_fit_protects_a_previous_view_but_accepts_a_cheaper_whole_crossing(morro_pair):
    ctx, original, _ = morro_pair
    features = original['features'][:4]
    previous = original['features'][4]
    lines = []
    for feature, column in zip(features, (64, 64, 72, 80)):
        _metre_feature(feature, 18)
        feature['properties']['depth_m'] = 25
        longitude = (column + .5) * 360 / 2**17
        line = [[longitude, .4], [longitude, .401]]
        if not lines:
            line.insert(1, [longitude, .4005])
        feature['geometry']['coordinates'] = [line]
        lines.append(line)
    previous['properties'].update(tier='z13', minzoom=13)
    previous['properties'].pop('maxzoom', None)
    previous['geometry']['coordinates'] = lines[1:]
    old = contours._with_features(original, [previous])
    pier = ctx.contour_view['pier_view']['contours_tier']
    bands = {0: [(i, 0) for i in range(4)]}

    def first(former, available):
        def cost(i, j):
            return (240, 180, 150, 200)[i]

        return next(contour_detail.preferred(old, pier, features, bands, set(), cost, available, former))

    assert first([], 300) == (2, 0)
    assert first([(0, 0)], 300) == (1, 0)
    assert first([(0, 0)], 5000) == (2, 0)


_PHONE_STRIPS = (
    (241, 5), (233.5, 13), (221.5, 1), (172, 74), (160, 62),
    (165, 81.5), (153, 69.5), (156.5, 89.5), (144.5, 77.5),
)


@pytest.mark.parametrize('endpoints', [
    ((141, -4.05), (182, -4.05)),  # enters and leaves during this zoom
    ((12, -245), (-47, -117)),
    ((-148, -14), (-148, -35)),
    ((135.2, -4.9), (201.4, -103.1)),
    ((-293, -107), (108, -393)),  # both endpoints outside
    ((-31, 12), (123, 146)),
])
@pytest.mark.parametrize('top,bottom', _PHONE_STRIPS)
def test_metre_layers_at_the_original_camera(endpoints, top, bottom):
    # For each hundredth clip the segment directly to the part left
    # visible above Layers. No resize means the camera is still at peek.
    expected = 0
    for bit, scale in enumerate(contour_detail._SCALES):
        (x, y), (u, v) = endpoints
        first, last = 0., 1.
        for origin, change, lo, hi in ((x, u - x, -195 * scale, 195 * scale),
                                        (y, v - y, -top * scale, -bottom * scale)):
            if not change:
                if not lo < origin < hi:
                    last = 0.
                continue
            a, b = sorted(((lo - origin) / change, (hi - origin) / change))
            first, last = max(first, a), min(last, b)
        if first < last:
            expected |= 1 << bit
    for (x, y), (u, v) in (endpoints, endpoints[::-1]):
        assert contour_detail._layers_mask(x, y, u - x, v - y, 195, top, bottom) == expected
        for limit, width in ((True, 1), (False, 100)):
            mask = contour_detail._openings(x, y, u - x, v - y, 195, 241, limit)
            offset = contour_detail._STRIPS[::-1].index((top, bottom)) * width
            assert (mask >> offset) & ((1 << width) - 1) == expected >> (100 - width)


def test_metre_raised_strip_positions():
    # 390 x 844, active, preview with progressively taller cards.
    assert contour_detail._STRIPS == _PHONE_STRIPS


def test_metre_layers_votes_follow_uncovered_views():
    a, b, c, frozen = (0, 0), (1, 0), (2, 0), (3, 0)
    cell = (21, 33)
    for order in ([(a, 7), (b, 6), (c, 2), (frozen, 1)], [(frozen, 1), (c, 2), (b, 6), (a, 7)]):
        choices = {cell: dict(order)}
        assert set(contour_detail._layers_choices(choices, {a}, {frozen})) == {(cell, 6, a), (cell, 6, b)}
        assert not list(contour_detail._layers_choices(choices, {a}, {b, frozen}))
        assert not list(contour_detail._layers_choices(choices, set(), set()))
    # A single unaffordable crossing of two views must leave both of
    # the original affordable alternatives in contention.
    options = {cell: {a: 1, b: 2, c: 3}}
    assert set(contour_detail._layers_choices(options, {a, b}, set())) == {
        (cell, 1, a), (cell, 1, c), (cell, 2, b), (cell, 2, c),
    }
    # An expensive part spans both openings. Shorter, independent
    # alternatives exist for the overlapping end of each opening.
    for order in ([(a, 3), (b, 6), (c, 7)], [(c, 7), (b, 6), (a, 3)]):
        options = {cell: dict(order)}
        split = {(cell, 1, a), (cell, 1, c), (cell, 2, a), (cell, 2, b),
                 (cell, 2, c), (cell, 4, b), (cell, 4, c)}
        assert set(contour_detail._layers_choices(options, set(), set(), fill=True)) == split
        assert set(contour_detail._layers_choices(options, {a, b, c}, set())) == split
        assert set(contour_detail._layers_choices(options, {a}, set(), fill=True)) == {
            (cell, 4, b), (cell, 4, c),
        }
    # Lower-priority opportunities must not double-count the original
    # contacts or any crossing already covered by a fixed feature.
    options = {cell: {a: 1, b: 3, c: 7, frozen: 4}}
    assert set(contour_detail._layers_choices(options, {a}, {frozen}, fill=True)) == {
        (cell, 2, b), (cell, 2, c),
    }


@pytest.mark.parametrize('reverse', [False, True])
@pytest.mark.parametrize('camera,zoom', [(454.5, 17.56), (442.5, 17.48)])
def test_humboldt_opening_needs_a_line_absent_from_the_original_fit(morro_pair, reverse, camera, zoom):
    # The earlier metre pass did not keep the extra 65 m part, even
    # though the old feet map had a crossing. One optional part fits.
    ctx, original, _ = morro_pair
    lon, lat = -124.49570, 40.40827
    row = contour_detail._point(lon, lat)[1]

    def across(offset):
        y = (row + offset / 512) / 2**17
        latitude = math.degrees(math.atan(math.sinh(math.pi * (1 - 2 * y))))
        line = [[lon + x * 360 / (512 * 2**17), latitude] for x in (-73, 73)]
        return line[::-1] if reverse else line

    features, reference = original['features'][:4], original['features'][4]
    for feature, depth, dy in zip(features, (50, 65, 55, 5), (-32, -168, -225, 0), strict=True):
        _metre_feature(feature, 18 if depth == 5 else 17)
        feature['properties']['depth_m'] = depth
        feature['geometry']['coordinates'] = [across(dy)]
    reference['properties'].update(tier='z13', minzoom=13, depth_ft=220)
    reference['properties'].pop('maxzoom', None)
    reference['geometry']['coordinates'] = [across(-165)]
    prior = contours._with_features(original, [reference])
    prior['provenance'].update(bounds=[-124.7, 40, -123.8, 41])
    bands = {0: [(i, 0) for i in range(4)]}
    if reverse:
        bands[0].reverse()
    fixed = {(0, 0), (2, 0)}
    pier = ctx.contour_view['pier_view']['contours_tier']

    def cost(i, j):
        return 157 if i == 1 else 100

    def visible(feature, edge):
        point = feature['geometry']['coordinates'][0][0]
        y = camera + (contour_detail._point(*point)[1] - row) * 512 * 2**(zoom - 18)
        return feature['properties']['minzoom'] <= zoom and 298 <= y < edge

    assert visible(reference, 365)
    assert visible(features[0], 587) and not any(visible(features[i], 365) for i, _ in fixed)
    order = contour_detail.preferred(prior, pier, features, bands, fixed, cost, 157, [(3, 0)])
    chosen, part = next(order)
    assert visible(features[chosen], 365)
    assert (chosen, part) == (1, 0)


@pytest.mark.parametrize('camera', [434.5, 446.5])
@pytest.mark.parametrize('reverse', [False, True])
def test_prior_stroke_between_centres_keeps_bodega_opening(morro_pair, reverse, camera):
    # The shared link is centred on an old line roughly a quarter tile
    # from the nearest centre. The 25 m crossing is near the right edge
    # after a small zoom out. A line under the sheet covers the centre.
    ctx, original, _ = morro_pair
    lon, lat, zoom = -122.95548, 37.98152, 17.61
    x, y = contour_detail._point(lon, lat)

    def point(dx, dy):
        return [(x + dx / 512) * 360 / 2**17 - 180,
                math.degrees(math.atan(math.sinh(math.pi * (1 - 2 * (y + dy / 512) / 2**17))))]

    features, reference = original['features'][:3], original['features'][3]
    for f, depth, row in zip(features, (20, 25, 5), (-32, -108, -24), strict=True):
        _metre_feature(f, 18 if depth == 5 else 13)
        f['properties']['depth_m'] = depth
        f['geometry']['coordinates'] = [[point(dx, row) for dx in ((244, 218) if reverse else (218, 244))]]
    reference['properties'].update(tier='z13', minzoom=13, depth_ft=80)
    reference['properties'].pop('maxzoom', None)
    reference['geometry']['coordinates'] = [[point(0, -150), point(0, 10)]]
    prior = contours._with_features(original, [reference])
    prior['provenance'].update(bounds=[-123.1, 37.8, -122.8, 38.1])
    options = [(0, 0), (1, 0), (2, 0)]
    if reverse:
        options.reverse()
    pier = ctx.contour_view['pier_view']['contours_tier']

    def visible(index, edge):
        factor = 512 * 2**(zoom - 18)
        f = features[index]
        return f['properties']['minzoom'] <= zoom and any(
            abs((u - x) * factor) < 195 and 282 <= camera + (v - y) * factor < edge
            for u, v in (contour_detail._point(*p) for p in f['geometry']['coordinates'][0]))

    assert visible(0, 587) and not visible(0, 365)
    assert visible(1, 365)
    chosen = next(contour_detail.preferred(prior, pier, features, {0: options},
                  {(0, 0)}, lambda i, j: 235 if i == 1 else 157, 235, [(2, 0)]))
    assert chosen == (1, 0)
    assert visible(chosen[0], 365)


def test_tiny_loop_cannot_replace_a_visible_layers_crossing(morro_pair):
    ctx, original, _ = morro_pair
    earlier, small, reference = original['features'][:3]
    unit = 360 / (256 * 2**15)
    x = 64.5 * 512 * unit / 8
    y = x
    for feature, extent in ((earlier, 12), (small, .2)):
        _metre_feature(feature, 15)
        feature['geometry']['coordinates'] = [
            [[x, y], [x + extent * unit, y], [x, y + extent * unit], [x, y]]]
    reference['properties'].update(tier='z13', minzoom=13)
    reference['properties'].pop('maxzoom', None)
    reference['geometry']['coordinates'] = [[[x, y], [x, y - 160 * unit]]]
    prior = contours._with_features(original, [reference])
    pier = ctx.contour_view['pier_view']['contours_tier']
    features = [earlier, small]
    parts = [(0, 0), (1, 0)]
    sheets = defaultdict(dict)
    scales = {(i, j): contours._metre_scale(features[i], j) for i, j in parts}
    list(contour_detail._options(prior, pier, features, {0: parts}, set(), height=241,
                                 level=15, span=8, sheets=sheets, scales=scales))
    assert sheets and all(set(choices) == {(0, 0)} for choices in sheets.values())
    assert [f['properties']['minzoom'] for f in features] == [15, 15]


@pytest.mark.parametrize('reverse', [False, True])
@pytest.mark.parametrize('camera,top,bottom,near,far,start,zoom', [
    (371, 130, 366, 32, -220, 17, 17.99),
    (454.5, 298, 365, -36, -121, 17, 17.99),
    (442.5, 298, 365, -36, -121, 18, 18),
])
def test_metre_layers_still_has_a_crossing(morro_pair, monkeypatch, reverse, camera, top, bottom,
                                          near, far, start, zoom):
    ctx, original, _ = morro_pair
    lower, upper, final, other, previous = original['features']
    # Keep the Bodega short-card case. Test the wrapped preview at both
    # reported Monterey links without moving the original peek camera.
    wrapped = camera != 371
    if not wrapped:
        lon, lat = -123.21110, 38.48836
    elif camera == 454.5:
        lon, lat = -121.94962, 36.48204
    else:
        lon, lat = -121.94687, 36.48866
    row = contour_detail._point(lon, lat)[1]
    unit = 360 / (512 * 2**17)

    def across(dy, shift=0):
        y = (row + dy / 512) / 2**17
        latitude = math.degrees(math.atan(math.sinh(math.pi * (1 - 2 * y))))
        spread = 55 if wrapped else 65
        line = [[lon + (shift + dx) * unit, latitude] for dx in (-spread, spread)]
        return line[::-1] if reverse else line

    # A lower line always draws at peek. Another lies above the wrapped
    # card at the target zoom. Just one of two optional whole lines fits.
    stub = ([[lon - .1, lat - .13], [lon - .1, lat - .12]] if wrapped
            else [[-123.6, 38.1], [-123.6, 38.2]])
    for f, depth, level, lines in ((lower, 10, 17, [across(near)]), (upper, 8, start, [stub, across(far)]),
                                   (final, 9, start if wrapped else 18, [across(-190)]),
                                   (other, 15 if wrapped else 5, 18, [stub, across(0, 4864)])):
        _metre_feature(f, level)
        f['properties']['depth_m'] = depth
        f['geometry']['coordinates'] = lines
    previous['properties'].update(tier='z13', minzoom=13)
    previous['properties'].pop('maxzoom', None)
    # A pan near the second prior line competes for the last slot.
    if wrapped:
        previous['geometry']['coordinates'] = [across(far), across(0, 4864)]
        region = {'id': 'monterey-point-sur', 'bounds': [-122.2, 36.1, -121.7, 36.7]}
    else:
        previous['geometry']['coordinates'] = [across(0), across(0, 5204)]
        region = {'id': 'bodega-point-reyes', 'bounds': [-123.7, 37.95, -122.7, 38.5]}
    original['provenance'].update(region_id=region['id'], bounds=region['bounds'])
    prior = contours._with_features(original, [previous])
    full = contours._with_features(original, [lower, upper, final, other])
    full['provenance'].update(set=dc.M_V1, units='m')
    monkeypatch.setattr(contours, '_metre_order', lambda *_: [(1, 1), (3, 1)])
    slot = min(len(_encoded(f['geometry']['coordinates'][1])) for f in (upper, other))
    cap = len(_encoded(full)) + contours._stamp_bytes(full) - slot
    monkeypatch.setattr(dc, 'size_budgets', lambda _: (cap, cap))
    held = contours._selected_pair(full, region, ctx.contour_view)
    result, overview, *_ = contours._selected_pair(full, region, ctx.contour_view, prior=prior)

    def drawn(doc, zoom, limit, card=top):
        scale = 512 * 2**(zoom - 18)
        return [p['depth_m'] for f in doc['features'] if (p := f['properties'])['minzoom'] <= zoom
                for line in f['geometry']['coordinates']
                if abs(line[0][0] - lon) / unit * scale / 512 < 195
                and card <= camera + (contour_detail._point(*line[0])[1] - row) * scale < limit]

    assert drawn(held[0], zoom, bottom) == [8]
    assert 10 in drawn(result, zoom, 612)
    assert 9 in drawn(result, 18, 366, 130)
    assert drawn(result, zoom, bottom) == [8]
    assert held[1] == overview and len(_encoded(result)) + contours._stamp_bytes(full) <= cap


@pytest.mark.parametrize('reverse', [False, True])
def test_metre_last_crossing_can_be_inside_a_segment(reverse):
    i, j = 65536, 65535

    def point(x, y):
        lon = (i + .5 + 195 * x / 512) * 360 / 2**17 - 180
        lat = math.degrees(math.atan(math.sinh(math.pi * (1 - 2 * (j + .5 + 241 * y / 512) / 2**17))))
        return [lon, lat]

    # In half-window units x+y=1.4 is tangent at (.7, .7).
    # Neither endpoint intersects the screen even at the widest zoom.
    line = [point(0, 1.4), point(1.4, 0)]
    if reverse:
        line.reverse()
    reach = {}
    centre = (i, j)
    assert contour_detail._screens(line, {centre}, height=241, boundaries=reach)[centre] > 0
    assert reach[centre] == pytest.approx(.7)
    assert contour_detail._screens(line, {centre}, height=241, span=.701)
    assert not contour_detail._screens(line, {centre}, height=241, span=.699)


@pytest.mark.parametrize('reverse', [False, True])
def test_metre_crossing_stays_visible_until_next_eligible_line(morro_pair, reverse):
    ctx, original, _ = morro_pair
    early, middle, final, old = original['features'][:4]
    unit = 360 / (512 * 2**17)

    def segment(offset):
        x = (64.5 * 512 + offset) * unit
        return [[x, .4], [x, .402]]

    # Both alternatives draw at 16. The cheaper one disappears by
    # 16.5 at this centre. The line at the centre starts only at 17.
    for f, dx, level in ((early, 620, 16), (middle, -350, 16), (final, 0, 17)):
        _metre_feature(f, level)
        f['properties']['depth_m'] = 60
        f['geometry']['coordinates'] = [segment(dx)]
    old['properties'].update(tier='z13', minzoom=13)
    old['properties'].pop('maxzoom', None)
    old['geometry']['coordinates'] = [segment(0)]
    prior = contours._with_features(original, [old])
    pier = ctx.contour_view['pier_view']['contours_tier']
    parts = [(0, 0), (1, 0), (2, 0)]
    if reverse:
        parts.reverse()

    def pick(former):
        return next(contour_detail.preferred(prior, pier, [early, middle, final], {0: parts}, {(2, 0)},
                                             lambda i, j: 240 if i == 1 else 180, 400, former))

    assert pick([]) == (0, 0)
    assert pick([(1, 0)]) == (1, 0)


def test_metre_single_expensive_crossing_cannot_monopolise_a_tight_fit(morro_pair):
    ctx, original, _ = morro_pair
    deep, shallow, previous = original['features'][:3]
    _metre_feature(deep, 18)
    deep['properties']['depth_m'] = 25
    deep['geometry']['coordinates'] = [[[.0013, .0013], [.0015, .0015]]]
    previous['properties'].pop('maxzoom', None)
    previous['geometry'] = deep['geometry']
    _metre_feature(shallow, 15)
    shallow['geometry']['coordinates'] = [[[.1013, .1013], [.1015, .1015]]]
    old = contours._with_features(original, [previous])
    pier = ctx.contour_view['pier_view']['contours_tier']

    def first(available):
        order = contour_detail.preferred(old, pier, [deep, shallow], {0: [(0, 0), (1, 0)]}, set(),
                                         lambda *_: 1000, available)
        return next(order)

    assert first(2000) == (0, 0)
    assert first(1100) == (1, 0)


def test_metre_reprices_siblings_only_when_the_first_part_is_accepted(morro_pair):
    _, original, _ = morro_pair
    features = [_metre_feature(f, 17) for f in original['features'][:2]]
    for f in features:
        f['properties']['depth_m'] = 25
    choices = [(0, 0), (0, 1), (1, 0)]
    bids = {part: {part: 1} for part in choices}
    kept = set()

    def price(i, j):
        if i:
            return 200
        return 100 if j == 0 or (0, 0) in kept else 400

    assert list(contour_detail._remaining(features, {0: choices}, kept, price, bids)) == [
        (0, 0), (1, 0), (0, 1)]
    order = contour_detail._remaining(features, {0: choices}, kept, price, bids)
    assert next(order) == (0, 0)
    kept.add((0, 0))
    assert list(order) == [(0, 1), (1, 0)]


def test_metre_long_steps_prefer_one_affordable_adjacent_pair_per_tile(morro_pair):
    _, original, _ = morro_pair
    # 200+ px per depth at z18, in one tile. Depth 5 is cheaper but
    # has no neighbour. The 1 m part already in the file makes 2 m a
    # better choice here than 3 m. A short 4 m part cannot help 5 m.
    features = [_metre_feature(f, 18) for f in original['features']]
    for f, d in zip(features, (1, 2, 3, 4, 5)):
        f['properties']['depth_m'] = d
        y = .001 + d * .0001
        f['geometry']['coordinates'] = [[[.0005, y], [.0007 if d == 4 else .0018, y]]]
    bands = {0: [(i, 0) for i in range(5)]}
    costs = [0, 150, 120, 90, 60]
    order = contour_detail._remaining(features, bands, {(0, 0)}, lambda i, j: costs[i], {})
    assert next(order) == (1, 0)


def test_metre_projected_length_clips_segments_without_a_vertex_in_the_window():
    # Test positions in CSS pixels relative to a tile corner at the equator.
    def point(x, y):
        pixels = 512 * 2**17
        return [x * 360 / pixels, math.degrees(math.atan(math.sinh(-y * math.tau / pixels)))]

    origin = 2**16
    middle = (origin, origin)
    line = [point(-100, 256), point(800, 256)]
    assert contour_detail._screens(line)[middle] == pytest.approx(390)
    assert contour_detail._screens(line, tiles=True)[middle] == pytest.approx(512)
    # At the fine panning stride, each cell spans only 64 px. Crossing
    # cells must not multiply the contribution of a long shallow line.
    cells = contour_detail._screens(line, tiles=True, step=8)
    assert cells[origin * 8, origin * 8 + 4] == pytest.approx(64)
    assert sum(cells.values()) == pytest.approx(900)
    assert contour_detail._screens(list(reversed(line)), {middle}) == {middle: pytest.approx(390)}
    line = [point(256, -88), point(256, -88), point(256, 788)]
    assert contour_detail._screens(line)[middle] == pytest.approx(766)
    assert contour_detail._screens(line, height=241)[middle] == pytest.approx(482)
    assert contour_detail._screens(line, step=4)[origin * 4 + 2, origin * 4 + 2] == pytest.approx(766)
    line = [point(-100, 512), point(1200, 512)]
    assert contour_detail._screens(line, zoom=17)[origin // 2, origin // 2] == pytest.approx(390)


def test_metre_scale_respects_spacing_and_closed_loop_collapse(morro_pair):
    _, original, _ = morro_pair
    feature = _metre_feature(original['features'][0], 8)
    # The loop's path exceeds 0.375 px at z8, but every vertex lies inside
    # the simplifier's tolerance from the start. A long path alone won't draw.
    loop = [[0, 0], [0, .001], [.001, .001], [.001, 0], [0, 0]]
    feature['geometry']['coordinates'] = [loop, [[0, 0], [.01, 0]], [[0, 60], [0, 60.003]]]
    assert contours._metre_scale(feature, 0)[0] == 11
    assert contours._metre_scale(feature, 1)[0] == 8
    assert contours._metre_scale(feature, 2)[0] == 8  # latitude projected into Web Mercator
    feature['properties']['minzoom'] = 10
    assert contours._metre_scale(feature, 1)[0] == 10


def test_metre_repeated_later_depth_cannot_displace_one_whole_coast(morro_pair, monkeypatch):
    ctx, original, _ = morro_pair
    early, late = original['features'][:2]
    _metre_feature(early, 8)
    _metre_feature(late, 9)['properties']['source_id'] = early['properties']['source_id']
    stub = [[0.1, 0.2], [0.10001, 0.2]]
    coast = [[round(.101 + k * .001, 3), .21] for k in range(39)]
    early['geometry']['coordinates'] = [stub, coast]
    late['geometry']['coordinates'] = [[[.11111, .21], [.11112, .21]]]
    original['features'] = [early, late]
    original['provenance'].update(set=dc.M_V1, units='m', features=2)
    expected = contours._with_features(original, [early])
    stamp = contours._stamp_bytes(original)
    caps = tuple(len(_encoded(item)) + stamp for item in (expected, dc.overview_contours(expected)))
    monkeypatch.setattr(dc, 'size_budgets', lambda _: caps)
    unmodified = _encoded(original)
    for _ in range(2):
        full, overview, _, metrics = contours._selected_pair(original, ctx.contour_job[1], ctx.contour_view)
        assert full == expected
        assert overview == dc.overview_contours(expected)
        assert metrics['overview']['retained_lines'] == 2
        assert metrics['overview']['dropped_lines_by_group'][0]['minzoom'] == 9
        assert _encoded(original) == unmodified


@pytest.mark.parametrize('zoom', [8, 13])
def test_metre_fit_keeps_whole_lines_visible_at_first_zoom(morro_pair, monkeypatch, zoom):
    # Each cell contains many cheap stubs. The longer z+1 line cannot fill a hole at z.
    ctx, original, _ = morro_pair
    first, later = original['features'][:2]
    original['features'] = [first, later]
    original['provenance'].update(set=dc.M_V1, units='m', features=2)
    for i, feature in enumerate(original['features']):
        _metre_feature(feature, zoom + i)
    stubs = [[[0.11, y], [0.11001, y]] for y in (0.21, 0.71)]
    early = [[[0.101, y], [0.122, y + 0.003], [0.139, y]] for y in (0.21, 0.71)]
    spare = [[[0.12, y], [0.12001, y]] for y in (0.22, 0.23, 0.24, 0.72, 0.73, 0.74)]
    first['geometry']['coordinates'] = stubs + spare + early
    later['geometry']['coordinates'] = [[[0.11001, 0.22], [0.11202, 0.22]],
                                        [[0.1, 0.23], [0.125, 0.24], [0.149, 0.23]]]
    floor = stubs if zoom == 8 else stubs[:1]
    expected = contours._with_features(original, [
        {**first, 'geometry': {**first['geometry'], 'coordinates': floor + early}},
        {**later, 'geometry': {**later['geometry'], 'coordinates': later['geometry']['coordinates'][:1]}}])
    stamp = contours._stamp_bytes(original)
    caps = tuple(len(_encoded(doc)) + stamp for doc in (expected, dc.overview_contours(expected)))
    monkeypatch.setattr(dc, 'size_budgets', lambda _: caps)
    full, overview, _, metrics = contours._selected_pair(original, ctx.contour_job[1], ctx.contour_view)
    assert full == expected
    assert overview == dc.overview_contours(expected)
    assert metrics['full']['retained_groups'] == 2
    assert tuple(len(_encoded(doc)) + stamp for doc in (full, overview)) == caps


def test_metre_prefers_another_shallow_tile_before_a_third_line_in_the_same_tile(morro_pair, monkeypatch):
    ctx, original, _ = morro_pair
    feature = _metre_feature(original['features'][0], 15)
    stub = [[.001, .012], [.00101, .012]]
    widest = [[.0001, .0121], [.0026, .0121]]
    duplicate = [[.0002, .0122], [.0025, .0122]]
    across = [[.0091, .0123], [.0102, .0123]]
    assert contours._metre_tiles(widest) == contours._metre_tiles(duplicate) == {(65536, 65531)}
    assert contours._metre_tiles(across) == {(65539, 65531)}
    assert len({contours._coverage_cell(line) for line in (stub, widest, duplicate, across)}) == 1
    feature['geometry']['coordinates'] = [stub, widest, duplicate, across]
    original['features'] = [feature]
    original['provenance'].update(set=dc.M_V1, units='m', features=1)
    expected = contours._with_features(original, [
        {**feature, 'geometry': {**feature['geometry'], 'coordinates': [stub, widest, across]}}])
    stamp = contours._stamp_bytes(original)
    caps = tuple(len(_encoded(doc)) + stamp for doc in (expected, dc.overview_contours(expected)))
    monkeypatch.setattr(dc, 'size_budgets', lambda _: caps)
    full, overview, _, metrics = contours._selected_pair(original, ctx.contour_job[1], ctx.contour_view)
    assert full == expected and overview == dc.overview_contours(full)
    assert metrics['full']['retained_lines'] == 3


def test_metre_pairs_use_only_accepted_whole_lines():
    left, right, paired = (1, 1), (1, 2), (1, 3)
    # At left and right one line can complete both pairs. The cheaper single
    # is a worse use of the available bytes. The third tile has a pair already.
    footprints = {(0, 0): (3, {left}), (1, 0): (5, {right}),
                  (2, 0): (4, {left, right}), (2, 1): (4, {left}),
                  (3, 0): (1, {paired}), (4, 0): (2, {paired}), (5, 0): (3, {paired})}
    selected = {0: {0}, 1: {0}, 2: set(), 3: {0}, 4: {0}, 5: set()}

    def cost(i, j):
        return ((30, 20)[j] if i == 2 else 5), True

    assert contours._metre_pairs(footprints, selected, cost) == [(15, -2, 2, 0)]
    # Without a retained line at the right the cheaper left-only part wins.
    selected[1].clear()
    assert contours._metre_pairs(footprints, selected, cost) == [(20, -1, 2, 1)]
    selected[2].add(1)
    assert not contours._metre_pairs(footprints, selected, cost)


def test_arena_compaction_retains_separated_coast_sections(morro_pair, monkeypatch):
    # The same source/depth/tier can span separate coastal cells. A fitting
    # algorithm that keeps only one line per group loses the other cells.
    ctx, original, _ = morro_pair
    ctx.contour_job[1]['id'] = original['provenance']['region_id'] = 'point-arena-bodega'
    feature = original['features'][0]
    north = [[0.1, 0.8], [0.2, 0.8]]
    south = [[0.1, 0.2], [0.2, 0.2]]
    feature['geometry']['coordinates'] = [north, south]
    original['features'] = [feature]
    original['provenance']['features'] = 1
    # Trigger fitting while still leaving room for both original segments.
    original['features'].append({**feature, 'id': 'extra',
                                 'geometry': {'type': 'MultiLineString', 'coordinates': [north]}})
    original['provenance']['features'] = 2
    desired = contours._with_features(original, [feature])
    stamp = contours._stamp_bytes(original)
    monkeypatch.setattr(dc, 'size_budgets', lambda _: (len(_encoded(desired)) + stamp,
                                                       len(_encoded(dc.overview_contours(desired))) + stamp))
    fitted, _, _, _ = contours._selected_pair(original, ctx.contour_job[1], ctx.contour_view)
    lines = [line for item in fitted['features'] for line in item['geometry']['coordinates']]
    assert north in lines and south in lines


def test_arena_band_floor_prefers_incremental_cost_over_new_group(morro_pair, monkeypatch):
    # Opening a new group in the middle must not crowd out a third band when
    # adding all three intact lines to the first feature exactly fits.
    ctx, original, _ = morro_pair
    ctx.contour_job[1]['id'] = original['provenance']['region_id'] = 'point-arena-bodega'
    first, second = original['features'][:2]
    lines = [[[i / 100, lat] for i in range(30)] for lat in (0.21, 0.41, 0.81)]
    first['geometry']['coordinates'] = lines
    second['geometry']['coordinates'] = [lines[1]]
    original['features'] = [first, second]
    original['provenance']['features'] = 2
    desired = contours._with_features(original, [first])
    stamp = contours._stamp_bytes(original)
    caps = (len(_encoded(desired)) + stamp, len(_encoded(dc.overview_contours(desired))) + stamp)
    monkeypatch.setattr(dc, 'size_budgets', lambda _: caps)
    full, overview, _, _ = contours._selected_pair(original, ctx.contour_job[1], ctx.contour_view)
    assert full == desired
    assert overview == dc.overview_contours(desired)
    assert tuple(map(lambda item: len(_encoded(item)) + stamp, (full, overview))) == caps


@pytest.mark.parametrize('region_id', sorted(contours.COVERAGE_FIT_REGIONS & contours.WHOLE_LINE_BUDGET_REGIONS))
def test_coverage_fit_leaves_room_for_the_preview_review_stamp(morro_pair, region_id, monkeypatch):
    # Point Arena's overview was fitted to 299,987 bytes, then the Central preview assembler stamped
    # review_expires/review_days and refused it at 300,035 against the 300,000-byte cap.
    ctx, original, _ = morro_pair
    ctx.contour_job[1]['id'] = original['provenance']['region_id'] = region_id
    first, second = original['features'][:2]
    short = [[[0.1, lat], [0.11, lat]] for lat in (0.21, 0.41, 0.81)]
    long = [[[i / 100, lat + 0.01] for i in range(30)] for lat in (0.21, 0.41, 0.81)]
    first['geometry']['coordinates'] = short + long
    second['geometry']['coordinates'] = [[[0.1 + i / 1000, 0.42] for i in range(100)]]  # never fits
    original['features'] = [first, second]
    original['provenance']['features'] = 2
    # Without the reserve the fitter keeps all six lines of the first feature and fills both caps to the byte.
    desired = contours._with_features(original, [first])
    caps = (len(_encoded(desired)), len(_encoded(dc.overview_contours(desired))))
    monkeypatch.setattr(dc, 'size_budgets', lambda _: caps)
    pair = contours._selected_pair(original, ctx.contour_job[1], ctx.contour_view)[:2]
    for document, cap in zip(pair, caps):
        # Stamp exactly as scripts/relief/central_preview_assets.py does, then encode canonically.
        stamped = {**document, 'provenance': {**document['provenance'], 'review_expires': '2027-12-07',
                                              'review_days': dc.SOURCE_REVIEW_DAYS}}
        assert len(receipts.canonical(stamped)) <= cap
    kept = [line for feature in pair[0]['features'] for line in feature['geometry']['coordinates']]
    assert all(line in kept for line in short)


def test_arena_refuses_if_overview_bands_do_not_fit(morro_pair, monkeypatch):
    ctx, original, _ = morro_pair
    ctx.contour_job[1]['id'] = original['provenance']['region_id'] = 'point-arena-bodega'
    feature = original['features'][0]
    feature['geometry']['coordinates'] = [[[0.1, 0.8], [0.2, 0.8]], [[0.1, 0.2], [0.2, 0.2]]]
    original['features'] = [feature]
    original['provenance']['features'] = 1
    one = {**feature, 'geometry': {**feature['geometry'], 'coordinates': feature['geometry']['coordinates'][:1]}}
    one = contours._with_features(original, [one])
    monkeypatch.setattr(dc, 'size_budgets', lambda _: (len(_encoded(one)), len(_encoded(dc.overview_contours(one)))))
    with pytest.raises(receipts.ReceiptError, match='cannot retain overview cell'):
        contours._selected_pair(original, ctx.contour_job[1], ctx.contour_view)


@pytest.mark.parametrize('region_id', ['santa-barbara-channel', 'point-reyes-pigeon', 'point-arena-bodega'])
def test_unserved_regions_keep_east_and_west_coast_sections(morro_pair, region_id, monkeypatch):
    # East-west coasts (Santa Barbara Channel) span little latitude: with latitude bands alone the
    # cheaper western lines take the budget and the eastern coast is lost.
    ctx, original, _ = morro_pair
    ctx.contour_job[1]['id'] = original['provenance']['region_id'] = region_id
    feature = original['features'][0]
    west, west2 = [[0.1, 0.5], [0.12, 0.5]], [[0.1, 0.5], [0.13, 0.5]]
    east = [[0.8, 0.5], [0.825, 0.5]]
    feature['geometry']['coordinates'] = [west, west2, east]
    original['features'] = [feature]
    original['provenance']['features'] = 1
    desired = contours._with_features(original, [{**feature, 'geometry': {
        **feature['geometry'], 'coordinates': [west, east]}}])
    stamp = contours._stamp_bytes(original)
    monkeypatch.setattr(dc, 'size_budgets', lambda _: (len(_encoded(desired)) + stamp,
                                                       len(_encoded(dc.overview_contours(desired))) + stamp))
    fitted, _, _, _ = contours._selected_pair(original, ctx.contour_job[1], ctx.contour_view)
    lines = [line for item in fitted['features'] for line in item['geometry']['coordinates']]
    assert west in lines and east in lines


def test_arena_fits_an_oversized_survey_edge_longest_parts_first(morro_pair, monkeypatch):
    # San Diego (AGE-757): 58 BlueTopo tiles made one 325,903-byte survey edge. It draws from the first tier's
    # zoom, so it is in the overview too, and kept whole it alone overflowed the 300 KB overview cap
    # ("protected features exceed budget"). Overview cells and depth groups come first, then its longest parts.
    ctx, original, _ = morro_pair
    ctx.contour_job[1]['id'] = original['provenance']['region_id'] = 'san-diego'
    feature = original['features'][0]
    north, south = [[0.1, 0.8], [0.2, 0.8]], [[0.1, 0.2], [0.2, 0.2]]
    feature['geometry']['coordinates'] = [north, south]
    short = [[0.5 + i / 100_000, 0.5] for i in range(60)]  # the most bytes, the shortest part
    long = [[0.3 + i / 100, 0.6] for i in range(30)]
    medium = [[0.3 + i / 100, 0.4] for i in range(10)]
    edge = {'type': 'Feature', 'id': 'a-edge', 'geometry': {'type': 'MultiLineString', 'coordinates': [short, long, medium]},
            'properties': {k: feature['properties'][k] for k in ('survey_date', 'vertical_datum', 'source_id')}
            | {'kind': 'survey-edge', 'minzoom': feature['properties']['minzoom'], 'index': False}}
    original['features'] = [feature, edge]
    original['provenance']['features'] = 2
    desired = contours._with_features(original, [feature, {**edge, 'geometry': {**edge['geometry'],
                                                                                'coordinates': [long, medium]}}])
    stamp = contours._stamp_bytes(original)
    monkeypatch.setattr(dc, 'size_budgets', lambda _: (len(_encoded(desired)) + stamp,
                                                       len(_encoded(dc.overview_contours(desired))) + stamp))
    full, overview, _, metrics = contours._selected_pair(original, ctx.contour_job[1], ctx.contour_view)
    assert full == desired
    assert overview == dc.overview_contours(desired)
    assert metrics['full']['dropped_survey_edge_lines'] == 1


def test_served_regions_keep_the_reviewed_fitter():
    # Served releases must reproduce byte for byte; only regions not yet served use the coverage fitter.
    assert contours.COVERAGE_FIT_REGIONS.isdisjoint({
        'big-sur-coast', 'cambria-san-simeon', 'crescent-city', 'fort-bragg-point-arena',
        'humboldt-bay-cape-mendocino', 'monterey-point-sur', 'morro-bay', 'point-arguello-conception',
        'santa-cruz-monterey-bay', 'shelter-cove-north-mendocino', 'south-big-sur-san-simeon', 'trinidad-klamath'})


def test_central_coast_region_drops_a_group_that_no_longer_fits_and_morro_still_refuses(morro_pair, tmp_path, monkeypatch):
    # Arguello's overview floor (one whole line per group) was 18% over budget; Central regions drop the
    # last group that does not fit and say so in the metrics, Morro Bay keeps the hard refusal.
    ctx, original, compacted = morro_pair
    expected = tuple(map(_encoded, (compacted, dc.overview_contours(compacted))))
    full_cap, overview_cap = map(len, expected)
    monkeypatch.setattr(dc, 'size_budgets', lambda _: (full_cap, overview_cap - 1))
    with pytest.raises(receipts.ReceiptError, match='cannot retain group'):
        contours.build(ctx, tmp_path)  # morro-bay
    ctx.contour_job[1]['id'] = original['provenance']['region_id'] = 'point-arguello-conception'
    metrics = contours.build(ctx, tmp_path)
    full, overview = (json.loads((tmp_path / n).read_bytes()) for n in ('contours.geojson', 'contours-overview.geojson'))
    assert (tmp_path / 'contours-overview.geojson').stat().st_size <= overview_cap - 1
    assert metrics['compacted'] is True
    assert metrics['overview']['retained_groups'] == metrics['overview']['original_groups'] - 1
    assert metrics['full']['retained_groups'] == metrics['full']['original_groups'] - 1
    assert any(row['dropped'] for row in metrics['overview']['dropped_lines_by_group'])
    assert dc.overview_contours(full) == overview
