"""Reuse only the two outputs of a pinned public bake in a separate fine chain.

The source remains read-only. The caller chooses a specific producer receipt,
not a tile cache or an approval. Census, select, mosaic and every downstream
stage still run normally. A difference blocks the request instead of silently
baking with a different engine. A new bake is always available on a fresh OUT.
"""
from pathlib import Path
import re
import shutil

from skippercast.relief import receipts
from skippercast.style import parity


TILES = ('layers/public/tiles/coverage.json', 'layers/public/tiles/relief.pmtiles')
STAGES = ('select', 'mosaic.public', 'tiles.public')

# Explicit pre-adapter recipe -> installed rendering recipe. The ordinary
# 4447de85/daff0d90 bake predates equivalent support sampling (#4401), the
# Trinidad-only light path (#4407, excluded below) and sky batching (#4413).
# Hash *all* tile code including tiles.py and build_bathy_tiles.py except
# this non-rendering adapter, so the destination pin is not self-referential.
# A further change requires a new comparison and review or a fresh bake.
# AGE-828 (#4790) changed only what select writes (select.py is in the tile
# recipe), not how a tile is drawn. A bake from the earlier select code is
# still refused, by the select generation check in _upstream.
_COMPATIBLE = {
    ('df570208e010245c64663e6097ee27750c0d7ba43b258ebbf97a14df505113e8',
     '5906d3ac46a3af0f8b12cd9076bb912c9dccf84e69894fb3dbe1f4d26bca06e8'),
}


def _require(condition, why):
    if not condition:
        raise receipts.ReceiptError('tile reuse: ' + why)


def _recipe(prior):
    from skippercast.relief import tiles

    files = receipts.module_code_files(tiles)
    current = receipts.stage_digest(files)
    previous = prior['code']['stage_digest']
    if previous != current:
        rendering = receipts.stage_digest((key, path) for key, path in files if key != __name__)
        _require((previous, rendering) in _COMPATIBLE, 'tile recipe changed without reviewed compatibility')
    return current


class _Source(receipts.Region):
    """Do not follow a reference outside the three expected upstream records."""

    def read(self, path):
        _require(path in self.records and path.resolve(strict=True) == path, 'unexpected source receipt')
        return super().read(path)

    def output_problem(self, output):
        _require(output['path'] in self.allowed, 'unexpected source output')
        path = self.dir / output['path']
        _require(path.resolve() == path and path.is_relative_to(self.dir), 'source output alias')
        return super().output_problem(output)

    def locked(self, stage, scope):
        # check() calls this only for an interruption. Never open an old lock.
        return False


def _generation(doc, *, params=None, upstream=None):
    return receipts.generation(doc['inputs'], doc['upstream'] if upstream is None else upstream,
                               doc['code']['stage_digest'], doc['params'] if params is None else params)


def _upstream(ctx, source, memo):
    """The new census is bound under the fresh OUT. No other path in select params can move."""
    prior = memo['select'].receipt
    current = ctx.upstream['select']
    paths = prior['params']['input_paths']
    _require(paths[0] == str(source.dir / 'census.json'), 'prior census path')
    params = dict(prior['params'], input_paths=[str(ctx.region.dir / 'census.json'), *paths[1:]])
    _require(prior['upstream'] == [] and _generation(prior, params=params) == current['generation'],
             'selection inputs, parameters or code changed')
    parent = [{'stage': 'select', 'generation': prior['generation']}]
    mosaic = memo['mosaic.public'].receipt
    _require(mosaic['upstream'] == parent and
             _generation(mosaic, upstream=[{'stage': 'select', 'generation': current['generation']}])
             == ctx.upstream['mosaic.public']['generation'], 'mosaic inputs, parameters or code changed')
    for key in ('select', 'mosaic.public'):
        _require(memo[key].receipt['outputs'] == ctx.upstream[key]['outputs'], key + ' output changed')
    return [{'stage': 'mosaic', 'scope': 'public', 'generation': mosaic['generation']}, *parent]


def _bind(ctx, plan):
    name, pin = ctx.args.reuse_tiles
    _require(ctx.scope == 'public' and ctx.region.id != 'trinidad-klamath' and 'shore' in plan.params
             and plan.params.get('engine') == 'nearshore' and 'lighting' not in plan.params,
             'only ordinary shoreline nearshore tiles are eligible')
    root = ctx.region.out_root.parent / name
    _require(re.fullmatch(r'fine-[a-z0-9][a-z0-9-]{0,179}', name) and root != ctx.region.out_root
             and root.resolve(strict=True) == root, 'expected a different real fine sibling')
    source = _Source(root, ctx.region.id)
    source.records = {source.stages_dir / (key + '.json') for key in STAGES}
    source.allowed = set(TILES)
    for key in ('select', 'mosaic.public'):
        source.allowed.update(row['path'] for row in ctx.upstream[key]['outputs'])
    path = source.receipt_path('tiles', 'public')
    _require(path.resolve(strict=True) == path and receipts.sha256_file(path) == pin, 'source receipt pin')
    memo = {}
    verdict = receipts.check(source, 'tiles', 'public', memo=memo)
    _require(verdict.done and set(memo) == set(STAGES), 'source is not current: ' + verdict.reason)
    for key in STAGES:
        doc = memo[key].receipt
        _require(doc['rc'] == 0 and _generation(doc) == doc['generation'], key + ' generation')
    prior = verdict.receipt
    _require(prior['upstream'] == _upstream(ctx, source, memo), 'unexpected tile parents')
    _require(prior['params'] == plan.params and tuple(o['path'] for o in prior['outputs']) == TILES,
             'tile parameters or output set changed')
    from skippercast.relief.nearshore import ENGINE_EPOCH

    metrics = prior['metrics']
    version, _, sha = ctx.tiles_style
    _require(metrics['clip_status'] == 'applied' and metrics['engine_epoch'] == ENGINE_EPOCH
             and metrics['runtime'] == parity.engine_runtime()
             and metrics['style'] == dict(built_with=version, sha256=sha, baked=plan.params['baked']),
             'source clip, engine epoch, runtime or style changed')
    _require(receipts.sha256_file(path) == pin, 'source receipt changed while checking')
    extra = [receipts.Input(path, 'prior-receipt')]
    extra.extend(receipts.Input(source.dir / p, 'prior-' + Path(p).name) for p in TILES)
    ctx.reused = prior, extra, _recipe(prior)
    identity = dict(receipt=pin, generation=prior['generation'], code=prior['code'])
    return receipts.Plan([*plan.inputs, *extra], dict(plan.params, reused_tiles=identity))


def bind(ctx, plan):
    try:
        return _bind(ctx, plan)
    except receipts.ReceiptError:
        raise
    except (OSError, KeyError, IndexError, TypeError, ValueError) as exc:
        raise receipts.ReceiptError(f'tile reuse: malformed or missing source: {exc}') from None


def retain(ctx, out, attempt):
    """The normal stage lock and input hashing have run. Check the actual attempt, then copy and rehash."""
    prior, extra, digest = ctx.reused
    _require(attempt['code']['stage_digest'] == digest, 'tile recipe changed during planning')
    fresh = attempt['inputs']
    expected = [attempt['params']['reused_tiles']['receipt'], *(o['sha256'] for o in prior['outputs'])]
    _require([row['sha256'] for row in fresh[-len(extra):]] == expected, 'retained inputs changed')
    _require(receipts.generation(fresh[:-len(extra)], prior['upstream'], prior['code']['stage_digest'],
                                 prior['params']) == prior['generation'], 'tile inputs changed')
    for item, row in zip(extra[1:], prior['outputs'], strict=True):
        path = out / item.path.name
        shutil.copyfile(item.path, path)
        _require(path.stat().st_size == row['bytes'] and receipts.sha256_file(path) == row['sha256'],
                 'copied tile output changed')
    return prior['metrics']
