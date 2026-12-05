"""Shots planning must bind package identity as well as its attested bytes."""
from argparse import Namespace

import pytest

from scripts.relief import region as region_cli
from skippercast.relief import package, receipts, shots


REGION = 'synthetic-coast'
GENERATION = 'a' * 64


@pytest.fixture
def shot_request(tmp_path, monkeypatch):
    def no_capture(*args, **kwargs):
        pytest.fail('planning must not launch capture')

    monkeypatch.setattr(shots, 'capture', no_capture)

    def make_request(manifest_region, manifest_generation):
        region = receipts.Region(tmp_path, REGION)
        relative = f'release/{GENERATION}/release.json'
        release = region.dir / relative
        release.parent.mkdir(parents=True)
        for layer, data in ((package.DIGEST_ROOT, b'{}'), (package.ARCHIVE, b'synthetic relief')):
            path = region.dir / layer
            path.parent.mkdir(parents=True)
            path.write_bytes(data)
        layers = [package.layer_record(region.dir, layer) for layer in (package.DIGEST_ROOT, package.ARCHIVE)]
        raw = receipts.canonical(dict(
            schema=package.RELEASE_SCHEMA, region=manifest_region, generation=manifest_generation,
            private=False, disclaimer=package.DISCLAIMER, code_sha='b' * 40,
            bounds=[-124, 35, -122, 37], minzoom=8, maxzoom=8,
            sources=[dict(id='synthetic', label='measured', attribution='Synthetic survey', vertical_datum='NAVD88',
                          survey_dates=['2020'], rights_class='public',
                          rights={'public_display': 'allowed', 'license': 'synthetic'})],
            detail_summary={'mask': 'transparent-nodata', 'depth_bands': [
                {'source_id': 'synthetic', 'min_depth_m': 0, 'max_depth_m': 20, 'resolution_m': 5},
            ]},
            native_support_by_zoom={'8': {'tiles': 1, 'limit_m': 91.44, 'sources': []}},
            layers=layers, digest_root_sha256=layers[0]['sha256'],
        ))
        release.write_bytes(raw)
        receipts.write_json_atomic(region.receipt_path('package'), dict(
            schema=receipts.SCHEMA, region=REGION, stage='package', scope=None, status='ok',
            generation=GENERATION, attempt=1, upstream=[],
            outputs=[{'path': relative, 'bytes': len(raw), 'sha256': receipts.sha256_bytes(raw)}],
        ))
        verdict = receipts.check(region, 'package')
        assert verdict.done and verdict.receipt is not None, verdict.reason
        basemap = tmp_path / 'basemap.pmtiles'
        basemap.write_bytes(b'synthetic basemap')
        ctx = receipts.StageContext(region, None, Namespace(basemap=basemap, node=None, lon=-123.0, lat=36.0),
                                    {'package': verdict.receipt})
        return ctx, release, basemap

    return make_request


def test_matching_release_keeps_normal_capture_plan(shot_request, monkeypatch):
    # A good package must preserve capture options and key the generation on the runtime major.
    monkeypatch.setattr(shots.subprocess, 'check_output', lambda *a, **kw: 'v22.23.1\n')
    ctx, release, basemap = shot_request(REGION, GENERATION)
    assert shots.plan(ctx) == receipts.Plan(
        [receipts.Input(release, 'release'), receipts.Input(basemap, 'basemap')],
        {'camera': [-123.0, 36.0], 'node_major': 22},
    )


def test_cli_refuses_old_node_before_any_shots_attempt(shot_request, tmp_path, monkeypatch, capsys):
    # A Node version error during capture would burn one of the two attempts for a valid package.
    monkeypatch.setattr(shots.subprocess, 'check_output', lambda *a, **kw: 'v18.19.1\n')
    ctx, _, basemap = shot_request(REGION, GENERATION)
    rc = region_cli.main(['shots', '--region', REGION, '--out', str(tmp_path), '--basemap', str(basemap)])
    assert rc == receipts.EXIT_CODES['blocked']
    assert 'shots needs Node >= 22 (CI pins 22); found v18.19.1' in capsys.readouterr().out
    assert not ctx.region.receipt_path('shots').exists()


def test_explicit_node_used_for_both_version_and_capture(shot_request, tmp_path, monkeypatch):
    ctx, release, basemap = shot_request(REGION, GENERATION)
    node = tmp_path / 'node22'
    ctx.args.node = node
    target = tmp_path / 'capture'
    target.mkdir()

    def version(argv, **kwargs):
        assert argv == [str(node), '--version']
        return 'v22.23.2\n'

    def capture(argv, **kwargs):
        assert argv == [str(node), str(shots.repo_root() / shots.SCRIPT), str(release), str(basemap),
                        str(target), '-123.0', '36.0']
        assert not target.exists()
        target.mkdir()
        (target / 'shots.json').write_text('{}')

    monkeypatch.setattr(shots.subprocess, 'check_output', version)
    monkeypatch.setattr(shots, 'capture', capture)
    assert shots.plan(ctx).params['node_major'] == 22
    shots.build(ctx, target)


@pytest.mark.parametrize(('region', 'generation', 'field'), [
    # A byte-current receipt can name the selected region while packaging another region's manifest.
    ('other-synthetic-coast', GENERATION, 'region'),
    # An older manifest for the right region can be attested at the current generation's path.
    (REGION, 'c' * 64, 'generation'),
], ids=['wrong-region', 'wrong-generation'])
def test_attested_release_with_wrong_identity_is_refused_at_plan(shot_request, region, generation, field):
    ctx, _, _ = shot_request(region, generation)

    with pytest.raises(receipts.ReceiptError, match=rf'release\.json {field} does not match'):
        shots.plan(ctx)


@pytest.mark.parametrize(('region', 'generation', 'field'), [
    ('other-synthetic-coast', GENERATION, 'region'),
    (REGION, 'c' * 64, 'generation'),
], ids=['wrong-region', 'wrong-generation'])
def test_cli_refuses_wrong_identity_without_a_traceback_or_receipt(shot_request, tmp_path, capsys, region, generation,
                                                                  field):
    # Protects the operator contract: `region.py shots` must end in a handled blocked refusal (exit 3,
    # one line). A refusal raised inside plan() but outside run_stage's handler crashed with a ReceiptError
    # traceback, and a stage that never started must leave no shots receipt behind.
    _, _, basemap = shot_request(region, generation)

    rc = region_cli.main(['shots', '--region', REGION, '--out', str(tmp_path), '--basemap', str(basemap)])

    out = capsys.readouterr().out
    assert rc == receipts.EXIT_CODES['blocked']
    assert '[shots] BLOCKED' in out and f'release.json {field} does not match' in out
    assert not (tmp_path / REGION / 'stages' / 'shots.json').exists()
