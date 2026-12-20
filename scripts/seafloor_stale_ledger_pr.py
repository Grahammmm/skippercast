"""Close an open bot ledger PR only when this seafloor run proves it superseded.

Runs in the seafloor.yml ledger job after a reconcile that changed no ledger data.
A PR is superseded only when the run was complete (no failures, publication job
success) and every reach whose data differs between the PR head and the reconciled
ledger was in this run's batch; anything else (a scoped run that did not touch the
PR's reach, a failed or partial run, a top-level difference) keeps the PR open.
The close is a compare-and-swap at the write boundary: it deletes the PR's head
branch only if the branch still points at the judged head (git's leased delete is
checked by the server inside its ref update), and GitHub closes a PR whose head
branch is deleted. A push that lands first makes the delete fail and keeps the PR;
a push after it recreates the branch, which never re-attaches to the closed PR, so
no closed PR ever carries an unjudged head. The stale comment is posted only after
the delete succeeded.
"""
import argparse
import json
import subprocess
import sys
from pathlib import Path

from skippercast.seafloor.jobs import ledger_data

BRANCH = 'codex/seafloor-ledger-refresh'
LEDGER = 'dist/data/seafloor-ledger.json'
BOT = 'app/github-actions'


def gh(*args):
    return subprocess.run(['gh', *args], check=True, capture_output=True, text=True).stdout


def unexplained(pr_ledger, current, applied):
    """Why the PR is not proven stale by this run ('' when it is superseded)."""
    pr, now = ledger_data(pr_ledger), ledger_data(current)
    rest = lambda d: {k: v for k, v in d.items() if k not in ('reaches', 'totals')}
    if rest(pr) != rest(now):
        return 'top-level ledger fields differ'
    rows = lambda d: {r['id']: r for r in d['reaches']}
    old, new = rows(pr), rows(now)
    differing = {i for i in old.keys() | new.keys() if old.get(i) != new.get(i)}
    if not differing and pr.get('totals') != now.get('totals'):
        return 'totals differ'
    outside = sorted(differing - applied)
    return 'reaches not reconciled by this run: '+', '.join(outside) if outside else ''


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--repo', required=True)
    parser.add_argument('--run-url', required=True)
    parser.add_argument('--publication-result', required=True)
    parser.add_argument('--matrix', type=Path, default=Path('var/seafloor/matrix.json'))
    parser.add_argument('--published', type=Path, default=Path('var/seafloor/published.json'))
    parser.add_argument('--ledger', type=Path, default=Path(LEDGER))
    args = parser.parse_args(argv)

    failures = json.loads(args.published.read_text())['failures']
    if failures or args.publication_result != 'success':
        print('Keeping any ledger PR: this run was incomplete, so it proves nothing about other reaches.')
        return 0
    applied = {row['reach'] for row in json.loads(args.matrix.read_text())['include']}
    current = json.loads(args.ledger.read_text())
    listed = json.loads(gh('pr', 'list', '--repo', args.repo, '--head', BRANCH, '--base', 'main', '--state', 'open',
                           '--json', 'number,author,isCrossRepository,headRefOid'))
    for pr in listed:
        if pr['isCrossRepository'] or pr['author']['login'] != BOT:
            continue
        number, head = str(pr['number']), pr['headRefOid']
        pr_ledger = json.loads(gh('api', '-H', 'Accept: application/vnd.github.raw+json',
                                  f'repos/{args.repo}/contents/{LEDGER}?ref={head}'))
        reason = unexplained(pr_ledger, current, applied)
        if reason:
            print(f'Keeping #{number} at {head}: {reason}.')
            continue
        ref = f'refs/heads/{BRANCH}'
        push = subprocess.run(['git', 'push', '--porcelain', f'--force-with-lease={ref}:{head}', 'origin', f':{ref}'],
                              capture_output=True, text=True)
        if push.returncode:
            print(f'::warning::Keeping #{number}: {BRANCH} is no longer {head} or could not be updated; '
                  f'nothing was closed.\n{push.stdout}{push.stderr}')
            continue
        print(f'Closed #{number} by deleting {BRANCH} at {head}.')
        try:
            gh('pr', 'comment', number, '--repo', args.repo, '--body',
               f'Stale: seafloor run {args.run_url} reconciled every reach this PR changes at {head} '
               'and found main already current, so it deleted the branch at exactly that head. '
               'A later push to the branch is a new proposal and gets a new PR.')
        except subprocess.CalledProcessError as error:
            print(f'::warning::#{number} is closed at {head} but the stale comment failed: {error.stderr}')
    return 0


if __name__ == '__main__':
    sys.exit(main())
