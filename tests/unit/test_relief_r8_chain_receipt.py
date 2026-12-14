"""R8 chain receipt: every pin is re-derived read-only and a changed byte anywhere is a FAIL line."""
import hashlib
import json
from types import SimpleNamespace

import pytest

from scripts.relief import r8_chain_receipt as receipt
from scripts.relief import release_region as op
from skippercast.relief import package
from tests.unit.test_relief_stage_transport import assembly, reviewed  # noqa: F401


@pytest.fixture
def chain(reviewed, monkeypatch):
    pointer_raw = json.dumps(reviewed.pointer).encode()
    region = reviewed.pointer['region']
    files = {f'catalog/relief/{region}.json': pointer_raw,
             f'dist/regions/{region}/region.json': json.dumps({'id': region}).encode()}
    assets = [{'name': hashlib.sha256(payload).hexdigest() + '.' + key.split('.')[-1], 'size': len(payload),
               'digest': 'sha256:' + hashlib.sha256(payload).hexdigest(), 'state': 'uploaded'}
              for key, payload in reviewed.objects.items()]
    draft = {'isDraft': True, 'assets': assets}
    monkeypatch.setattr(op, 'command', lambda *_: pytest.fail('receipt reached a subprocess'))
    monkeypatch.setattr(op, 'blob', lambda head, path: files[path])
    monkeypatch.setattr(op, 'release_view', lambda tag: draft and dict(draft, tagName=tag))
    argv = ['--region', region, '--head', 'a' * 40, '--out', str(reviewed.release.parents[3])]
    return argv, draft, reviewed


def lines(capsys):
    return capsys.readouterr().out.splitlines()


def test_receipt_passes_and_is_reproducible(chain, capsys):
    argv, _, reviewed = chain
    assert receipt.main(argv) == 0
    first = lines(capsys)
    assert receipt.main(argv) == 0 and lines(capsys) == first
    body, last = first[:-1], first[-1]
    assert all(line.startswith('OK   ') for line in body)
    digest = hashlib.sha256(('\n'.join(body) + '\n').encode()).hexdigest()
    assert last == f'CHAIN PASS {len(body)}/{len(body)} checks; receipt SHA-256 {digest}'
    names = [line.split(':')[0][5:] for line in body]
    layers = json.loads((reviewed.review).read_bytes())['layers']
    assert names.count('layer') == len(layers) and names.count('staged object') == len(reviewed.objects)
    for name in ('pointer', 'envelope', 'release.json', 'qa.json', 'qa verdict', 'pointer archive',
                 'pointer digest root', 'library verify_artifacts', 'draft release', 'inventory digest'):
        assert name in names


def test_inventory_digest_uses_the_r8_form():
    rows = {('b.json', 2, 'sha256:' + 'b' * 64), ('a.pmtiles', 10, 'sha256:' + 'a' * 64)}
    text = f'a.pmtiles\t10\tsha256:{"a" * 64}\nb.json\t2\tsha256:{"b" * 64}'
    assert receipt.inventory_digest(rows) == hashlib.sha256(text.encode()).hexdigest()


@pytest.mark.parametrize('change', ['layer byte', 'envelope byte', 'asset size', 'extra asset', 'no draft',
                                    'published', 'pending upload'])
def test_any_changed_pin_is_a_fail_line(chain, capsys, change):
    argv, draft, reviewed = chain
    region_dir = reviewed.release.parents[2]
    if change == 'layer byte':
        archive = package.artifact_path(region_dir, package.ARCHIVE)
        archive.write_bytes(archive.read_bytes() + b'\0')
        failing = {'layer', 'library verify_artifacts', 'local chain'}
    elif change == 'envelope byte':
        reviewed.review.write_bytes(reviewed.review.read_bytes() + b'\n')
        failing = {'envelope', 'library verify_artifacts', 'local chain'}
    elif change == 'asset size':
        draft['assets'][0]['size'] += 1
        failing = {'staged object', 'inventory digest'}
    elif change == 'extra asset':
        draft['assets'].append(dict(draft['assets'][0], name='0' * 64 + '.json'))
        failing = {'draft has nothing else', 'inventory digest'}
    elif change == 'no draft':
        draft.clear()
        failing = {'draft release'}
    elif change == 'published':
        draft['isDraft'] = False
        failing = {'draft release'}
    else:
        draft['assets'][0]['state'] = 'starter'
        failing = {'staged object'}
    assert receipt.main(argv) == 1
    out = lines(capsys)
    failed = {line.split(':')[0][5:] for line in out[:-1] if line.startswith('FAIL')}
    assert failed and failed <= failing
    assert out[-1].startswith(f'CHAIN FAIL {sum(line.startswith("FAIL") for line in out)}/{len(out) - 1} checks failed')


def test_unreadable_pointer_fails_closed(chain, capsys, monkeypatch):
    argv, _, _ = chain
    monkeypatch.setattr(op, 'blob', lambda *_: (_ for _ in ()).throw(op.Refusal('git show failed')))
    assert receipt.main(argv) == 1
    line = 'FAIL pointer: Refusal: git show failed'
    digest = hashlib.sha256((line + '\n').encode()).hexdigest()
    assert lines(capsys) == [line, f'CHAIN FAIL 1/1 checks failed; receipt SHA-256 {digest}']


SOURCE = {'source_id': 'noaa-h1', 'attribution': 'NOAA & NCEI', 'url': 'https://example.gov/h1?a=1&b=2'}


def chart_file(unit, depth, value, sources=(SOURCE,)):
    return json.dumps({'type': 'FeatureCollection', 'provenance': {'units': unit, 'set': unit + '-v', 'features': 1,
                                                                    'sources': list(sources)},
                       'features': [{'properties': {'source_id': 'noaa-h1', depth: value}}]}).encode()


@pytest.mark.parametrize('change', [None, 'metre pin', 'units', 'prior chart', 'unlisted source', 'credit',
                                    'metre content'])
def test_shipped_charts_bind_pins_units_prior_and_credits(monkeypatch, change):
    region = 'test-region'
    files = {name: chart_file(unit, depth, 10) for name, _, unit, depth in receipt.CHARTS}
    if change == 'units':
        files['depth-contours.geojson'] = chart_file('ft', 'depth_m', 10)
    if change == 'unlisted source':
        files['depth-reference.geojson'] = chart_file('ft', 'depth_ft', 10, sources=())
    pins = {key: hashlib.sha256(files[name]).hexdigest() for name, key, *_ in receipt.CHARTS}
    if change == 'metre pin':
        pins['metre'] = '0' * 64
    main = {f'dist/regions/{region}/{receipt.PRIOR[name]}': files[name] for name in receipt.PRIOR}
    if change == 'prior chart':
        main[f'dist/regions/{region}/depth-contours.geojson'] = b'{}'
    page = ('<li>Credit: NOAA &amp; NCEI · <a href="https://example.gov/h1?a=1&amp;b=2">Source page</a></li>'
            if change != 'credit' else '<li>Credit: NOAA · <a href="https://example.gov/h1">Source page</a></li>')
    head = {f'dist/regions/{region}/{name}': raw for name, raw in files.items()} | {
        f'dist/regions/{region}/region.json': json.dumps({'contour_reference': pins}).encode(),
        'dist/sources.html': page.encode()}
    monkeypatch.setattr(op, 'command', lambda *_: pytest.fail('receipt reached a subprocess'))
    monkeypatch.setattr(op, 'main_commit', lambda: 'b' * 40)
    monkeypatch.setattr(op, 'blob', lambda commit, path: (main if commit == 'b' * 40 else head)[path])

    def metre(args, pointer):
        if change == 'metre content':
            raise op.Refusal('staged depth-contours.geojson differs from local layers/contours/contours.geojson')
        return 'Contours (release_region.py checked; compare by content, not bytes): same\n'

    monkeypatch.setattr(op, 'contour_lines', metre)
    args = SimpleNamespace(region=region, head='a' * 40)
    out = receipt.Receipt()
    receipt.credits(out, args, receipt.charts(out, args, {'style': {'contours': 'c' * 64}}))
    failed = [line for line in out.lines if line.startswith('FAIL')]
    expected = {None: [], 'metre pin': ['chart depth-contours.geojson'], 'units': ['chart depth-contours.geojson'],
                'prior chart': ['reference depth-reference.geojson'],
                'unlisted source': ['chart depth-reference.geojson'], 'credit': ['credit'],
                'metre content': ['metre pair']}[change]
    assert [line.split(':')[0][5:] for line in failed] == expected
    assert len(out.lines) == 4 + 2 + 1 + 1


def test_receipt_is_stable_across_main_merges_that_leave_the_reference_pair_alone(monkeypatch):
    # Terra RETURN on b5c738c9: the reference lines named the hosted main commit, so an unrelated main merge
    # changed the receipt. Two mains with the same served pair must give identical lines; a changed pair fails.
    region = 'test-region'
    files = {name: chart_file(unit, depth, 10) for name, _, unit, depth in receipt.CHARTS}
    pins = {key: hashlib.sha256(files[name]).hexdigest() for name, key, *_ in receipt.CHARTS}
    head = {f'dist/regions/{region}/{name}': raw for name, raw in files.items()} | {
        f'dist/regions/{region}/region.json': json.dumps({'contour_reference': pins}).encode()}
    served = {f'dist/regions/{region}/{receipt.PRIOR[name]}': files[name] for name in receipt.PRIOR}
    mains = {'b' * 40: served, 'c' * 40: dict(served),
             'd' * 40: served | {f'dist/regions/{region}/depth-contours-overview.geojson': b'{"changed":1}'}}
    monkeypatch.setattr(op, 'command', lambda *_: pytest.fail('receipt reached a subprocess'))
    monkeypatch.setattr(op, 'blob', lambda commit, path: mains[commit][path] if commit in mains else head[path])
    monkeypatch.setattr(op, 'contour_lines', lambda *_: 'Contours: unchanged\n')
    args = SimpleNamespace(region=region, head='a' * 40)

    def run(main):
        monkeypatch.setattr(op, 'main_commit', lambda: main)
        out = receipt.Receipt()
        receipt.charts(out, args, {'style': {'contours': 'c' * 64}})
        return out

    first, second, changed = run('b' * 40), run('c' * 40), run('d' * 40)
    assert first.lines == second.lines and first.finish() == second.finish() and not first.failed
    assert not any('b' * 40 in line or 'c' * 40 in line for line in first.lines)
    assert [line.split(':')[0] for line in changed.lines if line.startswith('FAIL')] == [
        'FAIL reference depth-reference-overview.geojson']


def test_bad_arguments_exit_2(chain):
    argv, _, _ = chain
    with pytest.raises(SystemExit) as stop:
        receipt.main([*argv[:2], '--head', 'HEAD', *argv[4:]])
    assert stop.value.code == 2
