"""Operator contract: prepare only reviewed public bytes; refuse changed authority before writes."""
from email.message import Message
import fcntl
import hashlib
from io import BytesIO
import json
from pathlib import Path
import re
from types import SimpleNamespace
from urllib.error import HTTPError

import pytest

from scripts.relief import r8_chain_receipt as receipt
from scripts.relief import release_region as op
from tests.unit.test_relief_r8_chain_receipt import chain  # noqa: F401
from tests.unit.test_relief_stage_transport import assembly, reviewed  # noqa: F401


@pytest.mark.parametrize('raw', [None, b'', b'one-region\n', b' ALL\n', b'ALL\n\n', b'ALL\n(note)\n'])
def test_scope_refuses_before_any_external_action(tmp_path, monkeypatch, raw):
    marker = tmp_path / 'RELIEF-PUBLISH-SCOPE'
    if raw is not None:
        marker.write_bytes(raw)
    monkeypatch.setattr(op, 'SCOPE', marker)
    monkeypatch.setattr(op, 'command', lambda *_: pytest.fail('scope refusal reached a subprocess'))
    with pytest.raises(op.Refusal, match='exactly ALL'):
        op.run(SimpleNamespace(apply=True))


@pytest.mark.parametrize('failure', ['operator comment', 'old run', 'wrong reviewer', 'wrong body', 'RETURN'])
def test_only_current_native_r8_run_can_approve(failure):
    verdict = 'APPROVED release test-region envelope=' + 'a' * 64
    valid = {'id': 3, 'profile': op.REVIEWER, 'status': 'done', 'outcome': 'completed', 'summary': verdict}
    task = {'id': 't_f00d', 'title': 'pinned title', 'body': 'pinned body', 'assignee': op.REVIEWER, 'status': 'done'}
    doc = {'task': task, 'runs': [dict(valid)], 'comments': [{'body': verdict}]}
    assert op.authenticate(doc, 'pinned title', 'pinned body', verdict) == 3
    if failure == 'operator comment':
        doc['runs'][0]['summary'] = ''
    elif failure == 'old run':
        doc['runs'].append(dict(valid, id=4, status='failed'))
    elif failure == 'wrong reviewer':
        doc['runs'][0]['profile'] = 'lead'
    elif failure == 'wrong body':
        task['body'] = 'other run'
    else:
        doc['runs'][0]['summary'] += '\nRETURN 1. Wrong candidate.'
    with pytest.raises(op.Refusal):
        op.authenticate(doc, 'pinned title', 'pinned body', verdict)


@pytest.mark.parametrize('status', ['blocked', 'triage', 'archived'])
def test_unfinished_r8_names_its_status(status):
    # AGE-729: three lane runs read "not complete" as pending while t_7f070d03 sat blocked, then in triage.
    task = {'id': 't_f00d', 'title': 't', 'body': 'b', 'assignee': op.REVIEWER, 'status': status}
    with pytest.raises(op.Refusal, match=f'R8 t_f00d is {status}, not done; read its block reason'):
        op.authenticate({'task': task, 'runs': []}, 't', 'b', 'APPROVED')


def test_r8_body_tells_the_reviewer_to_foreground_the_tab():
    # AGE-729 R8 t_7f070d03 blocked twice on a gray chart: the headless tab was hidden (0 animation frames).
    args = SimpleNamespace(pr=42, head='a' * 40, region='test-region', preview_run=321, out='fixture')
    pointer = {'envelope_sha256': 'e' * 64, 'generation': 'f' * 64}
    body = op.review_request(args, b'{}', pointer, 'https://stage.fixture')[1]
    hint = body[body.index('Chart browser:'):body.index('Confirm the live preview')]
    for part in ('Page.bringToFront', 'document.visibilityState', 'Loading the map', 'zoom out'):
        assert part in hint


APPLY = ['--pr', '42', '--head', 'a' * 40, '--region', 'test-region', '--preview-run', '321',
         '--out', '.', '--apply']


@pytest.mark.parametrize('change', [None, 'stamp only', 'feature', 'other provenance', 'local stamped', 'missing local'])
def test_r8_body_states_the_checked_contour_stamp(tmp_path, monkeypatch, change):
    # A first Central preview stamps review_expires/review_days into the staged pair (AGE-1668 R8 RETURN).
    args = SimpleNamespace(pr=42, head='a' * 40, region='test-region', preview_run=321, out=tmp_path)
    local = {'type': 'FeatureCollection', 'provenance': {'region_id': 'test-region'},
             'features': [{'id': 'f1', 'properties': {'depth_ft': 60}}]}
    staged = json.loads(json.dumps(local))
    if change != 'stamp only':
        staged['provenance'].update(review_expires='2027-03-09', review_days=90)
    if change == 'feature':
        staged['features'][0]['properties']['depth_ft'] = 61
    elif change == 'other provenance':
        staged['provenance']['region_id'] = 'elsewhere'
    elif change == 'local stamped':
        local['provenance']['review_days'] = 90
    folder = tmp_path / 'test-region' / 'layers' / 'contours'
    folder.mkdir(parents=True)
    names = ('contours.geojson', 'contours-overview.geojson')
    for name in names[:1 if change == 'missing local' else 2]:
        (folder / name).write_text(json.dumps(local))
    staged_raw = json.dumps(staged, sort_keys=True).encode()
    monkeypatch.setattr(op, 'main_commit', lambda: 'b' * 40)
    monkeypatch.setattr(op, 'blob', lambda commit, path: staged_raw if commit == args.head else b'{"main": 1}')
    pointer = {'style': {'contours': 'c' * 64}, 'envelope_sha256': 'e' * 64, 'generation': 'f' * 64}
    assert op.contour_lines(args, {'style': {'contours': None}}) == op.contour_lines(args, {}) == ''
    if change in (None, 'stamp only'):
        note = op.contour_lines(args, pointer)
        body = op.review_request(args, b'{}', pointer, 'https://stage.fixture', note)[1]
        assert note in body and body.index(note) < body.index('Verify the chain')
        stamp = ' plus only provenance.review_expires="2027-03-09" and provenance.review_days=90'
        assert note.count(stamp) == (2 if change is None else 0)
        assert note.count(hashlib.sha256(staged_raw).hexdigest()) == 2 and 'compare by content' in note
    else:
        with pytest.raises(op.Refusal, match='missing' if change == 'missing local' else 'beyond the expiry stamp'):
            op.contour_lines(args, pointer)


@pytest.mark.parametrize('case', ['unchanged', 'overview changed', 'main lacks pair'])
def test_contour_pair_unchanged_from_main_needs_no_local_match(tmp_path, monkeypatch, case):
    # AGE-2225 run 106: a shore-only pointer PR keeps main's served pair while its build's
    # layers/contours came from newer contour code; only a byte-identical pair skips the local match.
    args = SimpleNamespace(pr=42, head='a' * 40, region='test-region', preview_run=321, out=tmp_path)
    main = 'b' * 40
    served = {name: json.dumps({'name': name, 'provenance': {'review_days': 90}}).encode()
              for name, _ in op.CONTOUR_FILES}

    def blob(commit, path):
        name = path.rsplit('/', 1)[1]
        if commit == main and case == 'main lacks pair':
            raise op.Refusal('git show failed')
        if commit == args.head and case == 'overview changed' and 'overview' in name:
            return b'{"changed": true}'
        return served[name]

    monkeypatch.setattr(op, 'main_commit', lambda: main)
    monkeypatch.setattr(op, 'blob', blob)
    pointer = {'style': {'contours': 'c' * 64}, 'envelope_sha256': 'e' * 64, 'generation': 'f' * 64}
    if case == 'unchanged':
        note = op.contour_lines(args, pointer)
        assert note.startswith('Contours (release_region.py checked against hosted main when filed and again '
                               'before publication): unchanged from main: ')
        assert main not in note  # a main move that keeps the pair keeps the same R8 body
        for name, raw in served.items():
            assert f'regions/test-region/{name} (SHA-256 {hashlib.sha256(raw).hexdigest()})' in note
        assert 'local layers/contours is QA evidence, not shipped' in note
        body = op.review_request(args, b'{}', pointer, 'https://stage.fixture', note)[1]
        assert note in body and body.index(note) < body.index('Verify the chain')
    else:
        # Anything but a byte-identical pair keeps the local layers/contours check (none here).
        with pytest.raises(op.Refusal, match='local layers/contours/contours.geojson is missing'):
            op.contour_lines(args, pointer)


@pytest.mark.parametrize('case', ['fetched', 'not fetched', 'unavailable', 'not a commit'])
def test_main_for_the_contour_exception_is_hosted_main_and_fails_closed(monkeypatch, case):
    # #4272 RETURN 1: never trust the local origin/main tracking ref; resolve GitHub's main and
    # require that exact commit locally (a stale clone refuses instead of comparing an old pair).
    hosted = 'd' * 40
    seen = []

    def gh(*argv):
        assert argv == ('api', f'{op.API}/git/ref/heads/main')
        if case == 'unavailable':
            raise op.Refusal('gh api failed (exit 1); reconcile before retry')
        return {'object': {'type': 'commit', 'sha': 'main' if case == 'not a commit' else hosted}}

    def command(*argv):
        seen.append(argv)
        if case == 'not fetched':
            raise op.Refusal('git cat-file failed (exit 128); reconcile before retry')
        return b''

    monkeypatch.setattr(op, 'gh', gh)
    monkeypatch.setattr(op, 'command', command)
    if case == 'fetched':
        assert op.main_commit() == hosted
        assert seen == [('git', 'cat-file', '-e', f'{hosted}^{{commit}}')]
        return
    match = {'not fetched': f'hosted main {hosted} is not in this clone; git fetch origin',
             'unavailable': 'gh api failed', 'not a commit': 'hosted main does not resolve'}[case]
    with pytest.raises(op.Refusal, match=match):
        op.main_commit()
    args = SimpleNamespace(head='a' * 40, region='test-region', out='unused')
    with pytest.raises(op.Refusal, match=match):  # no silent fallback past an unverifiable main
        op.contour_lines(args, {'style': {'contours': 'c' * 64}})
    assert not any('origin/main' in part for argv in seen for part in argv)


@pytest.mark.parametrize('local', ['missing', 'matches candidate'])
def test_advancing_main_never_bypasses_the_local_contour_match(tmp_path, monkeypatch, local):
    # #4272 RETURN 1: the pair matched main M1 when R8 was filed; hosted main then advanced to M2
    # with a new pair. The candidate's old pair must go back through the local-match check.
    args = SimpleNamespace(pr=42, head='a' * 40, region='test-region', preview_run=321, out=tmp_path)
    old = {name: json.dumps({'name': name, 'provenance': {}}).encode() for name, _ in op.CONTOUR_FILES}
    new = dict(old, **{'depth-contours.geojson': json.dumps({'name': 'newer', 'provenance': {}}).encode()})
    hosted = ['1' * 40]
    pairs = {args.head: old, '1' * 40: old, '2' * 40: new}
    monkeypatch.setattr(op, 'gh', lambda *_: {'object': {'sha': hosted[0]}})
    monkeypatch.setattr(op, 'command', lambda *_: b'')
    monkeypatch.setattr(op, 'blob', lambda commit, path: pairs[commit][path.rsplit('/', 1)[1]])
    pointer = {'style': {'contours': 'c' * 64}}
    filed = op.contour_lines(args, pointer)
    assert 'unchanged from main' in filed
    hosted[0] = '2' * 40
    if local == 'missing':
        with pytest.raises(op.Refusal, match='local layers/contours/contours.geojson is missing'):
            op.contour_lines(args, pointer)
        return
    folder = tmp_path / 'test-region' / 'layers' / 'contours'
    folder.mkdir(parents=True)
    for staged_name, local_name in op.CONTOUR_FILES:
        (folder / local_name).write_bytes(old[staged_name])
    later = op.contour_lines(args, pointer)
    assert 'unchanged from main' not in later and '= layers/contours/contours.geojson' in later
    assert later != filed  # run()'s pre-publication recheck refuses on this difference


@pytest.mark.parametrize('legacy', [False, True])
@pytest.mark.parametrize('replacement', ['trinidad-klamath', 'morro-bay'])
def test_two_preview_runs_read_their_own_pointer_without_using_production(monkeypatch, legacy, replacement):
    fixtures = [SimpleNamespace(region=region, head=digit * 40, preview_run=i, pr=i, out='fixture')
                for i, (region, digit) in enumerate([('crescent-city', 'a'), (replacement, 'b')], 1)]
    run = dict(event='workflow_dispatch', path='.github/workflows/central-stage-preview.yml',
               head_branch='main', conclusion='success')
    runs, pages, blobs = {}, {}, {}
    expected = []
    pointer = {'style': {'contours': '1' * 64}, 'envelope_sha256': 'e' * 64, 'generation': 'f' * 64,
               'previous': {'generation': 'd' * 64}}
    for args in fixtures:
        old_slot = legacy and args.preview_run == 1
        origin = op.LEGACY_STAGE if old_slot else f'https://skippercast-central-{args.region}-stage.{op.STAGE_DOMAIN}'
        name = 'central-stage-preview' if old_slot else 'central-region-preview'
        key = f'{op.API}/actions/runs/{args.preview_run}'
        runs[key] = dict(run)
        name = f'{name}-{args.region}-{args.head}'
        if args.region == 'morro-bay':
            runs[key]['path'] = '.github/workflows/stage-preview.yml'
            name = f'morro-stage-preview-{args.head}'
            origin = f'https://skippercast-morro-stage.{op.STAGE_DOMAIN}'
        runs[key + '/artifacts'] = {'artifacts': [{'name': name, 'expired': False}]}
        path = f'catalog/relief/{args.region}.json'
        data = json.dumps(dict(pointer, region=args.region)).encode()
        pages[f'{origin}/{path}'] = data
        pages[f'{origin}/deploy.json'] = json.dumps({'commit': args.head}).encode()
        files = ['depth-contours.geojson', 'depth-contours-overview.geojson']
        pins = dict(generation=pointer['generation'], previous_generation=pointer['previous']['generation'])
        paired = args.preview_run == 2
        if paired:
            files.extend(['depth-reference.geojson', 'depth-reference-overview.geojson'])
        for file, pin in zip(files, ('metre', 'metre_overview', 'feet', 'feet_overview')):
            rel = f'regions/{args.region}/{file}'
            key, levels = ('depth_m', (1, 2, 10, 15)) if pin.startswith('metre') else ('depth_ft', (10, 20, 30))
            raw = json.dumps({'source': f'{args.head}:dist/{rel}',
                              'features': [{'properties': {key: level}} for level in levels]}).encode()
            pages[f'{origin}/{rel}'] = blobs[args.head, 'dist/' + rel] = raw
            pins[pin] = hashlib.sha256(raw).hexdigest()
        doc = dict(id=args.region, chart_files=sorted(files))
        if paired:
            doc.update(contour_reference=pins)
        rel = f'regions/{args.region}/region.json'
        pages[f'{origin}/{rel}'] = blobs[args.head, 'dist/' + rel] = json.dumps(doc).encode()
        expected.append((args, data, origin))

    class Response(BytesIO):
        url: str

    def read(request, timeout):
        assert request.get_header('User-agent').startswith('SkipperCast-Release/1.0 Python-urllib/')
        response = Response(pages[request.full_url])
        response.url = request.full_url
        return response

    monkeypatch.setattr(op, 'urlopen', read)
    monkeypatch.setattr(op, 'gh', lambda _, path: runs[path])
    monkeypatch.setattr(op, 'blob', lambda head, path: blobs[head, path])
    assert expected[0][2] != expected[1][2]
    for args, data, origin in expected:
        assert op.preview(args, data, pointer) == origin
        title, body, verdict = op.review_request(args, data, pointer, origin)
        assert f'Stage: {origin}/map?region={args.region}&layers=seafloor' in body
        command = (f'node scripts/relief/review-chart.mjs {args.region} {origin} {args.head} '
                   f'{hashlib.sha256(data).hexdigest()}')
        if args.preview_run == 2:  # the paired replacement
            assert command in body and 'inspect' in body and 'offline' in body
            assert 'Wait for START' not in body
            args.apply = True
            with pytest.raises(op.Refusal, match='--chart-views DIRECTORY') as missing:
                op.review_request(args, data, pointer, origin)
            assert command in str(missing.value)
            for path in ('/tmp/review-chart-short', '/tmp/review-chart-123456/..', '/otherwise', 'x\nother'):
                args.chart_views = path
                with pytest.raises(op.Refusal, match='private review-chart directory'):
                    op.review_request(args, data, pointer, origin)
            args.chart_views = '/tmp/review-chart-Ab3x90'
            digest = '9' * 64
            ready = Path('/srv/ready-checkout')
            monkeypatch.setattr(op, 'ready_checkout', lambda path: ready)

            def checked(*argv):
                # --verify runs the ready checkout's verifier, never whichever copy the caller's cwd holds.
                assert argv == ('node', str(ready / op.COLLECTOR), '--verify', args.chart_views,
                                args.region, origin, args.head, hashlib.sha256(data).hexdigest())
                return (digest + '\n').encode()

            monkeypatch.setattr(op, 'command', checked)
            monkeypatch.setattr(op, 'layers_bands', lambda folder, sha: f'Layers band: {folder} {sha}.\n')
            monkeypatch.setattr(op, 'same_reader', lambda folder, sha: None)
            monkeypatch.setattr(op, 'geometry_sheets', lambda folder, sha: f'Sheets: {folder} {sha}.\n')
            title, body, verdict = op.review_request(args, data, pointer, origin)
            assert command not in body and 'START' not in body and 'Chart browser:' not in body
            assert f'{args.chart_views}/views.json (SHA-256 {digest})' in body
            assert f'Layers band: {args.chart_views} {digest}.' in body
            assert body.index(f'Layers band: {args.chart_views}') < body.index(f'Sheets: {args.chart_views} {digest}.')
            assert 'inspect all 26' in body and 'offline' in body and 'independent' in body.lower()
            assert 'compare staged public objects to the draft' in body
            # Morro R8 t_eedfccf2 RETURNed the wider 5 m metre step as lost lines: name the shipped levels.
            assert 'metre chart 1, 2, 10, 15 m; retained feet chart 10, 20, 30 ft' in body
            assert 'not a loss' in body and body.index('Line levels') < body.index('Verify the chain')
            # #4506 RETURN: a partially drawn view (3 shipped metre lines in view, 1 drawn) must stay a loss.
            levels = body[body.index('Line levels'):body.index('Verify the chain')]
            assert ('any metre line the shipped data has in view, in its zoom range, that the preview image does '
                    'not draw') in levels
            assert 'partial loss (for example three shipped lines in view and one drawn)' in levels
            assert 'draws none' not in levels
            # Captain ruling (a) AGE-3459 4724472b: metre lines are unlabelled by design (#4238), so a missing label
            # is no loss; a shipped line outside its zoom range (visibleAt at floor(zoom)) is not drawn, no loss
            # (AGE-3463 f6a53d8e: Trinidad/SPOC/PRP R8 cameras hold minzoom-above-camera metre lines).
            assert op.METRE_DRAWN in levels
            assert ('Metre lines are thinner, lighter and unlabelled by design (#4238). A missing label is not a loss'
                    in op.METRE_DRAWN)
            assert 'properties.minzoom <= floor(camera zoom)' in op.METRE_DRAWN and 'visibleAt' in op.METRE_DRAWN
            # #4546 RETURN: a blank view is a metre loss only where a shipped metre line is in view and in its zoom
            # range; with every one out of range the reader's metre miss draws the retained feet chart instead.
            assert 'inked live and blank in the preview' not in levels
            assert ('or a blank preview where the shipped data has a metre line in view and in its zoom range.'
                    in levels)
            assert op.BLANK_VIEW in levels and levels.index(op.BLANK_VIEW) < levels.index(op.FEET_FALLBACK)
            assert 'outside its zoom range, a blank metre chart is by design, not a metre loss' in op.BLANK_VIEW
            assert ('a preview left blank there while live draws feet lines is a loss of those feet lines'
                    in op.BLANK_VIEW)
            # AGE-3460 641ff488: the installed reader (#4488) can draw the retained feet chart on phones; an image
            # with ft labels is judged against the live feet chart, not the metre data.
            assert op.FEET_FALLBACK in levels and 'carry ft labels' in op.FEET_FALLBACK
            # R8 t_a8784534 (Morro first-390 z18): the reader swapped a short 45 m line for unlabelled feet lines;
            # with no ft label in view, continuous feet ink and no metre ink in the depth hits show the feet chart.
            assert ('Where no ft label is in view, the depth sheet decides: the reader draws one chart at a time'
                    in op.FEET_FALLBACK)
            assert ('so an image the depth-hits feet list names (continuous ink along the feet lines, none along any '
                    'metre line) drew the retained feet chart too. Scattered feet hits do not show which chart was '
                    'drawn.') in op.FEET_FALLBACK
            previous = body.replace(digest, '7' * 64)
            stale = dict(id='t_f00d', assignee=op.REVIEWER, title=title, body=previous, status='running')
            with pytest.raises(op.Refusal, match='does not bind'):
                op.authenticate(dict(task=stale, runs=[]), title, body, verdict)
            monkeypatch.setattr(op, 'command', lambda *_: b'')
            with pytest.raises(op.Refusal, match='manifest digest'):
                op.review_request(args, data, pointer, origin)
        else:
            assert 'review-chart.mjs' not in body and 'Line levels' not in body

    args, data, origin = expected[1]
    site = 'Morro' if replacement == 'morro-bay' else 'Central'
    assert f'{site} preview run `2`' in op.receipt(args, 'tag', 't_abc', 1, 10)
    if replacement == 'morro-bay':
        # Neither form of Central receipt is authority over the dedicated Morro stage.
        key = f'{op.API}/actions/runs/{args.preview_run}'
        runs[key]['path'] = run['path']
        with pytest.raises(op.Refusal, match='Morro preview'):
            op.preview(args, data, pointer)
        runs[key]['path'] = '.github/workflows/stage-preview.yml'
        item, = runs[key + '/artifacts']['artifacts']
        good = dict(item)
        for bad in (dict(good, expired=True), dict(good, expired=None),
                    dict(good, name='morro-stage-preview-' + 'a' * 40),
                    dict(good, name=f'central-region-preview-morro-bay-{args.head}'),
                    dict(good, name=f'central-stage-preview-morro-bay-{args.head}')):
            item.update(bad)
            with pytest.raises(op.Refusal, match='preview receipt'):
                op.preview(args, data, pointer)
        item.update(good)
        index = f'regions/{args.region}/region.json'
        raw = pages[f'{origin}/{index}']
        unpaired = dict(id=args.region, chart_files=['depth-contours.geojson', 'depth-contours-overview.geojson'])
        pages[f'{origin}/{index}'] = blobs[args.head, 'dist/' + index] = json.dumps(unpaired).encode()
        with pytest.raises(op.Refusal, match='Morro.*previous chart'):
            op.preview(args, data, pointer)
        pages[f'{origin}/{index}'] = blobs[args.head, 'dist/' + index] = raw
        # The preview must still be serving this head after the last chart read.
        def change_after_read(request, timeout):
            response = read(request, timeout)
            if request.full_url.endswith('depth-reference-overview.geojson'):
                pages[f'{origin}/deploy.json'] = json.dumps({'commit': 'c' * 40}).encode()
            return response

        with monkeypatch.context() as m:
            m.setattr(op, 'urlopen', change_after_read)
            with pytest.raises(op.Refusal, match='Morro changed during preview'):
                op.preview(args, data, pointer)
        pages[f'{origin}/deploy.json'] = json.dumps({'commit': args.head}).encode()
    for name in ('depth-reference.geojson', 'depth-reference-overview.geojson'):
        key = f'{origin}/regions/{args.region}/{name}'
        value = pages[key]
        pages[key] = b'changed previous chart'
        with pytest.raises(op.Refusal, match=f'preview {name} differs'):
            op.preview(args, data, pointer)
        pages[key] = value
    pages[f'{origin}/catalog/relief/{args.region}.json'] = b'unreviewed pointer'
    with pytest.raises(op.Refusal, match='served preview pointer differs'):
        op.preview(args, data, pointer)
    args, data, origin = expected[0]
    assert op.preview(args, data, pointer) == origin


def test_r8_body_carries_the_read_only_chain_facts(tmp_path):
    # AGE-3463 PIPELINE-BUG b2208c13 / Morro R8 t_eedfccf2: a read-only reviewer RETURNed the chain as unproven
    # because the body named none of what release_region.py had verified before filing.
    args = SimpleNamespace(pr=42, head='a' * 40, region='test-region', preview_run=321, out=tmp_path)
    envelope = tmp_path / 'envelope.json'
    envelope.write_bytes(b'{"envelope": 1}\n')
    reference = {('b' * 64 + '.json', 7, 'sha256:' + 'b' * 64), ('a' * 64 + '.pmtiles', 9, 'sha256:' + 'a' * 64)}
    chain = op.chain_lines(args, 'https://stage.fixture', envelope, 'relief-test-region-1234', reference)
    rows = f'{"a" * 64}.pmtiles\t9\tsha256:{"a" * 64}\n{"b" * 64}.json\t7\tsha256:{"b" * 64}'
    for part in (f'{envelope} (SHA-256 {hashlib.sha256(envelope.read_bytes()).hexdigest()})',
                 'hosted draft release relief-preview-test-region-1234: 2 assets',
                 f'SHA-256 {hashlib.sha256(rows.encode()).hexdigest()}',
                 f'gh release view relief-preview-test-region-1234 -R {op.REPO} --json assets',
                 # Santa Monica R8 t_746ae121 hashed bare hex lines with a trailing newline: name the exact form.
                 'digest exactly as gh prints it, "sha256:<hex>"; lines sorted, joined by one newline, no trailing',
                 f'https://stage.fixture/deploy.json named commit {args.head} before and after',
                 # All seven 12-13 fine-release R8s RETURNed the chain as not re-derived: give the read-only command.
                 f'python -B scripts/relief/release_region.py --region test-region --pr 42 --head {args.head} '
                 f'--preview-run 321 --out {tmp_path} (no --apply'):
        assert part in chain
    # AGE-3460 91a6e8a6 / AGE-3459 7f92c74f: the rerun needs a fresh main, the frozen node_modules for --verify
    # (which starts no browser and writes nothing), and a transport refusal is a rerun, not a finding.
    for part in ('git fetch origin, then from a SkipperCast checkout at hosted main',
                 'frozen node_modules already installed', '--verify it runs for --chart-views starts no browser '
                 'and writes no file, so it is allowed', 'finding if a second run repeats it',
                 'network or transport error (for example SSLError or a timeout), not a chain finding'):
        assert part in chain
    args.chart_views = '/tmp/review-chart-Ab3x90'
    args.checkout = '/srv/ready-checkout'
    with_views = op.chain_lines(args, 'https://stage.fixture', envelope, 'relief-test-region-1234', reference)
    assert (f'--out {tmp_path} --chart-views /tmp/review-chart-Ab3x90 --checkout /srv/ready-checkout (no --apply'
            in with_views)
    # AGE-3460 30ceab41 / AGE-3464 547d7377: the body names the ready checkout, and a SETUP refusal is no finding.
    assert "operator's ready checkout /srv/ready-checkout" in with_views and 'use it read-only' in with_views
    assert f'starts with "{op.SETUP_LINE}" names a checkout problem, however often it repeats' in with_views
    assert op.SETUP_LINE == 'REFUSED: SETUP (not a finding):'
    del args.chart_views, args.checkout
    assert 'SETUP' not in chain
    pointer = {'envelope_sha256': 'e' * 64, 'generation': 'f' * 64}
    body = op.review_request(args, b'{}', pointer, 'https://stage.fixture', 'Contours: x.\n', chain)[1]
    assert body.index('Contours: x.') < body.index(chain) < body.index('Verify the chain')
    # A different draft inventory is a different card: an earlier R8 no longer authenticates.
    moved = op.chain_lines(args, 'https://stage.fixture', envelope, 'relief-test-region-1234', reference | {
        ('c' * 64 + '.json', 1, 'sha256:' + 'c' * 64)})
    assert op.review_request(args, b'{}', pointer, 'https://stage.fixture', 'Contours: x.\n', moved)[1] != body


def test_filing_runs_the_chain_receipt_and_names_its_last_line(chain, monkeypatch, capsys):
    # AGE-3459 2eaf9ff2: the filed body carries the r8_chain_receipt.py command and its exact last line, so the
    # reviewer reruns one command instead of re-hashing the chain; a chain that does not pass is never filed.
    argv, draft, _ = chain
    monkeypatch.setattr(op, 'preview', lambda *_: 'https://stage.fixture')
    expected = [*argv, '--preview-run', '321']
    args = SimpleNamespace(region=argv[1], head=argv[3], out=argv[5], preview_run=321)
    assert receipt.main(expected) == 0
    last = capsys.readouterr().out.splitlines()[-1]
    line = op.chain_receipt(args)
    assert capsys.readouterr().out == ''
    assert f'run python -B scripts/relief/r8_chain_receipt.py {" ".join(expected)} (read-only' in line
    assert f'ended with exactly: {last}. Any FAIL line or a different last line is a finding' in line
    draft['assets'][0]['size'] += 1
    with pytest.raises(op.Refusal, match=r'R8 chain receipt does not pass \(FAIL: staged object'):
        op.chain_receipt(args)


def test_a_failed_chain_receipt_prints_each_fail_line_with_its_detail(chain, monkeypatch, capsys):
    # AGE-3459 41349798: a real filing refused 'FAIL: preview' and passed 34 s later. Without the receipt's detail
    # the operator cannot tell a transport error (rerun once, the R8 body rule) from a broken chain.
    argv, _, _ = chain
    args = SimpleNamespace(region=argv[1], head=argv[3], out=argv[5], preview_run=321)

    def timed_out(*_):
        raise OSError('<urlopen error [Errno 110] Connection timed out>')

    monkeypatch.setattr(op, 'preview', timed_out)
    assert receipt.main([*argv, '--preview-run', '321']) == 1
    fails = [line for line in capsys.readouterr().out.splitlines() if line.startswith('FAIL ')]
    assert fails == ['FAIL preview: OSError: <urlopen error [Errno 110] Connection timed out>']
    with pytest.raises(op.Refusal) as refused:
        op.chain_receipt(args)
    message = str(refused.value)
    assert message.startswith('R8 chain receipt does not pass (FAIL: preview); run ')
    assert message.endswith('\n  ' + fails[0])


def sheet_views(tmp_path):
    def views(doc):
        raw = json.dumps(doc).encode()
        (tmp_path / 'views.json').write_bytes(raw)
        return hashlib.sha256(raw).hexdigest()
    return views


FULL_VIEWS = {'images': [{'file': 'first-390-chart-live.png', 'cover': '0' * 64},
                         {'file': 'first-390-chart-preview.png', 'cover': '1' * 64}],
              'sheets': [{'file': 'first-390-chart-live-geo.png'}],
              'off': [{'file': 'first-390-layers-off-live.png'}, {'file': 'first-390-return-off-live.png'}],
              'depth': [{'file': 'first-390-chart-live-depth.png'}]}


def test_r8_body_names_the_line_to_geometry_sheets(tmp_path):
    # R8 t_082d4067 (Outer Islands) and t_b9735861 (San Diego) asked for line-to-geometry evidence (AGE-3463 3c222859).
    views = sheet_views(tmp_path)
    line = op.geometry_sheets(tmp_path, views(FULL_VIEWS))
    assert line.startswith('Line-to-geometry sheets: 1 files *-geo.png') and line.endswith('\n')
    for part in ('magenta is the metre chart (lines in their zoom range only)', 'cyan the retained feet chart',
                 'yellow is the served feet chart', 'first check the fit on the live sheets',
                 'with no ink along it is a loss', op.FEET_DRAWN,
                 'the stretch draws nothing new', 'the screenshots stay the evidence'):
        assert part in line
    with pytest.raises(op.Refusal, match='changed after verification'):
        op.geometry_sheets(tmp_path, '0' * 64)


def test_r8_body_names_the_cover_and_depth_on_minus_off_sheets(tmp_path):
    # R8 t_e6ec83f1 / t_8d608cb7 / t_076caf00 could not tell faint preview strokes from the relief shading
    # (AGE-3460 80a713cf), and RETURNed sheets whose lines ran over panels (AGE-3460 fe97ad57).
    text = op.geometry_sheets(tmp_path, sheet_views(tmp_path)(FULL_VIEWS))
    geo, _, rest = text.partition('Cover photographs: ')
    cover, _, rest = rest.partition('Depth on-minus-off sheets: ')
    assert geo.startswith('Line-to-geometry sheets: 1 files') and cover.endswith('\n') and rest.endswith('\n')
    for part in ('each of the 2 views', 'magenta layer directly above the map canvas', 'files *-cover.png',
                 'on uncovered chart pixels only', 'is not missing there', 'views.json sheets under',
                 'cannot be checked at this camera, which is not a loss'):
        assert part in cover
    for part in ('1 files *-depth.png', '2 files *-off-*.png', 'the chart image pairs with the return image',
                 'exactly what the depth lines drew', 'under them no line can show', 'ink within 2 px',
                 'Check the fit on the live depth sheets first', 'that stays pale is a loss',
                 op.FEET_DRAWN, 'the screenshots stay the evidence',
                 'per level map', 'null when none of it is uncovered', 'under, the share of that line under a cover'):
        assert part in rest
    assert 'Depth-hits feet list (preview images that drew the retained feet chart): none.' in rest


def depth_row(name, feet, metre):
    """views.json depth row: per level (map, under, px), as review-chart.mjs depthSheets writes it."""
    return {'file': name + '-depth.png',
            'hits': {kind: {label: {'map': hit, 'under': under} for label, (hit, under, _) in levels.items()}
                     for kind, levels in (('feet', feet), ('metre', metre))},
            'px': {kind: {label: px for label, (_, _, px) in levels.items()}
                   for kind, levels in (('feet', feet), ('metre', metre))}}


def test_depth_hits_name_the_feet_chart_only_with_continuous_feet_ink(tmp_path):
    # R8 t_a8784534 (Morro #4469 first-390 z18, views a24HRA): the reader swapped the 45 m line for the 130/140 ft
    # lines and no ft label was in view. Terra RETURN on #4574: a few changed pixels near a long feet line must not
    # read as that swap, or R8 would excuse a missing metre line on a chart the reader never switched.
    morro = depth_row('first-390-chart-preview', {'130 ft': (1, 0.33, 457), '140 ft': (1, 0.06, 439),
                                                   '150 ft': (None, 1, 2)}, {'45 m': (0, 0.37, 329)})
    incidental = depth_row('boat-360-chart-preview', {'130 ft': (0.01, 0.16, 1783), '140 ft': (0, 0.39, 1527)},
                           {'45 m': (0, 0.39, 1525)})
    one_long_hit = depth_row('boat-390-chart-preview', {'130 ft': (1, 0.35, 457), '140 ft': (0.2, 0.05, 475)},
                             {'45 m': (None, 1, 394)})
    metre_ink = depth_row('boat-412-chart-preview', {'130 ft': (1, 0.39, 485)}, {'45 m': (0.05, 0.06, 485)})
    short = depth_row('first-412-chart-preview', {'130 ft': (1, 0.5, 150)}, {'45 m': (0, 0.2, 300)})
    before_4556 = {'file': 'desktop-1600-chart-preview-depth.png'}
    assert op.feet_chart_views([morro, incidental, one_long_hit, metre_ink, short, before_4556]) == [
        'first-390-chart-preview']
    views = dict(FULL_VIEWS, depth=[morro, incidental])
    text = op.geometry_sheets(tmp_path, sheet_views(tmp_path)(views))
    assert 'Depth-hits feet list (preview images that drew the retained feet chart): first-390-chart-preview.' in text
    assert ('An image is named only when every feet level with at least 20 px of uncovered line in the opening has '
            'map 0.9 or more, one of them over at least 100 px, and no metre level has map above 0.') in text
    assert ('do not show which chart was drawn: there only ft labels show the feet chart, and otherwise a magenta '
            'line in open chart with no ink stays a loss.') in text
    assert 'boat-360-chart-preview' not in text


@pytest.mark.parametrize('drop, named', [
    (('sheets', 'off', 'depth', 'cover'), '*-geo.png line-to-geometry sheets, *-cover.png cover photographs, '
                                          '*-off-*.png Depth-off images, *-depth.png Depth on-minus-off sheets'),
    (('off', 'depth', 'cover'), '*-cover.png cover photographs, *-off-*.png Depth-off images, *-depth.png'),
    (('cover',), '*-cover.png cover photographs;'),
    (('depth',), '*-depth.png Depth on-minus-off sheets;'),
])
def test_views_collected_before_the_sheets_are_refused_as_setup(tmp_path, drop, named):
    # AGE-3460 8508ebc4: Monterey views from 13 Dec 23:07 (27 files, no sheets) passed --verify and a read-only run,
    # so --apply would have filed an R8 card without the sheet evidence R8 RETURNed cards for lacking.
    doc = json.loads(json.dumps(FULL_VIEWS))
    for key in drop:
        if key == 'cover':
            del doc['images'][1]['cover']
        else:
            del doc[key]
    with pytest.raises(op.Refusal) as refused:
        op.geometry_sheets(tmp_path, sheet_views(tmp_path)(doc))
    message = f'REFUSED: {refused.value}'
    assert message.startswith(op.SETUP_LINE) and named in message
    assert message.endswith('collect again from the --checkout (hosted main) with no view argument and pass the new '
                            'directory')


def test_r8_body_names_each_layers_band_from_the_verified_manifest(tmp_path):
    # Monterey t_4ea62263 / Santa Monica t_746ae121 RETURNed a fully covered 360 px Layers image (band -24 px)
    # as missing line evidence: state every Layers band and that a covered or line-free live band is no loss.
    ui = dict(top=337, bottom=313)
    images = [dict(file='boat-360-chart-live.png', ui=dict(top=60, bottom=600)),
              dict(file='boat-360-layers-live.png', ui=ui), dict(file='boat-360-layers-preview.png', ui=ui),
              dict(file='boat-390-layers-live.png', ui=dict(top=60.5, bottom=127.5)),
              dict(file='desktop-1600-chart-live.png', ui={})]
    raw = json.dumps({'images': images}).encode()
    (tmp_path / 'views.json').write_bytes(raw)
    line = op.layers_bands(tmp_path, hashlib.sha256(raw).hexdigest())
    assert 'boat-360-layers-live -24; boat-360-layers-preview -24; boat-390-layers-live 67.' in line
    assert 'chart-live' not in line and '0 px or less is fully covered' in line
    assert 'fully covered and cannot show a loss by itself' in line
    # #4514 RETURN d339d0e3: judge a visible band against the shipped metre data, as chart_levels does. A shipped
    # metre line missing from the preview is a loss even where live draws no feet line (partial loss included);
    # a feet-only live line is the level-set difference, not a loss.
    assert 'judge the preview against the shipped metre data, as in the line-levels rule' in line
    assert ('any shipped metre line in the band, in its zoom range, that the preview band does not draw is a loss '
            '(a missing label is not), including a partial loss and one with no live feet line at that place') in line
    assert 'a live feet line with no metre line at the same place is the level-set difference, not a loss' in line
    assert 'only where its live band draws a line' not in line and 'live band with no line' not in line
    assert ('A band whose lines carry ft labels, or that the depth-hits feet list names, drew the '
            'retained feet chart') in line
    with pytest.raises(op.Refusal, match='changed after verification'):
        op.layers_bands(tmp_path, '0' * 64)
    raw = json.dumps({'images': images[:1]}).encode()
    (tmp_path / 'views.json').write_bytes(raw)
    with pytest.raises(op.Refusal, match='no Layers images'):
        op.layers_bands(tmp_path, hashlib.sha256(raw).hexdigest())


def test_verify_needs_a_ready_checkout_and_names_any_other_as_setup(tmp_path, monkeypatch, capsys):
    # AGE-3460 30ceab41: Santa Cruz t_6ef17876 RETURNed on a reviewer checkout without #4537 (other camera);
    # AGE-3464 547d7377: Fort Bragg t_a9b7d9ba's checkout had no @playwright/test. Both are setup, not findings.
    main = 'c' * 40
    hosted = b'// review-chart at hosted main, with #4537\n'
    monkeypatch.setattr(op, 'main_commit', lambda: main)
    monkeypatch.setattr(op, 'blob', lambda commit, path: {(main, op.COLLECTOR): hosted}[commit, path])
    root = tmp_path / 'checkout'
    for path in (None, '', 'relative/checkout'):
        with pytest.raises(op.Refusal, match=r'^SETUP \(not a finding\): '):
            op.ready_checkout(path)
    stale = r"^SETUP \(not a finding\): .*review-chart.mjs is not hosted main cccccccccccc's"
    with pytest.raises(op.Refusal, match=stale):
        op.ready_checkout(str(root))  # no verifier at all
    (root / 'scripts/relief').mkdir(parents=True)
    (root / op.COLLECTOR).write_bytes(b'// review-chart before #4537\n')
    with pytest.raises(op.Refusal, match=r"^SETUP .*not hosted main cccccccccccc's; .*git checkout --detach cccc"):
        op.ready_checkout(str(root))
    # #4550 RETURN: the body must name the prefix main() really prints for this refusal, not the bare message.
    monkeypatch.setattr(op, 'run', lambda args: op.ready_checkout(args.checkout))
    argv = ['--region', 'test-region', '--pr', '1', '--head', 'a' * 40, '--preview-run', '2', '--out', str(tmp_path),
            '--chart-views', '/tmp/review-chart-Ab3x90', '--checkout', str(root)]
    assert op.main(argv) == 1
    emitted = capsys.readouterr().err
    envelope = tmp_path / 'envelope.json'
    envelope.write_bytes(b'{}')
    args = SimpleNamespace(pr=1, head='a' * 40, region='test-region', preview_run=2, out=tmp_path,
                           chart_views='/tmp/review-chart-Ab3x90', checkout=str(root))
    named = re.search(r'A line that starts with "([^"]+)" names a checkout problem, however often it repeats',
                      op.chain_lines(args, 'https://stage.fixture', envelope, 'relief-test-region-1', set()))
    assert named and emitted.startswith(named.group(1)) and 'not hosted main' in emitted
    (root / op.COLLECTOR).write_bytes(hosted)
    with pytest.raises(op.Refusal, match=r'^SETUP .*no frozen node_modules \(@playwright/test missing\)'):
        op.ready_checkout(str(root))
    assert op.main(argv) == 1  # the Fort Bragg variant prints the same named prefix
    emitted = capsys.readouterr().err
    assert emitted.startswith(named.group(1)) and '@playwright/test missing' in emitted
    (root / 'node_modules/@playwright/test').mkdir(parents=True)
    (root / 'node_modules/@playwright/test/package.json').write_text('{}')
    link = tmp_path / 'link'
    link.symlink_to(root)
    assert op.ready_checkout(str(link)) == root.resolve()
    # The command line pairs the two flags before any network read, with the same SETUP prefix.
    monkeypatch.setattr(op, 'run', lambda args: pytest.fail('read inputs with an unpaired flag'))
    for extra in (['--chart-views', '/tmp/review-chart-Ab3x90'], ['--checkout', str(root)]):
        assert op.main(['--region', 'test-region', '--pr', '1', '--head', 'a' * 40, '--preview-run', '2',
                        '--out', str(tmp_path), *extra]) == 1
        err = capsys.readouterr().err
        assert err.startswith(op.SETUP_LINE + ' --chart-views and --checkout go together')


def test_views_from_two_depth_readers_are_never_filed(tmp_path):
    # AGE-3460 c4faa9ab / AGE-3463 6887f707: after #4522 went live, heads whose preview predates it serve the old
    # reader (live 949e8538, preview 27ee1c4f). Views collected after the change still pass --verify, so filing
    # would hand the reviewer two different readers. Refuse and name the way out.
    def views(readers):
        raw = json.dumps({'images': [], **({'readers': readers} if readers is not None else {})}).encode()
        (tmp_path / 'views.json').write_bytes(raw)
        return hashlib.sha256(raw).hexdigest()

    live, old = '9' * 64, '2' * 64
    assert op.same_reader(tmp_path, views({'live': live, 'preview': live})) is None
    with pytest.raises(op.Refusal, match='different depth readers \\(live 99999999, preview 22222222\\).*merge it '
                                         'into the head with sign-off, dispatch a new preview and recollect'):
        op.same_reader(tmp_path, views({'live': live, 'preview': old}))
    for readers in (None, {}, {'live': None, 'preview': None}, {'live': 'x', 'preview': 'x'}):
        with pytest.raises(op.Refusal, match='different depth readers'):
            op.same_reader(tmp_path, views(readers))
    views({'live': live, 'preview': live})
    with pytest.raises(op.Refusal, match='changed after verification'):
        op.same_reader(tmp_path, '0' * 64)


def test_denied_stage_read_reports_status_and_stops(monkeypatch):
    calls = []

    def denied(request, timeout):
        calls.append(request.full_url)
        raise HTTPError(request.full_url, 403, 'private provider detail', Message(), None)

    monkeypatch.setattr(op, 'urlopen', denied)
    with pytest.raises(op.Refusal) as failure:
        op.served(op.LEGACY_STAGE, 'deploy.json')
    assert str(failure.value) == 'preview read refused: deploy.json (HTTP 403)'
    assert calls == [op.LEGACY_STAGE + '/deploy.json']


@pytest.mark.parametrize('packet', [False, True])
def test_read_only_preflight_checks_candidate_without_writing(reviewed, monkeypatch, capsys, packet):
    argv = [*APPLY[:-1], *(['--review-packet'] if packet else [])]
    argv[argv.index('test-region')] = reviewed.pointer['region']
    argv[argv.index('.')] = str(reviewed.release.parents[3])
    data = json.dumps(reviewed.pointer).encode()
    monkeypatch.setattr(op, 'SCOPE', reviewed.scope)
    monkeypatch.setattr(op, 'command', lambda *_: pytest.fail('packet reached a writer'))
    monkeypatch.setattr(op, 'pull', lambda _: ({}, set()))
    monkeypatch.setattr(op, 'blob', lambda *_: data)
    def stale(*_):
        raise op.Refusal('preview is stale')
    monkeypatch.setattr(op, 'preview', stale)
    assert op.main(argv) == 1 and capsys.readouterr().out == ''
    monkeypatch.setattr(op, 'preview', lambda *_: op.LEGACY_STAGE)
    monkeypatch.setattr(op, 'release_view', lambda _: None)
    assert op.main(argv) == 1 and capsys.readouterr().out == ''
    assets = [{'name': hashlib.sha256(payload).hexdigest() + '.' + name.split('.')[-1],
               'size': len(payload), 'digest': 'sha256:' + hashlib.sha256(payload).hexdigest(),
               'state': 'uploaded'} for name, payload in reviewed.objects.items()]
    monkeypatch.setattr(op, 'release_view', lambda tag: {'tagName': tag, 'isDraft': True, 'assets': assets})
    assets[0]['size'] += 1
    assert op.main(argv) == 1 and capsys.readouterr().out == ''
    assets[0]['size'] -= 1
    assert op.main(argv) == 0
    output = capsys.readouterr().out
    if packet:
        assert json.loads(output) == {
            'schema': 'sc-preview-review/1', 'pr': 42, 'head': 'a' * 40, 'preview_run': 321,
            'pointer_sha256': hashlib.sha256(data).hexdigest(),
            **{k: reviewed.pointer[k] for k in ('region', 'generation', 'envelope_sha256')},
        }
        with pytest.raises(SystemExit):
            op.main([*argv, '--apply'])
    else:
        assert 'draft' in output and 'No writes' in output
    reviewed.review.write_bytes(reviewed.review.read_bytes() + b'\n')
    assert op.main(argv) == 1 and capsys.readouterr().out == ''


@pytest.fixture
def claim_path(tmp_path, monkeypatch):
    path = tmp_path / 'writer.lock'

    def command(*argv):
        assert argv == ('sh', str(op.CLAIM), 'path', op.REPO, '42')
        return (str(path) + '\n').encode()

    monkeypatch.setattr(op, 'command', command)
    return path


def test_apply_refuses_busy_writer_even_with_inherited_claim_hint(claim_path, monkeypatch):
    monkeypatch.setenv('PR_CLAIM_HELD', str(claim_path))
    monkeypatch.setattr(op, 'run', lambda _: pytest.fail('busy writer reached the release path'))
    with claim_path.open('ab') as incumbent:
        fcntl.flock(incumbent, fcntl.LOCK_EX | fcntl.LOCK_NB)
        assert op.main(APPLY) == 75
        with pytest.raises(SystemExit) as error:
            op.main(['--_under-claim', *APPLY])
        assert error.value.code == 2


def test_apply_holds_claim_through_operator_and_releases_it(claim_path, monkeypatch):
    called = []

    def run(args):
        assert args.apply
        with claim_path.open('ab') as contender, pytest.raises(BlockingIOError):
            fcntl.flock(contender, fcntl.LOCK_EX | fcntl.LOCK_NB)
        called.append(args.pr)

    monkeypatch.setattr(op, 'run', run)
    assert op.main(APPLY) == 0
    assert called == [42]
    with claim_path.open('ab') as contender:
        fcntl.flock(contender, fcntl.LOCK_EX | fcntl.LOCK_NB)


@pytest.mark.parametrize('override', ['HERMES_KANBAN_DB', 'HERMES_KANBAN_HOME', 'HERMES_HOME'])
def test_wrong_inherited_board_refuses_before_queue_or_release_writes(tmp_path, monkeypatch, override):
    marker = tmp_path / 'RELIEF-PUBLISH-SCOPE'
    marker.write_text('ALL\n')
    monkeypatch.setattr(op, 'SCOPE', marker)
    monkeypatch.setattr(op, 'HERMES_ROOT', tmp_path / 'canonical-hermes')
    for key in ('HERMES_KANBAN_DB', 'HERMES_KANBAN_HOME', 'HERMES_HOME'):
        monkeypatch.delenv(key, raising=False)
    monkeypatch.setenv(override, str(tmp_path / 'other-board'))
    monkeypatch.setattr(op, 'command', lambda *_: pytest.fail('wrong board reached a subprocess'))
    with pytest.raises(op.Refusal, match='SkipperCast R8 board'):
        op.run(SimpleNamespace(apply=True, pr=42))


def test_board_pin_is_resolved_in_the_queue_command_working_directory(tmp_path, monkeypatch):
    monkeypatch.chdir(tmp_path)
    monkeypatch.setattr(op, 'HERMES_ROOT', tmp_path)
    monkeypatch.setattr(op, 'ROOT', tmp_path / 'checkout')
    monkeypatch.setenv('HERMES_HOME', str(tmp_path / 'profiles' / 'lead'))
    monkeypatch.delenv('HERMES_KANBAN_HOME', raising=False)
    monkeypatch.setenv('HERMES_KANBAN_DB', str(op.R8_DB_PATH))
    with pytest.raises(op.Refusal, match='SkipperCast R8 board'):
        op.check_r8_board()
    monkeypatch.setenv('HERMES_KANBAN_DB', str(op.HERMES_ROOT / op.R8_DB_PATH))
    op.check_r8_board()


@pytest.mark.parametrize('home_key', ['HERMES_KANBAN_HOME', 'HERMES_HOME'])
def test_canonical_pin_requires_matching_named_board(tmp_path, monkeypatch, home_key):
    root = tmp_path / 'canonical'
    monkeypatch.setattr(op, 'HERMES_ROOT', root)
    monkeypatch.delenv('HERMES_KANBAN_HOME', raising=False)
    monkeypatch.setenv('HERMES_HOME', str(root))
    monkeypatch.setenv('HERMES_KANBAN_DB', str(root / op.R8_DB_PATH))
    monkeypatch.setenv(home_key, str(tmp_path / 'other'))
    with pytest.raises(op.Refusal, match='SkipperCast R8 board'):
        op.check_r8_board()
    monkeypatch.setenv(home_key, str(root))
    op.check_r8_board()


@pytest.mark.parametrize('refusal', [None, 'missing draft', 'changed envelope', 'preview asset',
                                    'uploaded asset', 'scope changed', 'draft changed', 'contours changed', 'views changed'])
def test_authenticated_prepare_to_release_and_comment(reviewed, tmp_path, monkeypatch, capsys, refusal):
    args = SimpleNamespace(pr=42, head='a' * 40, region=reviewed.pointer['region'], preview_run=321,
                           out=reviewed.release.parents[3], apply=True)
    pointer_bytes = json.dumps(reviewed.pointer).encode()
    origin = 'https://skippercast-central-test-region-stage.fixture.workers.dev'
    if refusal == 'views changed':
        args.chart_views = '/tmp/review-chart-Ab3x90'
        args.checkout = '/srv/ready-checkout'
        monkeypatch.setattr(op, 'chart_instructions', lambda *_: 'changed' if final else 'original')
    final = {}
    tag = op.transport.release_tag(reviewed.pointer)
    preview_tag = tag.replace('relief-', 'relief-preview-', 1)
    assets = [{'name': hashlib.sha256(data).hexdigest() + '.' + path.split('.')[-1],
               'digest': 'sha256:' + hashlib.sha256(data).hexdigest(), 'size': len(data), 'state': 'uploaded'}
              for path, data in reviewed.objects.items()]
    chain = op.chain_lines(args, origin, reviewed.review, tag, {(a['name'], a['size'], a['digest']) for a in assets})
    receipt_line = 'Chain receipt: CHAIN PASS 9/9 checks.\n'
    monkeypatch.setattr(op, 'chain_receipt', lambda _: receipt_line)
    title, body, verdict = op.review_request(args, pointer_bytes, reviewed.pointer, origin, '', chain + receipt_line)
    writes = []
    filed = []
    comments = []
    labels = {op.TRANSPORT_HOLD}
    readback = {'tagName': preview_tag, 'isDraft': True, 'assets': [dict(row) for row in assets]}
    if refusal == 'preview asset':
        readback['assets'][0]['size'] += 1
    elif refusal == 'missing draft':
        readback = None
    elif refusal == 'changed envelope':
        reviewed.review.write_bytes(reviewed.review.read_bytes() + b'\n')

    monkeypatch.setattr(op, 'SCOPE', reviewed.scope)
    monkeypatch.setattr(op, 'HERMES_ROOT', tmp_path)
    monkeypatch.setenv('HERMES_KANBAN_DB', str(tmp_path / op.R8_DB_PATH))
    monkeypatch.setenv('HERMES_HOME', str(tmp_path))
    monkeypatch.delenv('HERMES_KANBAN_HOME', raising=False)
    monkeypatch.setattr(op, 'blob', lambda *_: pointer_bytes)
    monkeypatch.setattr(op, 'pull', lambda _: ({'comments': comments}, set(labels)))
    monkeypatch.setattr(op, 'preview', lambda *_: origin)
    monkeypatch.setattr(op, 'code_gate', lambda *_: None)
    monkeypatch.setattr(op, 'release_view', lambda name: readback if name == preview_tag else final or None)
    monkeypatch.setattr(op, 'check_tag', lambda *_: None)
    monkeypatch.setattr(op, 'gh', lambda *_: {'object': {'type': 'commit', 'sha': args.head}})
    # The R8 body's contour line ('' here), then a different line when rechecked before publication
    # (e.g. hosted main advanced and changed its pair after R8 was filed).
    contour_reads = ['', 'Contours: moved\n']
    if refusal == 'contours changed':
        monkeypatch.setattr(op, 'contour_lines', lambda *_: contour_reads.pop(0) if contour_reads else 'x')

    def command(*argv):
        if argv[:4] == ('hermes', 'kanban', '--board', 'skippercast'):
            if argv[4] == 'create':
                assert '--idempotency-key' in argv
                filed.append(True)
                return json.dumps({'id': 't_f00d'}).encode()
            assert argv[4:7] == ('show', 't_f00d', '--json')
            return json.dumps({'task': {'id': 't_f00d', 'title': title, 'body': body,
                                         'assignee': op.REVIEWER, 'status': 'done'},
                               'runs': [{'id': 3, 'profile': op.REVIEWER, 'status': 'done',
                                         'outcome': 'completed', 'summary': verdict}]}).encode()
        writes.append(argv[1:3])
        if argv[1:3] == ('release', 'create'):
            assert '--draft' in argv and '--latest=false' in argv
            final.update(tagName=tag, isDraft=True, isPrerelease=False, targetCommitish=args.head,
                         body=argv[argv.index('--notes') + 1], assets=[dict(row) for row in assets])
            if refusal == 'uploaded asset':
                final['assets'][0]['size'] += 1
            if refusal == 'scope changed':
                reviewed.scope.write_text('one-region\n')
            if refusal == 'draft changed':
                assert readback is not None
                readback['assets'][0]['size'] += 1
        elif argv[1:3] == ('release', 'edit'):
            assert '--draft=false' in argv and '--latest=false' in argv
            final['isDraft'] = False
        elif argv[1:3] == ('pr', 'comment'):
            comments.append({'body': argv[-1]})
        elif argv[1:3] == ('pr', 'edit'):
            assert argv[-2:] == ('--remove-label', op.TRANSPORT_HOLD) and comments
            labels.discard(op.TRANSPORT_HOLD)
        else:
            pytest.fail(f'unexpected command: {argv[:3]}')
        return b''

    monkeypatch.setattr(op, 'command', command)
    if refusal in ('missing draft', 'changed envelope', 'preview asset'):
        with pytest.raises(op.Refusal, match='exact draft preview release|local release does not match|draft inventory differs'):
            op.run(args)
        assert not filed and not writes
    elif refusal == 'contours changed':
        with pytest.raises(op.Refusal, match='contour check changed since R8 was filed'):
            op.run(args)
        assert filed and not writes and labels == {op.TRANSPORT_HOLD}
    elif refusal == 'views changed':
        with pytest.raises(op.Refusal, match='chart evidence changed'):
            op.run(args)
        assert filed and writes == [('release', 'create')] and final['isDraft']
        assert not comments and labels == {op.TRANSPORT_HOLD}
    elif refusal:
        with pytest.raises(op.Refusal):
            op.run(args)
        assert writes == [('release', 'create')]
        assert labels == {op.TRANSPORT_HOLD}
    else:
        done = [('release', 'create'), ('release', 'edit'), ('pr', 'comment'), ('pr', 'edit')]
        op.run(args)
        assert writes == done and not labels  # receipt read back, then the technical hold is lifted
        op.run(args)  # Idempotent reread: no existing release, PR or label is rewritten.
        assert writes == done
        assert capsys.readouterr().out.count(f'/releases/tag/{tag}') == 2
        comments.clear()  # without the exact receipt, a missing hold still refuses
        with pytest.raises(op.Refusal, match='dedicated transport hold first'):
            op.run(args)
        assert writes == done


@pytest.mark.parametrize('change', [None, 'no receipt', 'truncated receipt', 'altered receipt', 'other run receipt',
                                    'tag ref moved', 'tag ref not a commit', 'prerelease', 'still draft',
                                    'other target', 'note altered', 'asset differs', 'never released'])
def test_no_hold_retry_verifies_the_whole_earlier_transport(reviewed, tmp_path, monkeypatch, capsys, change):
    """Without the hold, apply succeeds only on the exact published tag + complete receipt; it never writes."""
    args = SimpleNamespace(pr=42, head='a' * 40, region=reviewed.pointer['region'], preview_run=321,
                           out=reviewed.release.parents[3], apply=True)
    tag = op.transport.release_tag(reviewed.pointer)
    preview_tag = tag.replace('relief-', 'relief-preview-', 1)
    assets = [{'name': hashlib.sha256(data).hexdigest() + '.' + path.split('.')[-1],
               'digest': 'sha256:' + hashlib.sha256(data).hexdigest(), 'size': len(data), 'state': 'uploaded'}
              for path, data in reviewed.objects.items()]
    draft = {'tagName': preview_tag, 'isDraft': True, 'assets': [dict(row) for row in assets]}
    final = {'tagName': tag, 'isDraft': False, 'isPrerelease': False, 'targetCommitish': args.head,
             'body': op.release_note(args, 't_f00d', 3, op.approval_line(args, reviewed.pointer)),
             'assets': [dict(row) for row in assets]}
    comment = op.receipt(args, tag, 't_f00d', 3, len(assets))
    comments = [{'body': 'unrelated'}, {'body': comment}]
    ref = {'type': 'commit', 'sha': args.head}
    if change == 'no receipt':
        comments.pop()
    elif change == 'truncated receipt':
        comments[-1]['body'] = comment.split('\n\n')[0] + '\n\n'
    elif change == 'altered receipt':
        comments[-1]['body'] = comment.replace(f'{len(assets)} assets', f'{len(assets) - 1} assets')
    elif change == 'other run receipt':
        comments[-1]['body'] = comment.replace('run `3`', 'run `4`')
    elif change == 'tag ref moved':
        ref['sha'] = 'b' * 40
    elif change == 'tag ref not a commit':
        ref['type'] = 'tag'
    elif change == 'prerelease':
        final['isPrerelease'] = True
    elif change == 'still draft':
        final['isDraft'] = True
    elif change == 'other target':
        final['targetCommitish'] = 'b' * 40
    elif change == 'note altered':
        final['body'] = final['body'].replace('runs/321', 'runs/322')
    elif change == 'asset differs':
        final['assets'][0]['size'] += 1
    monkeypatch.setattr(op, 'SCOPE', reviewed.scope)
    monkeypatch.setattr(op, 'HERMES_ROOT', tmp_path)
    monkeypatch.setenv('HERMES_KANBAN_DB', str(tmp_path / op.R8_DB_PATH))
    monkeypatch.setenv('HERMES_HOME', str(tmp_path))
    monkeypatch.delenv('HERMES_KANBAN_HOME', raising=False)
    monkeypatch.setattr(op, 'blob', lambda *_: json.dumps(reviewed.pointer).encode())
    monkeypatch.setattr(op, 'pull', lambda _: ({'comments': comments}, set()))
    monkeypatch.setattr(op, 'release_view',
                        lambda name: draft if name == preview_tag else None if change == 'never released' else final)
    monkeypatch.setattr(op, 'gh', lambda *argv: {'object': ref} if argv == ('api', f'{op.API}/git/ref/tags/{tag}')
                        else pytest.fail(f'unexpected read: {argv}'))
    monkeypatch.setattr(op, 'command', lambda *argv: pytest.fail(f'no-hold retry ran {argv[:3]}'))
    monkeypatch.setattr(op, 'preview', lambda *_: pytest.fail('no-hold retry re-read the preview'))
    if change is None:
        op.run(args)
        assert capsys.readouterr().out.strip() == f'{op.WEB}/releases/tag/{tag}'
    else:
        with pytest.raises(op.Refusal, match='dedicated transport hold first'):
            op.run(args)
