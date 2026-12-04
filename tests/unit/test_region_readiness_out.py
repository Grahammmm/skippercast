"""Runtime coverage for region_readiness --out: census, chain, live and next from a synthetic OUT.

The receipts are real ones written by receipts.run_stage with stub builders, so the chain state under
test is the receipts module's done rule, not a copy of it.
"""
from datetime import datetime, timezone
import builtins
import io
import json
import os
import subprocess
import sys

import pytest

from scripts.relief import region_readiness, run_region
from skippercast.relief import receipts
from tests._support import ROOT, FakeClock
from tests.unit.test_region_readiness import FIRST, SECOND, expected, repo, write_json  # noqa: F401  (repo: fixture)

COMPLETE = 'envelope -> R8'
GENERATION = 'a' * 64
LIVE_DAY = datetime(2026, 11, 20, 12, 0, tzinfo=timezone.utc).timestamp()
LATER_DAY = datetime(2026, 11, 22, 12, 0, tzinfo=timezone.utc).timestamp()


def host(_path):
    return {'load5': 1.0, 'free_root_gb': 500.0, 'free_out_gb': 500.0}


def sha():
    return 'a' * 40


def run_stage(region, stage, upstream=None, *, hold=False, scope='default', params=None):
    """One stub stage with a real receipt; a scoped stage runs in its public scope."""
    scoped = region_readiness._stages()[1]
    scope = ('public' if stage in scoped else None) if scope == 'default' else scope

    def build(target):
        if hold:
            raise receipts.Held(f'{stage} held for review')
        (target / f'{stage}.txt').write_text(stage, encoding='utf-8')

    refs = upstream if isinstance(upstream, list) else [upstream] if upstream else []
    run = receipts.StageRun(region, stage, build, 'c' * 64, scope=scope, upstream=refs,
                            plan=receipts.Plan(params=params or {}))
    result = receipts.run_stage(run, clock=FakeClock(), host=host, repo_sha=sha)
    assert result.state == ('held' if hold else 'ok')
    return receipts.Ref(stage, scope)


def build_chain(out, region_id, through, *, hold=None):
    """Receipts for every runner stage up to ``through`` (the held stage ends the chain)."""
    region = receipts.Region(out, region_id)
    stages = region_readiness._stages()[0]
    upstream = None
    for stage in stages[:stages.index(through) + 1]:
        upstream = run_stage(region, stage, upstream, hold=stage == hold)
    return region


def write_live(out, region_id, verdict, stamp, generation=GENERATION, **doc):
    path = out / region_id / 'live' / generation / 'live.json'
    write_json(path, dict(region=region_id, verdict=verdict) | doc)
    os.utime(path, (stamp, stamp))
    return path


def snapshot(out):
    return {p: (p.stat().st_mtime_ns, p.read_bytes() if p.is_file() else None) for p in (out, *out.rglob('*'))}


@pytest.fixture
def out(tmp_path):
    folder = tmp_path / 'OUT'
    folder.mkdir()
    return folder


def report(repo, capsys, out, region=FIRST, code=0):
    assert region_readiness.main(['--root', str(repo), '--json', '--out', str(out), region]) == code
    output = capsys.readouterr()
    assert output.err == ''
    [row] = json.loads(output.out)
    return {key: row[key] for key in region_readiness.OUT_COLUMNS}


def cells(census='missing', chain='none', live='unchecked', following='select'):
    return dict(census=census, chain=chain, live=live, next=following)


def test_c1_no_out_flag_keeps_the_config_only_table(repo, capsys):
    """C1: without --out the columns and rows are RMSC-73's; a `--out` consumer cannot leak into the default."""
    assert region_readiness.main(['--root', str(repo), '--json', FIRST]) == 0
    assert json.loads(capsys.readouterr().out) == [expected(FIRST)]


def test_c1_script_reads_out_when_run_directly(repo, out):
    """C1: run as a script (no package), the stage order still loads; a package-only import would crash here."""
    build_chain(out, FIRST, 'mosaic')
    proc = subprocess.run([sys.executable, '-B', str(ROOT / 'scripts/relief/region_readiness.py'),
                           '--root', str(repo), '--out', str(out), FIRST], capture_output=True, text=True, cwd=repo)
    assert (proc.returncode, proc.stderr, proc.stdout.splitlines()[-1].split()) == (
        0, '', [FIRST, 'ok', 'ok', 'ok', 'ok', 'ok', 'yes', 'missing', 'mosaic', 'unchecked', 'tiles'])


def test_c1_empty_out_is_all_missing(repo, capsys, out):
    """C1/C2: an OUT with no region folder reads as missing, none, unchecked and select next."""
    assert report(repo, capsys, out) == cells()


def test_c1_table_header_and_row(repo, capsys, out):
    """C1: the table appends census, chain, live and next after the unchanged config columns."""
    assert region_readiness.main(['--root', str(repo), '--out', str(out), FIRST]) == 0
    lines = [line.split() for line in capsys.readouterr().out.splitlines()]
    assert lines == [
        ['region', 'region_json', 'coast_json', 'render', 'style', 'previews', 'ready', 'census', 'chain', 'live', 'next'],
        [FIRST, 'ok', 'ok', 'ok', 'ok', 'ok', 'yes', 'missing', 'none', 'unchecked', 'select']]


def test_c1_census_present_shows_twelve_hex_of_its_sha256(repo, capsys, out):
    """C1: `ok <12 hex>` is the census.json content hash, so a changed census shows a new value."""
    (out / FIRST).mkdir()
    (out / FIRST / 'census.json').write_bytes(b'{"summary": {}}')
    # sha256sum of exactly those bytes starts 07dee1d67c99
    assert report(repo, capsys, out) == cells(census='ok 07dee1d67c99')


def test_c1_unreadable_census_is_invalid_not_a_crash(repo, capsys, out, monkeypatch):
    """C1: a census that cannot be hashed reports its error instead of aborting the whole table."""
    (out / FIRST).mkdir()
    (out / FIRST / 'census.json').write_bytes(b'{}')

    def denied(stream, algorithm):
        raise PermissionError('denied')
    monkeypatch.setattr(region_readiness.hashlib, 'file_digest', denied)
    assert report(repo, capsys, out) == cells(census='invalid: denied')


def test_c1_chain_to_tiles(repo, capsys, out):
    """C1/C2: the first missing stage is next, with no stale/held suffix when nothing is wrong."""
    build_chain(out, FIRST, 'tiles')
    assert report(repo, capsys, out) == cells(chain='tiles', following='zone')


def test_c1_only_the_first_region_has_a_chain(repo, capsys, out):
    """C1: each row reads its own OUT/<id>; a table that shared state would show SECOND's chain as FIRST's."""
    build_chain(out, FIRST, 'select')
    assert region_readiness.main(['--root', str(repo), '--json', '--out', str(out)]) == 0
    rows = json.loads(capsys.readouterr().out)
    assert [(row['region'], row['chain'], row['next']) for row in rows] == [
        (FIRST, 'select', 'mosaic'), (SECOND, 'none', 'select')]


def test_c1_stale_zone(repo, capsys, out):
    """C1: a changed upstream generation makes the downstream stage `stale:<stage>` after the done prefix."""
    region = build_chain(out, FIRST, 'zone')
    run_stage(region, 'tiles', receipts.Ref('mosaic', 'public'), params={'revision': 2})
    assert report(repo, capsys, out) == cells(chain='tiles stale:zone', following='zone')


def test_c1_held_contours(repo, capsys, out):
    """C1: a held stage is reported as `held:<stage>` and is still the next stage, never skipped."""
    build_chain(out, FIRST, 'contours', hold='contours')
    assert report(repo, capsys, out) == cells(chain='inventory held:contours', following='contours')


def test_c1_tampered_output_is_unproved(repo, capsys, out):
    """C1: the receipts module's output re-hash decides; a chain that trusted receipt status alone says tiles is done."""
    region = build_chain(out, FIRST, 'tiles')
    (region.dir / 'tiles' / 'public' / 'tiles.txt').write_text('edited', encoding='utf-8')
    assert report(repo, capsys, out) == cells(chain='mosaic unproved:tiles', following='tiles')


@pytest.fixture
def refuse_sentinel_reads(monkeypatch):
    """Fail before a content open, even through an alias or an fd-relative walk."""
    def protect(sentinel):
        identity = sentinel.stat()

        def guard(open_file):
            def checked(path, *args, **kwargs):
                if not isinstance(path, int):
                    follow = not (open_file is native_open and args[0] & os.O_NOFOLLOW)
                    try:
                        info = os.stat(path, dir_fd=kwargs.get('dir_fd'), follow_symlinks=follow)
                    except OSError:
                        pass
                    else:
                        if os.path.samestat(info, identity):
                            pytest.fail('attempted to open the outside-OUT sentinel')
                return open_file(path, *args, **kwargs)
            return checked

        native_open = os.open
        monkeypatch.setattr(os, 'open', guard(native_open))
        monkeypatch.setattr(io, 'open', guard(io.open))
        monkeypatch.setattr(builtins, 'open', guard(builtins.open))
    return protect


@pytest.mark.parametrize('kind', ['absolute', 'absolute-parent', 'relative-parent', 'symlink', 'symlink-parent'])
def test_outside_stage_output_is_invalid(repo, capsys, out, refuse_sentinel_reads, kind):
    region = build_chain(out, FIRST, 'select')
    receipt = region.receipt_path('select')
    doc = json.loads(receipt.read_bytes())
    member = region.dir / 'select' / 'select.txt'
    # Use a sibling with the same prefix and the same size/hash as the original.
    outside = out.with_name(out.name + '-other')
    outside.mkdir()
    sentinel = outside / member.name
    sentinel.write_bytes(member.read_bytes())
    if kind == 'symlink':
        member.unlink()
        member.symlink_to(sentinel)
    elif kind == 'symlink-parent':
        member.unlink()
        member.parent.rmdir()
        member.parent.symlink_to(outside, target_is_directory=True)
    else:
        doc['outputs'][0]['path'] = {
            'absolute': str(sentinel),
            'absolute-parent': str(out / '..' / outside.name / sentinel.name),
            'relative-parent': f'../../{outside.name}/{sentinel.name}',
        }[kind]
        write_json(receipt, doc)
    refuse_sentinel_reads(sentinel)
    assert report(repo, capsys, out) == cells(chain='none invalid:select', following='invalid:select')


@pytest.mark.parametrize('location', ['census', 'stage', 'live-file', 'live-generation', 'live-root', 'region', 'stages'])
def test_outside_receipt_or_directory_is_invalid(repo, capsys, out, refuse_sentinel_reads, location):
    region = build_chain(out, FIRST, 'select')
    census = region.dir / 'census.json'
    census.write_bytes(b'{}')
    stage = region.receipt_path('select')
    write_live(out, FIRST, 'PASS', LIVE_DAY, generation='1' * 64)
    live = write_live(out, FIRST, 'FAIL', LATER_DAY)
    alias, leaf, cell = {
        'census': (census, census, 'census'), 'stage': (stage, stage, 'chain'),
        'live-file': (live, live, 'live'), 'live-generation': (live.parent, live, 'live'),
        'live-root': (live.parent.parent, live, 'live'), 'region': (region.dir, stage, 'chain'),
        'stages': (stage.parent, stage, 'chain'),
    }[location]
    outside = out.parent / 'outside'
    sentinel = outside / leaf.relative_to(alias)
    is_dir = alias.is_dir()
    alias.rename(outside)
    alias.symlink_to(outside, target_is_directory=is_dir)
    refuse_sentinel_reads(sentinel)
    assert 'invalid' in report(repo, capsys, out)[cell]


def test_absolute_output_inside_out_is_still_verified(repo, capsys, out):
    region = build_chain(out, FIRST, 'select')
    receipt = region.receipt_path('select')
    doc = json.loads(receipt.read_bytes())
    output = doc['outputs'][0]
    output['path'] = str(region.resolve(output['path']))
    write_json(receipt, doc)
    assert report(repo, capsys, out) == cells(chain='select', following='mosaic')


def test_out_file_replaced_by_symlink_after_stat(repo, capsys, out, monkeypatch, refuse_sentinel_reads):
    """A leaf switched after the metadata check must still not be opened for hashing."""
    region = build_chain(out, FIRST, 'select')
    member = region.dir / 'select' / 'select.txt'
    sentinel = out.parent / 'sentinel.txt'
    sentinel.write_bytes(member.read_bytes())
    original = region_readiness._OutRegion._info

    def swapped(directory, name):
        info = original(directory, name)
        if name == member.name:
            member.unlink()
            member.symlink_to(sentinel)
        return info

    monkeypatch.setattr(region_readiness._OutRegion, '_info', staticmethod(swapped))
    refuse_sentinel_reads(sentinel)
    assert report(repo, capsys, out)['chain'].startswith('invalid:')
    assert member.is_symlink()


def test_c1_only_the_release_scope_counts(repo, capsys, out):
    """C1: a mosaic receipt for another scope is not the public one; counting it would skip the public mosaic."""
    region = build_chain(out, FIRST, 'select')
    run_stage(region, 'mosaic', receipts.Ref('select'), scope='private')
    assert report(repo, capsys, out) == cells(chain='select', following='mosaic')


def test_c1_complete_chain_with_passing_live_check(repo, capsys, out):
    """C1/C2: the whole chain is done, the next step is the envelope review, and live shows PASS with its date."""
    build_chain(out, FIRST, 'envelope')
    (out / FIRST / 'census.json').write_bytes(b'{}')
    write_live(out, FIRST, 'PASS', LIVE_DAY)
    assert report(repo, capsys, out) == cells(census='ok 44136fa355b3', chain='envelope',
                                              live='PASS 2026-11-20', following=COMPLETE)


def test_c2_default_run_without_survey_stages_is_complete(repo, capsys, out):
    """C2: run_region's default `--survey none` chain skips the opt-in survey stages; counting them
    would leave every such region at `zone` with survey_detail next forever."""
    region = receipts.Region(out, FIRST)
    upstream = None
    for stage in run_region.chain_through(run_region.STAGES[-1], run_region.SURVEY_SKIPS['none']):
        upstream = run_stage(region, stage, upstream)
    assert report(repo, capsys, out) == cells(chain='envelope', following=COMPLETE)


def test_c1_changed_survey_stage_makes_inventory_stale(repo, capsys, out):
    """C1: a survey stage has no place of its own, but inventory takes it upstream, so a newer held
    survey_detail is still seen through the receipts done rule."""
    region = build_chain(out, FIRST, 'digests')
    survey = run_stage(region, 'survey_detail', receipts.Ref('zone', 'public'))
    run_stage(region, 'inventory', [receipts.Ref('digests'), survey])
    run_stage(region, 'survey_detail', receipts.Ref('zone', 'public'), hold=True, params={'revision': 2})
    assert report(repo, capsys, out) == cells(chain='digests stale:inventory', following='inventory')


def test_c1_live_uses_the_newest_receipt(repo, capsys, out):
    """C1: the latest live check wins; an old PASS must not hide a newer FAIL."""
    write_live(out, FIRST, 'PASS', LIVE_DAY, generation='1' * 64)
    write_live(out, FIRST, 'FAIL', LATER_DAY, generation='2' * 64)
    assert report(repo, capsys, out)['live'] == 'FAIL 2026-11-22'


@pytest.mark.parametrize('text,reason', [
    pytest.param('not json', 'invalid: Expecting value: line 1 column 1 (char 0)', id='C1: unparsable live.json'),
    pytest.param(json.dumps(dict(region=FIRST, verdict='MAYBE')),
                 'invalid: live receipt needs this region and a PASS or FAIL verdict', id='C1: unknown verdict'),
    pytest.param(json.dumps(dict(region=SECOND, verdict='PASS')),
                 'invalid: live receipt needs this region and a PASS or FAIL verdict', id='C1: another region PASS'),
    pytest.param('[]', 'invalid: live receipt needs this region and a PASS or FAIL verdict',
                 id='C1: not an object'),
])
def test_c1_invalid_live_receipt(repo, capsys, out, text, reason):
    # A bad newest receipt must not fall back to an older PASS or read as unchecked.
    path = out / FIRST / 'live' / GENERATION / 'live.json'
    path.parent.mkdir(parents=True)
    path.write_text(text, encoding='utf-8')
    assert report(repo, capsys, out)['live'] == reason


def test_c1_non_release_region_is_not_read_from_out(repo, capsys, out):
    """C1: an id outside the release index is refused, so OUT is never probed for it."""
    reason = 'invalid: not a release region'
    assert region_readiness.main(['--root', str(repo), '--json', '--out', str(out), 'other-test']) == 1
    [row] = json.loads(capsys.readouterr().out)
    assert {key: row[key] for key in region_readiness.OUT_COLUMNS} == dict.fromkeys(region_readiness.OUT_COLUMNS, reason)


def test_c1_out_must_be_a_directory(repo, capsys, out):
    """C1: a mistyped OUT is a usage error (exit 2), not a table of misleading `missing` cells."""
    with pytest.raises(SystemExit) as exc:
        region_readiness.main(['--root', str(repo), '--out', str(out / 'absent')])
    output = capsys.readouterr()
    assert (exc.value.code, output.out, output.err.splitlines()[-1].split(': error: ')[-1]) == (
        2, '', f'--out {out / "absent"}: not a directory')


def test_c2_ready_ignores_the_pipeline_output(repo, capsys, out):
    """C2: `ready` and the exit code stay config-only: a complete chain does not rescue a bad coast file,
    and an empty chain does not block a ready region."""
    build_chain(out, FIRST, 'envelope')
    coast = repo / 'regions' / FIRST / 'coast.json'
    write_json(coast, json.loads(coast.read_bytes()) | {'depth_target_ft': 299})
    assert region_readiness.main(['--root', str(repo), '--json', '--out', str(out)]) == 1
    rows = json.loads(capsys.readouterr().out)
    assert [(row['region'], row['ready'], row['next']) for row in rows] == [
        (FIRST, 'no', COMPLETE), (SECOND, 'yes', 'select')]


@pytest.mark.parametrize('payload', [pytest.param(b'{not json', id='json'),
                                      pytest.param(b'\xff', id='utf8')])
def test_c2_invalid_receipt(repo, capsys, out, payload):
    """C2: a bad receipt stops at its stage, even if decoding fails before JSON parsing."""
    region = build_chain(out, FIRST, 'select')
    region.receipt_path('mosaic', 'public').write_bytes(payload)
    before = snapshot(out)
    assert report(repo, capsys, out) == cells(chain='select invalid:mosaic', following='invalid:mosaic')
    assert snapshot(out) == before


def test_c2_unreadable_chain_is_invalid_not_a_crash(repo, capsys, out, monkeypatch):
    """C2: an OS error while reading receipts is reported in chain and next, not raised."""
    def unreadable(region):
        raise PermissionError('receipt unreadable')
    monkeypatch.setattr(receipts, 'chain', unreadable)
    assert report(repo, capsys, out) == cells(chain='invalid: receipt unreadable',
                                              following='invalid: receipt unreadable')


def test_c3_reading_writes_nothing(repo, capsys, out):
    """C3: a complete OUT is byte- and mtime-identical after the report; a read that repaired or stamped files fails."""
    build_chain(out, FIRST, 'envelope')
    (out / FIRST / 'census.json').write_bytes(b'{}')
    write_live(out, FIRST, 'PASS', LIVE_DAY)
    before = snapshot(out)
    assert report(repo, capsys, out)['chain'] == 'envelope'
    assert snapshot(out) == before


def test_c3_no_lock_is_taken(repo, capsys, out, monkeypatch):
    """C3: receipts.check would flock the stage lock of an interrupted attempt; --out must not take it."""
    region = build_chain(out, FIRST, 'select')
    run_stage(region, 'mosaic', receipts.Ref('select'))
    path = region.receipt_path('mosaic', 'public')
    doc = json.loads(path.read_text(encoding='utf-8'))
    write_json(path, doc | {'status': 'failed', 'error': receipts.INTERRUPTED})
    region.lock_path('mosaic', 'public').write_text('', encoding='utf-8')

    def taken(*args):
        raise AssertionError('a stage lock was taken')
    monkeypatch.setattr(receipts, '_flock', taken)
    before = snapshot(out)
    assert report(repo, capsys, out) == cells(chain='select failed:mosaic', following='mosaic')
    assert snapshot(out) == before
