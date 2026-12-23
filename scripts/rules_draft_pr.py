#!/usr/bin/env python3
"""Open one draft pull request for an official table change that the parser can express (AGE-7408).

For a bundled groundfish page whose season dates differ from a reviewed registry, the parser's
proposal is written over that registry on a new branch and offered as a draft pull request with the
differences and the source link. Nothing is approved, merged or published: a draft cannot merge and
the review gate refuses the changed registry until a review is recorded. Bag and size differences
need their sentences rewritten, so they are listed and never edited. Branch and pull request are
looked up before they are made, so a rerun, or a run stopped half way, opens nothing twice; an
existing pull request's address is returned again so that it is never lost.
"""
import json
import subprocess
import tempfile
from pathlib import Path

from skippercast.pipeline import cdfw_groundfish
from skippercast.pipeline.regulation_review import jurisdiction_files

GITHUB = 'Grahammmm/skippercast'
TITLE = 'AGE-7408 Proposed: CDFW groundfish season dates have changed'


def run(command):
    return subprocess.run([str(part) for part in command], capture_output=True, text=True, check=True,
                          timeout=180).stdout


def proposal(root, idents, page):
    """({registry path: proposed text}, [every difference]) against the registries under ``root``."""
    files, notes = {}, []
    for ident in sorted(idents):
        _, registry, path = jurisdiction_files(ident, root)
        result = cdfw_groundfish.assess(registry, page)
        if result['state'] != 'differs':
            continue
        notes += [f"- {ident} {d['species']} {d['field']}: reviewed {json.dumps(d['registry'])}, "
                  f"CDFW {json.dumps(d['official'])}" for d in result['differences']]
        proposed = cdfw_groundfish.propose(registry, result['differences'], result['year'])
        if proposed != registry:
            files[Path(path).resolve().relative_to(Path(root).resolve())] = (
                json.dumps(proposed, indent=2, ensure_ascii=False) + '\n')
    return files, notes


def body(url, digest, notes):
    return '\n'.join([
        'WORK: AGE-7408', '', 'Made by the daily rules triage from a deterministic reading of one official page. '
        'No model was used. This is a proposal, not a reviewed rule.', '', f'Source: {url}',
        f'Page fingerprint: `{digest}`', '', 'Differences from the reviewed rules:', *notes, '',
        'Only the lingcod and rockfish season windows are edited; cabezon and greenlings share the nearshore column and '
        'are not. Before this can be reviewed: rewrite the card sentences (and any bag or size listed above), record '
        'the source review, rebuild the generated copies and add a test. The review gate fails until then.'])


def described(message):
    """The pull request text a branch's own commit carries: its message without the subject and the trailers."""
    lines = message.split('\n')[1:]
    return '\n'.join(line for line in lines if not line.startswith(('Co-Authored-By:', 'Signed-off-by:'))).strip()


def draft(root, digest, url, idents, page, run=run):
    """The pull request for this page version, opened now if it had none; None when there is nothing to edit."""
    branch = f'claude/age-7408-tables-{digest[:12]}'
    existing = json.loads(run(['gh', 'pr', 'list', '--repo', GITHUB, '--head', branch, '--state', 'all',
                               '--json', 'url']))
    if existing:
        return existing[0]['url']
    if run(['git', '-C', root, 'ls-remote', '--heads', 'origin', branch]).strip():
        # A run stopped after the push. The pull request describes that branch, whatever main says by now.
        run(['git', '-C', root, 'fetch', '-q', 'origin', branch])
        said = described(run(['git', '-C', root, 'log', '-1', '--format=%B', 'FETCH_HEAD']))
    else:
        with tempfile.TemporaryDirectory() as folder:
            tree = Path(folder) / 'tree'
            run(['git', '-C', root, 'worktree', 'add', '--detach', tree, 'origin/main'])
            try:
                files, notes = proposal(tree, idents, page)
                if not files:
                    return None
                for name, text in files.items():
                    (tree / name).write_text(text)
                said = body(url, digest, notes)
                run(['git', '-C', tree, 'add', '--', *files])
                run(['git', '-C', tree, '-c', 'user.name=Claude', 'commit', '-q', '-s', '-m', TITLE, '-m', said,
                     '-m', 'Co-Authored-By: Claude <noreply@anthropic.com>'])
                run(['git', '-C', tree, 'push', '-q', 'origin', f'HEAD:refs/heads/{branch}'])
            finally:
                run(['git', '-C', root, 'worktree', 'remove', tree])
    return run(['gh', 'pr', 'create', '--repo', GITHUB, '--draft', '--head', branch, '--base', 'main',
                '--title', TITLE, '--body', said]).strip()


def draft_all(root, archive, documents, open_one=draft):
    """The pull request of every current groundfish bundle that differs. Returns (urls, problems)."""
    opened, problems = [], []
    current = {digest for row in documents.values() for digest in row['changed']}
    for digest in sorted(current):
        meta_path = Path(archive) / 'proposals' / digest[:16] / 'meta.json'
        if not meta_path.is_file():
            continue
        meta = json.loads(meta_path.read_text())
        idents = [i for i, result in (meta.get('groundfish_tables') or {}).items() if result['state'] == 'differs']
        if not idents:
            continue
        try:
            page = (Path(archive) / 'pages' / digest / 'page.html').read_text()
            url = open_one(root, digest, meta['url'], idents, page)
        except (OSError, ValueError, subprocess.SubprocessError) as error:  # tried again on the next run
            problems.append(f'{digest[:16]}: draft pull request failed ({type(error).__name__})')
            continue
        if url:
            opened.append(url)
    return opened, problems
