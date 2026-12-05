"""Operator contract: prepare only reviewed public bytes; refuse changed authority before writes."""
import hashlib
import json
from types import SimpleNamespace

import pytest

from scripts.relief import release_region as op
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


def test_apply_takes_one_writer_claim_and_preserves_busy_status(monkeypatch):
    def call(argv, **_):
        assert argv[:5] == ['sh', str(op.CLAIM), 'run', op.REPO, '42']
        return 75

    monkeypatch.setattr(op.subprocess, 'call', call)
    monkeypatch.setattr(op, 'run', lambda _: pytest.fail('busy writer reached the release path'))
    assert op.main(['--pr', '42', '--head', 'a' * 40, '--region', 'test-region', '--preview-run', '321',
                    '--out', '.', '--apply']) == 75


@pytest.mark.parametrize('refusal', [None, 'preview asset', 'uploaded asset', 'scope changed'])
def test_authenticated_prepare_to_release_and_comment(reviewed, monkeypatch, capsys, refusal):
    args = SimpleNamespace(pr=42, head='a' * 40, region=reviewed.pointer['region'], preview_run=321,
                           out=reviewed.release.parents[3], apply=True)
    pointer_bytes = json.dumps(reviewed.pointer).encode()
    title, body, verdict = op.review_request(args, pointer_bytes, reviewed.pointer)
    tag = op.transport.release_tag(reviewed.pointer)
    preview_tag = tag.replace('relief-', 'relief-preview-', 1)
    assets = [{'name': hashlib.sha256(data).hexdigest() + '.' + path.split('.')[-1],
               'digest': 'sha256:' + hashlib.sha256(data).hexdigest(), 'size': len(data), 'state': 'uploaded'}
              for path, data in reviewed.objects.items()]
    final = {}
    writes = []
    comments = []
    readback = {'tagName': preview_tag, 'isDraft': True, 'assets': [dict(row) for row in assets]}
    if refusal == 'preview asset':
        readback['assets'][0]['size'] += 1

    monkeypatch.setattr(op, 'SCOPE', reviewed.scope)
    monkeypatch.setattr(op, 'blob', lambda *_: pointer_bytes)
    monkeypatch.setattr(op, 'pull', lambda _: ({'comments': comments}, {op.TRANSPORT_HOLD}))
    monkeypatch.setattr(op, 'preview', lambda *_: None)
    monkeypatch.setattr(op, 'code_gate', lambda *_: None)
    monkeypatch.setattr(op, 'release_view', lambda name: readback if name == preview_tag else final or None)
    monkeypatch.setattr(op, 'check_tag', lambda *_: None)
    monkeypatch.setattr(op, 'gh', lambda *_: {'object': {'type': 'commit', 'sha': args.head}})

    def command(*argv):
        if argv[:4] == ('hermes', 'kanban', '--board', 'skippercast'):
            if argv[4] == 'create':
                assert '--idempotency-key' in argv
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
        elif argv[1:3] == ('release', 'edit'):
            assert '--draft=false' in argv and '--latest=false' in argv
            final['isDraft'] = False
        elif argv[1:3] == ('pr', 'comment'):
            comments.append({'body': argv[-1]})
        else:
            pytest.fail(f'unexpected command: {argv[:3]}')
        return b''

    monkeypatch.setattr(op, 'command', command)
    if refusal:
        with pytest.raises(op.Refusal):
            op.run(args)
        assert writes == ([] if refusal == 'preview asset' else [('release', 'create')])
    else:
        op.run(args)
        assert writes == [('release', 'create'), ('release', 'edit'), ('pr', 'comment')]
        op.run(args)  # Idempotent reread: no existing release or PR is rewritten.
        assert writes == [('release', 'create'), ('release', 'edit'), ('pr', 'comment')]
        assert f'/releases/tag/{tag}' in capsys.readouterr().out
