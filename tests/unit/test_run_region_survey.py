"""The survey stages in the chain (Issue #3819): a pipeline release carries the survey detail and gap.

Live Morro v2 ships the survey-confidence detail and its no-survey gap companion. These tests pin how
run_region.py runs survey_detail and survey_gap after zone, how inventory lists their pairs and how
package takes them as upstream, and how --survey drops one or both for a region that has no gap.
"""
import argparse
import importlib
import json
import sys

import pytest

from scripts.relief import rebuild_plan as plan_cli, rebuild_scope_check as scope_cli
from scripts.relief import region as region_cli
from scripts.relief import run_region as RR
from skippercast.relief import inventory, package, survey_delivery as sd
from tests.unit.test_rebuild_plan_cli import KEYS, record
from tests.unit.test_relief_inventory_metadata import _bounds_archive, _inventory_ctx
from tests.unit.test_run_region import STAGE_ORDER, Box

DETAIL = [sd.DECODED_PATH, sd.WIRE_PATH]
GAP = [sd.GAP_DECODED_PATH, sd.GAP_WIRE_PATH]
# The chain with every survey stage (--survey detail-and-gap); STAGE_ORDER is the default chain.
FULL_ORDER = [*STAGE_ORDER[:STAGE_ORDER.index('zone') + 1], 'survey_detail', 'survey_gap',
              *STAGE_ORDER[STAGE_ORDER.index('zone') + 1:]]


@pytest.fixture
def box(tmp_path, monkeypatch):
    monkeypatch.delenv('SC_RELIEF_NORM', raising=False)
    monkeypatch.delenv('SC_RELIEF_OUT', raising=False)
    return Box(tmp_path)


def argv_of(box, stage):
    [call] = [call for call in box.calls() if call[0] == stage]
    return call


def upstream_of(call):
    return [call[i + 1] for i, arg in enumerate(call) if arg == '--upstream']


@pytest.mark.parametrize('survey, skipped, listed', [
    ('detail-and-gap', [], ['survey_detail:public', 'survey_gap:public']),
    ('detail', ['survey_gap'], ['survey_detail:public']),
    ('none', ['survey_detail', 'survey_gap'], []),
    (None, ['survey_detail', 'survey_gap'], []),
])
def test_survey_choice_sets_the_chain_inventory_and_package(box, survey, skipped, listed):
    # Bug caught: a release built by the chain without the survey layers live Morro ships (the old
    # chain), or a gap-less region forced through a survey_gap stage that holds.
    args = [] if survey is None else ['--survey', survey]
    assert box.run(*args, through='package') == 0
    expected = [stage for stage in FULL_ORDER[:FULL_ORDER.index('package') + 2] if stage not in skipped]
    assert box.ran() == expected
    for stage in ('survey_detail', 'survey_gap'):
        if stage not in skipped:
            assert argv_of(box, stage)[5:] == ['--scope', 'public']
    inventory_args = argv_of(box, 'inventory')[5:]
    assert inventory_args == ([] if survey in (None, 'none') else ['--survey', survey])
    assert upstream_of(argv_of(box, 'package')) == [
        'tiles:public', 'digests', 'zone:public', 'inventory', 'contours', *listed]


def test_an_unchanged_invocation_runs_the_old_chain_without_survey_stages(box):
    # Bug caught (#3832 RETURN 1): a no-flag run defaulted to detail-and-gap, so a gapless region
    # (Big Sur) that used to reach package now stopped in survey_gap.
    assert box.run(through='envelope') == 0
    assert box.ran()[:len(STAGE_ORDER)] == STAGE_ORDER
    assert not set(RR.SURVEY_STAGES) & set(box.ran())
    assert argv_of(box, 'inventory')[5:] == []


def test_region_config_is_not_forwarded_to_the_survey_stages(box, tmp_path):
    config = tmp_path / 'region.json'
    config.write_text('{}')
    assert box.run('--region-config', str(config), '--survey', 'detail-and-gap', through='survey_gap') == 0
    assert '--region-config' in argv_of(box, 'zone')
    assert '--region-config' not in argv_of(box, 'survey_detail')
    assert '--region-config' not in argv_of(box, 'survey_gap')


def test_survey_seams_reach_survey_detail_only_and_are_guarded(box, tmp_path, capsys):
    # A reviewed seam record is a survey_detail input: forwarded there (as spelled for the guard), nowhere else,
    # refused when no survey stage runs, and refused under the private vault like every file input.
    seams = tmp_path / 'seams.json'
    seams.write_text('{}')
    assert box.run('--survey', 'detail', '--survey-seams', str(seams), through='package') == 0
    assert argv_of(box, 'survey_detail')[5:] == ['--scope', 'public', '--reviewed-seams', str(seams)]
    assert [call[0] for call in box.calls() if '--reviewed-seams' in call] == ['survey_detail']
    with pytest.raises(SystemExit):
        box.run('--survey-seams', str(seams), through='package')
    assert '--survey-seams is a survey_detail input' in capsys.readouterr().err
    vault = tmp_path / 'vault'
    vault.mkdir()
    box.cfg.forbidden_root = str(vault)
    box.stub_dir.joinpath('calls.jsonl').unlink()
    assert box.run('--survey', 'detail', '--survey-seams', str(vault / 'seams.json'), through='package') == 3
    assert box.ran() == [] and 'input-path' in capsys.readouterr().out


@pytest.mark.parametrize('args, message', [
    (['--through', 'survey_detail'], '--survey none skips survey_detail'),
    (['--survey', 'detail', '--through', 'survey_gap'], '--survey detail skips survey_gap'),
    (['--survey', 'none', '--through', 'survey_detail'], '--survey none skips survey_detail'),
    (['--scope', 'private', '--survey', 'detail', '--through', 'survey_detail'], 'public-only survey stages'),
    (['--scope', 'private', '--survey', 'detail-and-gap', '--through', 'inventory'], 'public-only survey stages'),
])
def test_unrunnable_survey_requests_are_usage_errors(box, capsys, args, message):
    with pytest.raises(SystemExit) as exc:
        RR.main(['morro-bay', '--out', str(box.out), *args], box.cfg)
    assert exc.value.code == 2 and message in capsys.readouterr().err
    assert box.calls() == [] and box.out_tree() == []


def test_private_scope_runs_when_the_chain_skips_the_survey_stages(box):
    assert box.run('--scope', 'private', through='digests') == 0
    assert 'survey_detail' not in box.ran()
    assert box.run('--scope', 'private', '--survey', 'none', through='digests') == 0


def test_dry_run_names_the_skipped_survey_stage(box, capsys):
    assert box.run('--survey', 'detail', '--dry-run', through='inventory') == 0
    text = capsys.readouterr().out
    assert 'not run: contours, nearshore_vectors, package, shots, qa, envelope' in text
    assert 'skipped (--survey): survey_gap' in text
    assert box.calls() == []


def survey_receipts(tmp_path, gap=True):
    docs = {}
    for key, pair in (('survey_detail.public', DETAIL), *((('survey_gap.public', GAP),) if gap else ())):
        for path in pair:
            (tmp_path / path).parent.mkdir(parents=True, exist_ok=True)
            (tmp_path / path).write_bytes(path.encode())
        docs[key] = {'outputs': [package.layer_record(tmp_path, path) for path in pair]}
    return docs


@pytest.mark.parametrize('gap', [True, False], ids=['detail-and-gap', 'detail'])
def test_inventory_lists_the_survey_pairs_its_survey_receipts_own(tmp_path, monkeypatch, gap):
    _bounds_archive(tmp_path / package.ARCHIVE, [-1.0, -1.0, 1.0, 1.0], header=(-1.0, -1.0, 1.0, 1.0))
    ctx = _inventory_ctx(tmp_path, monkeypatch)
    ctx.upstream.update(survey_receipts(tmp_path, gap))
    out = tmp_path / 'inventory'
    out.mkdir()
    inventory.build(ctx, out)
    paths = json.loads((out / inventory.MANIFEST).read_bytes())['layer_paths']
    assert [p for p in paths if sd.is_survey_path(p)] == sorted(DETAIL + (GAP if gap else []))
    # package's own shape rule accepts exactly these pairs
    survey = {p: package.layer_record(tmp_path, p) for p in paths if sd.is_survey_path(p)}
    assert set(sd.pointer_members(survey)) == ({'survey_detail', 'survey_gap'} if gap else {'survey_detail'})


def test_inventory_without_survey_upstream_lists_no_survey_layer(tmp_path, monkeypatch):
    _bounds_archive(tmp_path / package.ARCHIVE, [-1.0, -1.0, 1.0, 1.0], header=(-1.0, -1.0, 1.0, 1.0))
    ctx = _inventory_ctx(tmp_path, monkeypatch)
    survey_receipts(tmp_path)  # files on disk, but no survey receipt taken as upstream
    out = tmp_path / 'inventory'
    out.mkdir()
    inventory.build(ctx, out)
    paths = json.loads((out / inventory.MANIFEST).read_bytes())['layer_paths']
    assert not any(sd.is_survey_path(p) for p in paths)


@pytest.mark.parametrize('change', ['extra file', 'missing wire'])
def test_inventory_refuses_a_survey_receipt_that_does_not_own_exactly_its_pair(tmp_path, monkeypatch, change):
    _bounds_archive(tmp_path / package.ARCHIVE, [-1.0, -1.0, 1.0, 1.0], header=(-1.0, -1.0, 1.0, 1.0))
    ctx = _inventory_ctx(tmp_path, monkeypatch)
    docs = survey_receipts(tmp_path)
    rows = docs['survey_detail.public']['outputs']
    if change == 'extra file':
        rows.append({**rows[0], 'path': sd.PREFIX + 'other.geojson'})
    else:
        del rows[1]
    ctx.upstream.update(docs)
    out = tmp_path / 'inventory'
    out.mkdir()
    with pytest.raises(inventory.InventoryError, match='survey_detail.public receipt does not own exactly'):
        inventory.build(ctx, out)
    assert not (out / inventory.MANIFEST).exists()


@pytest.mark.parametrize('survey, refs', [
    (None, list(inventory.UPSTREAM)),
    ('detail', [*inventory.UPSTREAM, 'survey_detail:public']),
    ('detail-and-gap', [*inventory.UPSTREAM, 'survey_detail:public', 'survey_gap:public']),
])
def test_region_cli_takes_inventory_upstream_from_its_survey_option(tmp_path, monkeypatch, survey, refs):
    # The receipt's upstream edges (and so the done rule and the generation) follow --survey.
    seen = []

    class Result:
        exit_code = 0

        def line(self):
            return 'ok'

    monkeypatch.setattr(region_cli.receipts, 'run_stage', lambda run: seen.append(run) or Result())
    argv = ['--region', 'test-bay', '--out', str(tmp_path), *(['--survey', survey] if survey else [])]
    assert region_cli.run_module('inventory', inventory, argv) == 0
    [run] = seen
    assert [ref.key for ref in run.upstream] == [region_cli.receipts.Ref.parse(text).key for text in refs]


def test_inventory_survey_option_choices():
    parser = argparse.ArgumentParser()
    inventory.add_arguments(parser)
    with pytest.raises(SystemExit):
        parser.parse_args(['--survey', 'gap'])
    assert inventory.upstream(parser.parse_args([])) == inventory.UPSTREAM


SURVEY_KEYS = ['survey_detail.public', 'survey_gap.public']
# Each default stage's direct links as a run records them (inventory without --survey; package with
# contours), spelled out rather than taken from the runner under test.
LINKS = {
    'select': (),
    'mosaic.public': ('select',),
    'tiles.public': ('select', 'mosaic.public'),
    'zone.public': ('select', 'mosaic.public'),
    'digests': ('tiles.public',),
    'inventory': ('select', 'tiles.public', 'digests', 'zone.public'),
    'contours': ('select', 'mosaic.public'),
    'package': ('tiles.public', 'digests', 'zone.public', 'inventory', 'contours'),
    'shots': ('package',),
    'qa': ('package', 'mosaic.public', 'nearshore_vectors.public'),
    'envelope': ('package', 'qa'),
    'nearshore_vectors.public': ('select', 'mosaic.public'),
    'survey_detail.public': ('select', 'zone.public'),
    'survey_gap.public': ('survey_detail.public',),
}


def refs(keys):
    return [(key.partition('.')[0], key.partition('.')[2] or None) for key in keys]


def current_receipts(box, region, keys=KEYS, links=None):
    """Up-to-date receipts for ``keys`` (default KEYS: main's report, no survey key), linked as LINKS."""
    current = plan_cli._stage_digests()
    for key in keys:
        record(box.out, region, key, current[key], upstream=refs((links or {}).get(key, LINKS[key])))


def plan_rows(box, capsys, region, *args):
    assert box.run('--dry-run', *args, region=region, through='mosaic') == 0
    out, err = capsys.readouterr()
    assert err == ''
    return [line.strip() for line in out.splitlines()
            if line.startswith('  ') and (' reuse (' in line or ' rebuild (' in line)]


def scope_check(box, capsys, tmp_path, region, inventory_keys):
    # The saved plan is the planner CLI's own JSON; the ceiling allows no rebuild at all.
    assert plan_cli.main(['--out', str(box.out), '--json', region]) == 0
    files = {'plan': capsys.readouterr().out, 'allow': '{}',
             'expected': json.dumps({region: inventory_keys})}
    for name, text in files.items():
        (tmp_path / f'{name}.json').write_text(text)
    code = scope_cli.main(['--plan', str(tmp_path / 'plan.json'), '--allow', str(tmp_path / 'allow.json'),
                           '--expected-stages', str(tmp_path / 'expected.json'), region])
    return code, json.loads(capsys.readouterr().out)


def test_unchanged_no_survey_region_plans_all_reuse_within_an_empty_ceiling(box, capsys, tmp_path):
    # Bug caught (RETURN at 6f476dc9): the opt-in survey stages joined the shared stage list, so
    # every region that never runs them planned two missing rebuilds and failed an empty ceiling.
    current_receipts(box, 'test-bay')
    assert sorted(plan_rows(box, capsys, 'test-bay')) == sorted(f'{key} reuse (-)' for key in KEYS)
    code, report = scope_check(box, capsys, tmp_path, 'test-bay', list(KEYS))
    assert (code, report['within_ceiling'], report['missing_stages'], report['outside_ceiling']) == (0, True, {}, [])


def test_selected_survey_stages_are_planned_and_checked(box, capsys, tmp_path):
    # Bug caught (Fort Bragg dry run 2026-11-29): --survey detail-and-gap on receipts built without
    # survey stages previewed inventory, package and the rest as reuse, though inventory and package
    # take the survey receipts upstream in this run, so their generations change and they rebuild.
    current_receipts(box, 'test-bay')
    rows = plan_rows(box, capsys, 'test-bay', '--survey', 'detail-and-gap')
    rebuilds = {
        'survey_detail.public': 'missing', 'survey_gap.public': 'missing',
        'inventory': 'upstream-set, upstream:survey_detail.public, upstream:survey_gap.public',
        'package': 'upstream-set, upstream:inventory, upstream:survey_detail.public, upstream:survey_gap.public',
        'shots': 'upstream:package', 'qa': 'upstream:package', 'envelope': 'upstream:package, upstream:qa',
    }
    assert sorted(rows) == sorted(
        [f'{key} rebuild ({reasons})' for key, reasons in rebuilds.items()]
        + [f'{key} reuse (-)' for key in KEYS if key not in rebuilds])
    assert rows.index('survey_gap.public rebuild (missing)') < rows.index(f"inventory rebuild ({rebuilds['inventory']})")
    # Control: once the run has recorded those links, the same request reuses everything.
    surveyed = {'inventory': (*LINKS['inventory'], *SURVEY_KEYS), 'package': (*LINKS['package'], *SURVEY_KEYS)}
    current_receipts(box, 'test-bay', keys=(*KEYS, *SURVEY_KEYS), links=surveyed)
    assert sorted(plan_rows(box, capsys, 'test-bay', '--survey', 'detail-and-gap')) == sorted(
        f'{key} reuse (-)' for key in (*KEYS, *SURVEY_KEYS))
    # With receipts the planner CLI reports them too; the inventory must then list them.
    code, report = scope_check(box, capsys, tmp_path, 'test-bay', list(KEYS))
    assert (code, report['unexpected_stages']) == (1, {'test-bay': SURVEY_KEYS})
    code, report = scope_check(box, capsys, tmp_path, 'test-bay', [*KEYS, *SURVEY_KEYS])
    assert (code, report['within_ceiling']) == (0, True)


def test_a_survey_stage_recorded_as_a_dependency_is_still_checked(box, capsys, tmp_path):
    # Control: no --survey, but the inventory receipt takes survey_detail upstream and it has no receipt.
    current_receipts(box, 'test-bay', links={'inventory': (*LINKS['inventory'], 'survey_detail.public')})
    rows = plan_rows(box, capsys, 'test-bay')
    # This run lists no survey layer, so inventory drops that link and rebuilds; survey_detail is not run.
    assert 'inventory rebuild (upstream-set)' in rows
    assert 'package rebuild (upstream:inventory)' in rows
    assert not any(row.startswith('survey_') for row in rows)
    # The planner CLI has only the receipts, so it still reports the recorded dependency.
    code, report = scope_check(box, capsys, tmp_path, 'test-bay', list(KEYS))
    assert (code, report['unexpected_stages']) == (1, {'test-bay': ['survey_detail.public']})
    code, report = scope_check(box, capsys, tmp_path, 'test-bay', [*KEYS, 'survey_detail.public'])
    assert code == 1 and {(row['stage'], row['action']) for row in report['outside_ceiling']} >= {
        ('survey_detail.public', 'rebuild'), ('inventory', 'rebuild')}
    assert scope_cli.REQUIRED_STAGES.isdisjoint(SURVEY_KEYS)


def test_terrain_only_region_previews_the_package_rebuild_without_contours(box, capsys, monkeypatch):
    # Bug caught (Shelter Cove / Humboldt 2026-11-29): a region admitted as terrain-only after its run
    # packaged with contours previewed package as reuse, though its next package drops that link.
    current_receipts(box, 'test-bay')
    monkeypatch.setattr(RR, 'terrain_only', lambda region: region == 'test-bay')
    rows = plan_rows(box, capsys, 'test-bay')
    rebuilds = {'package': 'upstream-set', 'shots': 'upstream:package', 'qa': 'upstream:package',
                'envelope': 'upstream:package, upstream:qa'}
    assert sorted(rows) == sorted(
        f'{key} rebuild ({rebuilds[key]})' if key in rebuilds else f'{key} reuse (-)' for key in KEYS)
    # Control: a package recorded without contours is current for that region.
    terrain = {'package': tuple(key for key in LINKS['package'] if key != 'contours')}
    current_receipts(box, 'test-bay', keys=('package',), links=terrain)
    assert sorted(plan_rows(box, capsys, 'test-bay')) == sorted(f'{key} reuse (-)' for key in KEYS)


def test_dry_run_without_gis_still_shows_the_rebuild_plan_and_guards(box, capsys, monkeypatch):
    # Bug caught (RETURN at dfc4c0a9): planning this run's links imported select, which needs Rasterio,
    # and the import error escaped, so a dry run on a lane without GIS exited before the plan and guards.
    monkeypatch.setitem(sys.modules, 'rasterio', None)  # `import rasterio` now fails, as without GIS
    monkeypatch.delitem(sys.modules, 'skippercast.relief.select', raising=False)
    with pytest.raises(ImportError):  # control: the stage module really cannot be imported here
        importlib.import_module('skippercast.relief.select')
    current_receipts(box, 'test-bay')
    box.local_stop.touch()
    assert box.run('--dry-run', region='test-bay', through='mosaic') == 0
    out, err = capsys.readouterr()
    lines = out.splitlines()
    rows = [line.strip() for line in lines if line.startswith('  ') and (' reuse (' in line or ' rebuild (' in line)]
    assert (sorted(rows), err) == (sorted(f'{key} reuse (-)' for key in KEYS), '')
    assert f'  REFUSE stop-file: {box.local_stop} present' in lines
    assert lines[-1] == 'dry run: a real run would be refused now; nothing was run and nothing was written'
