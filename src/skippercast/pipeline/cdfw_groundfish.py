"""Read CDFW's groundfish summary tables and compare them with the reviewed lingcod and rockfish rules.

No model and no network. The page has one table per management area (a row per season period,
a column for nearshore fish and one for shelf, slope and lingcod) and one statewide bag table.
Anything this module cannot read exactly raises ValueError: the change then needs a reader.
A difference is a proposal for review. Nothing here approves or publishes a rule.
"""
import argparse
from copy import deepcopy
from datetime import date, datetime, timedelta
from html.parser import HTMLParser
import json
from pathlib import Path
import re
from zoneinfo import ZoneInfo

SOURCE_ID = 'rules-groundfish'
AREAS = {'california-northern': 'Northern', 'california-mendocino': 'Mendocino',
         'california-san-francisco': 'San Francisco', 'california-central': 'Central',
         'california-southern': 'Southern'}
# A cell is read only when all of it is wording already known. A new word anywhere in it goes to a reader.
_LINE = (' Take is prohibited {side} of the 50 fathom (300 feet) Rockfish Conservation Area boundary line, which is a '
         'series of connected waypoints defined in Federal regulations (50 CFR Part 660, Subpart C)')
CELLS = {'open all depths': None, 'closed - unlawful to possess in all waters': 'closed',
         ('50 fathom - inshore only' + _LINE.format(side='seaward')).lower(): 'shoreward-50fm',
         ('50 fathom - offshore only' + _LINE.format(side='shoreward')).lower(): 'seaward-50fm'}
NEARSHORE_SPECIES = (
    'Nearshore Rockfish (CCR T14, §1.91(a)(1): black, black and yellow, blue, brown, calico, China, '
    'copper, gopher, grass, kelp, and olive rockfishes; treefish Cabezon and Greenlings (CCR T14, §28.28 '
    'and §28.29)'
)
OTHER_SPECIES = (
    'Shelf Rockfish (CCR T14, §1.91(a)(3)): bocaccio; canary, chilipepper, dusky, flag, greenblotched, '
    'greenspotted, greenstriped, harlequin, honeycomb, Mexican, pink, redstripe, rosethorn, rosy, '
    'shortbelly, silvergray, speckled, squarespot, starry, stripetail, tiger, vermilion/sunset, widow, '
    'and yellowtail rockfishes Slope Rockfish (CCR T14, §1.91(a)(4)): aurora, bank, blackgill, '
    'darkblotched, redbanded, rougheye, sharpchin, shortraker, splitnose, and yellowmouth rockfishes; '
    'Pacific ocean perch Lingcod (CCR T14, §28.27)'
)
RCG_BAG = re.compile(
    r'(\d+) fish in combination per person, except: Copper rockfish \(PDF\): 1 fish per person '
    r'Vermilion/sunset rockfish \(PDF\): 4 fish per person combined in Northern Management Area '
    r'2 fish per person combined in all other areas Canary rockfish \(PDF\): 2 fish per person')
STATEWIDE_TITLE = 'Groundfish Regulations For All Anglers and Spearfishing Divers'
AREA_HEADER = (
    'Nearshore (PDF) Rockfish, Cabezon, and Greenlings',
    'Shelf (PDF) and Slope (PDF) Rockfish and Lingcod',
)
STATEWIDE_HEADER = (
    'Species',
    'Daily Bag Limit3',
    'Min. Size Limit5',
    'Filleting Aboard a Vessel6',
)
# The rockfish-group and lingcod rows without the three numbers that are read from them.
RCG_REST = (
    'RCG Complex includes all species of Rockfishes, Cabezon and Greenlings (§1.91 (a)(1), 1.91(a)(3), '
    '1.91(a)(4), 28.55, 28.28, and 28.29).',
    'All Rockfish: No minimum size limit Cabezon and Greenlings: No minimum size limit',
    'All Rockfish: No minimum length. Fillets must have entire skin attached Cabezon and Greenlings: No '
    'minimum length. Fillets must have the entire skin attached',
)
LINGCOD_REST = (
    'Lingcod (§28.27)',
    'Minimum 14" in length with the entire skin attached',
)
RESTRICTIONS = {'shoreward-50fm': 'Only shoreward of the legal 50-fathom RCA line; exact position must be checked.',
                'seaward-50fm': 'Only seaward of the legal 50-fathom RCA line; exact position must be checked.'}
MONTHS = {name: number for number, name in enumerate(
    ('jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'), 1)}
PERIOD = re.compile(r'(?P<m1>[A-Za-z]{3})[a-z]*\.? (?P<d1>\d{1,2}) ?[-–] ?(?P<m2>[A-Za-z]{3})[a-z]*\.? (?P<d2>\d{1,2}): '
                    r'(?P<what>.+)')


class _Page(HTMLParser):
    """Every table with the heading or caption above it, and the page's text."""

    def __init__(self):
        super().__init__()
        self.tables, self.text, self._heading, self._title, self._row, self._cell = [], [], False, [], None, None
        self.outside, self.links, self._inside, self._code = [], [], False, False

    def handle_starttag(self, tag, attrs):
        if tag == 'a':
            self.links.append(dict(attrs).get('href') or '')
        if tag == 'img':
            self.links.append(f"{dict(attrs).get('src') or ''} {dict(attrs).get('alt') or ''}")
        if tag in ('script', 'style'):
            self._code = True
        if tag in ('h2', 'h3', 'caption'):
            self._heading, self._title = True, []
        elif tag == 'table':
            self.tables.append({'title': ' '.join(''.join(self._title).split()), 'rows': [], 'text': []})
            self._inside = True
        elif tag == 'tr' and self.tables:
            self._row = []
        elif tag in ('td', 'th') and self._row is not None:
            self._cell = []

    def handle_endtag(self, tag):
        if tag == 'table':
            self._inside = False
        if tag in ('script', 'style'):
            self._code = False
        if tag in ('h2', 'h3', 'caption'):
            self._heading = False
            if tag == 'caption' and self.tables:
                self.tables[-1]['title'] = ' '.join(''.join(self._title).split())
        elif tag in ('td', 'th') and self._cell is not None:
            self._row.append(' '.join(''.join(self._cell).split()))
            self._cell = None
        elif tag == 'tr' and self._row is not None:
            self.tables[-1]['rows'].append(self._row)
            self._row = None

    def handle_data(self, data):
        self.text.append(data)
        if not self._code:
            (self.tables[-1]['text'] if self._inside else self.outside).append(data)
        if self._heading:
            self._title.append(data)
        if self._cell is not None:
            self._cell.append(data)


def _one(items, what):
    if len(items) != 1:
        raise ValueError(f'{what}: expected one, found {len(items)}')
    return items[0]


def _periods(rows, year, area):
    """(start, end, nearshore access, shelf/slope/lingcod access), covering the year without a gap."""
    if rows[:2] != [list(AREA_HEADER), [NEARSHORE_SPECIES, OTHER_SPECIES]]:
        raise ValueError(f'{area}: the column headings or their species changed')
    periods, expected = [], date(year, 1, 1)
    for row in rows[2:]:
        cells = [PERIOD.fullmatch(cell) for cell in row]
        if len(cells) != 2 or not all(c and c['what'].rstrip('.').lower() in CELLS for c in cells):
            raise ValueError(f'{area}: unreadable row {" | ".join(row)[:120]!r}')
        spans = {(date(year, MONTHS[c['m1'].lower()], int(c['d1'])), date(year, MONTHS[c['m2'].lower()], int(c['d2'])))
                 for c in cells}
        start, end = _one(list(spans), f'{area}: dates of one row')
        if start != expected or end < start:
            raise ValueError(f'{area}: periods leave a gap or overlap at {expected.isoformat()}')
        expected = end + timedelta(days=1)
        periods.append((start, end, *(CELLS[c['what'].rstrip('.').lower()] for c in cells)))
    if expected != date(year + 1, 1, 1):
        raise ValueError(f'{area}: periods stop before the end of the year')
    return periods


def _title(area):
    return re.compile(area + r' Management Area Recreational Groundfish Regulations Summary(?: ?\d,?)*')


def _parsed(body):
    page = _Page()
    page.feed(re.sub(r'<!--.*?(?:-->|$)', '', body, flags=re.S))
    return page


def _loose(table):
    """A parsed table's text that is in none of its cells: a note between rows, or in a cell or row left unclosed."""
    text, at, left = ' '.join(''.join(table['text']).split()), 0, []
    for cell in (cell for row in table['rows'] for cell in row):
        found = text.find(cell, at)
        if found >= 0:
            left.append(text[at:found])
            at = found + len(cell)
    return ' '.join((*left, text[at:]))


def unread(body):
    """What the six tables do not account for: every other word on the page, every link and picture, without its
    update date.

    ``read`` takes only known wording in those tables' cells, so two pages equal here differ in cell values alone."""
    page = _parsed(body)
    titles = [_title(area) for area in AREAS.values()]
    words = ''.join(page.outside)
    for table in page.tables:
        read_by_rule = table['title'] == STATEWIDE_TITLE or any(title.fullmatch(table['title']) for title in titles)
        words += ' ' + (_loose(table) if read_by_rule else ''.join(table['text']))
    words = ' '.join(words.split())
    return re.sub(r'Regulations Updated \w+ \d{1,2}, 20\d\d', '', words), page.links


def read(body):
    """The year, each area's season periods and the statewide lingcod and rockfish numbers."""
    page = _parsed(body)
    text = ' '.join(''.join(page.text).split())
    updated = _one(re.findall(r'Regulations Updated (\w+) \d{1,2}, (20\d\d)', text), 'page update date')
    month, year = MONTHS.get(updated[0][:3].lower()), int(updated[1])
    if not month or month >= 11:  # a late-year update may already show next year's table
        raise ValueError('page update date does not say which year the tables are for')
    areas = {}
    for area in AREAS.values():
        title = _title(area)
        table = _one([t for t in page.tables if title.fullmatch(t['title'])], area)
        areas[area] = [(start.isoformat(), end.isoformat(), *access)
                       for start, end, *access in _periods(table['rows'], year, area)]
    rows = _one([t for t in page.tables if t['title'] == STATEWIDE_TITLE], 'statewide table')['rows']
    if [len(r) for r in rows] != [4, 4, 4] or rows[0] != list(STATEWIDE_HEADER) \
            or (rows[1][0], rows[1][2], rows[1][3]) != RCG_REST or (rows[2][0], rows[2][3]) != LINGCOD_REST:
        raise ValueError('statewide table: its rows or their wording changed')
    numbers = {}
    for key, cell, pattern in (('rockfish_bag', rows[1][1], RCG_BAG),
                               ('lingcod_bag', rows[2][1], r'(\d+) fish per person'),
                               ('lingcod_size', rows[2][2], r'(\d+)["”] total length')):
        found = re.fullmatch(pattern, cell)
        if not found:
            raise ValueError(f'statewide table: unreadable {key} {cell[:80]!r}')
        numbers[key] = int(found[1])
    return {'year': year, 'areas': areas, **numbers}


def _merged(spans):
    """Join back-to-back periods with the same access, so a split row is not a difference."""
    out = []
    for start, end, access in sorted(spans, key=lambda s: s[0]):
        if out and out[-1][2] == access and date.fromisoformat(out[-1][1]) + timedelta(days=1) == date.fromisoformat(start):
            out[-1] = (out[-1][0], end, access)
        else:
            out.append((start, end, access))
    return out


def official_windows(facts, area, species):
    spans = []
    for start, end, nearshore, other in facts['areas'][area]:
        open_access = {other} if species == 'lingcod' else {nearshore, other}
        open_access.discard('closed')
        if len(open_access) > 1:
            raise ValueError(f'{area}: rockfish columns give two different depths from {start}')
        if open_access:
            spans.append((start, end, open_access.pop()))
    return _merged(spans)


def compare(registry, facts):
    """Every reviewed lingcod or rockfish value that differs from the official tables."""
    area = AREAS[registry['jurisdiction_id']]
    year, differences = str(facts['year']), []
    for species in ('lingcod', 'rockfish'):
        profile = registry['species'][species]
        reviewed = _merged((w['start'], w['end'], w.get('access')) for w in profile['windows'] if w['start'][:4] == year)
        official = official_windows(facts, area, species)
        if reviewed != official:
            differences.append({'species': species, 'field': 'windows', 'registry': reviewed, 'official': official})
        numbers = [('bag', facts[f'{species}_bag'])] + ([('size', facts['lingcod_size'])] if species == 'lingcod' else [])
        for field, official_number in numbers:
            first = re.match(r'\d+', profile[field])
            if not first or int(first[0]) != official_number:
                differences.append({'species': species, 'field': field, 'registry': profile[field],
                                    'official': official_number})
    return differences


def propose(registry, differences, year):
    """The registry with the official windows. Its text and numbers stay for a reviewer to rewrite."""
    data = deepcopy(registry)
    for difference in differences:
        if difference['field'] != 'windows':
            continue
        profile = data['species'][difference['species']]
        windows = [w for w in profile['windows'] if w['start'][:4] != str(year)]
        for start, end, access in difference['official']:
            window = {'start': start, 'end': end}
            if access:
                window.update(restriction=RESTRICTIONS[access], access=access)
            windows.append(window)
        profile['windows'] = sorted(windows, key=lambda w: w['start'])
    return data


def facts(body):
    """``read``, or the reason it could not. The daily collection keeps this beside the page's hash."""
    try:
        return read(body)
    except (ValueError, KeyError, IndexError) as error:
        return {'reason': str(error)}


# The whole of what 'matches' and 'differs' speak for. Sub-limits, rockfish sizes and every other rule are not read.
COMPARED = ('lingcod season dates', 'rockfish season dates', 'lingcod bag total', 'rockfish bag total',
            'lingcod minimum size')


def judge(registry, found, year=None):
    """One answer for a page: the compared values match the reviewed rules, differ, or cannot be judged.

    ``year`` is today's in California. Tables for any other year say nothing about today's rules.
    """
    year = year or datetime.now(ZoneInfo('America/Los_Angeles')).year
    if 'reason' not in found and found['year'] != year:
        found = {'reason': f"the page's tables are for {found['year']}, not {year}"}
    if 'reason' not in found:
        try:
            differences = compare(registry, found)
            return {'state': 'differs' if differences else 'matches', 'year': found['year'], 'differences': differences,
                    'compared': list(COMPARED)}
        except (ValueError, KeyError, IndexError) as error:
            found = {'reason': str(error)}
    return {'state': 'not-mapped', 'reason': found['reason']}


def assess(registry, body, year=None):
    return judge(registry, facts(body), year)


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--registry', type=Path, required=True)
    parser.add_argument('--page', type=Path, required=True, help='saved HTML of the groundfish summary page')
    parser.add_argument('--proposal', type=Path,
                        help='new file for the registry with differing official windows; an existing file is refused')
    args = parser.parse_args(argv)
    registry = json.loads(args.registry.read_text())
    result = assess(registry, args.page.read_text())
    print(json.dumps(result, indent=1))
    if args.proposal and result['state'] == 'differs':
        proposed = propose(registry, result['differences'], result['year'])
        try:
            with args.proposal.open('x') as handle:  # never over a registry, a reviewer's edit or another proposal
                handle.write(json.dumps(proposed, indent=2, ensure_ascii=False) + '\n')
        except FileExistsError:
            print(f'proposal not written: {args.proposal} already exists')
            return 1
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
