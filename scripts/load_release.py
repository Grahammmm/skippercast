#!/usr/bin/env python3
"""Make a folder hold exactly the live release of a feed, so a build goes on from what the site serves.

    python scripts/load_release.py <conditions|forecasts> <folder> [--stale <folder> ...]

Reads the release pointer and its file list from the feed bucket, fetches what the folder lacks, removes what the
release doesn't have, and checks every file against its hash. It notes the release in <folder>.release; the site
makes a new one live only when it was built on the one that is live (scripts/publish_r2.py, server/feed-lease.ts).
So a computer that takes over needs nothing from the other one, and one that comes back can't go on from old files.

--stale: working folders of earlier builds, removed when the live release was not the one this folder held. Else a
region that can't be read this time would be published again from days-old files.

Without credentials it leaves the folder as it is.
"""
import argparse
import hashlib
import json
import os
from pathlib import Path, PurePosixPath
import re
import shutil
import sys
from concurrent.futures import ThreadPoolExecutor

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from scripts.publish_r2 import CURRENT, LEASED, client, note, scan  # noqa: E402


def safe(name):
    path = PurePosixPath(name)
    return bool(name) and not path.is_absolute() and not any(part in ('..', '.git') or part.startswith('.r2-') for part in path.parts)


def load(s3, bucket, prefix, folder):
    """Returns True when the folder had to be changed. Raises when the release can't be read whole."""
    folder = Path(folder)
    folder.mkdir(parents=True, exist_ok=True)
    try:
        pointer = json.loads(s3.get_object(Bucket=bucket, Key=f'{prefix}/{CURRENT}')['Body'].read())
    except s3.exceptions.NoSuchKey:
        note(folder, '')
        return False
    generation = pointer.get('generation', '')
    if pointer.get('schema_version') != 1 or not re.fullmatch('[a-f0-9]{64}', generation):
        raise ValueError(f'Invalid release pointer for {prefix}')
    body = s3.get_object(Bucket=bucket, Key=f'{prefix}/.r2-releases/{generation}.json')['Body'].read()
    if hashlib.sha256(body).hexdigest() != generation:
        raise ValueError(f'The file list of the live {prefix} release is damaged')
    files = json.loads(body)['files']
    if not all(safe(name) for name in files):
        raise ValueError(f'The live {prefix} release names a file outside its folder')
    here = scan(folder)
    for name in here.keys() - files.keys():
        (folder / name).unlink()

    def fetch(name):
        data = s3.get_object(Bucket=bucket, Key=f'{prefix}/.r2-objects/{files[name]}')['Body'].read()
        if hashlib.sha256(data).hexdigest() != files[name]:
            raise ValueError(f'{prefix}/{name} is damaged in the store')
        target = folder / name
        target.parent.mkdir(parents=True, exist_ok=True)
        part = target.with_name(target.name + '.part')
        part.write_bytes(data)
        part.replace(target)

    wanted = sorted(name for name, sha in files.items() if here.get(name) != sha)
    with ThreadPoolExecutor(max_workers=16) as pool:
        list(pool.map(fetch, wanted))
    note(folder, generation)
    print(f'{prefix}: release {generation[:12]}, {len(wanted)} of {len(files)} files fetched, {len(here.keys() - files.keys())} removed')
    return here != files


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument('prefix', choices=sorted(LEASED))
    parser.add_argument('folder', type=Path)
    parser.add_argument('--stale', type=Path, action='append', default=[])
    parser.add_argument('--bucket', default=os.environ.get('R2_BUCKET', 'skippercast-feeds'))
    args = parser.parse_args(argv)
    token, account = os.environ.get('CLOUDFLARE_API_TOKEN'), os.environ.get('CLOUDFLARE_ACCOUNT_ID')
    if not token or not account:
        args.folder.mkdir(parents=True, exist_ok=True)
        print(f'R2 not configured; {args.folder} stays as it is.')
        return
    if load(client(token, account), args.bucket, args.prefix, args.folder):
        for folder in args.stale:
            shutil.rmtree(folder, ignore_errors=True)


if __name__ == '__main__':
    main()
