"""The real stage adapter and receipt writer, small synthetic upstream outputs and an inert first bake."""
import json
from types import SimpleNamespace

import pytest

from skippercast.relief import mosaic, receipts, tile_reuse, tiles
from skippercast.style import parity

pytestmark = pytest.mark.gis


def _parents(region, change=''):
    region.dir.mkdir(parents=True)
    census = region.dir / 'census.json'
    census.write_bytes(b'changed' if change == 'census' else b'census')
    paths = [str(census), 'other' if change == 'paths' else 'source']

    def select(out):
        (out / 'native.json').write_bytes(b'[ ]' if change == 'native' else b'[]')

    def elevation(out):
        (out / 'elevation.tif').write_bytes(b'changed' if change == 'elevation' else b'synthetic')

    assert receipts.run_stage(receipts.StageRun(
        region, 'select', select, ('8' if change == 'select-code' else '1') * 64,
        plan=receipts.Plan([receipts.Input(census, 'census')], dict(input_paths=paths)))).exit_code == 0
    assert receipts.run_stage(receipts.StageRun(
        region, 'mosaic', elevation, ('9' if change == 'code' else '2') * 64,
        scope='public', upstream=[receipts.Ref('select')])).exit_code == 0


def _job(region, water, reuse=None):
    args = SimpleNamespace(region_config=None, water=water, reuse_tiles=reuse)
    ctx = receipts.StageContext(region, 'public', args)

    def plan(upstream):
        ctx.upstream = upstream
        return tiles.plan(ctx)

    def build(out):
        if reuse:
            return tiles.build(ctx, out)
        from skippercast.relief.nearshore import ENGINE_EPOCH

        version, tokens, sha = ctx.tiles_style
        (out / 'coverage.json').write_bytes(b'{}')
        (out / 'relief.pmtiles').write_bytes(b'original')
        return dict(clip_status='applied', clip_bounds=mosaic.read_json(mosaic.region_config(ctx))['bounds'],
                    engine_epoch=ENGINE_EPOCH, engine_digest='4' * 64, runtime=parity.engine_runtime(),
                    style=dict(built_with=version, sha256=sha, baked=tokens.digest('baked')))

    digest = receipts.stage_digest(receipts.module_code_files(tiles))
    return receipts.StageRun(region, 'tiles', build, digest, scope='public',
                             upstream=[receipts.Ref.parse(s) for s in tiles.UPSTREAM], target=tiles.TARGET, plan=plan)


@pytest.fixture
def sealed(tmp_path, monkeypatch):
    for name in ('shapely', 'pyproj', 'numpy', 'scipy'):
        pytest.importorskip(name)
    monkeypatch.setattr(tiles, '_render', lambda *a, **kw: pytest.fail('no fallback bake'))
    water = tmp_path / 'water.json'
    water.write_text(json.dumps({'features': [{'geometry': {'type': 'Polygon', 'coordinates': [
        [[-121, 35], [-120, 35], [-120, 36], [-121, 35]]]}}]}))
    old = receipts.Region(tmp_path / 'fine-before', 'morro-bay')
    _parents(old)
    assert receipts.run_stage(_job(old, water)).exit_code == 0
    return old, receipts.Region(tmp_path / 'fine-new', old.id), water, old.receipt_path('tiles', 'public')


def test_fresh_receipt_preserves_producer_and_only_verified_artefacts(sealed):
    old, new, water, path = sealed
    _parents(new)
    prior = json.loads(path.read_bytes())
    pin = receipts.sha256_file(path)
    job = _job(new, water, [old.out_root.name, pin])
    result = receipts.run_stage(job)
    assert result.exit_code == 0, result.reason
    assert receipts.run_stage(job).state == 'done'
    doc = receipts.check(new, 'tiles', 'public').receipt
    assert doc['outputs'] == prior['outputs']
    assert doc['metrics'] == prior['metrics']
    assert doc['attempt'] == 1 and doc['generation'] != prior['generation'] and doc['upstream'] != prior['upstream']
    assert doc['params']['reused_tiles'] == dict(code=prior['code'], generation=prior['generation'], receipt=pin)
    assert [row['role'] for row in doc['inputs'][-3:]] == ['prior-receipt', 'prior-coverage.json', 'prior-relief.pmtiles']
    assert receipts.sha256_file(path) == pin
    assert not (new.dir / 'release').exists()
    assert {p.name for p in new.stages_dir.glob('*.json')} == {'select.json', 'mosaic.public.json', 'tiles.public.json'}
    for output in tile_reuse.TILES:
        assert not (new.dir / output).samefile(old.dir / output)
    (old.dir / tile_reuse.TILES[0]).write_bytes(b'drift')
    assert receipts.run_stage(job).state == 'blocked'
    assert (new.dir / tile_reuse.TILES[0]).read_bytes() == b'{}'


@pytest.mark.parametrize('change', ['none', 'prior', 'builder', 'assembly'])
def test_pre_adapter_recipe_requires_both_exact_digests(sealed, tmp_path, monkeypatch, change):
    old, new, water, path = sealed
    _parents(new)
    # Reproduce the code identity on the two pre-adapter producers. Even a
    # different, internally consistent generation must not authorise reuse.
    prior = json.loads(path.read_bytes())
    digest = ('7' * 64 if change == 'prior' else
              'df570208e010245c64663e6097ee27750c0d7ba43b258ebbf97a14df505113e8')
    prior['code']['stage_digest'] = digest
    prior['generation'] = receipts.generation(prior['inputs'], prior['upstream'], digest, prior['params'])
    path.write_text(json.dumps(prior))
    if change in ('builder', 'assembly'):
        original = receipts.module_code_files
        changed = tmp_path / 'changed.py'
        changed.write_text('# different pixel recipe, same epoch and parameters')
        label = tiles.SCRIPT if change == 'builder' else tiles.__name__

        def files(module):
            return [(name, changed if name == label else source) for name, source in original(module)]

        monkeypatch.setattr(receipts, 'module_code_files', files)
    pin = receipts.sha256_file(path)
    result = receipts.run_stage(_job(new, water, [old.out_root.name, pin]))
    if change == 'none':
        assert result.exit_code == 0, result.reason
        doc = receipts.check(new, 'tiles', 'public').receipt
        assert doc['params']['reused_tiles']['code'] == prior['code']
        assert doc['outputs'] == prior['outputs']
    else:
        assert result.state == 'blocked' and 'tile recipe' in result.reason, result.reason
        assert not (new.dir / tiles.TARGET).exists()
    assert receipts.sha256_file(path) == pin


@pytest.mark.parametrize(('change', 'why'), [
    ('census', 'selection inputs'), ('paths', 'selection inputs'), ('select-code', 'code changed'),
    ('code', 'mosaic inputs'),
    ('native', 'select output'), ('elevation', 'mosaic.public output'), ('alias', 'alias'),
    ('pin', 'receipt pin'), ('missing', 'not current'), ('upstream', 'not current'),
    ('archive', 'not current'), ('generation', 'tiles.public generation'), ('water', 'tile inputs changed'),
    ('copy', 'copied tile output'), ('runtime', 'runtime'), ('self', 'sibling'), ('no-shore', 'ordinary shoreline'),
    ('style', 'style changed'), ('unsealed-style', 'receipt pin'), ('scope', 'not current')
])
def test_reuse_never_adopts_stale_or_changed_bytes(sealed, change, why, monkeypatch):
    old, new, water, path = sealed
    _parents(new, change)
    pin = receipts.sha256_file(path)
    name = old.out_root.name
    archive = old.dir / tile_reuse.TILES[1]
    if change == 'alias':
        other = archive.with_suffix('.other')
        archive.rename(other)
        archive.symlink_to(other)
    if change == 'pin':
        path.write_bytes(path.read_bytes() + b' ')
    if change == 'archive':
        archive.write_bytes(b'edited')
    if change == 'missing':
        archive.rename(archive.with_suffix('.other'))
    if change == 'upstream':
        (old.dir / 'select/native.json').write_bytes(b'changed')
    if change in ('generation', 'runtime', 'style', 'unsealed-style', 'scope'):
        doc = json.loads(path.read_bytes())
        if change == 'generation':
            doc['generation'] = '0' * 64
        elif change == 'scope':
            doc['scope'] = 'other'
        elif change in ('style', 'unsealed-style'):
            # Metrics are outside generation(), so an identical generation does not suffice.
            doc['metrics']['style']['built_with'] = 'nearshore-v2.0.0'
        else:
            doc['metrics']['runtime'] = {}
        path.write_text(json.dumps(doc))
        if change != 'unsealed-style':
            pin = receipts.sha256_file(path)
    if change == 'water':
        water.write_bytes(water.read_bytes() + b' ')
    if change == 'no-shore':
        water = None
    if change == 'copy':
        monkeypatch.setattr(tile_reuse.shutil, 'copyfile', lambda src, dst: dst.write_bytes(b'bad'))
    if change == 'self':
        name = new.out_root.name
    result = receipts.run_stage(_job(new, water, [name, pin]))
    assert result.state == ('failed' if change in ('water', 'copy') else 'blocked'), result.reason
    assert result.exit_code != 0 and why in result.reason, result.reason
    assert not (new.dir / tiles.TARGET).exists()
    assert not receipts.check(new, 'tiles', 'public').done
