"""G13 acceptance for SkipperCast G04-1 (single stage declaration)."""
import json
from types import SimpleNamespace

import pytest

from scripts.relief import central_stage_handoff as handoff, morro_stage_preview as preview, run_region
from scripts.relief import stage_region_facts
from skippercast.platform import depth_contours as dc
from skippercast.relief import catalog_check, contours, stage_regions
from tests._support import FIXTURES, ROOT
from tests.unit.test_contour_size_budgets import _encoded, morro_pair  # noqa: F401 - fixture

DECL = 'catalog/stage-regions.json'
REGION = 'test-bay'
MIGRATION = FIXTURES / 'relief/g13-stage-migration-1a2f31c0.json'
HISTORICAL_TERRAIN = {'monterey-point-sur', 'santa-cruz-monterey-bay'}


@pytest.mark.parametrize('region_id', sorted(HISTORICAL_TERRAIN | set(preview.TERRAIN_ONLY_REGIONS)))
def test_a1_contours_stage_fits_whole_lines_even_for_terrain_only(morro_pair, region_id, tmp_path, monkeypatch):
    # Preserve the original Monterey and Santa Cruz regression cases after promotion. A current
    # terrain-only entry also runs whole-line fitting for QA, even though package omits the contours.
    ctx, original, compacted = morro_pair
    ctx.contour_job[1]['id'] = region_id
    original['provenance']['region_id'] = compacted['provenance']['region_id'] = region_id
    expected = tuple(map(_encoded, (compacted, dc.overview_contours(compacted))))
    monkeypatch.setattr(dc, 'size_budgets', lambda _: tuple(map(len, expected)))
    assert contours.build(ctx, tmp_path)['compacted'] is True


def test_a2_main_invariant_and_one_source():
    assert set(preview.REGIONS) == contours.WHOLE_LINE_BUDGET_REGIONS == set(stage_regions.declarations(ROOT))


def _trusted(tmp_path, regions, pointer_style=None):
    trusted = tmp_path / 'trusted'
    for region in regions:
        (trusted / 'regions' / region).mkdir(parents=True)
        (trusted / 'regions' / region / 'region.json').write_text('{}')
    (trusted / 'catalog/relief').mkdir(parents=True)
    if pointer_style is not None:
        doc = json.loads((ROOT / preview.pointer_path('monterey-point-sur')).read_bytes())
        doc.update(region=REGION, style={**doc['style'], 'contours': pointer_style})
        (trusted / preview.pointer_path(REGION)).write_text(json.dumps(doc))
    return trusted


def _declare(trusted, rows):
    (trusted / DECL).write_text(json.dumps({'schema': 'sc-stage-regions/1', 'regions': rows}))


def _facts(trusted, region=REGION):
    try:
        return stage_region_facts.main([region], trusted_root=trusted)
    except SystemExit as exc:
        return exc.code


@pytest.mark.parametrize('mode', ['none', 'fit-whole-line'])
def test_a3_new_region_without_pointer_is_declarable(tmp_path, monkeypatch, capsys, mode):
    # The bootstrap G04 exists for: a region with regions/<id>/region.json and NO relief pointer yet.
    trusted = _trusted(tmp_path, [REGION])
    _declare(trusted, {REGION: {'group': 'central', 'contours': mode}})
    assert not (trusted / preview.pointer_path(REGION)).exists()
    assert _facts(trusted) == 0
    assert f'group=central contours={mode}' in capsys.readouterr().out
    monkeypatch.setattr(preview, 'ROOT', trusted)
    args = SimpleNamespace(region=REGION, norm='norm', basemap=None, census=None, scope='public', region_config=None,
                           survey='none', survey_seams=None, provenance=None, exclude_source=[], qa_support=None,
                           qa_fine_proof=[], coarse=None, water=None, coarse_source=None, coarse_date=None,
                           shore_edge=False)
    terrain = mode == 'none'
    assert ('contours' not in run_region.stage_extras(args, tmp_path)['package']) == terrain  # first build right
    required, forbidden = handoff._required(REGION, 'package')
    assert ('contours' in forbidden) == terrain


def test_a3_negative_controls(tmp_path):
    trusted = _trusted(tmp_path, [REGION, 'morro-bay'])
    _declare(trusted, {})
    assert _facts(trusted) == 2                                                    # N1 undeclared
    _declare(trusted, {'other-bay': {'group': 'central', 'contours': 'none'}})
    assert _facts(trusted, 'other-bay') == 2                                       # N2 no regions/<id>/region.json
    _declare(trusted, {REGION: {'group': 'morro', 'contours': 'fit-whole-line'}})
    assert _facts(trusted) == 2                                                    # N5 morro exclusive
    _declare(trusted, {REGION: {'group': 'central', 'contours': 'none', 'x': 1}})
    assert _facts(trusted) == 2                                                    # N6 extra key
    styled = _trusted(tmp_path / 's', [REGION], pointer_style='a' * 64)
    _declare(styled, {REGION: {'group': 'central', 'contours': 'none'}})
    assert _facts(styled) == 2                                                     # N3 none vs pinned style


def test_a3_candidate_cannot_admit_itself(tmp_path):
    # N4: the candidate's own declaration file never waives its missing contour file.
    trusted = _trusted(tmp_path, [REGION])
    _declare(trusted, {})
    candidate = tmp_path / 'candidate'
    (candidate / 'catalog/relief').mkdir(parents=True)
    (candidate / 'regions' / REGION).mkdir(parents=True)
    (candidate / 'regions' / REGION / 'region.json').write_text('{}')
    (candidate / catalog_check._INDEX).parent.mkdir(parents=True, exist_ok=True)
    (candidate / catalog_check._INDEX).write_text(json.dumps({'regions': [{'id': REGION}]}))
    (candidate / catalog_check._RELIEF / catalog_check._SCHEMA).write_bytes(
        (ROOT / catalog_check._RELIEF / catalog_check._SCHEMA).read_bytes())
    doc = json.loads((ROOT / preview.pointer_path('monterey-point-sur')).read_bytes())
    doc.update(region=REGION)
    (candidate / preview.pointer_path(REGION)).write_text(json.dumps(doc))
    _declare(candidate, {REGION: {'group': 'central', 'contours': 'none'}})
    rows = catalog_check.check_catalog(candidate, trusted_root=trusted)
    assert next(r['status'] for r in rows if r['check'] == 'contours') == 'FAIL'


def test_a4_pointers_stay_release_bytes():
    # Policy is not release metadata: no pointer and no pointer schema carries `stage`.
    schema = json.loads((ROOT / 'catalog/relief/pointer.schema.json').read_bytes())
    assert 'stage' not in schema['properties']
    for path in sorted((ROOT / 'catalog/relief').glob('*.json')):
        if path.name != 'pointer.schema.json':
            assert 'stage' not in json.loads(path.read_bytes()), path.name


def test_a5_migration_equals_main_lists(tmp_path):
    # Pinned migration only: main 1a2f31c0 (contours.py:464–467, morro_stage_preview.py:39–43).
    # This preserves the cutover check without requiring future data-only PRs to edit the baseline.
    snapshot = MIGRATION.read_bytes()
    trusted = _trusted(tmp_path, json.loads(snapshot)['regions'])
    (trusted / DECL).write_bytes(snapshot)
    rows = stage_regions.declarations(trusted)
    assert {r for r, f in rows.items() if f.group == 'central' and not f.terrain_only} == {
        'big-sur-coast', 'cambria-san-simeon', 'south-big-sur-san-simeon', 'point-arguello-conception',
        'fort-bragg-point-arena', 'shelter-cove-north-mendocino', 'humboldt-bay-cape-mendocino',
    }
    assert {r for r, f in rows.items() if f.terrain_only} == HISTORICAL_TERRAIN
    assert {r for r, f in rows.items() if f.group == 'morro'} == {'morro-bay'}

    live = stage_regions.declarations(ROOT)
    assert rows.keys() <= live.keys()
    assert all(live[region].group == facts.group for region, facts in rows.items())
    assert all(live[region].contours == facts.contours for region, facts in rows.items() if not facts.terrain_only)
