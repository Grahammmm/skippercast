"""Synthetic, whole-plan checks for the selective rebuild preview."""
from copy import deepcopy
from hashlib import sha256
import json
from pathlib import Path

import pytest

from skippercast.relief import rebuild_plan, receipts
from tests._support import ROOT


OLD = '1' * 64
NEW = '2' * 64
# Scoped keys and direct links from the runner and its stages. In particular,
# QA reads shots as an input file, not as an upstream receipt in this chain.
CHAIN = {
    'select': (),
    'mosaic.public': ('select',),
    'tiles.public': ('select', 'mosaic.public'),
    'zone.public': ('select', 'mosaic.public'),
    'digests': ('tiles.public',),
    'inventory': ('select', 'tiles.public', 'digests', 'zone.public'),
    'contours': ('select', 'mosaic.public'),
    'package': ('tiles.public', 'digests', 'zone.public', 'inventory', 'contours'),
    'shots': ('package',),
    'qa': ('package', 'mosaic.public', 'contours'),
    'envelope': ('package', 'qa'),
}


def _receipt(key, links=(), **params):
    stage, _, scope = key.partition('.')
    upstream = []
    for link in links:
        name, _, link_scope = link.partition('.')
        upstream.append({'stage': name, 'scope': link_scope or None, 'generation': OLD})
    return {'schema': 'sc-stage-receipt/1', 'region': 'test-bay', 'stage': stage,
            'scope': scope or None, 'status': 'ok', 'code': {'stage_digest': OLD},
            'generation': OLD, 'params': params, 'upstream': upstream}


def _current(keys, **style):
    return {'stage_digest': dict.fromkeys(keys, OLD),
            'style': {'baked': OLD, 'contours': OLD, 'habitat': None, **style}}


def _row(stage, *reasons):
    return {'stage': stage, 'action': 'rebuild' if reasons else 'reuse',
            'reasons': list(reasons)}


@pytest.fixture
def docs():
    # Reversed input order makes accidentally walking the mappings fail C1.
    result = {key: _receipt(key, CHAIN[key]) for key in reversed(CHAIN)}
    result['tiles.public']['params'] = {'engine': 'nearshore', 'baked': OLD}
    result['contours']['params'] = {'set': 'ft-v3', 'contours': OLD}
    return result


def test_c1_paint_only_keeps_every_stage_in_chain_order(docs):
    """C1: A paint-only id bump is not a build input."""
    before = _current(reversed(CHAIN), paint=OLD)
    after = _current(reversed(CHAIN), paint=NEW)
    expected = [_row(key) for key in CHAIN]
    assert rebuild_plan.plan(docs, before) == expected
    assert rebuild_plan.plan(docs, after) == expected


def test_c1_empty_stage_selection():
    """C1: Don't invent stages when nothing is selected or recorded."""
    assert rebuild_plan.plan({}, _current(())) == []


def test_c2_legacy_producers_without_style_params_reuse(docs):
    """C2: Stage names alone don't bind a digest; legacy stages remain reusable."""
    docs['tiles.public']['params'] = {'ramp': 'deep-fixed-v1'}
    docs['contours']['params'] = {'set': 'ft-v2'}
    current = _current(CHAIN, baked=NEW, contours=NEW, habitat=NEW)
    assert rebuild_plan.plan(docs, current) == [_row(key) for key in CHAIN]


def test_c2_baked_change_rebuilds_only_tile_consumers(docs):
    """C2: A baked change must not cascade by list position to zone or contours."""
    expected = [
        _row('select'), _row('mosaic.public'), _row('tiles.public', 'style:baked'),
        _row('zone.public'), _row('digests', 'upstream:tiles.public'),
        _row('inventory', 'upstream:digests', 'upstream:tiles.public'), _row('contours'),
        _row('package', 'upstream:digests', 'upstream:inventory', 'upstream:tiles.public'),
        _row('shots', 'upstream:package'), _row('qa', 'upstream:package'),
        _row('envelope', 'upstream:package', 'upstream:qa'),
    ]
    current = _current(CHAIN, baked=NEW)
    assert rebuild_plan.plan(docs, current) == expected
    # A different region already at that baked digest is unaffected.
    up_to_date = {**docs, 'tiles.public': _receipt('tiles.public', CHAIN['tiles.public'], baked=NEW)}
    assert rebuild_plan.plan(up_to_date, current) == [_row(key) for key in CHAIN]


@pytest.mark.parametrize('reason', [pytest.param('code', id='C2: contours code changes'),
                                    pytest.param('style:contours', id='C2: contours style changes')])
def test_c2_contours_change_reaches_release_chain(docs, reason):
    """C2: Both package and QA carry direct contour links."""
    current = _current(CHAIN)
    if reason == 'code':
        current['stage_digest']['contours'] = NEW
    else:
        current['style']['contours'] = NEW
    assert rebuild_plan.plan(docs, current) == [
        _row('select'), _row('mosaic.public'), _row('tiles.public'), _row('zone.public'),
        _row('digests'), _row('inventory'), _row('contours', reason),
        _row('package', 'upstream:contours'), _row('shots', 'upstream:package'),
        _row('qa', 'upstream:contours', 'upstream:package'),
        _row('envelope', 'upstream:package', 'upstream:qa'),
    ]


@pytest.mark.parametrize('status', [pytest.param('failed', id='C2: failed stage'),
                                    pytest.param('held', id='C2: held stage')])
def test_c2_status_rebuilds_with_no_digest_change(docs, status):
    """C2: Matching digests don't make a failed or held stage reusable."""
    docs['zone.public']['status'] = status
    assert rebuild_plan.plan(docs, _current(CHAIN)) == [
        _row('select'), _row('mosaic.public'), _row('tiles.public'),
        _row('zone.public', f'status:{status}'), _row('digests'),
        _row('inventory', 'upstream:zone.public'), _row('contours'),
        _row('package', 'upstream:inventory', 'upstream:zone.public'),
        _row('shots', 'upstream:package'), _row('qa', 'upstream:package'),
        _row('envelope', 'upstream:package', 'upstream:qa'),
    ]


@pytest.mark.parametrize('known_digest', [pytest.param(True, id='C2: missing current stage'),
                                          pytest.param(False, id='C2: missing linked stage')])
def test_c2_missing_receipt_keeps_its_downstream_links(docs, known_digest):
    """C2: A missing scoped mosaic still invalidates its recorded consumers."""
    del docs['mosaic.public']
    current = _current(CHAIN)
    if not known_digest:
        del current['stage_digest']['mosaic.public']
    assert rebuild_plan.plan(docs, current) == [
        _row('select'), _row('mosaic.public', 'missing'), _row('tiles.public', 'upstream:mosaic.public'),
        _row('zone.public', 'upstream:mosaic.public'), _row('digests', 'upstream:tiles.public'),
        _row('inventory', 'upstream:digests', 'upstream:tiles.public', 'upstream:zone.public'),
        _row('contours', 'upstream:mosaic.public'),
        _row('package', 'upstream:contours', 'upstream:digests', 'upstream:inventory',
             'upstream:tiles.public', 'upstream:zone.public'),
        _row('shots', 'upstream:package'),
        _row('qa', 'upstream:contours', 'upstream:mosaic.public', 'upstream:package'),
        _row('envelope', 'upstream:package', 'upstream:qa'),
    ]


def test_c2_combines_sorted_reasons_without_leaking_across_scopes():
    """C2: A scoped link targets only that scope; don't drop concurrent reasons."""
    docs = {
        'nearshore_vectors.public': _receipt('nearshore_vectors.public', ('tiles.public',),
                                             baked=OLD, habitat=OLD, paint=OLD),
        'tiles.private': _receipt('tiles.private'),
        'tiles.public': None,
    }
    docs['nearshore_vectors.public']['status'] = 'failed'
    current = _current(docs, baked=NEW, contours=NEW, paint=NEW)
    current['stage_digest']['nearshore_vectors.public'] = NEW
    assert rebuild_plan.plan(docs, current) == [
        _row('tiles.private'), _row('tiles.public', 'missing'),
        _row('nearshore_vectors.public', 'code', 'status:failed', 'style:baked', 'style:habitat',
             'upstream:tiles.public'),
    ]


def test_c2_private_scope_change_leaves_public_consumers_untouched():
    """C2: A private rebuild is not an upstream reason for a public link."""
    docs = {'digests': _receipt('digests', ('tiles.public',)),
            'tiles.public': _receipt('tiles.public'), 'tiles.private': _receipt('tiles.private')}
    current = _current(docs)
    current['stage_digest']['tiles.private'] = NEW
    assert rebuild_plan.plan(docs, current) == [
        _row('tiles.private', 'code'), _row('tiles.public'), _row('digests'),
    ]


def test_c2_links_override_runner_order():
    """C2: A custom prerequisite must precede its consumer regardless of display rank."""
    docs = {'tiles.public': _receipt('tiles.public', ('custom',)), 'custom': _receipt('custom')}
    current = _current(docs)
    current['stage_digest']['custom'] = NEW
    assert rebuild_plan.plan(docs, current) == [
        _row('custom', 'code'), _row('tiles.public', 'upstream:custom'),
    ]


def test_c2_refuses_cyclic_links():
    """C2: A dependency cycle can't have an upstream-first rebuild plan."""
    docs = {'select': _receipt('select', ('mosaic.public',)),
            'mosaic.public': _receipt('mosaic.public', ('select',))}
    with pytest.raises(receipts.ReceiptError) as error:
        rebuild_plan.plan(docs, _current(docs))
    assert type(error.value) is receipts.ReceiptError


def test_planned_new_link_rebuilds_its_consumer_after_the_new_stage(docs):
    """A run that adds an upstream (survey_gap) rebuilds the consumer even with no code change."""
    current = _current(docs)
    current['upstream'] = {'inventory': {*CHAIN['inventory'], 'survey_gap.public'}}
    rows = rebuild_plan.plan(docs, current)
    keys = [row['stage'] for row in rows]
    assert keys.index('survey_gap.public') < keys.index('inventory')
    assert {row['stage']: row['reasons'] for row in rows if row['action'] == 'rebuild'} == {
        'survey_gap.public': ['missing'],
        'inventory': ['upstream-set', 'upstream:survey_gap.public'],
        'package': ['upstream:inventory'], 'shots': ['upstream:package'],
        'qa': ['upstream:package'], 'envelope': ['upstream:package', 'upstream:qa'],
    }


def test_planned_dropped_link_rebuilds_only_its_consumer_chain(docs):
    """A package that no longer takes contours rebuilds; contours and its producers stay reusable."""
    current = _current(docs)
    current['upstream'] = {'package': {key for key in CHAIN['package'] if key != 'contours'}}
    rows = {row['stage']: row for row in rebuild_plan.plan(docs, current)}
    assert rows['package'] == _row('package', 'upstream-set')
    assert rows['contours'] == _row('contours')
    assert [key for key, row in rows.items() if row['action'] == 'rebuild'] == ['package', 'shots', 'qa', 'envelope']


def test_planned_links_equal_to_the_receipts_change_nothing(docs):
    """Control: the run's own links matching every receipt keep the receipts-only plan."""
    current = _current(docs)
    before = rebuild_plan.plan(docs, current)
    current['upstream'] = {key: set(links) for key, links in CHAIN.items()}
    assert rebuild_plan.plan(docs, current) == before == [_row(key) for key in CHAIN]


def test_planned_links_leave_a_missing_receipt_only_missing():
    """A stage without a receipt is 'missing'; its planned links don't add upstream reasons."""
    docs = {'select': None}
    current = _current(['select', 'mosaic.public'])
    current['upstream'] = {'mosaic.public': {'select'}}
    assert rebuild_plan.plan(docs, current) == [_row('select', 'missing'), _row('mosaic.public', 'missing')]


def test_c3_plan_has_no_io_or_input_mutation(monkeypatch):
    """C3: Preview must not read output files or alter the supplied snapshots."""
    docs = {'contours': _receipt('contours', contours=OLD)}
    current = _current(docs, contours=None)
    original = deepcopy((docs, current))

    def refused(*args, **kwargs):
        pytest.fail('plan attempted filesystem I/O')

    with monkeypatch.context() as patch:
        patch.setattr(Path, 'open', refused)
        patch.setattr('builtins.open', refused)
        patch.setattr('os.open', refused)
        actual = rebuild_plan.plan(docs, current)
    assert (docs, current) == original
    assert actual == [_row('contours', 'style:contours')]


def test_c3_loads_one_region_without_changing_files(tmp_path):
    """C3: Loading preserves scoped keys and doesn't rewrite or mix receipt directories."""
    stages = tmp_path / 'test-bay' / 'stages'
    stages.mkdir(parents=True)
    other = tmp_path / 'other-bay' / 'stages'
    other.mkdir(parents=True)
    wanted = {'select': _receipt('select'), 'mosaic.public': _receipt('mosaic.public', ('select',)),
              'mosaic.private': _receipt('mosaic.private', ('select',))}
    for key, doc in wanted.items():
        (stages / f'{key}.json').write_text(json.dumps(doc), encoding='utf-8')
    (other / 'select.json').write_text('{}', encoding='utf-8')
    (stages / 'select.lock').touch()

    def snapshot():
        return {path: (path.stat().st_mtime_ns, path.read_bytes() if path.is_file() else None)
                for path in tmp_path.rglob('*')}

    before = snapshot()
    assert rebuild_plan.load_receipts(tmp_path, 'test-bay') == wanted
    assert rebuild_plan.load_receipts(tmp_path, 'unknown-bay') == {}
    assert snapshot() == before


def test_c3_file_disappears_between_listing_and_loading(tmp_path, monkeypatch):
    """C3: An absent receipt isn't returned as a document if it vanishes after listing."""
    monkeypatch.setattr(receipts.Region, 'keys', lambda self: [('select', None)])
    assert rebuild_plan.load_receipts(tmp_path, 'test-bay') == {}


@pytest.mark.parametrize('region', [pytest.param('../test-bay', id='C3: invalid region'),
                                    pytest.param('test-bay', id='C3: malformed receipt')])
def test_c3_preserves_receipt_reader_refusals(tmp_path, region):
    """C3: Do not accept an invalid region or silently drop malformed JSON."""
    stages = tmp_path / 'test-bay' / 'stages'
    stages.mkdir(parents=True)
    (stages / 'mosaic.public.json').write_text('{', encoding='utf-8')
    with pytest.raises(receipts.ReceiptError) as error:
        rebuild_plan.load_receipts(tmp_path, region)
    assert type(error.value) is receipts.ReceiptError


def write_style_tree(repo):
    """Small independent token/index pairs for the real style loader."""
    directory = repo / 'style'
    directory.mkdir()

    def encoded(data):
        return json.dumps(data, sort_keys=True, separators=(',', ':')).encode()

    groups = dict.fromkeys(('baked', 'contours', 'habitat', 'paint'), 1)
    (directory / 'groups.json').write_bytes(encoded({key: key for key in groups}))
    versions = {'deep-fixed-v1': {'legacy': True, 'status': 'active'}}
    for name, changed in [('base', ()), ('paint-v2', ('paint',)), ('baked-v2', ('baked',)),
                          ('vectors-v2', ('contours', 'habitat')), ('retired', ('baked',))]:
        tokens = groups | dict.fromkeys(changed, 2)
        raw = encoded(tokens)
        file = f'{name}.json'
        (directory / file).write_bytes(raw)
        versions[name] = {
            'file': file, 'sha256': sha256(raw).hexdigest(),
            'status': {'baked-v2': 'rolling', 'retired': 'retired'}.get(name, 'active'),
            'digests': {group: sha256(encoded({group: value})).hexdigest()
                        for group, value in tokens.items()},
        }
    (directory / 'index.json').write_bytes(encoded({'default': 'base', 'versions': versions}))
    return directory, versions['base']['digests']


@pytest.fixture
def simulation(tmp_path, monkeypatch):
    directory, base = write_style_tree(tmp_path)
    monkeypatch.setenv('SKIPPERCAST_ROOT', str(tmp_path))
    docs = {
        'tiles.public': _receipt('tiles.public', baked=base['baked'], paint=base['paint']),
        'contours': _receipt('contours', contours=base['contours']),
        'digests': _receipt('digests', ('tiles.public',)),
        'vectors.public': _receipt('vectors.public', ('tiles.public',), habitat=base['habitat']),
    }
    return directory, docs


@pytest.mark.parametrize(('options', 'reasons'), [
    pytest.param({}, ((), (), (), ()), id='C1: indexed default'),
    pytest.param({'default': 'paint-v2'}, ((), (), (), ()), id='C1: paint-only change'),
    pytest.param({'default': 'baked-v2'}, (('style:baked',), ('upstream:tiles.public',), (),
                                          ('upstream:tiles.public',)), id='C1: baked change'),
    pytest.param({'pin': 'vectors-v2'}, ((), (), ('style:contours',), ('style:habitat',)),
                 id='C1: independent contours and habitat digests'),
    pytest.param({'pin': 'deep-fixed-v1'}, (('style:baked',), ('upstream:tiles.public',),
                                           ('style:contours',), ('style:habitat', 'upstream:tiles.public')),
                 id='C1: legacy has no build digests'),
])
def test_simulated_style_digests(simulation, options, reasons):
    """C1: Version identity or mismatched group selection must not trigger unrelated stages."""
    root, docs = simulation
    keys = ('tiles.public', 'digests', 'contours', 'vectors.public')
    assert rebuild_plan.simulate_style('test-bay', docs, root=root, **options) == [
        _row(key, *why) for key, why in zip(keys, reasons)
    ]


def test_simulated_pin_precedence(simulation):
    """C1: A default cannot unpin a region, but a proposed pin can replace its saved pin."""
    root, docs = simulation
    schema = root.parent / 'schemas/sc-render-v1.schema.json'
    schema.parent.mkdir()
    schema.write_bytes((ROOT / 'schemas' / schema.name).read_bytes())
    config = root.parent / 'regions/test-bay/render.json'
    config.parent.mkdir(parents=True)
    saved = b'{"schema":"sc-render/1","region":"test-bay","style":"base","previews":[],"piers":[]}'
    config.write_bytes(saved)
    assert rebuild_plan.simulate_style('test-bay', docs, default='baked-v2') == [
        _row(key) for key in ('tiles.public', 'digests', 'contours', 'vectors.public')
    ]
    assert rebuild_plan.simulate_style('test-bay', docs, default='paint-v2', pin='baked-v2') == [
        _row('tiles.public', 'style:baked'), _row('digests', 'upstream:tiles.public'),
        _row('contours'), _row('vectors.public', 'upstream:tiles.public'),
    ]
    assert config.read_bytes() == saved


@pytest.mark.parametrize(('options', 'message'), [
    pytest.param({'default': 'unknown'}, 'unavailable render style: unknown', id='C3: unknown default'),
    pytest.param({'pin': 'retired'}, 'unavailable render style: retired', id='C3: retired pin'),
    pytest.param({'default': 'retired', 'pin': 'base'}, 'unavailable render style: retired',
                 id='C3: retired default even when shadowed'),
    pytest.param({'pin': 'paint-v2'}, 'paint-v2: sha256 mismatch', id='C1: reject tampered version bytes'),
])
def test_simulated_style_refusals(simulation, options, message):
    """C3: Refuse unavailable selections; C1: selected bytes must verify, not just parse."""
    root, docs = simulation
    tokens = root / 'paint-v2.json'
    tokens.write_bytes(tokens.read_bytes() + b'\n')
    with pytest.raises(ValueError, match=message) as error:
        rebuild_plan.simulate_style('test-bay', docs, root=root, **options)
    assert type(error.value) is ValueError


# RMSC-40: data inputs. The numbered tests below pin this card's contract items
# (C1: input reasons through an injected hasher), alongside the style items above.
CENSUS, REGISTRY, REGION_FILE, NEWER = '3' * 64, '4' * 64, '5' * 64, '6' * 64
RECORDED = {
    'select': (('/data/census.json', 'census', CENSUS), ('inputs/region.json', 'region', REGION_FILE),
               ('/data/registry.json', 'registry', REGISTRY)),
    'tiles.public': (('/data/elevation.tif', 'elevation', NEWER),),
}
ALL_REUSE = [_row(key) for key in CHAIN]


def _with_inputs(docs, recorded=RECORDED):
    for key, rows in recorded.items():
        docs[key]['inputs'] = [{'path': path, 'role': role, 'sha256': sha} for path, role, sha in rows]
    return docs


class Hasher:
    """Records every file the core asks about; answers from a path -> sha256 table."""

    def __init__(self, table):
        self.table, self.asked = dict(table), []

    def __call__(self, path):
        self.asked.append(path)
        return self.table.get(path)


def _disk(**changes):
    """The recorded inputs as currently on disk, with ``path=sha`` overrides (``None`` = absent)."""
    table = {path: sha for rows in RECORDED.values() for path, _, sha in rows}
    return {**table, **changes}


def test_c1_unchanged_inputs_reuse_every_stage(docs):
    """C1: Inputs that still hash as recorded add no reason (a bug flags every recorded input)."""
    hasher = Hasher(_disk())
    assert rebuild_plan.plan(_with_inputs(docs), _current(CHAIN), hasher) == ALL_REUSE


def _select_cascade(reason):
    """Every stage when ``select`` rebuilds for ``reason``: each consumer via its direct links."""
    return [
        _row('select', reason),
        _row('mosaic.public', 'upstream:select'),
        _row('tiles.public', 'upstream:mosaic.public', 'upstream:select'),
        _row('zone.public', 'upstream:mosaic.public', 'upstream:select'),
        _row('digests', 'upstream:tiles.public'),
        _row('inventory', 'upstream:digests', 'upstream:select', 'upstream:tiles.public',
             'upstream:zone.public'),
        _row('contours', 'upstream:mosaic.public', 'upstream:select'),
        _row('package', 'upstream:contours', 'upstream:digests', 'upstream:inventory',
             'upstream:tiles.public', 'upstream:zone.public'),
        _row('shots', 'upstream:package'),
        _row('qa', 'upstream:contours', 'upstream:mosaic.public', 'upstream:package'),
        _row('envelope', 'upstream:package', 'upstream:qa'),
    ]


def test_c1_changed_registry_rebuilds_select_and_every_downstream_stage(docs):
    """C1: A changed select input reaches each consumer through its direct links, once, in order."""
    hasher = Hasher(_disk(**{'/data/registry.json': '9' * 64}))
    assert rebuild_plan.plan(_with_inputs(docs), _current(CHAIN), hasher) == _select_cascade(
        'input:registry')


def test_c1_mid_chain_input_leaves_unrelated_stages_reusable(docs):
    """C1: A changed tile input rebuilds only tiles and its consumers, not zone, contours or select."""
    hasher = Hasher(_disk(**{'/data/elevation.tif': '9' * 64}))
    assert rebuild_plan.plan(_with_inputs(docs), _current(CHAIN), hasher) == [
        _row('select'), _row('mosaic.public'), _row('tiles.public', 'input:elevation'),
        _row('zone.public'), _row('digests', 'upstream:tiles.public'),
        _row('inventory', 'upstream:digests', 'upstream:tiles.public'), _row('contours'),
        _row('package', 'upstream:digests', 'upstream:inventory', 'upstream:tiles.public'),
        _row('shots', 'upstream:package'), _row('qa', 'upstream:package'),
        _row('envelope', 'upstream:package', 'upstream:qa'),
    ]


def test_c1_missing_input_is_reported_by_role(docs):
    """C1: A vanished input is input-missing:<role>, not silently reused or called changed."""
    hasher = Hasher(_disk(**{'/data/census.json': None}))
    assert rebuild_plan.plan(_with_inputs(docs), _current(CHAIN), hasher) == _select_cascade(
        'input-missing:census')


def test_c1_missing_and_changed_reasons_combine_sorted_with_other_reasons(docs):
    """C1: Input reasons sit beside code/status reasons; a bug would let one hide the others."""
    docs['select']['status'] = 'failed'
    hasher = Hasher(_disk(**{'/data/census.json': None, '/data/registry.json': '9' * 64}))
    current = _current(CHAIN)
    current['stage_digest']['select'] = NEW
    assert rebuild_plan.plan(_with_inputs(docs), current, hasher)[0] == _row(
        'select', 'code', 'input-missing:census', 'input:registry', 'status:failed')


def test_c1_only_recorded_inputs_are_examined_once_each(docs):
    """C1: Never invent input reasons for files no receipt recorded; hash a shared file once."""
    shared = {'select': (('/data/shared.json', 'census', CENSUS),),
              'mosaic.public': (('/data/shared.json', 'sources', CENSUS),
                                ('/data/shared.json', 'census', CENSUS))}
    hasher = Hasher({'/data/shared.json': '9' * 64, '/data/not-recorded.json': '9' * 64})
    rows = rebuild_plan.plan(_with_inputs(docs, shared), _current(CHAIN), hasher)
    assert hasher.asked == ['/data/shared.json']
    assert rows[:2] == [_row('select', 'input:census'),
                        _row('mosaic.public', 'input:census', 'input:sources', 'upstream:select')]
    assert [row for row in rows if row['stage'] == 'zone.public'] == [
        _row('zone.public', 'upstream:mosaic.public', 'upstream:select')]


def test_c1_repeated_role_gives_one_reason(docs):
    """C1: Many tiles under one role (coarse-tile) are one reason, not one per file."""
    tiles = {'select': (('/t/1.tif', 'tile', OLD), ('/t/2.tif', 'tile', OLD))}
    hasher = Hasher({'/t/1.tif': NEW, '/t/2.tif': NEW})
    assert rebuild_plan.plan(_with_inputs(docs, tiles), _current(CHAIN), hasher)[0] == _row(
        'select', 'input:tile')


def test_c1_no_hasher_leaves_recorded_inputs_unexamined(docs):
    """C1: Callers that inject no hasher keep the code/style-only plan (no hidden file reads)."""
    assert rebuild_plan.plan(_with_inputs(docs), _current(CHAIN)) == ALL_REUSE


def test_c1_receipts_without_inputs_ask_the_hasher_nothing(docs):
    """C1: A legacy receipt with no inputs key is not a change and not malformed."""
    hasher = Hasher({})
    assert rebuild_plan.plan(docs, _current(CHAIN), hasher) == ALL_REUSE
    assert hasher.asked == []


def test_c1_missing_receipt_has_no_inputs_to_check():
    """C1: A stage with no receipt reports only 'missing'; the hasher is never asked about it."""
    hasher = Hasher({})
    assert rebuild_plan.plan({'select': None}, _current(('select',)), hasher) == [
        _row('select', 'missing')]
    assert hasher.asked == []


@pytest.mark.parametrize('inputs', [
    pytest.param('census.json', id='C1: inputs is not a list'),
    pytest.param(['census.json'], id='C1: record is not an object'),
    pytest.param([{'path': '/a', 'role': 'census'}], id='C1: record lacks sha256'),
    pytest.param([{'path': '/a', 'sha256': OLD}], id='C1: record lacks role'),
    pytest.param([{'role': 'census', 'sha256': OLD}], id='C1: record lacks path'),
    pytest.param([{'path': 7, 'role': 'census', 'sha256': OLD}], id='C1: path is not text'),
])
def test_c1_refuses_malformed_input_records(inputs):
    """C1: A damaged receipt is refused by name, never read as an unchanged input."""
    docs = {'select': {**_receipt('select'), 'inputs': inputs}}
    hasher = Hasher({'/a': OLD})
    with pytest.raises(receipts.ReceiptError) as error:
        rebuild_plan.plan(docs, _current(docs), hasher)
    assert type(error.value) is receipts.ReceiptError
    assert str(error.value) in ('select: malformed input records', 'select: malformed input record')


def test_c1_hasher_refusal_passes_through_unchanged(docs):
    """C1: A hasher that refuses a recorded path (outside its region) is not swallowed as missing."""
    def refuse(path):
        raise receipts.ReceiptError(f'recorded path {path!r} leaves the region directory')

    with pytest.raises(receipts.ReceiptError) as error:
        rebuild_plan.plan(_with_inputs(docs), _current(CHAIN), refuse)
    assert type(error.value) is receipts.ReceiptError
    assert str(error.value) == "recorded path '/data/census.json' leaves the region directory"


def test_c1_core_reads_inputs_only_through_the_hasher(docs, monkeypatch):
    """C1: The core stays pure: no file is opened and the snapshots stay unchanged."""
    _with_inputs(docs)
    current = _current(CHAIN)
    original = deepcopy((docs, current))
    hasher = Hasher(_disk(**{'/data/registry.json': '9' * 64, '/data/elevation.tif': None}))

    def refused(*args, **kwargs):
        pytest.fail('plan attempted filesystem I/O')

    with monkeypatch.context() as patch:
        patch.setattr(Path, 'open', refused)
        patch.setattr(Path, 'is_file', refused)
        patch.setattr('builtins.open', refused)
        patch.setattr('os.open', refused)
        patch.setattr('os.stat', refused)
        rows = rebuild_plan.plan(docs, current, hasher)
    assert (docs, current) == original
    assert (rows[0], next(r for r in rows if r['stage'] == 'tiles.public')) == (
        _row('select', 'input:registry'),
        _row('tiles.public', 'input-missing:elevation', 'upstream:mosaic.public', 'upstream:select'))
