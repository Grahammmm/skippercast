"""One card for each changed official page: the approved and the new text side by side, for Graham.

Made from the bundle of scripts/rules_triage.py and written to the archive's ``cards`` folder, nowhere else.
``card.json`` holds the fields of ``Content`` in the approval page (business-2027, agency/worker/src/cards/cards.ts);
``card.html`` is the same card to read on a phone. A page that changes again before anybody answered keeps its one
card, with the newest text. When the page is the approved one again, its card goes; the bundle stays. A card whose page
nobody uses any more says so first and goes after 30 days.
"""
from datetime import datetime, timedelta
from difflib import SequenceMatcher
import hashlib
from html import escape
import json
import re
import shutil
from zoneinfo import ZoneInfo

from ..platform.contracts import atomic_json

# What server/alert-policy.ts says of a species whose page changed (tests/test_season_not_confirmed.mjs compares them).
NOT_CONFIRMED = 'Season NOT CONFIRMED: Rules changed or need a fresh source check.'
NO_COPY = 'We hold no copy of the page as it was approved, so there is nothing to compare. This is the whole page as it is now.'
NO_TEXT = 'No text could be read from this document. Open the page and compare it by hand.'
NO_WORD = 'We found no word that differs, so it may be the spacing or something that the text does not show. Open the page and compare it by hand.'
SEVERAL = 'We read more than one new version of this page. This card shows the newest one we could copy.'
CUT = "This text is cut here. The card's page has the whole text."
DETAILS = 4000  # the most that the approval page takes
UNUSED = 'No rule of any region uses this page any more. Nothing waits for an answer.'
KEPT = timedelta(days=30)  # how long a card that says so stays
AGAIN = 'The page changed again before this card was answered.'
PACIFIC = ZoneInfo('America/Los_Angeles')
MONTHS = 'January|February|March|April|May|June|July|August|September|October|November|December'
PAGE_DATE = re.compile(rf'\b(?:updated|revised|effective|as of)\b[^.\d]{{0,20}}?((?:{MONTHS}) \d{{1,2}}, \d{{4}}|\d{{1,2}}/\d{{1,2}}/\d{{4}})', re.I)

STYLE = """body{margin:0 auto;max-width:760px;padding:16px;font:16px/1.45 system-ui,sans-serif;color:#17202a;background:#fff}
h1{font-size:22px;line-height:1.25;margin:0 0 12px}h2{font-size:17px;margin:22px 0 8px}p,dl{margin:0 0 10px}dt{font-weight:600}dd{margin:0 0 8px}
a{color:#0b57a4;overflow-wrap:anywhere}table{width:100%;table-layout:fixed;border-collapse:collapse;font-size:15px}
th,td{width:50%;text-align:left;vertical-align:top;padding:8px;border:1px solid #c3cad1;overflow-wrap:anywhere}
.same{color:#56616c}.gap{width:auto;text-align:center;color:#56616c;font-size:14px}
del{background:#ffdcd7;color:#7a1208}ins{background:#cdf0d3;color:#0b4a1b;font-weight:600}
details{margin:12px 0}summary{cursor:pointer;font-weight:600;padding:8px 0}pre{margin:0;font:inherit;font-size:15px;white-space:pre-wrap;overflow-wrap:anywhere}"""


def sentences(text):
    """The saved page text is mostly one long line, so it is compared sentence by sentence."""
    return [s for line in text.splitlines() for s in re.split(r'(?<=[.;:!?]) ', line) if s.strip()]


def _marked(old, new, marks):
    """Both texts with the words that differ between ``marks[0]`` (old) and ``marks[1]`` (new)."""
    before, after, sides = old.split(), new.split(), ([], [])
    for kind, a, b, c, d in SequenceMatcher(None, before, after).get_opcodes():
        for side, words, (start, end) in zip(sides, (before[a:b], after[c:d]), marks):
            if words:
                said = ' '.join(map(escape, words)) if start.startswith('<') else ' '.join(words)
                side.append(said if kind == 'equal' else start + said + end)
    return tuple(' '.join(side) for side in sides)


def passages(old, new, marks):
    """(kind, old, new) for each changed passage with a sentence around it; kind 'gap' stands for what is left out."""
    before, after = sentences(old), sentences(new)
    groups = SequenceMatcher(None, before, after, autojunk=False).get_grouped_opcodes(1)
    for number, group in enumerate(groups):
        if number:
            yield 'gap', '', ''
        for kind, a, b, c, d in group:
            yield ('same' if kind == 'equal' else 'changed',
                   *_marked(' '.join(before[a:b]), ' '.join(after[c:d]), marks))


def _fit(text, longest):
    return text if len(text) <= longest else text[:longest - 1].rstrip() + '…'


def _cut(text):
    return text if len(text) <= DETAILS else text[:DETAILS - len(CUT) - 2].rstrip() + '…\n' + CUT


def _folded(title, text):
    return f'<details><summary>{escape(title)}</summary><pre>{escape(text)}</pre></details>'


def _named(ident):
    return ident.replace('-', ' ').title()


def _long(day):
    return f'{day:%B} {day.day}, {day.year}'


def card(url, affected, versions, latest, found_at, again, notes=(), unused=False):
    """(content, page) of one card. ``versions`` holds (text or None, jurisdictions) for each approved copy, ``notes`` what
    else has to be said about the readings."""
    pairs = [entry.split(': ', 1) for entry in sorted(affected)]
    regions, names = (sorted({pair[i] for pair in pairs}) for i in (0, 1))
    names, places = ', '.join(names) or 'no fish waits for this page', ', '.join(map(_named, regions)) or 'no region'
    found = PAGE_DATE.search(latest or '')
    facts = [('What it touched' if unused else 'What it touches', names), ('Where', places),
             ('The page\'s date', found[1] if found else 'We found none on the page.'),
             ('First seen by us', _long(datetime.fromisoformat(found_at).astimezone(PACIFIC)))]
    until, if_no = (f'Until you answer, trip messages for these say: “{NOT_CONFIRMED}”',
                    f'Nothing is confirmed. Trip messages for these keep saying: “{NOT_CONFIRMED}”') if pairs and not unused else (
                    'No trip message changes because of this page.', 'Nothing changes.')
    again = again and not unused
    plain, tables, whole = [], [], []
    for old, who in versions:
        where = f' ({", ".join(map(_named, who))})' if len(versions) > 1 else ''
        title = 'Approved text and new text' + where
        if old is not None:
            whole.append(_folded('The whole approved text' + where, old))
        if old is None or latest is None:
            words = NO_TEXT if latest is None else NO_COPY
            plain += [title, words] + ([latest] if latest is not None else [])
            tables.append(f'<h2>{escape(title)}</h2><p>{words}</p>' + (f'<p>{escape(latest)}</p>' if latest is not None else ''))
            continue
        changes = [f'BEFORE: {a or "(not there)"}\nNOW: {b or "(taken out)"}'
                   for kind, a, b in passages(old, latest, [('[', ']'), ('[', ']')]) if kind == 'changed']
        shown = old.split() != latest.split()
        plain += [title + ', changed sentences only', *([] if shown else [NO_WORD]), *changes]
        rows = ''.join('<tr><td class="gap" colspan="2">… the same on both …</td></tr>' if kind == 'gap' else
                       f'<tr class="{kind}"><td>{a or "(not there)"}</td><td>{b or "(taken out)"}</td></tr>'
                       for kind, a, b in passages(old, latest, [('<del>', '</del>'), ('<ins>', '</ins>')]))
        tables.append(f'<h2>{escape(title)}</h2>{"" if shown else f"<p>{NO_WORD}</p>"}<table><thead><tr><th>Before</th><th>Now</th></tr></thead><tbody>{rows}</tbody></table>')
    if latest is not None:
        whole.append(_folded('The whole new text', latest))
    title = _fit(f'No answer needed: {names}' if unused else f'Confirm the changed fishing rule: {names}', 140)
    content = {
        'type': 'exception', 'line': 'skippercast', 'title': title,
        'details': _cut('\n'.join([*([UNUSED] if unused else []), *(f'{name}: {value}' for name, value in facts), until, *notes, '', *plain])),
        'words': None, 'target': _fit(f'{names} · {places}', 200), 'cost': 0, 'if_no': if_no,
        'evidence': [{'label': 'The official page', 'url': url}], 'rule': 'next-business-day',
        'started_at': int(datetime.fromisoformat(found_at).timestamp() * 1000), 'why': AGAIN if again else None, 'input': {}}
    page = (f'<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">'
            f'<title>{escape(title)}</title><style>{STYLE}</style><main>'
            + (f'<p><strong>{UNUSED}</strong></p>' if unused else '') + f'<h1>{escape(title)}</h1>'
            + (f'<p><strong>{AGAIN}</strong></p>' if again else '')
            + ''.join(f'<p>{escape(note)}</p>' for note in notes)
            + f'<p>{escape(until)}</p><dl>' + ''.join(f'<dt>{escape(name)}</dt><dd>{escape(value)}</dd>' for name, value in facts)
            + f'<dt>The official page</dt><dd><a href="{escape(url)}" rel="noopener">{escape(url)}</a></dd></dl>'
            + ''.join(tables + whole) + f'<h2>If you say no</h2><p>{escape(if_no)}</p></main></html>\n')
    return content, page


def _name(url):
    return hashlib.sha256(url.encode()).hexdigest()[:16]


def _last(folder):
    """The record of the card in ``folder``, or the one before it when the run that renewed it stopped."""
    for name in ('about.json', 'about.before.json'):
        if (folder / name).is_file():
            return json.loads((folder / name).read_text())
    return None


def _write(folder, about, text_of):
    """Bring one card in line with ``about`` and say whether that took anything. Its record, ``about.json``, is there
    only while the card is whole: it goes before anything else changes and comes back last."""
    record, last = folder / 'about.json', _last(folder)
    if record.is_file() and {**last, 'again': None} == {**about, 'again': None}:
        return False
    if record.is_file():
        record.replace(folder / 'about.before.json')
    again = bool(last) and (last.get('again') or last['content_sha256'] != about['content_sha256'])
    content, page = card(about['url'], about['affected'], [(text_of(version), who) for version, who in about['approved'].items()],
                         text_of(about['content_sha256']), about['found_at'], again, about['notes'], bool(about['unused_since']))
    folder.mkdir(parents=True, exist_ok=True)
    (folder / 'card.html').write_text(page)
    atomic_json(folder / 'card.json', content, indent=2)
    atomic_json(record, {**about, 'again': again}, indent=2)
    return True


def _close(folder):
    """The card is gone at once; what a stopped run leaves of it is cleared by the next one."""
    gone = folder.with_name('.gone-' + folder.name)
    folder.rename(gone)
    shutil.rmtree(gone)


def _later(row, digest):
    """A sentence when the newest reading of all found an approved text and not the one on the card."""
    if not row['approved_read']:
        return []
    read, region, approved = row['approved_read']
    if approved == digest or read <= max(row['seen'].values()):
        return []
    when = read.astimezone(PACIFIC)
    return [f'A later reading by another region found the approved text: {_named(region)} on {_long(when)} at {when:%-I:%M %p} Pacific time.']


def write_cards(archive, documents, text_of, used, now):
    """Bring ``archive/cards`` up to date. Returns the folders of the cards made or renewed now, and the addresses of
    the pages with a card that nobody uses any more, with the time since when, until ``mark_reported`` hears that it was
    said.

    A card goes when its page is ``confirmed``: every region that uses it read it today as approved. When no region uses
    it (``used`` holds the addresses in use), the card says so and goes after 30 days."""
    shelf, made, unused = archive / 'cards', [], {}
    for left in shelf.glob('.gone-*'):
        shutil.rmtree(left)
    for url, row in sorted(documents.items()):
        folder = shelf / _name(url)
        if not row['changed']:
            if row['confirmed'] and folder.is_dir():
                _close(folder)
            continue
        bundled = [d for d in row['changed'] if (archive / 'proposals' / d[:16] / 'meta.json').is_file()]
        if not bundled:
            continue  # the triage has said that this page could not be copied yet
        digest = max(bundled, key=lambda d: (row['seen'][d], d))
        approved = {}
        for version, ident in sorted(row['copies'], key=lambda pair: pair[::-1]):
            approved.setdefault(version, []).append(ident)
        meta = json.loads((archive / 'proposals' / digest[:16] / 'meta.json').read_text())
        about = {'url': url, 'content_sha256': digest, 'affected': sorted(row['affected']), 'approved': approved,
                 'found_at': meta['found_at'], 'notes': ([SEVERAL] if len(row['seen']) > 1 else []) + _later(row, digest), 'unused_since': None, 'reported': False}
        if _write(folder, about, text_of):
            made.append(str(folder))
    names = {_name(url) for url in used}
    for folder in sorted(shelf.glob('*')):
        last = _last(folder)
        if last:  # one of an older form lacks some of these
            last = {'found_at': now.isoformat(), 'notes': [SEVERAL] if last.get('several') else [], 'unused_since': None, 'reported': False, 'again': False, **last}
        if not last:
            _close(folder)  # never finished, and there is nothing to finish it from now
        elif folder.name in names:  # open again when nobody used it for a while; a card that is whole and open stays as it is
            _write(folder, {**last, 'unused_since': None, 'reported': False}, text_of)
        elif last['reported'] and now - datetime.fromisoformat(last['unused_since']) >= KEPT:
            _close(folder)
        else:
            since = last['unused_since'] or now.isoformat()
            _write(folder, {**last, 'unused_since': since}, text_of)
            if not last['reported']:
                unused[last['url']] = since
    return made, unused


def mark_reported(archive, unused):
    """The report that names these pages is out, so the next one doesn't. Another run may have been here since: a card that
    went, or whose page became unused another time, isn't meant."""
    for url, since in unused.items():
        record = archive / 'cards' / _name(url) / 'about.json'
        about = json.loads(record.read_text()) if record.is_file() else {}
        if about.get('unused_since') == since:
            atomic_json(record, {**about, 'reported': True}, indent=2)
