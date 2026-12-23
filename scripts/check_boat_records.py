#!/usr/bin/env python3
"""Fail when a named charter boat stands beside a date, area, fare or count, in the repository or the built site (K-17).

    python3 scripts/check_boat_records.py                       the files git tracks here, and new ones
    python3 scripts/check_boat_records.py --site dist/client    the built site as well
    python3 scripts/check_boat_records.py --ref origin/main     another revision, without a checkout
    python3 scripts/check_boat_records.py --report FILE         also write the report kept with a release

How it knows a boat. Names already public in scripts/guest-boats/list.json are read from there. The few others are kept as
fingerprints (OTHERS), so this file adds no readable list. A JSON row with a `boat` field and trip fields is caught whatever its name.
Output never prints a name: it gives the file, the line, the kind and a short code.

A boat's name alone, a landing's own name, a survey vessel in a chart's source line and a government record are not findings. A place
that must stay goes in scripts/boat-records-allowed.tsv as path, code and reason. The code comes from the text itself, so an allowed
line that changes, or that is gone, fails until someone looks again. Pictures are not read; only their file names are.
"""
from __future__ import annotations

import argparse
import csv
import hashlib
import io
import json
import re
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
LIST = 'scripts/guest-boats/list.json'
ALLOWED = 'scripts/boat-records-allowed.tsv'
# sha256 of the upper-case letters and digits of a name, first 16 characters.
OTHERS = frozenset({
    '59a330c62c18acb8', '88e6afd433c24a56', '8efa6446cead67ea', 'bec27ec9faea6119', 'bf47db217b2fb488', 'cd59a34c5c6976d4',
})
PICTURES = ('.png', '.jpg', '.jpeg', '.webp', '.gif', '.avif', '.ico', '.pdf')
BINARY = ('.woff2', '.woff', '.pbf', '.pmtiles', '.glb', '.bin', '.gz', '.zip', '.tif', '.tiff', '.npz', '.parquet', '.mp4', '.wasm')
MONTH = r'(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|June?|July?|Aug(?:ust)?|Sept?(?:ember)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)'
FISH = r'(?:rockfish|rockcod|lingcod|ling|vermilion|coppers?|halibut|tuna|bluefin|yellowtail|cabezon|bocaccio|salmon|crab|lobster|fish)'
KINDS = {
    'date': re.compile(rf'\b20\d\d-\d\d-\d\d|\b{MONTH}\.?\s?\d{{1,2}}\b(?!:)|(?<![\d/.])\d{{1,2}}/\d{{1,2}}(?:/\d{{2,4}})?(?![\d/])'),
    'fare': re.compile(r'\$\s?\d|\b\d[\d,.]*\s?(?:USD|dollars)\b|["\']?\b(?:fare|price|cents|examples)\b["\']?\s*[:=]\s*["\']?[\[\d]', re.I),
    'count': re.compile(rf'\b\d+\s+(?:\w+\s+)?(?:trips?|anglers?|guests?|passengers?|kept|released|limits?|{FISH})\b|'
                        rf'["\']?\b(?:anglers|trips|catch(?:es)?|passengers|guests|kept|count|{FISH})\b["\']?\s*[:=]?\s*["\']?\d|\bup to \d+\b', re.I),
    'area': re.compile(r'-1[12]\d\.\d{2,}|\b(?:Point|Cape|Pt\.) [A-Z][a-z]+|\bBig Sur\b|\bCatalina\b|\bPiedras Blancas\b|\bChurch Rock\b|\bSan Clemente\b|'
                       r'\b(?:fishing )?grounds?\b|\bvicinity\b|\boffshore\b'),
}
CONTEXT = re.compile(r'\b(?:boats?|charters?|trips?|vessels?|anglers?|captain|skipper|landings?|sportfishing|fleet|fares?|catch(?:es)?)\b', re.I)
# The words after a name that make it a place or a business instead of the boat.
OTHER_THING = re.compile(r"[ -](?:Bay|Island|Beach|Point|Canyon|Street|Drive|Shoal|Sport\s?[Ff]ishing|Landing|Charters?|Fishing)\b")
BREAK = re.compile(r'\n\s*\n|</(?:tr|li|p|section|article|h\d)>|\n(?=\|)|\n(?=[-*#] )', re.I)
TAG = re.compile(r'<[^<>]{0,400}>')
REACH = 160
# A name that fills its own quotes or table cell needs no other word to be read as a boat's.
CELL = ('"', "'", '`', '>', '<', ',', '|')
# Names tests make up. They hide only from the rule for rows with a `boat` field; a real name is always looked for.
MADE_UP = re.compile(r'\b(?:Example|Fixture|Synthetic|Test)\b|^(?:Other|Twin Port) Boat$')
TRIP_KEYS = frozenset({'anglers', 'catches', 'trip_type', 'fare', 'price', 'species_counts', 'trips'})


def plain(name: str) -> str:
    return re.sub(r'[^A-Z0-9]', '', name.upper())


def fingerprint(name: str) -> str:
    return hashlib.sha256(plain(name).encode()).hexdigest()[:16]


class Names:
    def __init__(self, listed: list[str]):
        words = [n.strip() for n in listed if n.strip()]
        forms = {f for n in words for f in (n, n.upper(), plain(n)) if len(f) > 3}
        self.known = {fingerprint(n) for n in words} | OTHERS
        self.listed = re.compile(r'(?<![\w-])(?:' + '|'.join(re.escape(f) for f in sorted(forms, key=len, reverse=True)) + r')(?![\w-])')
        self.maybe = re.compile(r'(?<![\w-])(?=([A-Z][A-Za-z]{3,}(?: [A-Z][A-Za-z]+)?|[A-Z][A-Za-z]{3,}))')
        self.seen: dict[str, bool] = {}

    def other(self, text: str) -> bool:
        if text not in self.seen:
            self.seen[text] = fingerprint(text) in OTHERS
        return self.seen[text]

    def find(self, text: str):
        """(start, end) of each boat's name in the text."""
        spans = [m.span() for m in self.listed.finditer(text)]
        for m in self.maybe.finditer(text):
            for part in (m[1], m[1].split(' ')[0]):
                if self.other(part):
                    spans.append((m.start(), m.start() + len(part)))
                    break
        return [s for s in sorted(set(spans)) if not OTHER_THING.match(text, s[1])]

    def is_name(self, value: str) -> bool:
        return fingerprint(re.sub(r'\([^)]*\)\s*$', '', value)) in self.known


def kinds(text: str) -> list[str]:
    return [k for k, pattern in KINDS.items() if pattern.search(text)]


def code(text: str) -> str:
    return hashlib.sha256(re.sub(r'\s+', ' ', text).strip().encode()).hexdigest()[:12]


def in_text(text: str, names: Names):
    """(offset, kinds, code) for each name in running text, code, tables and markup."""
    for start, end in names.find(text):
        left, right = max(0, start - REACH), min(len(text), end + REACH)
        for cut in BREAK.finditer(text, left, start):
            left = cut.end()
        stop = BREAK.search(text, end, right)
        near = TAG.sub(' ', text[left:stop.start() if stop else right])
        alone = text[max(0, start - 4):start].strip(' ')[-1:] in CELL and text[end:end + 4].strip(' ')[:1] in CELL
        if not alone and not CONTEXT.search(near):
            continue
        # The name's own words are not evidence.
        found = kinds(near.replace(text[start:end], ' ', 1))
        if found:
            yield start, found, code(near)


def in_json(value, names: Names, parent=None):
    """(name text, kinds, code) for each JSON row that names a boat beside something about its trips."""
    if isinstance(value, dict):
        named = [v for v in value.values() if isinstance(v, str) and len(v) < 80 and names.is_name(v)] + [k for k in value if names.is_name(k)]
        row = isinstance(value.get('boat'), str) and value['boat'].strip() and not MADE_UP.search(value['boat']) and TRIP_KEYS & value.keys()
        if named or row:
            rows = [value] + ([parent] if isinstance(parent, dict) and len(parent) < 25 else [])
            text = ' '.join(json.dumps(r, ensure_ascii=False)[:6000] for r in rows)
            found = kinds(text)
            if found:
                yield named[0] if named else value['boat'], found, code(json.dumps(value, ensure_ascii=False, sort_keys=True))
        for child in value.values():
            yield from in_json(child, names, value)
    elif isinstance(value, list):
        if value and all(not isinstance(v, (dict, list)) for v in value):
            named = [v for v in value if isinstance(v, str) and names.is_name(v)]
            found = kinds(json.dumps(value, ensure_ascii=False)) if named else []
            if found:
                yield named[0], found, code(json.dumps(value, ensure_ascii=False))
        for child in value:
            yield from in_json(child, names, parent)


def scan(path: str, data: bytes, names: Names):
    """Findings of one file: (line, kinds, code), one per code."""
    out: dict[str, tuple[int, list[str], str]] = {}
    label = re.sub(r'[-_./]+', ' ', path).title()
    if names.find(label) and KINDS['date'].search(path):
        out[code(path)] = (0, ['date'], code(path))
    if path.lower().endswith(PICTURES + BINARY) or b'\0' in data[:4096]:
        return list(out.values())
    text = data.decode('utf-8', 'replace')
    if path.endswith(('.json', '.geojson', '.webmanifest')):
        try:
            value = json.loads(text)
        except ValueError:
            value = None
        for name, found, mark in in_json(value, names) if value is not None else ():
            at = text.find(json.dumps(name, ensure_ascii=False))
            out.setdefault(mark, (text.count('\n', 0, max(at, 0)) + 1, found, mark))
        if value is not None:
            # A sentence inside JSON still counts; a bare name was judged with its row above.
            for start, found, mark in in_text(text, names):
                if text[start - 1:start] != '"':
                    out.setdefault(mark, (text.count('\n', 0, start) + 1, found, mark))
            return list(out.values())
    if path.endswith(('.csv', '.tsv')):
        for n, cells in enumerate(csv.reader(io.StringIO(text), delimiter='\t' if path.endswith('.tsv') else ','), 1):
            line = ' | '.join(cells)
            found = kinds(line) or (['count'] if any(c.strip().isdigit() for c in cells) else [])
            if found and any(names.is_name(c) for c in cells if len(c) < 80):
                out.setdefault(code(line), (n, found, code(line)))
        return list(out.values())
    for start, found, mark in in_text(text, names):
        out.setdefault(mark, (text.count('\n', 0, start) + 1, found, mark))
    return list(out.values())


def git(*args: str, data: bytes | None = None) -> bytes:
    return subprocess.run(['git', *args], cwd=ROOT, input=data, capture_output=True, check=True).stdout


def tree(ref: str | None):
    """(path, bytes) for every file of the working tree, or of a revision."""
    if ref is None:
        for path in sorted(set(git('ls-files', '-co', '--exclude-standard', '-z').decode().split('\0')) - {''}):
            file = ROOT / path
            if file.is_file() and not file.is_symlink():
                yield path, file.read_bytes()
        return
    rows = [r.split('\t', 1) for r in git('ls-tree', '-r', '-z', ref).decode().split('\0') if r]
    rows = [(meta.split()[2], path) for meta, path in rows if meta.split()[1] == 'blob' and not meta.startswith('120000')]
    blobs, at = git('cat-file', '--batch', data=''.join(sha + '\n' for sha, _ in rows).encode()), 0
    for _, path in rows:
        end = blobs.index(b'\n', at)
        size = int(blobs[at:end].split()[2])
        yield path, blobs[end + 1:end + 1 + size]
        at = end + size + 2


def allowed() -> dict[tuple[str, str], str]:
    out = {}
    for n, line in enumerate((ROOT / ALLOWED).read_text(encoding='utf-8').splitlines(), 1):
        if not line.strip() or line.startswith('#'):
            continue
        parts = line.split('\t')
        if len(parts) != 3 or len(parts[2].strip()) < 15:
            raise SystemExit(f'{ALLOWED}:{n}: needs a path, a code and a reason')
        out[(parts[0], parts[1])] = parts[2].strip()
    return out


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description='Find named charter boats beside a date, area, fare or count.')
    parser.add_argument('--ref')
    parser.add_argument('--site', type=Path)
    parser.add_argument('--report', type=Path)
    args = parser.parse_args(argv)
    names = Names([row['name'] for row in json.loads((ROOT / LIST).read_text(encoding='utf-8'))])
    exempt, used, bad, counts = allowed(), set(), [], {'repository': 0, 'site': 0, 'pictures': 0}
    places = [('repository', '', tree(args.ref))]
    if args.site:
        if not args.site.is_dir():
            raise SystemExit(f'{args.site}: build the site first')
        places.append(('site', 'site:', ((p.relative_to(args.site).as_posix(), p.read_bytes()) for p in sorted(args.site.rglob('*')) if p.is_file())))
    for place, prefix, files in places:
        for path, data in files:
            counts[place] += 1
            counts['pictures'] += path.lower().endswith(PICTURES)
            if path == ALLOWED:
                continue
            for line, found, mark in scan(path, data, names):
                key = (prefix + path, mark)
                if key in exempt:
                    used.add(key)
                else:
                    bad.append(f'{prefix}{path}:{line}: a named boat beside a {", ".join(found)} [{mark}]')
    stale = [] if args.ref else [f'{ALLOWED}: {p} [{m}] matches nothing now; take the line out' for p, m in exempt if (p, m) not in used and (args.site or not p.startswith('site:'))]
    lines = [f'Boat record scan of {args.ref or "the working tree"} at {git("rev-parse", args.ref or "HEAD").decode().strip()}' + (f' and {args.site}' if args.site else ''),
             f'Files read: {counts["repository"]} in the repository, {counts["site"]} in the built site. {counts["pictures"]} pictures: file names only.',
             f'Findings: {len(bad)}. Allowed with a reason: {len(used)}. Allow-list lines that match nothing: {len(stale)}.', *bad, *stale]
    lines += [f'allowed {p} [{m}]: {exempt[(p, m)]}' for p, m in sorted(used)]
    print('\n'.join(lines))
    if args.report:
        args.report.write_text('\n'.join(lines) + '\n', encoding='utf-8')
    return 1 if bad or stale else 0


if __name__ == '__main__':
    sys.exit(main())
