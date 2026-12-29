#!/usr/bin/env python3
"""Mirror a published feed directory to Cloudflare R2, uploading only changes.

    python scripts/publish_r2.py <local-dir> <prefix>      # e.g. var/live-published conditions
    python scripts/publish_r2.py var/runs runs             # run manifests (upload only, never delete)

Conditions, data and forecasts use immutable SHA-256 objects plus one atomic
current-release pointer. The Worker resolves ordinary /feeds/<prefix>/<path>
URLs through that snapshot; a request-scoped reader pins forecast manifest and
tiles together. New and reused objects and the snapshot are read back before the
conditional pointer update. Failed or competing uploads never expose partial
releases. For conditions and forecasts this script stops before the pointer: the site moves it, and only for
the computer that holds the lease (server/feed-lease.ts). Previous bytes and legacy stable keys remain available for rollback;
this migration does not garbage-collect historical objects. Tiles retain their
separate screened publication contract and legacy change-indexed mirror.

Without CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID this does nothing, so
pipelines keep working before R2 is set up. With credentials, any upload error
exits non-zero: the Worker serves R2 first, so a failed upload means users see
the last committed release and the publishing job must go red. A lost final
acknowledgment can leave a complete new release; retry detects it as unchanged. S3 credentials are derived from
the API token as Cloudflare documents: access key = token id, secret =
SHA-256 of the token value.

Run manifests (`var/runs/<job>/<run_id>.json`, skippercast.runs) go to
`runs/<job>/<run_id>.json` through upload_run_manifests(): each is checked,
uploaded and read back, and nothing under runs/ is ever deleted here (expiry is
an R2 lifecycle rule), because a runner only holds its own run's manifests.
"""
import argparse
from concurrent.futures import ThreadPoolExecutor
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tarfile
from urllib.request import Request, urlopen

INDEX = '.r2-sync.json'
CURRENT = '.r2-current.json'
SNAPSHOT_PREFIXES = {'conditions', 'data', 'forecasts'}
LEASED = {'conditions', 'forecasts'}  # built on our own computers; the site makes their releases live
RUNS_FILE = 'model-runs.json'  # which model run is behind each forecast of a release; the site compares it with the live one
REFUSED = 3  # exit status: the site refused the release
RUN_FILE = re.compile(r'^[a-z][a-z0-9-]{1,63}/[A-Za-z0-9][A-Za-z0-9_.-]{0,127}\.json$')
POINTER = re.compile(r'(^|/)(latest|index|manifest|status|health|intelligence-health|habitat-health)[^/]*\.json$')
TYPES = {'.json': 'application/json', '.geojson': 'application/json', '.md': 'text/markdown; charset=utf-8',
         '.pmtiles': 'application/octet-stream', '.gpx': 'application/gpx+xml', '.html': 'text/html; charset=utf-8'}


RESERVED_PREFIXES = ('tiles/relief',)  # E2E-13: only the relief publisher (E2E-12b) may write here


def refuse_reserved(prefix, local=()):
    """Raise if `prefix`, or any key it would write (prefix/key), is under a reserved prefix."""
    for key in [''] + list(local):
        full = f'{str(prefix).strip("/")}/{key}'.replace('//', '/').rstrip('/')
        for reserved in RESERVED_PREFIXES:
            if full == reserved or full.startswith(reserved + '/'):
                raise SystemExit(f'refusing to write {full or prefix}: {reserved}/ is reserved for the relief publisher')


def stream_digest(handle):
    h = hashlib.sha256()
    for block in iter(lambda: handle.read(1 << 20), b''):
        h.update(block)
    return h.hexdigest()


def digest(path):
    with open(path, 'rb') as handle:
        return stream_digest(handle)


def publishable(path):
    return '.git' not in path.parts and path.name != INDEX


def scan(root):
    root = Path(root)
    return {p.relative_to(root).as_posix(): digest(p) for p in sorted(root.rglob('*'))
            if publishable(p.relative_to(root)) and p.is_file()}


def archive_inventory(path):
    """Hash the file inventory from the archive, independently of extraction."""
    files = {}
    with tarfile.open(path, 'r:') as archive:
        for member in archive:
            if member.isdir() or not publishable(Path(member.name)):
                continue
            if not member.isfile() or member.name in files:
                raise ValueError(f'Unexpected member in branch archive: {member.name!r}')
            source = archive.extractfile(member)
            if source is None:
                raise ValueError(f'Unreadable member in branch archive: {member.name!r}')
            with source:
                files[member.name] = stream_digest(source)
    return files


def archive_commit(path):
    """Read the commit Git embedded in the tar, not a later worktree HEAD."""
    with open(path, 'rb') as archive:
        result = subprocess.run(['git', 'get-tar-commit-id'], stdin=archive, cwd='/',
                                capture_output=True, text=True, check=True, timeout=30)
    commit = result.stdout.strip()
    if not re.fullmatch(r'[0-9a-f]{40}|[0-9a-f]{64}', commit):
        raise ValueError('Invalid commit in feed branch archive')
    return commit


def current_commit(worktree, branch):
    ref = f'refs/heads/{branch}'
    result = subprocess.run(['git', '-C', worktree, 'ls-remote', '--exit-code', 'origin', ref],
                            capture_output=True, text=True, check=True, timeout=30)
    commit, sep, name = result.stdout.rstrip('\n').partition('\t')
    if not sep or name != ref or not re.fullmatch(r'[0-9a-f]{40}|[0-9a-f]{64}', commit):
        raise ValueError(f'Invalid response for the origin {branch} branch')
    return commit


def plan(local, remote):
    """(uploads data-first then pointers, deletions) between two {path: sha} maps."""
    changed = [k for k, v in local.items() if remote.get(k) != v]
    uploads = sorted(k for k in changed if not POINTER.search(k)) + sorted(k for k in changed if POINTER.search(k))
    return uploads, sorted(set(remote) - set(local))


def cache_control(key):
    return 'public, max-age=60' if POINTER.search(key) else 'public, max-age=300'


def token_id(token, account):
    for url in ('https://api.cloudflare.com/client/v4/user/tokens/verify',
                f'https://api.cloudflare.com/client/v4/accounts/{account}/tokens/verify'):
        try:
            with urlopen(Request(url, headers={'Authorization': f'Bearer {token}'}), timeout=20) as response:
                body = json.load(response)
            if body.get('success') and body.get('result', {}).get('id'):
                return body['result']['id']
        except Exception:
            continue
    raise RuntimeError('could not verify CLOUDFLARE_API_TOKEN; check it is active and has R2 edit permission')


def client(token, account):
    import boto3
    from botocore.config import Config
    return boto3.client('s3', endpoint_url=f'https://{account}.r2.cloudflarestorage.com', region_name='auto',
                        aws_access_key_id=token_id(token, account),
                        aws_secret_access_key=hashlib.sha256(token.encode()).hexdigest(),
                        config=Config(retries={'max_attempts': 6, 'mode': 'adaptive'},
                                      request_checksum_calculation='when_required',
                                      response_checksum_validation='when_required'))


class Refused(RuntimeError):
    """The site keeps the live release. What was uploaded stays unused."""


def note(folder, generation):
    """Remember which release a folder holds, beside it."""
    Path(f'{folder}.release').write_text(generation)


def noted(folder):
    path = Path(f'{folder}.release')
    return path.read_text().strip() if path.is_file() else ''


def model_runs(tree, prefix):
    """{forecast: epoch seconds of the model run behind it}, read from the files of a release."""
    runs = {}
    if prefix == 'forecasts':
        for path in sorted(Path(tree).glob('*/manifest.json')):
            runs[path.parent.name] = json.loads(path.read_text())['cycle']
    else:
        for path in sorted(Path(tree).glob('regions/*/intelligence.json')):
            for model, row in (json.loads(path.read_text()).get('forecast') or {}).get('models', {}).items():
                run = (row.get('meta') or {}).get('last_run_initialisation_time')
                if isinstance(run, (int, float)):
                    runs[f'{path.parent.name}/{model}'] = run
    return runs


def ask_site(prefix, folder, environ=None, ask=None, sleep=None):
    """The commit of a leased prefix: a function that asks the site to make a release live, or None without a lease."""
    sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'src'))
    from skippercast import feed_host
    environ = os.environ if environ is None else environ
    lease = environ.get('FEED_LEASE', '')
    if feed_host.settings(environ) is None or not lease.isdigit():
        return None
    import time
    ask, sleep = ask or feed_host.ask, sleep or time.sleep

    def commit(generation):
        body = {'prefix': prefix, 'generation': generation, 'base': noted(folder), 'lease': int(lease)}
        for tries in range(3):
            try:
                status, answer = ask('/api/feed-hosts/commit', body, environ)
                break
            except (OSError, ValueError) as error:
                # It may be live all the same. The site says yes to a release that already is.
                if tries == 2:
                    raise
                print(f'::warning title=R2 publish::{prefix}: no answer ({type(error).__name__}); asking again')
                sleep(10)
        if status != 200:
            raise Refused(f"{prefix} release {generation[:12]} refused: {answer.get('why')} {answer.get('detail') or ''}".rstrip())
        note(folder, generation)
    return commit


def main():
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument('source')
    parser.add_argument('prefix', choices=['conditions', 'data', 'forecasts', 'tiles', 'runs'])
    parser.add_argument('--bucket', default=os.environ.get('R2_BUCKET', 'skippercast-feeds'))
    parser.add_argument('--branch-archive', help='Require staged files to match this committed feed tar')
    parser.add_argument('--branch-worktree', help='Worktree whose origin holds the feed branch')
    args = parser.parse_args()
    refuse_reserved(args.prefix)
    token, account = os.environ.get('CLOUDFLARE_API_TOKEN'), os.environ.get('CLOUDFLARE_ACCOUNT_ID')
    if not token or not account:
        print(f'R2 not configured (no CLOUDFLARE_API_TOKEN / CLOUDFLARE_ACCOUNT_ID); skipped {args.prefix}.')
        return
    options = {}
    if args.prefix in LEASED:
        options['commit'] = ask_site(args.prefix, args.source)
        if options['commit'] is None:
            print(f'This computer has no lease (FEED_HOST_NAME, FEED_HOST_KEY, FEED_LEASE); skipped {args.prefix}.')
            return
        runs = json.dumps({'schema_version': 1, 'runs': model_runs(args.source, args.prefix)}, sort_keys=True)
        (Path(args.source) / RUNS_FILE).write_text(runs + '\n')
    if args.prefix == 'data':
        if not args.branch_archive or not args.branch_worktree:
            parser.error(f'{args.prefix} requires --branch-archive and --branch-worktree')
        options['branch_source'] = (args.branch_worktree, archive_commit(args.branch_archive))
    if args.branch_archive is not None:
        if args.prefix != 'data':
            parser.error('--branch-archive is only used for the data feed')
        inventory = archive_inventory(args.branch_archive)
        if not inventory or scan(args.source) != inventory:
            raise ValueError('Staged feed files do not match the branch archive; upload skipped')
        options['inventory'] = inventory
    s3 = client(token, account)
    if args.prefix == 'runs':
        print(upload_run_manifests(s3, args.bucket, args.source))
    else:
        print(sync(s3, args.bucket, args.source, args.prefix, **options))


def run_manifest_keys(root):
    """{local path: R2 key} for every <job>/<run_id>.json under root; rejects anything else."""
    sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'src'))
    from skippercast.platform.contracts import read_json
    from skippercast.runs import validate
    root, keys = Path(root), {}
    if not root.is_dir():
        return keys
    for path in sorted(p for p in root.rglob('*') if p.is_file()):
        relative = path.relative_to(root).as_posix()
        if not RUN_FILE.fullmatch(relative):
            raise ValueError(f'Not a run manifest path (<job>/<run_id>.json): {relative}')
        document = validate(read_json(path))
        if document['job'] != relative.split('/')[0]:
            raise ValueError(f'Run manifest job {document["job"]!r} does not match its folder: {relative}')
        keys[path] = f'runs/{relative}'
    return keys


def upload_run_manifests(s3, bucket, root):
    """Upload each run manifest under root to runs/<job>/<file>, then read back its size. Never deletes."""
    keys = run_manifest_keys(root)
    for path, key in keys.items():
        body = path.read_bytes()
        s3.put_object(Bucket=bucket, Key=key, Body=body, ContentType='application/json',
                      CacheControl='no-store')
        stored = s3.head_object(Bucket=bucket, Key=key).get('ContentLength')
        if stored != len(body):
            raise RuntimeError(f'R2 read-back mismatch for {key}: {stored} != {len(body)} bytes')
    return f'R2 {bucket}/runs: {len(keys)} run manifest(s) uploaded and verified.'


def sync_legacy(s3, bucket, source, prefix):
    """Upload changed files (data first, pointers last), delete removed ones, store the index."""
    index_key = f'{prefix}/{INDEX}'
    local = scan(source)
    refuse_reserved(prefix, local)
    try:
        remote = json.loads(s3.get_object(Bucket=bucket, Key=index_key)['Body'].read())
    except s3.exceptions.NoSuchKey:
        remote = {}
    uploads, deletions = plan(local, remote)
    refuse_reserved(prefix, deletions)
    data_files = [k for k in uploads if not POINTER.search(k)]
    pointers = [k for k in uploads if POINTER.search(k)]

    def put(key):
        path = Path(source) / key
        s3.put_object(Bucket=bucket, Key=f'{prefix}/{key}', Body=path.read_bytes(),
                      ContentType=TYPES.get(path.suffix, 'application/octet-stream'), CacheControl=cache_control(key))

    with ThreadPoolExecutor(max_workers=16) as pool:
        list(pool.map(put, data_files))
        list(pool.map(put, pointers))
    failed = set()
    for start in range(0, len(deletions), 1000):
        chunk = deletions[start:start + 1000]
        result = s3.delete_objects(Bucket=bucket,
                                   Delete={'Objects': [{'Key': f'{prefix}/{k}'} for k in chunk], 'Quiet': True})
        failed.update(error['Key'] for error in result.get('Errors', []))
    # Quiet mode reports only failures. Drop successfully deleted entries so a
    # later sync uploads a restored file even if its contents haven't changed.
    pending = {k: remote[k] for k in deletions if f'{prefix}/{k}' in failed}
    s3.put_object(Bucket=bucket, Key=index_key, Body=json.dumps({**local, **pending}).encode(),
                  ContentType='application/json')
    if failed:
        raise RuntimeError(f'R2 {bucket}/{prefix}: failed to delete {len(failed)} stale keys; retained for retry')
    return (f'R2 {bucket}/{prefix}: {len(uploads)} uploaded ({len(pointers)} pointers last), '
            f'{len(deletions)} removed, {len(local) - len(uploads)} unchanged.')


def snapshot_bytes(files):
    """Canonical, content-addressed snapshot. Independent of run order or clocks."""
    body = json.dumps({'schema_version': 1, 'files': files}, sort_keys=True, separators=(',', ':')).encode()
    return body, hashlib.sha256(body).hexdigest()


def immutable_object(s3, bucket, key, body, **metadata):
    """Read or create once. A delayed absence response must never permit overwrite."""
    try:
        return s3.get_object(Bucket=bucket, Key=key)
    except s3.exceptions.NoSuchKey:
        try:
            s3.put_object(Bucket=bucket, Key=key, Body=body, IfNoneMatch='*', **metadata)
        except Exception as error:
            if getattr(error, 'response', {}).get('ResponseMetadata', {}).get('HTTPStatusCode') not in (409, 412):
                raise
            # Another creator won. Verify its stored bytes at the caller; a
            # conflict with no readable winner fails safely rather than retrying PUT.
        return s3.get_object(Bucket=bucket, Key=key)


def sync(s3, bucket, source, prefix, *, inventory=None, branch_source=None, commit=None):
    """Publish one verified immutable snapshot, then CAS its sole mutable pointer.

    Tiles retain their separate screened publication contract. Old stable keys,
    snapshots and blobs are preserved: migration and rollback never delete data.
    A leased prefix needs `commit`, which asks the site to move the pointer.
    """
    refuse_reserved(prefix)
    if prefix not in SNAPSHOT_PREFIXES:
        return sync_legacy(s3, bucket, source, prefix)
    if (prefix in LEASED) != (commit is not None):
        raise ValueError(f'{prefix}: only the site moves the pointer of {sorted(LEASED)}')
    if commit is not None:
        return sync_snapshot(s3, bucket, source, prefix, None, None, inventory=inventory, commit=commit)
    # One shared retry budget for the daily data publish, not one per object.
    retried = False

    def attempt(operation):
        nonlocal retried
        try:
            return operation()
        except Exception as error:
            if prefix != 'data' or retried or not transport_error(error):
                raise
            retried = True
            print('::warning title=R2 publish::Transport error; retrying data snapshot once in 5 seconds')
            import time
            time.sleep(5)
            return operation()

    def read_current():
        try:
            prior = s3.get_object(Bucket=bucket, Key=f'{prefix}/{CURRENT}')
            pointer = json.loads(prior['Body'].read())
            if pointer.get('schema_version') != 1 or not re.fullmatch('[a-f0-9]{64}', pointer.get('generation', '')):
                raise ValueError('Invalid current R2 release; refusing to overwrite it')
            return prior['ETag'], pointer
        except s3.exceptions.NoSuchKey:
            return None, None

    expected, pointer = attempt(read_current)
    # Freeze the original CAS baseline across retries. Never rebase onto a
    # concurrent release, even after a lost acknowledgment of our own commit.
    return attempt(lambda: sync_snapshot(s3, bucket, source, prefix, expected, pointer,
                                         inventory=inventory, branch_source=branch_source))


def transport_error(error):
    """Only connection/TLS/timeouts, never HTTP, validation, auth or CAS errors."""
    import ssl
    from botocore import exceptions as boto_errors
    from urllib3 import exceptions as http_errors
    return isinstance(error, (ssl.SSLError, TimeoutError, ConnectionError,
                              boto_errors.ConnectionError, boto_errors.ReadTimeoutError,
                              http_errors.SSLError, http_errors.ProtocolError,
                              http_errors.TimeoutError))


def sync_snapshot(s3, bucket, source, prefix, expected, pointer, *, inventory=None, branch_source=None, commit=None):
    """Publish against the caller's frozen current-release baseline."""
    pointer_key = f'{prefix}/{CURRENT}'
    # Keep the verified branch inventory even on retry; do not replace it with
    # a later scan that could silently drop a path. put_blob rechecks the bytes.
    local = scan(source) if inventory is None else inventory
    if not local:
        raise ValueError('Refusing to publish an empty snapshot')
    if any(any(part.startswith('.r2-') for part in Path(key).parts) for key in local):
        raise ValueError('Snapshot contains reserved R2 publication paths')
    body, generation = snapshot_bytes(local)
    # Each unique byte string has one immutable key, even when several paths share it.
    paths = {sha: Path(source) / key for key, sha in local.items()}

    def put_blob(item):
        sha, path = item
        data = path.read_bytes()
        if hashlib.sha256(data).hexdigest() != sha:
            raise RuntimeError('Source changed during publication; current release unchanged')
        key = f'{prefix}/.r2-objects/{sha}'
        # Conditional creation protects even a delayed GET-miss followed by
        # another publisher's completed write and read-back.
        stored = immutable_object(s3, bucket, key, data,
                                  ContentType=TYPES.get(path.suffix, 'application/octet-stream'),
                                  CacheControl='public, max-age=31536000, immutable', Metadata={'sha256': sha})
        # Metadata and length are not proof of successful prior verification:
        # a failed read-back can leave a same-length poisoned object behind.
        # Reuse only after verifying the actual bytes, including no-op retries.
        with stored['Body'] as stream:
            digest_read = hashlib.sha256()
            for block in iter(lambda: stream.read(1 << 20), b''):
                digest_read.update(block)
        if digest_read.hexdigest() != sha:
            raise RuntimeError(f'R2 read-back hash mismatch: {key}; current release unchanged')
        return sha

    with ThreadPoolExecutor(max_workers=16) as pool:
        verified = len(list(pool.map(put_blob, paths.items())))
    snapshot_key = f'{prefix}/.r2-releases/{generation}.json'
    stored_snapshot = immutable_object(s3, bucket, snapshot_key, body, ContentType='application/json', CacheControl='no-store')
    if stored_snapshot['Body'].read() != body:
        raise RuntimeError('R2 snapshot read-back mismatch; current release unchanged')
    if commit is not None:
        commit(generation)
        return f'R2 {bucket}/{prefix}: snapshot {generation} is live, {verified} immutable objects verified, {len(local)} paths.'
    release = {'schema_version': 1, 'generation': generation}
    if branch_source is not None:
        worktree, commit = branch_source
        # Read origin AFTER capturing the pointer's CAS baseline. A writer
        # that promoted before that read must already be reflected in Git;
        # a later promotion invalidates our frozen ETag, even for equal bytes.
        if current_commit(worktree, prefix) != commit:
            return f'R2 {bucket}/{prefix}: commit {commit} superseded on origin; promotion skipped.'
        release['source_commit'] = commit
    if (pointer and pointer['generation'] == generation
            and (branch_source is None or pointer.get('source_commit') == release['source_commit'])):
        return f'R2 {bucket}/{prefix}: snapshot {generation} unchanged; all object and snapshot bytes verified.'
    # Bind the source in the private pointer BODY, not object metadata, so a
    # newer Git commit with identical feed bytes still changes the CAS validator.
    current = json.dumps(release, separators=(',', ':')).encode()
    # R2 supports conditional PutObject. A concurrent publisher must fail, never
    # silently supersede a release committed since this publisher started.
    condition = {'IfMatch': expected} if expected else {'IfNoneMatch': '*'}
    s3.put_object(Bucket=bucket, Key=pointer_key, Body=current, ContentType='application/json',
                  CacheControl='no-store', **condition)
    if s3.get_object(Bucket=bucket, Key=pointer_key)['Body'].read() != current:
        raise RuntimeError('R2 current release changed after commit; recheck before retrying')
    return (f'R2 {bucket}/{prefix}: snapshot {generation}, {verified} immutable objects verified (created only when absent), '
            f'{len(local)} paths committed atomically; previous data retained.')


def run():
    """Exit status for the command line: 0 when synced or not configured, REFUSED when the site said no, 1 on any upload error."""
    try:
        main()
    except SystemExit:
        raise
    except Refused as error:
        print(f'::error title=R2 publish refused::{str(error)[:300]}')
        return REFUSED
    except Exception as error:  # R2 is what the site serves: a failed upload must fail the job
        print(f'::error title=R2 publish failed::{type(error).__name__}: {str(error)[:300]}')
        return 1
    return 0


if __name__ == '__main__':
    sys.exit(run())
