"""Read-only lifecycle check for private D1 deploy exports. No arguments prints the rule offline.

Run from the repository root with python3 -B -m scripts.d1_export_lifecycle.
See docs/operations/runbooks/d1-restore.md before using the owner-only --check.
"""
import argparse
from datetime import datetime, timedelta, timezone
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


def listing():
    # Even a named Wrangler add replaces the complete ruleset. A second
    # writer between its GET and PUT can disappear without a trace on readback.
    try:
        result = subprocess.run(
            [str(WRANGLER), 'r2', 'bucket', 'lifecycle', 'list', BUCKET],
            stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
            text=True, check=True, timeout=60,
        )
    except (OSError, subprocess.SubprocessError, UnicodeError):
        raise Stop('Could not confirm the lifecycle listing. Inspect the bucket before retrying.') from None
    return result.stdout


def read_rules():
    # Pinned Wrangler prints labelled records, with no JSON flag. Fail closed
    # on a changed format or a partial list. Never pass parsed text to a command.
    output = listing()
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


def check():
    if os.environ.get('R2_BACKUP_BUCKET', BUCKET) != BUCKET or os.environ.get('R2_BUCKET') == BUCKET:
        raise Stop('Unexpected bucket settings. Confirm the private deploy destination.')
    if NAME not in read_rules():
        raise Stop('Deploy export expiry is absent.')
    print(f'Listing shows {BUCKET}/{PREFIX} expiry at {DAYS} days. Confirm actual expiry separately.')


def unique(pairs):
    fields = dict(pairs)
    if len(fields) != len(pairs):
        raise ValueError
    return fields


def inventory(stream, now=None):
    """Check owner-supplied ListObjectsV2 pages offline. Never open objects."""
    try:
        pages = json.load(stream, object_pairs_hook=unique)
        if not isinstance(pages, list) or not pages:
            raise ValueError
        expired = 0
        keys, cursors = set(), set()
        cursor = None
        if now is None:
            now = datetime.now(timezone.utc)
        cutoff = now - timedelta(days=DAYS)
        for index, page in enumerate(pages):
            more = index + 1 < len(pages)
            if (not isinstance(page, dict) or page['Name'] != BUCKET or page['Prefix'] != PREFIX
                    or page['IsTruncated'] is not more
                    or any(k in page for k in ('StartAfter', 'Delimiter', 'CommonPrefixes', 'NextToken'))
                    or ('ContinuationToken' in page) != (cursor is not None)
                    or page.get('ContinuationToken') != cursor or ('NextContinuationToken' in page) != more):
                raise ValueError
            if more:
                cursor = page['NextContinuationToken']
                if not isinstance(cursor, str) or not cursor.strip() or cursor in cursors:
                    raise ValueError
                cursors.add(cursor)
            rows = page['Contents']
            if (not isinstance(rows, list) or type(page['KeyCount']) is not int
                    or type(page['MaxKeys']) is not int or not 0 < len(rows) == page['KeyCount'] <= page['MaxKeys']):
                raise ValueError
            for row in rows:
                key = row['Key']
                match = re.fullmatch(r'd1/([0-9]{8}T[0-9]{6}Z)-(?:[0-9a-f]{40}|local)\.sql', key)
                if not match or key in keys or type(row['Size']) is not int or row['Size'] < 1:
                    raise ValueError
                keys.add(key)
                stamp = datetime.strptime(match[1], '%Y%m%dT%H%M%SZ').replace(tzinfo=timezone.utc)
                modified = row['LastModified']
                if not re.fullmatch(r'[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(?:\.[0-9]{1,6})?(?:Z|\+00:00)', modified):
                    raise ValueError
                uploaded = datetime.fromisoformat(modified.replace('Z', '+00:00'))
                if not stamp <= uploaded <= now:
                    raise ValueError
                # Re-uploading an older export must not reset its age here.
                expired += stamp <= cutoff
    except (ValueError, KeyError, TypeError, RecursionError, OSError, OverflowError):
        raise Stop('Incomplete or unexpected deploy export inventory. Check the full listing.') from None
    if expired:
        raise Stop(f'{expired} of {len(keys)} listed exports reached {DAYS} days. Confirm removal before relying on expiry.')
    print(f'{now.isoformat()} Checked {len(keys)} listed deploy exports, none reached {DAYS} days. '
          'Verify the live rule, listing coverage and other copies separately.')


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    options = parser.add_mutually_exclusive_group()
    options.add_argument('--check', action='store_true', help='owner only, read the current lifecycle listing')
    options.add_argument('--inventory', action='store_true', help='offline, check owner listing pages on standard input')
    args = parser.parse_args(argv)
    try:
        if args.inventory:
            inventory(sys.stdin)
        elif args.check:
            check()
        else:
            print(json.dumps(expire(NAME, PREFIX, DAYS), indent=2))
    except Stop as error:
        print(error, file=sys.stderr)
        return 1
    return 0


if __name__ == '__main__':
    sys.exit(main())
