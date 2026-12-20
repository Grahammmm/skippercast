"""Close an open bot ledger PR only when this seafloor run proves it superseded.

Runs in the seafloor.yml ledger job after a reconcile that changed no ledger data.
A PR is superseded only when the run was complete (no failures, publication job
success) and every reach whose data differs between the PR head and the reconciled
ledger was in this run's batch; anything else (a scoped run that did not touch the
PR's reach, a failed or partial run, a top-level difference) keeps the PR open.
The close is bound to the head that was judged: if the head moved by the time the
PR is closed, the PR is reopened and left for the next run.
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
        gh('pr', 'close', number, '--repo', args.repo, '--comment',
           f'Stale: seafloor run {args.run_url} reconciled every reach this PR changes at {head} '
           'and found main already current.')
        moved = json.loads(gh('pr', 'view', number, '--repo', args.repo, '--json', 'headRefOid'))['headRefOid']
        if moved != head:
            gh('pr', 'reopen', number, '--repo', args.repo, '--comment',
               f'Reopened: the head moved from {head} to {moved} while seafloor run {args.run_url} judged it; '
               'the new head was not checked.')
            print(f'Reopened #{number}: head moved to {moved}.')
        else:
            print(f'Closed #{number} at {head}.')
    return 0


if __name__ == '__main__':
    sys.exit(main())
