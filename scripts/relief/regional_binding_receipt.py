"""Replay held regional inputs against a separately pinned custodian preflight.

The index uses the saved preflight format: regions[REGION][role] and
shared.basemap each contain {path, want, ok}; require affirmative row and
region preflight flags but never trust cached observations instead of hashing.
Supply the index digest from the independent handoff, never from the inputs
being tested. Index inclusion is not approval. Consult the original scoped
rights and verifier dispositions before use. Never stages data or runs GDAL.

Produce: python scripts/relief/regional_binding_receipt.py REGION --root DIR
  --index FILE --index-sha256 PIN --write-receipt NEW_LOCAL_FILE
Verifier: same command with --verify-receipt FILE (independently replay).
Run under the map host's normal I/O guards on real files. Output is evidence
only, not a runner allowance. The audit and manifest are rehashed; the NORM
cache itself is deliberately NOT opened, nor are held native sources.
"""
import argparse
import datetime
import hashlib
import json
import os
from tempfile import TemporaryDirectory
from pathlib import Path
import re
import sys


ROLES = ('coarse', 'coarse_receipt', 'water', 'water_receipt', 'census',
         'norm_manifest', 'selector_audit', 'basemap')
JSON_ROLES = {'coarse_receipt', 'water_receipt', 'norm_manifest', 'selector_audit', 'census'}


def require(condition, message):
    if not condition:
        raise ValueError(message)


def unique(pairs):
    obj = dict(pairs)
    require(len(obj) == len(pairs), 'ambiguous duplicate JSON key')
    return obj


def checked_json(path, expected):
    data = path.read_bytes()
    require(hashlib.sha256(data).hexdigest() == expected, f'{path.name}: changed bytes')
    value = json.loads(data, object_pairs_hook=unique)
    require(isinstance(value, dict), f'{path.name}: expected object')
    return value


def replay(region, root, index, pin):
    require(re.fullmatch(r'[a-z0-9]+(?:-[a-z0-9]+)*', region), 'invalid region')
    require(re.fullmatch('[0-9a-f]{64}', pin), 'invalid index pin')
    root = root.resolve(strict=True)
    require(root.is_dir() and root != root.parent and not root.is_relative_to('/mnt/privatevault'),
            'expected a bounded held-input root')
    index = index.resolve(strict=True)
    require(index.is_file() and not index.is_relative_to('/mnt/privatevault'), 'expected a local handoff index')
    doc = checked_json(index, pin)
    group = doc['regions'].get(region)
    require(isinstance(group, dict), f'{region}: no regional handoff')
    require(group.get('all_ok') is True, f'{region}: incomplete or held handoff')
    files, docs = {}, {}
    for role in ROLES:
        row = (doc['shared'] if role == 'basemap' else group).get(role)
        require(isinstance(row, dict), f'{role}: missing custody row')
        require(row.get('ok') is True, f'{role}: held preflight row')
        expected, raw_path = row.get('want'), row.get('path')
        require(isinstance(expected, str) and re.fullmatch('[0-9a-f]{64}', expected), f'{role}: missing pin')
        require(isinstance(raw_path, str) and Path(raw_path).is_absolute(), f'{role}: expected local path')
        path = Path(raw_path).resolve(strict=True)
        require(path.is_relative_to(root) and not path.is_relative_to('/mnt/privatevault') and path.is_file(),
                f'{role}: not a regular file inside held-input root')
        if role in JSON_ROLES:
            docs[role] = checked_json(path, expected)
        else:
            with path.open('rb') as stream:
                require(hashlib.file_digest(stream, 'sha256').hexdigest() == expected, f'{role}: changed bytes')
        files[role] = {'path': str(path), 'sha256': expected}

    coarse, water = docs['coarse_receipt'], docs['water_receipt']
    require(coarse['region'] == water['region_id'] == region, 'wrong region in producer receipt')
    require(coarse['raster_sha256'] == coarse['rebuild_raster_sha256'] == files['coarse']['sha256'],
            'coarse output/rebuild pin mismatch')
    require(coarse['coarse_source'] == 'noaa-bluetopo' and coarse['licence'], 'missing BlueTopo provenance')
    date = datetime.date.fromisoformat(coarse['coarse_date']).isoformat()
    require(date == group['coarse_date'], 'coarse date mismatch')
    require(water['candidate']['sha256'] == files['water']['sha256'] and water['licence_basis'],
            'water provenance mismatch')
    census, norm, audit = (docs[k] for k in ('census', 'norm_manifest', 'selector_audit'))
    require(census['schema'] == 'sc-map-census/2' and census['summary']['region'] == audit['region'] == region,
            'wrong census version or region')
    require(files['census']['sha256'] == norm['census_sha256'] == audit['census_sha256'], 'NORM census pin mismatch')
    require(norm['norm_root'] == audit['norm_root'] and audit['failures'] == [] and norm['sources']
            and norm['sources'] == audit['sources'], 'NORM manifest/audit disagreement')
    # The nested candidate has the runner's existing format. The receipt itself is
    # deliberately not accepted by --inputs; no automatic promotion from replay.
    candidate = {'schema': 'sc-run-inputs/1', 'region': region, 'norm': norm['norm_root'],
                 'coarse_source': coarse['coarse_source'], 'coarse_date': date,
                 'inputs': {k: files[k] for k in ('coarse', 'water', 'census', 'basemap')}}
    return {'schema': 'sc-regional-binding-replay/1', 'region': region, 'index_sha256': pin,
            'files': files, 'candidate_inputs': candidate, 'scope': 'held files and prior audit only; not run authority'}


def main(argv=None):
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument('region')
    p.add_argument('--root', required=True, type=Path)
    p.add_argument('--index', required=True, type=Path)
    p.add_argument('--index-sha256', required=True)
    output = p.add_mutually_exclusive_group(required=True)
    output.add_argument('--write-receipt', type=Path, help='fresh file in caller-owned scratch')
    output.add_argument('--verify-receipt', type=Path)
    args = p.parse_args(argv)
    try:
        root = args.root.resolve(strict=True)
        dest = args.write_receipt or args.verify_receipt
        require(not dest.resolve().is_relative_to(root) and not dest.resolve().is_relative_to('/mnt/privatevault'),
                'keep receipt outside the held inputs and forbidden root')
        result = replay(args.region, root, args.index, args.index_sha256)
        data = (json.dumps(result, sort_keys=True, indent=2) + '\n').encode()
        if args.write_receipt:
            # Publish only a closed, fully written inode. link() never clobbers a
            # concurrent writer's receipt, unlike rename()/replace() on POSIX.
            with TemporaryDirectory(dir=dest.parent) as stage:
                staged = Path(stage) / 'receipt'
                with staged.open('xb') as stream:
                    require(stream.write(data) == len(data), 'short receipt write')
                    stream.flush()
                    os.fsync(stream.fileno())
                os.link(staged, dest)
        else:
            require(dest.is_file() and dest.read_bytes() == data, 'saved receipt differs from replay')
        print(f'{args.region}: {len(ROLES)} file pins match; receipt {hashlib.sha256(data).hexdigest()}')
        return 0
    except (KeyError, TypeError, AttributeError, ValueError, OSError, RuntimeError) as exc:
        print(f'binding replay refused: {exc}', file=sys.stderr)
        return 1


if __name__ == '__main__':
    raise SystemExit(main())
