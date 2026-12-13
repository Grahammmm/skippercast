"""A previous chart must be a real, distinct, still-eligible release."""
from datetime import date
from hashlib import sha256
import json
from types import SimpleNamespace

import pytest

from skippercast import style
from skippercast.platform import build, contour_reference as ref, depth_contours as dc
from skippercast.platform.contracts import atomic_json
from tests._support import NOW

TODAY = date(2026, 12, 12)
OLD = 'a' * 64
NEW = 'b' * 64


def chart(kind, config, source, kit):
    common = dict(source_id=source, survey_date='2021', vertical_datum='MLLW')
    row = dict(**common, name='Survey', attribution='Credit', sha256='1' * 64)
    meta = dict(region_id=config['id'], bounds=config['bounds'], features=1,
                sources=[row], sources_omitted=[], set=kind, contours=kit.digest('contours'))
    props = dict(**common, kind='contour', estimated=True, native_cell_m=1)
    if kind == dc.FT_V3:
        tier, stop = next(dc.v3_tiers(kit, 1, certified=True))
        feet, index = next(iter(dc.v3_levels(tier).items()))
        props.update(tier=tier['name'], minzoom=tier['min_zoom'], depth_ft=feet, index=index)
        if stop is not None:
            props['maxzoom'] = stop
        meta.update(units='ft', shelf_limit_ft=dc.V2_SHELF_LIMIT_FT)
    else:
        props.update(tier='metre', minzoom=8, depth_m=5, index=True)
        meta.update(units='m', shelf_limit_m=90)
    geometry = {'type': 'MultiLineString', 'coordinates': [[[.1, .1], [.9, .7]]]}
    return dict(type='FeatureCollection', provenance=meta, features=[
        dict(type='Feature', id='coast', properties=props, geometry=geometry)])


@pytest.fixture
def pair(tmp_path):
    config = {'id': 'morro-bay', 'bounds': [0, 0, 1, 1]}
    kit = style.load('nearshore-v1.0.0').view('contours')
    sources = {key: dict(id=key, needs=['bathymetry'], review_status='approved', reviewed_at='2026-12-01',
                         rights=dict(public_display='allowed', attribution='Credit')) for key in ('old', 'new')}
    selected = [dict(id=k, rights=v['rights'], attribution='Credit', survey_dates=['2021']) for k, v in sources.items()]
    look = dict(contours=kit.digest('contours'))
    previous = dict(generation=OLD, style=look, release_sha256='2' * 64, envelope_sha256='3' * 64, sha256='4' * 64)
    pointer = dict(schema='sc-relief-pointer/1', region=config['id'], private=False, status='reviewed',
                   generation=NEW, previous=previous, style=look, sources=selected, bounds=config['bounds'])
    root = tmp_path / 'repo'
    out = root / 'dist/regions' / config['id']
    primary = root / 'catalog/depth-contours/morro-bay.geojson'
    source = root / ref.source_path(config['id'], OLD)
    atomic_json(primary, chart(dc.M_V1, config, 'new', kit))
    atomic_json(source, chart(dc.FT_V3, config, 'old', kit))
    atomic_json(root / 'catalog/relief/morro-bay.json', pointer)
    dc.publish_depth_contours(root, config, out, sources)
    return root, config, out, sources


def amend(path, change):
    doc = json.loads(path.read_bytes())
    change(doc)
    atomic_json(path, doc)


def test_compile_pins_the_actual_four_files_and_keeps_previous_units(pair):
    root, config, out, _ = pair
    before = [(out / name).read_bytes() for name in ref.PRIMARY]
    pins = ref.publish_reference(*pair, TODAY)
    assert pins['generation'] == NEW and pins['previous_generation'] == OLD
    for names, kind, prefix in [(ref.PRIMARY, dc.M_V1, 'metre'), (ref.REFERENCE, dc.FT_V3, 'feet')]:
        full, overview = [json.loads((out / leaf).read_bytes()) for leaf in names]
        assert full['provenance']['set'] == kind
        assert dc.overview_contours(full) == overview
        for name, key in zip(names, (prefix, prefix + '_overview'), strict=True):
            assert pins[key] == sha256((out / name).read_bytes()).hexdigest()
    assert build.chart_files(out) == sorted([*ref.PRIMARY, *ref.REFERENCE])
    assert ref.publish_reference(*pair, TODAY) == pins
    assert [(out / name).read_bytes() for name in ref.PRIMARY] == before
    assert root / ref.source_path(config['id'], OLD) != out / ref.REFERENCE[0]


@pytest.mark.parametrize('case', ['wrong-generation', 'style', 'held', 'denied', 'omitted', 'expired', 'date',
                                  'units', 'other-region', 'stale-overview', 'second-import', 'link'])
def test_bad_reference_cannot_publish_or_change_the_primary(pair, case):
    root, config, out, sources = pair
    pointer = root / 'catalog/relief/morro-bay.json'
    source = root / ref.source_path(config['id'], OLD)
    if case == 'wrong-generation':
        amend(pointer, lambda d: d['previous'].update(generation='c' * 64))
    elif case == 'style':
        amend(pointer, lambda d: d['previous']['style'].update(contours='d' * 64))
    elif case == 'held':
        amend(source, lambda d: d['features'][0]['properties'].update(publication_held=False))
    elif case == 'denied':
        sources['old']['rights']['public_display'] = 'denied'
    elif case == 'omitted':
        amend(pointer, lambda d: d['sources'].pop(0))
    elif case == 'expired':
        sources['old']['reviewed_at'] = '2020-01-01'
    elif case == 'date':
        amend(pointer, lambda d: d['sources'][0].update(survey_dates=['2023']))
    elif case == 'units':
        source.write_bytes((out / ref.PRIMARY[0]).read_bytes())
    elif case == 'other-region':
        amend(source, lambda d: d['provenance'].update(region_id='other'))
    elif case == 'stale-overview':
        amend(out / ref.PRIMARY[1], lambda d: d['features'].clear())
    elif case == 'second-import':
        (source.parent / 'other').write_bytes(source.read_bytes())
    else:
        other = source.rename(root / 'elsewhere')
        source.symlink_to(other)
    before = [(out / name).read_bytes() for name in ref.PRIMARY]
    with pytest.raises(ValueError):
        ref.publish_reference(*pair, TODAY)
    assert [(out / name).read_bytes() for name in ref.PRIMARY] == before
    assert all(not (out / name).exists() for name in ref.REFERENCE)


def stage_pair(pair, monkeypatch, slug='morro-bay'):
    """Tiny protected base, actual data blobs, two publishers, index, overlay and Git scope."""
    from scripts.relief import morro_sources_overlay as overlay
    from skippercast.relief import previous_chart
    from tests.unit.test_morro_stage_controller import commit, git

    root, config, _, sources = pair
    # The input-only fixture is outside the candidate checkout.
    monkeypatch.setattr(previous_chart, 'datetime', SimpleNamespace(now=lambda tz: NOW.astimezone(tz)))
    work = root.parent / 'candidate'
    work.mkdir()
    git(work, 'init', '-q')
    config = dict(config, id=slug)
    out = work / 'dist/regions' / slug
    names = overlay.inputs(slug)
    ptr = work / names['pointer']
    incoming = json.loads((root / 'catalog/relief/morro-bay.json').read_bytes())
    incoming.update(region=slug, release_sha256='c' * 64, native_support_by_zoom={})
    previous = {**incoming, **incoming['previous'], 'previous': None}
    for ident, row in sources.items():
        row.update(name=ident, provider='Agency', reviewed_at=NOW.date().isoformat())
    atomic_json(work / names['catalogue'], dict(schema_version=1, sources=list(sources.values())))
    atomic_json(work / 'regions' / slug / 'region.json', config)
    primary = work / 'catalog/depth-contours' / f'{slug}.geojson'
    kit = style.load('nearshore-v1.0.0').view('contours')
    atomic_json(ptr, previous)
    atomic_json(primary, chart(dc.FT_V3, config, 'old', kit))
    dc.publish_depth_contours(work, config, out, sources)
    index = out / 'region.json'
    atomic_json(index, dict(**config, chart_files=build.chart_files(out)))
    # Supply the unrelated site catalogue from memory. Render the actual credit page.
    def collect(_tree):
        return dict(sources=sources, needs={}, runtime=[], regions=[
            dict(id=slug, name='Bay', status='active', layers={'Depth contours': {'old': ''}})])

    monkeypatch.setattr(overlay.register, 'collect', collect)
    page = work / 'dist/sources.html'
    template = '<p>Before</p><h2>Current official checks</h2><p>After</p>'
    page.write_text(overlay.register.splice(template, overlay.register.render(collect(work))[0]))
    base = commit(work, {}, 'old reviewed data')
    previous_chart.retain(work, slug, previous)
    atomic_json(ptr, incoming)
    atomic_json(primary, chart(dc.M_V1, config, 'new', kit))
    dc.publish_depth_contours(work, config, out, sources)
    pins = ref.publish_reference(work, config, out, sources, NOW.date())
    atomic_json(index, dict(**config, contour_reference=pins, chart_files=build.chart_files(out)))
    hashes = {key: sha256((work / path).read_bytes()).hexdigest() for key, path in names.items()}
    html, receipt = overlay.render(work, hashes, slug)
    assert set(receipt['contour_sources']) == {'old', 'new'}
    rows = list(overlay.register._contour_sources(work))
    assert len(rows) == 1 and {k for k, _ in rows[0][1]} == {'old', 'new'}
    page.write_bytes(html)
    return work, base, commit(work, {}, 'complete replacement'), out, ptr


@pytest.mark.parametrize('slug', ['morro-bay', 'monterey-point-sur'])
def test_only_an_exact_protected_base_chart_can_be_added(pair, monkeypatch, slug):
    from scripts.relief import morro_stage_controller as controller
    from tests.unit.test_morro_stage_controller import commit
    work, base, sha, out, _ = stage_pair(pair, monkeypatch, slug)
    paths = controller.scope(work, base, sha, slug)
    assert len(paths) == 9 and ref.source_path(slug, OLD) in paths
    # A genuine older file at a different path is still outside scope.
    extra = commit(work, {'dist/regions/other/depth-reference.geojson':
                          (out / ref.REFERENCE[0]).read_bytes()}, 'outside area')
    with pytest.raises(controller.HoldError, match='outside'):
        controller.scope(work, base, extra, slug)


@pytest.mark.parametrize('change', ['import', 'lineage', 'primary', 'reference', 'pin', 'extra', 'missing'])
def test_scope_rejects_a_partial_or_rebound_chart(pair, monkeypatch, change):
    from scripts.relief import morro_stage_controller as controller
    from tests.unit.test_morro_stage_controller import commit
    work, base, _, out, ptr = stage_pair(pair, monkeypatch)
    if change == 'import':
        path = work / ref.source_path('morro-bay', OLD)
        path.write_bytes(path.read_bytes() + b' ')
    elif change == 'lineage':
        amend(ptr, lambda d: d['previous'].update(sha256='d' * 64))
    elif change == 'primary':
        amend(out / ref.PRIMARY[1], lambda d: d['features'].clear())
    elif change == 'reference':
        amend(out / ref.REFERENCE[0], lambda d: d['features'].clear())
    elif change == 'pin':
        amend(out / 'region.json', lambda d: d['contour_reference'].update(feet='0' * 64))
    elif change == 'extra':
        amend(out / 'region.json', lambda d: d.update(name='different'))
    else:
        (out / ref.REFERENCE[1]).unlink()
    bad = commit(work, {}, 'partial or rebound chart')
    with pytest.raises(controller.HoldError):
        controller.scope(work, base, bad)


@pytest.mark.parametrize('name', ['..', 'other/../morro-bay', '/morro-bay', '', None])
def test_prior_lookup_refuses_invalid_regions_before_opening_a_directory(tmp_path, name):
    with pytest.raises(ValueError, match='region'):
        ref.previous_source(tmp_path, name)


@pytest.mark.parametrize('change', ['swap', 'missing', 'rebind', 'orphan', 'duplicate', 'slug'])
def test_readback_binds_exact_published_files_and_lineage(pair, change):
    from skippercast.relief.previous_chart import readback_charts

    root, config, out, _ = pair
    pins = ref.publish_reference(*pair, TODAY)
    pointer = json.loads((root / 'catalog/relief/morro-bay.json').read_bytes())
    doc = dict(id=config['id'], chart_files=build.chart_files(out), contour_reference=pins)
    files = {name: (out / name).read_bytes() for name in (*ref.PRIMARY, *ref.REFERENCE)}
    readback_charts(config['id'], doc, pointer, files.__getitem__)
    if change == 'swap':
        files[ref.REFERENCE[0]], files[ref.REFERENCE[1]] = files[ref.REFERENCE[1]], files[ref.REFERENCE[0]]
    elif change == 'missing':
        doc['chart_files'].remove(ref.REFERENCE[1])
    elif change == 'rebind':
        pointer['previous']['generation'] = '0' * 64
    elif change == 'orphan':
        del doc['contour_reference']
    elif change == 'duplicate':
        doc['chart_files'].append(ref.PRIMARY[1])
    else:
        doc['id'] = 'other'
    with pytest.raises(ValueError):
        readback_charts(config['id'], doc, pointer, files.__getitem__)


def test_legacy_region_does_not_adopt_leftover_output(pair):
    root, config, out, _ = pair
    (root / ref.DIRECTORY / config['id']).rename(root / 'earlier')
    assert ref.publish_reference(*pair, TODAY) is None
    (out / ref.REFERENCE[0]).write_text('{}')
    with pytest.raises(ValueError, match='orphan'):
        ref.publish_reference(*pair, TODAY)
