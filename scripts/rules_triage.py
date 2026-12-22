"""Turn each new change to an official rules page into one review bundle. No model is called.

The daily job already reads every cited page and publishes whether it still matches the reviewed
copy. This reads those published receipts, keeps a copy of each approved page (so a later change
has an old text to set beside the new one), and writes a bundle the first time a changed page is
seen: old text, new text, their difference, what it affects and, for the groundfish page, what the
table reader makes of it. Pages are requested only when a copy is missing, one at a time.

    python scripts/rules_triage.py --archive var/rules-archive
"""
import argparse
from datetime import datetime, timedelta, timezone
from difflib import unified_diff
import json
from pathlib import Path
import shutil
import sys
import tempfile
import time

from skippercast.pipeline import cdfw_groundfish
from skippercast.pipeline.collect import Client, source
from skippercast.pipeline.regulation_review import jurisdiction_files, keeping_client
from skippercast.pipeline.regulations import watch_jobs
from skippercast.platform.contracts import REPO, atomic_json

FEED = 'https://skippercast.com/feeds/data'
PAUSE_SECONDS = 5
STALE_RECEIPT = timedelta(hours=72)


def fetch_page(watch, source_id, folder, now):
    """Read one cited document into ``folder`` and return its hash, or None when the read failed."""
    job = watch_jobs({source_id: watch})[0]
    record = source(*job, now=now, client_factory=keeping_client(folder, source_id))
    return record['data']['content_sha256'] if record['status'] == 'ok' else None


def fetch_receipt(region, now):
    return Client(now).get(f'{FEED}/regions/{region}/regulations-health.json', as_json=True)


def _keep(archive, watch, source_id, fetch, now):
    with tempfile.TemporaryDirectory() as folder:
        digest = fetch(watch, source_id, Path(folder), now)
        if digest:
            target = archive / 'pages' / digest
            target.mkdir(parents=True, exist_ok=True)
            for saved in Path(folder).glob(source_id + '.*'):
                shutil.copyfile(saved, target / ('page' + saved.suffix))
    return digest


def _text(archive, digest):
    path = archive / 'pages' / str(digest) / 'page.txt'
    return path.read_text() if path.is_file() else None


def _html(archive, digest):
    path = archive / 'pages' / str(digest) / 'page.html'
    return path.read_text() if path.is_file() else None


def read_state(jurisdictions, receipt, now):
    """Every cited document as today's receipts report it, keyed by URL, plus what could not be read."""
    documents, problems = {}, []
    for ident, jurisdiction, registry in jurisdictions:
        checks, affected = {}, {}
        for region in registry.get('reviewed_regions', []):
            try:
                data = receipt(region['id'], now)
                checked = datetime.fromisoformat(data['checked_at'].replace('Z', '+00:00'))
                if now - checked > STALE_RECEIPT:
                    problems.append(f"{region['id']}: daily check is {int((now - checked).total_seconds() // 3600)} h old")
                for source_id, check in data['checks'].items():
                    if check['status'] != 'out-of-scope' and checks.get(source_id, {}).get('status') != 'changed':
                        checks[source_id] = check
                for kind in ('species', 'areas'):
                    for row in data[kind].values():
                        for source_id in row['required_sources']:
                            affected.setdefault(source_id, set()).add(f"{region['id']}: {row['name']}")
            except Exception as error:  # an unread receipt is reported, never taken as "unchanged"
                problems.append(f"{region['id']}: receipt unreadable ({type(error).__name__})")
        for source_id, spec in registry['sources'].items():
            check = checks.get(source_id)
            if not check:
                continue
            row = documents.setdefault(spec['url'], {
                'watch': jurisdiction['watches'][source_id], 'source_id': source_id, 'approved': set(),
                'changed': set(), 'matching': set(), 'used_by': [], 'affected': set(), 'registries': []})
            approved = spec.get('approved_content_sha256')
            if approved:
                row['approved'].add(approved)
                if check['status'] == 'unchanged':
                    row['matching'].add(approved)  # today's page is the approved one, so it can be copied
            if check['status'] == 'changed' and check.get('content_sha256') != approved:
                row['changed'].add(check['content_sha256'])
                row['used_by'].append(f'{ident}:{source_id}')
                row['affected'] |= affected.get(source_id, set())
                row['registries'].append(registry)
            elif approved and check['status'] in ('unavailable', 'identity-mismatch', 'normalization-mismatch'):
                problems.append(f"{ident}:{source_id}: {check['status']}")
    return documents, problems


def triage(jurisdictions, archive, now, receipt=fetch_receipt, fetch=fetch_page, pause=time.sleep):
    documents, problems = read_state(jurisdictions, receipt, now)
    fetched, bundles = 0, []
    for url, row in sorted(documents.items()):
        new = {d for d in row['changed'] if not (archive / 'proposals' / d[:16]).is_dir()}
        if any(not (archive / 'pages' / d).is_dir() for d in new | row['matching']):
            pause(PAUSE_SECONDS if fetched else 0)
            fetched += 1
            if not _keep(archive, row['watch'], row['source_id'], fetch, now):
                problems.append(f'{url}: could not be fetched for its copy')
        for digest in sorted(new):
            if not (archive / 'pages' / digest).is_dir():
                continue  # the page moved on since the receipt; tomorrow's receipt names the new copy
            old = next((t for t in (_text(archive, d) for d in sorted(row['approved'])) if t is not None), None)
            latest = _text(archive, digest)
            folder = archive / 'proposals' / digest[:16]
            folder.mkdir(parents=True)
            if old is not None:
                (folder / 'old.txt').write_text(old)
            if latest is not None:
                (folder / 'new.txt').write_text(latest)
            if old is not None and latest is not None:
                (folder / 'diff.txt').write_text('\n'.join(unified_diff(
                    old.splitlines(), latest.splitlines(), 'approved', 'today', lineterm='')) + '\n')
            meta = {'url': url, 'content_sha256': digest, 'used_by': sorted(set(row['used_by'])),
                    'affected': sorted(row['affected']), 'approved_copy': old is not None,
                    'found_at': now.isoformat(timespec='seconds')}
            page = _html(archive, digest)
            if row['source_id'] == cdfw_groundfish.SOURCE_ID and page:
                meta['groundfish_tables'] = {r['jurisdiction_id']: cdfw_groundfish.assess(r, page)
                                             for r in row['registries']}
            atomic_json(folder / 'meta.json', meta, indent=2)
            bundles.append(str(folder))
    return {'documents': len(documents), 'changed': sum(bool(r['changed']) for r in documents.values()),
            'fetched': fetched, 'new_bundles': bundles, 'problems': problems, 'model_calls': 0}


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--archive', type=Path, required=True)
    parser.add_argument('--root', type=Path, default=REPO)
    args = parser.parse_args(argv)
    jurisdictions = []
    for path in sorted((args.root / 'jurisdictions').glob('*.json')):
        jurisdiction, registry, _ = jurisdiction_files(path.stem, args.root)
        jurisdictions.append((path.stem, jurisdiction, registry))
    result = triage(jurisdictions, args.archive, datetime.now(timezone.utc))
    print(json.dumps(result, indent=1))
    return 1 if result['problems'] else 0


if __name__ == '__main__':
    sys.exit(main())
