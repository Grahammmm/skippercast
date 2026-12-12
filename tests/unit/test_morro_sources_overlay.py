"""Overlay boundary: only reviewed candidate inputs may replace the Morro credit rows."""
from copy import deepcopy
from datetime import date
from hashlib import sha256
import json

import pytest

from scripts.relief import central_preview_assets, morro_sources_overlay as overlay
from skippercast import style
from skippercast.platform import depth_contours as depths


STYLE = 'a' * 64
RELEASE = 'b' * 64


def _contours(ids, *, overview=False):
    provenance: dict = dict(region_id='morro-bay', set='ft-v3', units='ft', contours=STYLE,
                      features=len(ids), sources=[dict(source_id=i, survey_date='unstated',
                                                       attribution=f'Credit & {i}') for i in ids])
    if overview:
        provenance['overview'] = {}
    return dict(type='FeatureCollection', provenance=provenance, features=[{} for _ in ids])


@pytest.fixture
def candidate(tmp_path, monkeypatch):
    root = tmp_path / 'tree'
    root.mkdir()
    output = tmp_path / 'stage-only'
    page = root / 'dist/sources.html'
    page.parent.mkdir()
    page.write_text('<p>Before</p><h2>Current official checks</h2><p>After</p>', encoding='utf-8')
    sources = {i: dict(id=i, name=f'Name {i}', provider='Agency', needs=[],
                       rights=dict(attribution=f'Credit & {i}', public_display='allowed'))
               for i in ('relief', 'coarse-only', 'detail-only', 'v1', 'other')}
    docs = dict(
        pointer=dict(region='morro-bay', private=False, status='reviewed', release_sha256=RELEASE,
                     style={'contours': STYLE}, native_support_by_zoom={},
                     sources=[dict(id='relief', attribution='Credit & relief', survey_dates=['unstated'])]),
        overview=_contours(['coarse-only'], overview=True), detail=_contours(['detail-only']),
        catalogue={'schema_version': 1, 'sources': list(sources.values())},
    )

    # The existing collector has its own contract tests. Exercise real rendering and the CLI
    # without copying the entire repository's unrelated source and region assets into each fixture.
    def collect(_root):
        return dict(sources=sources, needs={}, runtime=[], regions=[
            dict(id='morro-bay', name='Morro Bay', status='active', layers={
                'Depth contours': {'v1': ''}, 'Shoreline': {'other': ''}}),
            dict(id='elsewhere', name='Elsewhere', status='active', layers={'Depth contours': {'v1': ''}}),
        ])

    monkeypatch.setattr(overlay.register, 'collect', collect)
    return root, output, page, docs


def _args(candidate):
    root, output, _, docs = candidate
    args = ['--tree', str(root), '--out', str(output)]
    for name, doc in docs.items():
        path = root / overlay.INPUTS[name]
        path.parent.mkdir(parents=True, exist_ok=True)
        raw = json.dumps(doc).encode()
        path.write_bytes(raw)
        args += [f'--{name}-sha256', sha256(raw).hexdigest()]
    return args


def test_stage_page_replaces_morro_only_and_uses_both_contour_inputs(candidate, capsys):
    _, out, page, _ = candidate
    original = page.read_bytes()
    # Stale one-file overlays lose the overview-only row or leave the v1 row in Morro.
    assert overlay.main(_args(candidate)) == 0
    result = (out / 'sources.html').read_bytes()
    receipt = json.loads(capsys.readouterr().out)
    assert receipt['release_sha256'] == RELEASE
    assert receipt['html_sha256'] == sha256(result).hexdigest()
    morro, elsewhere = result.split(b'id="region-morro-bay"')[1].split(b'id="region-elsewhere"')
    for ident in (b'coarse-only', b'detail-only', b'relief', b'other'):
        assert b'Credit &amp; ' + ident in morro
    assert b'Credit &amp; v1' not in morro
    assert b'Credit &amp; v1' in elsewhere
    assert b'survey date not stated' in morro
    assert b'<p>Before</p>' in result and b'<p>After</p>' in result
    assert page.read_bytes() == original


@pytest.mark.parametrize('name', ['pointer', 'overview', 'detail', 'catalogue'])
def test_edited_inputs_are_refused_without_output(candidate, capsys, name):
    root, out, _, _ = candidate
    args = _args(candidate)
    path = root / overlay.INPUTS[name]
    path.write_bytes(path.read_bytes() + b' ')
    assert overlay.main(args) == 2
    assert f'{name}: SHA-256' in capsys.readouterr().err
    assert not out.exists()


@pytest.mark.parametrize('problem,expected', [
    ('style', 'wrong or held detail'), ('held', 'wrong or held detail'), ('role', 'wrong or held detail'),
    ('rights', 'not a public catalogue credit'), ('year', 'unsupported catalogue survey date'),
])
def test_hash_match_does_not_grant_display_or_science_claim(candidate, capsys, problem, expected):
    _, out, _, docs = candidate
    if problem == 'style':
        docs['detail']['provenance']['contours'] = 'c' * 64
    elif problem == 'held':
        docs['detail']['publication_held'] = False
    elif problem == 'role':
        docs['detail']['provenance']['overview'] = {}
    elif problem == 'rights':
        docs['catalogue']['sources'][0]['rights']['public_display'] = 'private'
    else:
        docs['catalogue']['sources'][0]['survey_year'] = 2022
    assert overlay.main(_args(candidate)) == 2
    assert expected in capsys.readouterr().err
    assert not out.exists()


@pytest.fixture
def metric(candidate):
    docs = candidate[-1]
    docs['catalogue']['sources'][0].update(needs=['bathymetry'], review_status='approved')
    bounds = [-121.95, 34.95, -120.55, 35.85]
    digest = style.digest('contours')
    docs['pointer'].update(schema='sc-relief-pointer/1', bounds=bounds, style={'contours': digest})
    detail = _contours(['relief'])
    p = detail['provenance']
    p.update(set='m-v1', units='m', contours=digest, bounds=bounds, shelf_limit_m=90, sources_omitted=[])
    p['sources'][0].update(vertical_datum='NAVD88', sha256='d' * 64)
    props = dict(source_id='relief', survey_date='unstated', vertical_datum='NAVD88', kind='contour',
                 tier='metre', minzoom=10, depth_m=5, native_cell_m=1, index=True, estimated=True)
    detail['features'] = [dict(type='Feature', id='five', properties=props,
                               geometry=dict(type='LineString', coordinates=[[-121, 35], [-121, 35.1]]))]
    docs.update(detail=detail, overview=deepcopy(depths.overview_contours(detail)))
    return candidate


def test_pinned_metre_pair_credits_only_the_actual_source(metric, capsys):
    _, out, page, _ = metric
    original = page.read_bytes()
    assert overlay.main(_args(metric)) == 0
    receipt = json.loads(capsys.readouterr().out)
    assert receipt['contour_sources'] == ['relief']
    rendered = (out / 'sources.html').read_bytes()
    assert receipt['html_sha256'] == sha256(rendered).hexdigest()
    morro = rendered.split(b'id="region-morro-bay"')[1].split(b'id="region-elsewhere"')[0]
    assert b'Credit &amp; relief' in morro and b'Credit &amp; v1' not in morro
    assert page.read_bytes() == original


@pytest.fixture
def metre_commit(metric):
    """Real git blobs, contour publication and overlay. The catalogue collector is the fixture above."""
    from tests.unit.test_morro_stage_controller import commit, git
    from scripts.relief import morro_stage_preview as preview

    root, _, page, docs = metric
    git(root, 'init', '-q')
    docs['catalogue']['sources'][0]['reviewed_at'] = '2026-09-01'
    config = {'id': 'morro-bay', 'bounds': docs['pointer']['bounds']}
    previous = overlay.register.render(overlay.register.collect(root))[0]
    page.write_text(overlay.register.splice(page.read_text(), previous))
    base = commit(root, {overlay.INPUTS['catalogue']: json.dumps(docs['catalogue']),
                         'regions/morro-bay/region.json': json.dumps(config)}, 'prior data')
    _args(metric)
    (root / preview.CONTOURS).parent.mkdir(parents=True)
    (root / preview.CONTOURS).write_text(json.dumps(docs['detail']))
    depths.publish_depth_contours(root, config, (root / overlay.INPUTS['detail']).parent,
                                  {'relief': docs['catalogue']['sources'][0]})
    pins = {key: sha256((root / path).read_bytes()).hexdigest() for key, path in overlay.INPUTS.items()}
    html, _ = overlay.render(root, pins)
    page.write_bytes(html)
    return root, base, commit(root, {}, 'metre replacement')


def test_scope_admits_only_the_exact_generated_morro_page(metre_commit):
    from scripts.relief import morro_stage_controller as controller
    from tests.unit.test_morro_stage_controller import commit

    root, base, sha = metre_commit
    assert set(controller.scope(root, base, sha)) == controller.DATA_PATHS | {'dist/sources.html'}
    page = root / 'dist/sources.html'
    actual = page.read_bytes()
    page.write_bytes(actual.replace(b'Credit &amp; relief', b'Unreviewed credit'))
    with pytest.raises(controller.HoldError, match='could not verify'):
        controller.scope(root, base, sha)  # dirty work tree
    forged = commit(root, {}, 'unreviewed inside the generated block')
    with pytest.raises(controller.HoldError, match='generated Sources page'):
        controller.scope(root, base, forged)
    outside = commit(root, {'dist/sources.html': actual + b'outside'}, 'unreviewed outside the block')
    with pytest.raises(controller.HoldError, match='outside the generated register block'):
        controller.scope(root, base, outside)


@pytest.mark.parametrize('name', ['overview', 'detail'])
def test_scope_binds_metre_credits_to_both_published_contours(metre_commit, name):
    from scripts.relief import morro_stage_controller as controller
    from tests.unit.test_morro_stage_controller import commit

    root, base, _ = metre_commit
    path = overlay.INPUTS[name]
    forged = commit(root, {path: (root / path).read_bytes() + b' '}, 'different projection')
    with pytest.raises(controller.HoldError, match='published contours differ'):
        controller.scope(root, base, forged)


def test_feet_candidate_cannot_attach_a_metre_register(metre_commit):
    from scripts.relief import morro_stage_controller as controller
    from tests.unit.test_morro_stage_controller import commit

    root, base, _ = metre_commit
    path = overlay.INPUTS['detail']
    forged = commit(root, {path: json.dumps(_contours(['relief']))}, 'unrelated release')
    with pytest.raises(controller.HoldError, match='requires a metre replacement'):
        controller.scope(root, base, forged)


def test_metre_credits_survive_the_central_review_date_projection(metric, capsys):
    docs = metric[-1]
    pointer = docs['pointer']
    config = {'id': pointer['region'], 'bounds': pointer['bounds']}
    source = docs['catalogue']['sources'][0]
    source['reviewed_at'] = '2026-09-01'
    pair = {band: json.dumps(docs[band]).encode() for band in ('overview', 'detail')}
    stamped = central_preview_assets.derivatives(config, pointer, {'relief': source}, pair, date(2026, 9, 2))
    for band in pair:
        docs[band] = json.loads(stamped[band])
        assert 'review_expires' in docs[band]['provenance']
    assert overlay.main(_args(metric)) == 0
    assert json.loads(capsys.readouterr().out)['contour_sources'] == ['relief']


@pytest.mark.parametrize('problem, expected', [
    ('mixed', 'mixed contour sets'), ('units', 'wrong or held overview'), ('old', 'wrong or held overview'),
    ('shelf', 'm-v1'), ('feet', 'm-v1'), ('depth', 'm-v1'), ('hold', 'are held'), ('feature-hold', 'are held'),
    ('shape', 'overview differs'), ('source', 'unlisted source'), ('bounds', 'bounds'),
    ('unbound', 'not eligible for the reviewed relief release'), ('date', 'survey date'), ('credit', 'catalogue credit'),
])
def test_repinning_a_wrong_metre_pair_cannot_grant_credits(metric, capsys, problem, expected):
    _, out, _, docs = metric
    if problem == 'mixed':
        docs['overview'] = _contours(['relief'], overview=True)
        docs['overview']['provenance']['contours'] = docs['pointer']['style']['contours']
    elif problem == 'units':
        docs['overview']['provenance']['units'] = 'ft'
    elif problem == 'old':
        docs['overview']['provenance'].update(set='ft-v2', units='ft')
    elif problem == 'shape':
        docs['overview']['features'][0]['geometry']['coordinates'][0][1] = 35.01
    elif problem == 'bounds':
        docs['pointer']['bounds'] = [-122, 34, -120, 36]
    elif problem == 'unbound':
        docs['pointer']['sources'] = [dict(id='other', attribution='Credit & other', survey_dates=['unstated'])]
    elif problem == 'date':
        docs['pointer']['sources'][0]['survey_dates'] = ['2020']
    else:
        for name in ('overview', 'detail'):
            p = docs[name]['provenance']
            feature = docs[name]['features'][0]
            props = feature['properties']
            if problem == 'credit':
                p['sources'][0]['attribution'] = 'Unrelated'
            elif problem == 'shelf':
                p['shelf_limit_ft'] = 300
            elif problem == 'hold':
                props['publication_held'] = False
            elif problem == 'feature-hold':
                feature['publication_held'] = True
            elif problem == 'source':
                props['source_id'] = 'other'
            elif problem == 'depth':
                props['depth_m'] = 11
            else:
                props['depth_ft'] = 15
    assert overlay.main(_args(metric)) == 2
    assert expected in capsys.readouterr().err
    assert not out.exists()


def test_output_cannot_overwrite_or_be_inside_source_tree(candidate):
    root, out, page, _ = candidate
    original = page.read_bytes()
    args = _args(candidate)
    assert overlay.main([*args, '--out', str(root / 'dist/accidental')]) == 2
    assert not (root / 'dist/accidental').exists()
    out.mkdir()
    (out / 'sources.html').write_bytes(b'previous overlay')
    assert overlay.main(args) == 2
    assert (out / 'sources.html').read_bytes() == b'previous overlay'
    assert page.read_bytes() == original
