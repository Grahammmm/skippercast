#!/usr/bin/env python3
"""Fail when a named charter boat stands beside a date, area, fare or count, in the repository or the built site (K-17).

    python3 scripts/check_boat_records.py                       the files git tracks here, and new ones
    python3 scripts/check_boat_records.py --site dist/client    the built site as well
    python3 scripts/check_boat_records.py --ref origin/main     another revision, without a checkout
    python3 scripts/check_boat_records.py --report FILE         also write the report kept with a release

How it knows a boat, in two ways:
1. By the shape of a record, whatever the name: a field or a column for a boat's name (BOAT_FIELDS), or a name in a list of boats, beside
   a date, area, fare or count. It reads JSON, tables (CSV, Markdown, HTML), SQL inserts, and `boat: '...'` in code and notes.
2. By name, in running text too. Names already public in scripts/guest-boats/list.json are read from there. The few others are kept as
   fingerprints (OTHERS), so this file adds no readable list.
Output never prints a name: it gives the file, the line, the kind and a short code.

A compressed file is opened and what is in it is read the same way (gzip, zip, bzip2, xz, tar, map tiles). One that can't be opened, or
that unpacks to more than UNPACKED_MAX, is a finding itself.

A boat's name alone, a landing's own name, a survey vessel in a chart's source line and a government record are not findings. A place
that must stay goes in scripts/boat-records-allowed.tsv as path, code and reason. The code comes from the text itself, so an allowed
line that changes, or that is gone, fails until someone looks again. Pictures and fonts are not read; only their file names are.
"""
from __future__ import annotations

import argparse
import bz2
import csv
import gzip
import hashlib
import io
import json
import lzma
import re
import subprocess
import sys
import tarfile
import zipfile
import zlib
from itertools import zip_longest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
LIST = 'scripts/guest-boats/list.json'
ALLOWED = 'scripts/boat-records-allowed.tsv'
# sha256 of the upper-case letters and digits of a name, first 16 characters.
OTHERS = frozenset({
    '59a330c62c18acb8', '88e6afd433c24a56', '8efa6446cead67ea', 'bec27ec9faea6119', 'bf47db217b2fb488', 'cd59a34c5c6976d4',
})
PICTURES = ('.png', '.jpg', '.jpeg', '.webp', '.gif', '.avif', '.ico', '.woff', '.woff2')
UNPACKED_MAX = 256 * 1024 * 1024
NESTED_MAX = 3
# Compressed kinds Python's own library can't open, by their first bytes (whatever the file is called) and by their names.
CLOSED = (b'\x28\xb5\x2f\xfd', b"7z\xbc\xaf\x27\x1c", b'Rar!', b'PAR1', b'%PDF')
CLOSED_NAMES = ('.br', '.zst', '.7z', '.rar', '.parquet', '.pdf', '.lz4')
PACKED_NAMES = ('.gz', '.tgz', '.zip', '.bz2', '.xz', '.tar', '.npz', '.pmtiles')
NOTES = ('.md', '.txt', '.yml', '.yaml', '.toml', '.html')
SHUT = 'compressed file that was not read'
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

# Names tests make up. They hide only from the rule about a record's shape; a name we know is always looked for.
MADE_UP = re.compile(r'\b(?:Example|Fixture|Synthetic|Test)\b|^(?:Other|Twin Port) Boat$', re.I)
# A survey or government vessel is a chart's source, not a charter boat.
SURVEY = re.compile(r'^(?:R/?V|NOAA Ship|NOAAS|USNS|USCGC|USC&GS)\b')
# What stands in a boat's field without being a name: a word for any boat, or the model of the boat a plan is drawn for.
NO_NAME = re.compile(r"^(?:(?:an?|the|your|tu|el|la|un|una) )?(?:boat|vessel|ship|barco|lancha|other|unknown|none|n/a)s?$|^(?:19|20)\d\d |^reference ", re.I)
# A template, a tag, a file or a checksum.
NOT_TEXT = re.compile(r'[{}<>]|\.[a-z0-9]{2,5}$|^[0-9a-f]{16,}$')
# Beside these, `boat` is one of the ways to fish.
WAYS = frozenset({'kayak', 'shore', 'dive', 'spearfishing', 'pier', 'surf'})
# A field's name, letters only and lower case: `boat_name`, `boatName` and "Boat name" are one field.
BOAT_FIELDS = frozenset({'boat', 'boatname', 'vessel', 'vesselname', 'ship', 'shipname', 'charterboat', 'charterboatname', 'barco'})
BOAT_LISTS = frozenset({'boats', 'boatnames', 'vessels', 'vesselnames', 'ships', 'charterboats', 'barcos'})
# A field with something in it: `"anglers": 9`, `area: 'x'`, but not `"area": null` or `date: ''`.
FILLED = r'''["'`]?\s*[:=]\s*(?!null\b|none\b|undefined\b|""|''|\[\]|\{\}|[\s,;|)}\]]|$)'''
FIELD_KINDS = {kind: re.compile(rf'(?<![a-z])(?:{words}){FILLED}', re.I) for kind, words in {
    'date': r'(?:\w+_)?date|day|when|depart(?:s|ed|ure)|(?:start|end)(?:ed)?_?at',
    'area': r'(?:\w+_)?(?:area|grounds?|spot|location)|lat(?:itude)?|lon(?:gitude)?|lng|coordinates',
    'fare': r'fares?|prices?(?:_\w+)?|cost|rates?',
    'count': r'anglers|passengers|guests|counts?|total|fish|kept|released|catch(?:es)?|landed|load|trips|limits',
}.items()}
LITERAL = re.compile(r'''(?<![\w-])["'`]?(?:charter[_ ]?)?(?:boat|vessel|ship)(?:[_ ]?name)?["'`]?\s*[:=]\s*(["'`])(?P<name>[^"'`\n]{2,79})\1''', re.I)
LINE = re.compile(r'''^[ \t>*-]*(?:charter )?(?:boat|vessel)(?:[_ ]name)?\**:\**[ \t]+(?P<name>[A-Z][^\n"'`{\[<|]{1,60})$''', re.I | re.M)
INSERT = re.compile(r'\bINSERT\s+(?:OR\s+\w+\s+)?INTO\s+["`]?(\w+)["`]?\s*\(([^()]*)\)\s*VALUES\s*(?=\()', re.I)
EDGE = re.compile(r'[{}]|\n\s*\n')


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


# ---- A boat by the shape of its record, whatever its name ----

def field(key) -> str:
    return re.sub(r'[^a-z]', '', str(key).lower())


def is_boat(value) -> bool:
    """True for text that can be a boat's name in a field for one: not empty, not made up for a test, not a survey vessel."""
    return (isinstance(value, str) and len(value) < 80 and bool(re.search(r'[^\W\d_]{2}', value))
            and field(value) not in BOAT_FIELDS | BOAT_LISTS and not NOT_TEXT.search(value)
            and not MADE_UP.search(value) and not SURVEY.match(value.strip()) and not NO_NAME.match(value.strip()))


def in_code(value: str) -> bool:
    """The same for a quoted text in code, where a lower-case word is an id."""
    return is_boat(value) and value != value.lower()


def record_kinds(text: str) -> list[str]:
    """The kinds beside a boat in one record: by what the text says, and by what its fields are called."""
    return [k for k in KINDS if KINDS[k].search(text) or FIELD_KINDS[k].search(text)]


def boat_of(row: dict, in_list: bool) -> str | None:
    """The boat a JSON row is about, by its fields alone."""
    if WAYS & {field(k) for k in row}:
        return None
    for key, value in row.items():
        if field(key) in BOAT_FIELDS:
            value = value.get('name') if isinstance(value, dict) else value
            if is_boat(value):
                return value
        elif field(key) in BOAT_LISTS and isinstance(value, list):
            for item in value:
                if is_boat(item):
                    return item
    return row['name'] if in_list and is_boat(row.get('name')) else None


def in_json(value, names: Names, parent=None, in_list=False):
    """(name text, kinds, code) for each JSON row that names a boat beside something about its trips."""
    if isinstance(value, dict):
        named = [v for v in value.values() if isinstance(v, str) and len(v) < 80 and names.is_name(v)] + [k for k in value if names.is_name(k)]
        boat = None if named else boat_of(value, in_list)
        if named or boat:
            rows = [value] + ([parent] if isinstance(parent, dict) and len(parent) < 25 else [])
            text = ' '.join(json.dumps(r, ensure_ascii=False)[:6000] for r in rows)
            found = kinds(text) if named else record_kinds(text.replace(json.dumps(boat, ensure_ascii=False), '""'))
            if found:
                yield named[0] if named else boat, found, code(json.dumps(value, ensure_ascii=False, sort_keys=True))
        for key, child in value.items():
            listed = field(key) in BOAT_LISTS
            if listed and isinstance(child, dict):
                # Boats keyed by name.
                for name, row in child.items():
                    if isinstance(row, dict) and in_code(name) and not boat_of(row, True):
                        yield from in_json({'boat': name, **row}, names)
            yield from in_json(child, names, value, listed and isinstance(child, list))
    elif isinstance(value, list):
        if value and all(not isinstance(v, (dict, list)) for v in value):
            named = [v for v in value if isinstance(v, str) and names.is_name(v)]
            found = kinds(json.dumps(value, ensure_ascii=False)) if named else []
            if found:
                yield named[0], found, code(json.dumps(value, ensure_ascii=False))
        for child in value:
            yield from in_json(child, names, parent, in_list)


def in_rows(rows):
    """(offset, kinds, code) for each row of a table whose first row has a column for a boat's name. None in place of the cells ends the table."""
    at, head = None, []
    for offset, cells in rows:
        if cells is None:
            at, head = None, []
        elif not head:
            head, columns = cells, [field(c) for c in cells]
            at = next((i for i, c in enumerate(columns) if c in BOAT_FIELDS and len(cells) > 1 and not WAYS & {*columns}), None)
        elif at is not None and at < len(cells) and is_boat(cells[at]):
            found = record_kinds(' | '.join(f'{h}: {c}' for i, (h, c) in enumerate(zip_longest(head, cells, fillvalue='')) if i != at))
            if found:
                yield offset, found, code(' | '.join(cells))


def table_rows(text: str):
    """(offset, cells) for the Markdown and HTML tables in a text."""
    offset = 0
    for line in text.splitlines(keepends=True):
        bar = line.strip()
        if not bar.startswith('|'):
            yield offset, None
        elif not re.fullmatch(r'[|:\s-]+', bar):
            yield offset, [re.sub(r'[*_`]', '', c).strip() for c in bar.strip('|').split('|')]
        offset += len(line)
    for table in re.finditer(r'<table\b.*?</table>', text, re.I | re.S):
        yield table.start(), None
        for row in re.finditer(r'<tr\b.*?(?=<tr\b|</table>)', table[0], re.I | re.S):
            cells = re.split(r'<t[hd]\b[^>]*>', row[0], flags=re.I)[1:]
            yield table.start() + row.start(), [TAG.sub(' ', c).strip() for c in cells]


def insert_rows(text: str):
    """(offset, cells) for SQL inserts that name their columns. `name` in a table of boats is a boat's name."""
    for m in INSERT.finditer(text):
        columns = [c.strip(' "`\r\n\t') for c in m[2].split(',')]
        yield m.start(), None
        yield m.start(), ['boat' if c.lower() == 'name' and re.search(r'boat|vessel', m[1], re.I) else c for c in columns]
        cells, cell, depth, quoted = [], '', 0, False
        for i in range(m.end(), min(len(text), m.end() + 50000)):
            c = text[i]
            if c == "'":
                quoted = not quoted
            elif not quoted and c == '(':
                depth += 1
                if depth == 1:
                    cells, cell = [], ''
                    continue
            elif not quoted and c == ')':
                depth -= 1
                if depth == 0:
                    # Only bare SQL NULL is missing. Quoted 'NULL' is still text to scan.
                    values = (v.strip() for v in [*cells, cell])
                    yield i, ['' if v.lower() == 'null' else v.strip("'") for v in values]
                    continue
            elif not quoted and depth == 1 and c == ',':
                cells.append(cell)
                cell = ''
                continue
            elif not quoted and depth < 1 and c not in ', \t\r\n':
                break
            cell += c


def in_records(text: str, notes: bool):
    """(offset, kinds, code) for each record in a text that is about a boat by its shape: a table's row, an insert, a `boat:` field. `notes` is
    True for a file people write, where a field needs no quotes."""
    yield from in_rows(table_rows(text))
    yield from in_rows(insert_rows(text))
    for m in [*LITERAL.finditer(text), *(LINE.finditer(text) if notes else ())]:
        # `"planner.float.boat": "..."` is the id of a text, not a field.
        if not in_code(m['name']) or (text[m.start() - 1:m.start()] == '.' and re.match(r'[\w ]+["\'`]', m[0])):
            continue
        # The record is what stands in the same braces, or in the same paragraph.
        left, right = max(0, m.start() - 2 * REACH), min(len(text), m.end() + 2 * REACH)
        for cut in EDGE.finditer(text, left, m.start()):
            left = cut.end()
        stop = EDGE.search(text, m.end(), right)
        near = text[left:stop.start() if stop else right]
        found = record_kinds(near.replace(m['name'], ' '))
        if found:
            yield m.start(), found, code(near)


# ---- Compressed files ----

class Closed(Exception):
    """A compressed file this script can't open, or won't because of its size."""


def capped(stream) -> bytes:
    data = stream.read(UNPACKED_MAX + 1)
    if len(data) > UNPACKED_MAX:
        raise Closed('too large')
    return data


def tiles(data: bytes):
    """The metadata and the tiles of a PMTiles 3 archive. The header gives each an offset, a length and a kind of compression."""
    for name, at, packed in (('metadata.json', 24, data[97]), ('tiles.mvt', 56, data[98])):
        start, size = (int.from_bytes(data[i:i + 8], 'little') for i in (at, at + 8))
        if packed not in (1, 2):
            raise Closed('no reader')
        part = data[start:start + size]
        yield name, part if packed == 1 or not part else capped(gzip.GzipFile(fileobj=io.BytesIO(part)))


def unpack(path: str, data: bytes) -> list[tuple[str, bytes]] | None:
    """What is in a compressed file, as (name, bytes), or None for a file that isn't one. Raises Closed."""
    low = path.lower()
    inner = re.sub(r'\.(?:gz|bz2|xz)$', '', re.sub(r'\.tgz$', '.tar', path, flags=re.I), flags=re.I)
    try:
        if data.startswith(b'\x1f\x8b'):
            return [(inner, capped(gzip.GzipFile(fileobj=io.BytesIO(data))))]
        if data.startswith(b'BZh'):
            return [(inner, capped(bz2.BZ2File(io.BytesIO(data))))]
        if data.startswith(b'\xfd7zXZ\0'):
            return [(inner, capped(lzma.LZMAFile(io.BytesIO(data))))]
        if data[257:262] == b'ustar':
            with tarfile.open(fileobj=io.BytesIO(data)) as box:
                return [(m.name, capped(box.extractfile(m))) for m in box if m.isfile()]
        if data.startswith((b'PK\3\4', b'PK\5\6')):
            with zipfile.ZipFile(io.BytesIO(data)) as box:
                if sum(m.file_size for m in box.infolist()) > UNPACKED_MAX:
                    raise Closed('too large')
                return [(m.filename, capped(box.open(m))) for m in box.infolist() if not m.is_dir()]
        if data.startswith(b'PMTiles'):
            return list(tiles(data))
    except (OSError, EOFError, RuntimeError, IndexError, zlib.error, lzma.LZMAError, zipfile.BadZipFile, tarfile.TarError) as error:
        raise Closed('damaged') from error
    if data.startswith(CLOSED) or low.endswith(CLOSED_NAMES + PACKED_NAMES):
        raise Closed('no reader')
    return None


def scan(path: str, data: bytes, names: Names, depth: int = 0):
    """Findings of one file and of what is packed in it: (line, kinds, code), one per code. Inside a packed file the line is 0."""
    out: dict[str, tuple[int, list[str], str]] = {}
    label = re.sub(r'[-_./]+', ' ', path).title()
    if names.find(label) and KINDS['date'].search(path):
        out[code(path)] = (0, ['date'], code(path))
    if path.lower().endswith(PICTURES):
        return list(out.values())
    try:
        inside = unpack(path, data)
        if inside and depth == NESTED_MAX:
            raise Closed('nested too deep')
    except Closed:
        return [*out.values(), (0, [SHUT], hashlib.sha256(data).hexdigest()[:12])]
    if inside is not None:
        for name, part in inside:
            for _, found, mark in scan(name, part, names, depth + 1):
                out.setdefault(mark, (0, found, mark))
        return list(out.values())
    if b'\0' in data[:4096]:
        # Not text. The runs of letters in it still are: one to a line.
        data = b'\n'.join(re.findall(rb'[\x20-\x7e\x80-\xf4]{4,}', data))
    text = data.decode('utf-8', 'replace')
    if path.endswith(('.jsonl', '.ndjson')):
        for n, line in enumerate(text.splitlines(), 1):
            for _, found, mark in scan('line.json', line.encode(), names, depth):
                out.setdefault(mark, (n, found, mark))
        return list(out.values())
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
        rows = list(enumerate(csv.reader(io.StringIO(text), delimiter='\t' if path.endswith('.tsv') else ','), 1))
        for n, found, mark in in_rows(rows):
            out.setdefault(mark, (n, found, mark))
        for n, cells in rows:
            line = ' | '.join(cells)
            found = kinds(line) or (['count'] if any(c.strip().isdigit() for c in cells) else [])
            if found and any(names.is_name(c) for c in cells if len(c) < 80):
                out.setdefault(code(line), (n, found, code(line)))
        return list(out.values())
    for start, found, mark in [*in_text(text, names), *in_records(text, path.lower().endswith(NOTES))]:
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
                    bad.append(f'{prefix}{path}:{line}: a {SHUT if SHUT in found else "named boat beside a " + ", ".join(found)} [{mark}]')
    stale = [] if args.ref else [f'{ALLOWED}: {p} [{m}] matches nothing now; take the line out' for p, m in exempt if (p, m) not in used and (args.site or not p.startswith('site:'))]
    lines = [f'Boat record scan of {args.ref or "the working tree"} at {git("rev-parse", args.ref or "HEAD").decode().strip()}' + (f' and {args.site}' if args.site else ''),
             f'Files read: {counts["repository"]} in the repository, {counts["site"]} in the built site. {counts["pictures"]} pictures and fonts: file names only.',
             f'Findings: {len(bad)}. Allowed with a reason: {len(used)}. Allow-list lines that match nothing: {len(stale)}.', *bad, *stale]
    lines += [f'allowed {p} [{m}]: {exempt[(p, m)]}' for p, m in sorted(used)]
    print('\n'.join(lines))
    if args.report:
        args.report.write_text('\n'.join(lines) + '\n', encoding='utf-8')
    return 1 if bad or stale else 0


if __name__ == '__main__':
    sys.exit(main())
