"""The trusted declaration is one switch, not four admission lists."""
import json
from types import SimpleNamespace

import pytest

from scripts.relief import central_stage_handoff as handoff, morro_stage_controller as controller
from scripts.relief import morro_stage_preview as preview, run_region, stage_region_facts
from skippercast.relief import catalog_check
from tests._support import ROOT

REGION = 'test-bay'


def test_one_declaration_flip_changes_all_consumers(tmp_path, monkeypatch, capsys):
    # Regression: adding or changing a region required independent package, handoff,
    # catalog, and controller code edits; a candidate must not be able to waive its own check.
    trusted, candidate = tmp_path / 'trusted', tmp_path / 'candidate'
    rel = preview.pointer_path(REGION)
    for tree in (trusted, candidate):
        (tree / rel).parent.mkdir(parents=True)
    (candidate / catalog_check._INDEX).parent.mkdir(parents=True)
    (candidate / catalog_check._INDEX).write_text(json.dumps({'regions': [{'id': REGION}]}))
    (candidate / catalog_check._RELIEF / catalog_check._SCHEMA).write_bytes(
        (ROOT / catalog_check._RELIEF / catalog_check._SCHEMA).read_bytes())
    (trusted / 'regions' / REGION).mkdir(parents=True)
    (trusted / 'regions' / REGION / 'region.json').write_text('{}')
    declare = trusted / 'catalog/stage-regions.json'
    # Hold the candidate terrain-only even when a shipped region gains contours.
    doc = json.loads((ROOT / 'tests/fixtures/relief/pointer-style/v1-no-contours.json').read_bytes())
    doc['region'] = REGION
    (candidate / rel).write_text(json.dumps(doc))
    (candidate / 'catalog/stage-regions.json').write_text(json.dumps({
        'schema': 'sc-stage-regions/1', 'regions': {REGION: {'group': 'central', 'contours': 'none'}},
    }))
    monkeypatch.setattr(preview, 'ROOT', trusted)
    args = SimpleNamespace(region=REGION, norm='norm', basemap=None, census=None, scope='public',
                           region_config=None, survey='none', survey_seams=None, provenance=None,
                           exclude_source=[], qa_support=None, qa_fine_proof=[], coarse=None,
                           water=None, coarse_source=None, coarse_date=None, shore_edge=False)

    def catalog_contours_ok():
        rows = catalog_check.check_catalog(candidate, trusted_root=trusted)
        return next(row['status'] for row in rows if row['check'] == 'contours') == 'PASS'

    assert not catalog_contours_ok()  # candidate metadata alone does not waive a missing asset
    with pytest.raises(SystemExit) as exc:
        stage_region_facts.main([REGION], trusted_root=trusted)
    assert exc.value.code == 2
    with pytest.raises(preview.PreviewError, match='may carry'):
        controller.scope(candidate, 'a' * 40, 'b' * 40, REGION)
    assert not (trusted / rel).exists()

    expected = {rel, 'dist/sources.html', f'regions/{REGION}/survey-seams.json', controller.FISH_BRAIN}
    for mode in ('none', 'fit-whole-line'):
        # Only the trusted declaration changes; there is still no trusted release pointer.
        declare.write_text(json.dumps({
            'schema': 'sc-stage-regions/1', 'regions': {REGION: {'group': 'central', 'contours': mode}},
        }))
        assert not (trusted / rel).exists()
        assert stage_region_facts.main([REGION], trusted_root=trusted) == 0
        assert f'group=central contours={mode}' in capsys.readouterr().out
        terrain = mode == 'none'
        assert ('contours' not in run_region.stage_extras(args, tmp_path)['package']) == terrain
        required, forbidden = handoff._required(REGION, 'package')
        assert ('contours' not in required, 'contours' in forbidden) == (terrain, terrain)
        assert catalog_contours_ok() == terrain
        paths = controller.data_paths(REGION)
        assert (paths == expected) == terrain
        assert expected <= paths
        assert (preview.contours_path(REGION) in paths) != terrain


@pytest.mark.parametrize('region', ['morro-bay/../test-bay', 'test-bay\nother', '-test-bay'])
def test_invalid_name_is_refused_before_resolving_a_path(region, tmp_path):
    with pytest.raises(SystemExit) as exc:
        stage_region_facts.main(['--', region], trusted_root=tmp_path)
    assert exc.value.code == 2
