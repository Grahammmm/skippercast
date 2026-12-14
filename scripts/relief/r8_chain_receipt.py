#!/usr/bin/env python3
"""Print a read-only R8 chain receipt for one Central region candidate: one line per re-derived pin.

The R8 reviewer reruns the same command and compares the last line. Each line is OK or FAIL and
names the file or object it checked with the SHA-256 this run computed, so any line can be
re-derived by hand. Nothing is written: no release, card, label, comment or file.

  python -B scripts/relief/r8_chain_receipt.py --region R --head SHA --out ROOT [--preview-run N]

Checks, in order: the pointer at the candidate; envelope -> release.json -> qa.json -> every layer,
recomputed from the local review root; the pointer's archive and digest root against those layers;
every staged public object against the hosted draft release (name, size, digest) and the inventory
digest in the R8 form; the shipped chart files against region.json contour_reference, their units,
line levels and source ids; the feet reference pair against hosted main's served pair; the metre
pair against local layers/contours (release_region.py rule); each chart source's credit and link on
dist/sources.html; with --preview-run, the Central preview readback (release_region.py rule).
The last line is 'CHAIN PASS n/n checks; receipt SHA-256 <hex>' over all lines above it, or
'CHAIN FAIL'. Exit 0 pass, 1 any failure, 2 bad arguments.
"""
from __future__ import annotations

import argparse
import hashlib
import html
import json
from pathlib import Path
import sys

sys.dont_write_bytecode = True
if __package__:
    from . import release_region as rr
else:
    sys.path.insert(0, str(Path(__file__).resolve().parent))
    import release_region as rr  # noqa: E402

package, transport, review_chain = rr.package, rr.transport, rr.review_chain
CHARTS = (('depth-contours.geojson', 'metre', 'm', 'depth_m'),
          ('depth-contours-overview.geojson', 'metre_overview', 'm', 'depth_m'),
          ('depth-reference.geojson', 'feet', 'ft', 'depth_ft'),
          ('depth-reference-overview.geojson', 'feet_overview', 'ft', 'depth_ft'))
PRIOR = {'depth-reference.geojson': 'depth-contours.geojson',
         'depth-reference-overview.geojson': 'depth-contours-overview.geojson'}
FAILED = (rr.Refusal, package.ReleaseError, OSError, KeyError, ValueError, TypeError)


def sha(raw: bytes) -> str:
    return hashlib.sha256(raw).hexdigest()


def inventory_digest(rows) -> str:
    """The R8 form: gh's digest verbatim ('sha256:<hex>'), lines sorted, one newline between, none trailing."""
    return sha('\n'.join('\t'.join(map(str, row)) for row in sorted(rows)).encode())


class Receipt:
    def __init__(self):
        self.lines: list[str] = []
        self.failed = 0

    def check(self, name: str, ok: bool, detail: str) -> bool:
        self.lines.append(f'{"OK  " if ok else "FAIL"} {name}: {detail}')
        self.failed += not ok
        return ok

    def guarded(self, name, step):
        """Run one check; a refusal or unreadable input is a FAIL line, never a silent skip."""
        try:
            return step()
        except FAILED as error:
            self.check(name, False, f'{type(error).__name__}: {error}')
            return None

    def finish(self) -> str:
        total = len(self.lines)
        digest = sha(('\n'.join(self.lines) + '\n').encode())
        if self.failed:
            return f'CHAIN FAIL {self.failed}/{total} checks failed; receipt SHA-256 {digest}'
        return f'CHAIN PASS {total}/{total} checks; receipt SHA-256 {digest}'


def pointer_at(receipt, args):
    raw = rr.blob(args.head, f'catalog/relief/{args.region}.json')
    pointer = package.decode_document(raw)
    package.validate_schema(pointer, package.pointer_schema())
    receipt.check('pointer', pointer['region'] == args.region,
                  f'catalog/relief/{args.region}.json at {args.head} SHA-256 {sha(raw)}; generation '
                  f'{pointer["generation"]}, envelope {pointer["envelope_sha256"]}, release {pointer["release_sha256"]}')
    return raw, pointer


def record(receipt, name, root, ref):
    """Recompute one envelope-pinned file; ref is the envelope's {'path','sha256'[, 'bytes']} row."""
    raw = package.artifact_path(root, ref['path']).read_bytes()
    ok = sha(raw) == ref['sha256'] and ref.get('bytes', len(raw)) == len(raw)
    receipt.check(name, ok, f'{ref["path"]} {len(raw)} bytes SHA-256 {sha(raw)} (envelope pins {ref["sha256"]})')
    return raw


def local_chain(receipt, args, pointer):
    root = args.out / args.region
    generation = pointer['generation']
    path = root / 'review' / generation / 'envelope.json'
    raw = path.read_bytes()
    receipt.check('envelope', sha(raw) == pointer['envelope_sha256'],
                  f'{path} SHA-256 {sha(raw)} (pointer pins {pointer["envelope_sha256"]})')
    doc = package.decode_document(raw)
    receipt.check('envelope identity', (doc.get('schema'), doc.get('region'), doc.get('generation')) == (
        review_chain.ENVELOPE_SCHEMA, args.region, generation), f'schema {doc.get("schema")}, region '
        f'{doc.get("region")}, generation {doc.get("generation")}')
    release_raw = record(receipt, 'release.json', root, doc['release'])
    receipt.check('release = pointer', doc['release']['sha256'] == pointer['release_sha256'],
                  f'envelope release {doc["release"]["sha256"]}, pointer release {pointer["release_sha256"]}')
    qa = package.decode_document(record(receipt, 'qa.json', root, doc['qa']))
    failures = qa.get('failures')
    receipt.check('qa verdict', qa.get('status') == 'PASS' and qa.get('release_sha256') == sha(release_raw)
                  and not failures, f'status {qa.get("status")}, quotes release {qa.get("release_sha256")}, '
                  f'{len(failures) if isinstance(failures, list) else 0} failures listed')
    release = package.decode_document(release_raw)
    layers = doc['layers']
    receipt.check('layer list', review_chain.receipts.canonical(layers) == review_chain.receipts.canonical(
        package.release_layers(release)), f'{len(layers)} layers in the envelope equal release.json layers')
    for row in layers:
        actual = package.layer_record(root, row['path'])
        receipt.check('layer', actual == row, f'{row["path"]} {actual["bytes"]} bytes SHA-256 {actual["sha256"]}'
                      f' (envelope pins {row["bytes"]} bytes {row["sha256"]})')
    by_path = {row['path']: row for row in layers}
    archive, root_row = by_path[package.ARCHIVE], by_path[package.DIGEST_ROOT]
    receipt.check('pointer archive', (pointer['sha256'], pointer['bytes']) == (archive['sha256'], archive['bytes']),
                  f'pointer {pointer["bytes"]} bytes {pointer["sha256"]} = layer {package.ARCHIVE}')
    receipt.check('pointer digest root', pointer['digest_root_sha256'] == release['digest_root_sha256']
                  == root_row['sha256'], f'pointer {pointer["digest_root_sha256"]} = release.json = layer '
                  f'{package.DIGEST_ROOT}')
    # The library verifier is the release gate; it must agree with the lines above.
    artifacts = review_chain.verify_artifacts(path)
    receipt.check('library verify_artifacts', (artifacts.envelope_sha256, artifacts.release_sha256) == (
        pointer['envelope_sha256'], pointer['release_sha256']), 'skippercast.relief.envelope.verify_artifacts '
        'accepted the envelope with its QA and layer pins')
    return root, artifacts


def staged(receipt, args, pointer, root, artifacts):
    from skippercast.relief import publish
    objects = publish.release_objects(root, artifacts.release, artifacts.envelope_sha256)
    draft = transport.release_tag(pointer).replace('relief-', 'relief-preview-', 1)
    hosted = rr.release_view(draft)
    is_draft = bool(hosted) and hosted['isDraft'] and hosted['tagName'] == draft
    receipt.check('draft release', is_draft, f'{draft} is a draft release on {rr.REPO}')
    if hosted is None or not is_draft:
        return
    assets = {row['name']: row for row in hosted['assets']}
    expected = set()
    for row in objects:
        name = transport._asset_name(row.key, row.sha256)
        expected.add((name, row.size, f'sha256:{row.sha256}'))
        got = assets.get(name) or {}
        receipt.check('staged object', (got.get('size'), got.get('digest'), got.get('state')) == (
            row.size, f'sha256:{row.sha256}', 'uploaded'), f'{row.key} <- layer {row.path}: draft asset {name} '
            f'{got.get("size")} bytes {got.get("digest")} (layer {row.size} bytes sha256:{row.sha256})')
    extra = sorted(set(assets) - {name for name, _, _ in expected})
    receipt.check('draft has nothing else', not extra and len(assets) == len(hosted['assets']),
                  f'{len(hosted["assets"])} draft assets; not staged: {", ".join(extra) or "none"}')
    rows = {(row['name'], row['size'], row['digest']) for row in hosted['assets']}
    receipt.check('inventory digest', rows == expected, f'{len(rows)} assets, SHA-256 {inventory_digest(rows)} of the '
                  'sorted name<TAB>size<TAB>digest lines, gh digest verbatim, one newline between, none trailing')


def charts(receipt, args, pointer):
    region_raw = rr.blob(args.head, f'dist/regions/{args.region}/region.json')
    reference = package.decode_document(region_raw).get('contour_reference')
    if (pointer.get('style') or {}).get('contours') is None:
        receipt.check('charts', reference is None, 'pointer pins no contours; region.json has no contour_reference')
        return []
    sources = {}
    # Without a contour_reference only the metre pair ships; with one, all four files and their pins.
    for name, key, unit, depth in CHARTS if reference else CHARTS[:2]:
        raw = rr.blob(args.head, f'dist/regions/{args.region}/{name}')
        doc = json.loads(raw)
        prov = doc.get('provenance') or {}
        pinned = reference[key] if reference else None
        ids = {row['source_id'] for row in prov.get('sources', [])}
        used = {(f.get('properties') or {}).get('source_id') for f in doc['features']}
        levels = sorted(v for v in {(f.get('properties') or {}).get(depth) for f in doc['features']} if v is not None)
        receipt.check(f'chart {name}', pinned in (None if not reference else sha(raw),)
                      and prov.get('units') == unit and prov.get('features') == len(doc['features'])
                      and bool(levels) and used <= ids,
                      f'SHA-256 {sha(raw)} (region.json contour_reference.{key} {pinned}); units {prov.get("units")} '
                      f'set {prov.get("set")}; {len(doc["features"])} features; {depth} '
                      f'{", ".join(format(v, "g") for v in levels)}; sources {", ".join(sorted(ids))}')
        for row in prov.get('sources', []):
            sources.setdefault(row['source_id'], row)
        if name in PRIOR:
            # Recheck against current hosted main, but keep its commit out of the line: a main merge that leaves
            # the compared bytes unchanged must not change the receipt (same rule as release_region.py).
            prior = rr.blob(rr.main_commit(), f'dist/regions/{args.region}/{PRIOR[name]}')
            receipt.check(f'reference {name}', prior == raw, f'equals the {PRIOR[name]} hosted main serves now, '
                          f'SHA-256 {sha(prior)}')
    receipt.guarded('metre pair', lambda: receipt.check('metre pair', True, rr.contour_lines(args, pointer).strip()))
    return sorted(sources.items())


def credits(receipt, args, sources):
    page = rr.blob(args.head, 'dist/sources.html').decode()
    for source_id, row in sources:
        credit = html.escape(f'Credit: {row["attribution"]}', quote=False)
        link = html.escape(row['url'])
        receipt.check('credit', credit in page and f'href="{link}"' in page,
                      f'{source_id}: dist/sources.html at the candidate shows "{row["attribution"]}" and {row["url"]}')


def run(args) -> int:
    receipt = Receipt()
    found = receipt.guarded('pointer', lambda: pointer_at(receipt, args))
    if found:
        raw, pointer = found
        chain = receipt.guarded('local chain', lambda: local_chain(receipt, args, pointer))
        if chain:
            receipt.guarded('staged objects', lambda: staged(receipt, args, pointer, *chain))
        sources = receipt.guarded('charts', lambda: charts(receipt, args, pointer))
        if sources:
            receipt.guarded('credits', lambda: credits(receipt, args, sources))
        if args.preview_run:
            receipt.guarded('preview', lambda: receipt.check('preview', True, (
                f'{rr.preview(args, raw, pointer)}/deploy.json named {args.head} before and after; served pointer, '
                'region.json and contour files equal their dist/ blobs (release_region.py preview rule)')))
    print('\n'.join(receipt.lines))
    print(receipt.finish())
    return 1 if receipt.failed else 0


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description='Print a read-only R8 chain receipt for one Central region '
                                     'candidate.', allow_abbrev=False)
    parser.add_argument('--region', required=True)
    parser.add_argument('--head', required=True)
    parser.add_argument('--out', type=Path, required=True, help='local relief output root (contains region directories)')
    parser.add_argument('--preview-run', type=int)
    args = parser.parse_args(argv)
    if (not transport.REGION.fullmatch(args.region) or not rr.SHA.fullmatch(args.head)
            or (args.preview_run is not None and args.preview_run < 1)):
        parser.error('need a region ID, full lowercase candidate SHA and a positive preview run')
    args.out = args.out.resolve()
    return run(args)


if __name__ == '__main__':
    sys.exit(main())
