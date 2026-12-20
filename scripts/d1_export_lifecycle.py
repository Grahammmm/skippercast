"""Owner-only lifecycle for private D1 deploy exports. No arguments prints the rule offline.

Run from the repository root with python3 -B -m scripts.d1_export_lifecycle.
See docs/operations/runbooks/d1-restore.md before using either connected mode.
"""
import argparse
import json
import os
from pathlib import Path
import re
import subprocess
import sys

from scripts.r2_lifecycle import expire

BUCKET = 'skippercast-backups'
PREFIX = 'd1/'
DAYS = 90
NAME = 'd1-deploy-exports'
WRANGLER = Path(__file__).resolve().parent / 'deploy-tools/node_modules/.bin/wrangler'
EXPECTED = ('Yes', PREFIX, f'Expire objects after {DAYS} days')


class Stop(Exception):
    """A lifecycle check failed. Diagnostics deliberately omit command output."""


def lifecycle(action, *args):
    try:
        result = subprocess.run(
            [str(WRANGLER), 'r2', 'bucket', 'lifecycle', action, BUCKET, *args],
            stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
            text=True, check=True, timeout=60,
        )
    except (OSError, subprocess.SubprocessError, UnicodeError):
        raise Stop(f'Could not confirm lifecycle {action}. Check the bucket before retrying.') from None
    return result.stdout


def read_rules():
    # Pinned Wrangler prints labelled records, with no JSON flag. Fail closed
    # on a changed format or a partial list. Never pass parsed text to a command.
    output = lifecycle('list')
    parts = output.split(f"Listing lifecycle rules for bucket '{BUCKET}'...\n")
    if len(parts) != 2:
        raise Stop('Unrecognized lifecycle listing.')
    body = parts[1].rstrip('\n')
    if body == f"There are no lifecycle rules for bucket '{BUCKET}'.":
        return {}
    rules = {}
    for record in body.split('\n\n'):
        row = re.fullmatch(
            r'name:     ([^\n]+)\nenabled:  (Yes|No)\nprefix:   ([^\n]+)\naction:   ([^\n]+)', record)
        if not row or any(not v.isprintable() or v != v.strip() for v in row.groups()):
            raise Stop('Unrecognized lifecycle rule. Inspect the bucket.')
        name, enabled, prefix, action = row.groups()
        if name in rules:
            raise Stop('Duplicate rule name. Inspect the bucket.')
        rules[name] = enabled, prefix, action
        if name == NAME:
            if rules[name] != EXPECTED:
                raise Stop('The deploy export rule differs from the approved rule.')
            continue
        overlaps = prefix == '(all prefixes)' or PREFIX.startswith(prefix) or prefix.startswith(PREFIX)
        # R2's default multipart cleanup does not expire completed exports.
        if overlaps and not re.fullmatch(r'Abort incomplete multipart uploads after \d+ days', action):
            raise Stop('Another lifecycle rule covers the export prefix. Check it before proceeding.')
    return rules


def run(apply):
    if os.environ.get('R2_BACKUP_BUCKET', BUCKET) != BUCKET or os.environ.get('R2_BUCKET') == BUCKET:
        raise Stop('Unexpected bucket settings. Confirm the private deploy destination.')
    before = read_rules()
    if NAME not in before:
        if not apply:
            raise Stop('Deploy export expiry is absent.')
        # add preserves the other rules. Never replace a bucket with a one-rule file.
        lifecycle('add', NAME, PREFIX, '--expire-days', str(DAYS))
        if read_rules() != {**before, NAME: EXPECTED}:
            raise Stop('Lifecycle readback differs. Inspect the bucket before retrying.')
    print(f'Verified {BUCKET}/{PREFIX} expiry at {DAYS} days.')


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument('--check', action='store_true', help='owner only, verify lifecycle settings')
    mode.add_argument('--apply', choices=[BUCKET], help='owner only, add the rule if absent, then verify')
    args = parser.parse_args(argv)
    if not (args.check or args.apply):
        print(json.dumps(expire(NAME, PREFIX, DAYS), indent=2))
        return 0
    try:
        run(bool(args.apply))
    except Stop as error:
        print(error, file=sys.stderr)
        return 1
    return 0


if __name__ == '__main__':
    sys.exit(main())
