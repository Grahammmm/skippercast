"""One card for each changed official page: the approved and the new text side by side, for Graham.

Made from the bundle of scripts/rules_triage.py and written to the archive's ``cards`` folder, nowhere else.
``card.json`` holds the fields of ``Content`` in the approval page (business-2027, agency/worker/src/cards/cards.ts);
``card.html`` is the same card to read on a phone. A page that changes again before anybody answered keeps its one
card, with the newest text. When the page is the approved one again, its card goes; the bundle stays.
"""
from datetime import datetime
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
AGAIN = 'The page changed again before this card was answered.'
PACIFIC = ZoneInfo('America/Los_Angeles')
MONTHS = 'January|February|March|April|May|June|July|August|September|October|November|December'
PAGE_DATE = re.compile(rf'\b(?:updated|revised|effective|as of)\b[^.\d]{{0,20}}?((?:{MONTHS}) \d{{1,2}}, \d{{4}}|\d{{1,2}}/\d{{1,2}}/\d{{4}})', re.I)

STYLE = """body{margin:0 auto;max-width:760px;padding:16px;font:16px/1.45 system-ui,sans-serif;color:#17202a;background:#fff}
h1{font-size:22px;line-height:1.25;margin:0 0 12px}h2{font-size:17px;margin:22px 0 8px}p,dl{margin:0 0 10px}dt{font-weight:600}dd{margin:0 0 8px}
a{color:#0b57a4;overflow-wrap:anywhere}table{width:100%;table-layout:fixed;border-collapse:collapse;font-size:15px}
th,td{width:50%;text-align:left;vertical-align:top;padding:8px;border:1px solid #c3cad1;overflow-wrap:anywhere}
.same{color:#56616c}.gap{width:auto;text-align:center;color:#56616c;font-size:14px}
del{background:#ffdcd7;color:#7a1208}ins{background:#cdf0d3;color:#0b4a1b;font-weight:600}"""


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


def _named(ident):
    return ident.replace('-', ' ').title()


def _long(day):
    return f'{day:%B} {day.day}, {day.year}'


def card(url, affected, versions, latest, found_at, again):
    """(content, page) of one card. ``versions`` holds (text or None, jurisdictions) for each approved copy."""
    pairs = [entry.split(': ', 1) for entry in sorted(affected)]
    regions, names = (sorted({pair[i] for pair in pairs}) for i in (0, 1))
    names, places = ', '.join(names) or 'no fish waits for this page', ', '.join(map(_named, regions)) or 'no region'
    found = PAGE_DATE.search(latest or '')
    facts = [('What it touches', names), ('Where', places),
             ('The page\'s date', found[1] if found else 'We found none on the page.'),
             ('First seen by us', _long(datetime.fromisoformat(found_at).astimezone(PACIFIC)))]
    until, if_no = (f'Until you answer, trip messages for these say: “{NOT_CONFIRMED}”',
                    f'Nothing is confirmed. Trip messages for these keep saying: “{NOT_CONFIRMED}”') if pairs else (
                    'No trip message changes because of this page.', 'Nothing changes.')
    plain, tables = [], []
    for old, who in versions:
        title = 'Approved text and new text' + (f' ({", ".join(map(_named, who))})' if len(versions) > 1 else '')
        if old is None or latest is None:
            words = NO_TEXT if latest is None else NO_COPY
            plain += [title, words] + ([latest] if latest is not None else [])
            tables.append(f'<h2>{escape(title)}</h2><p>{words}</p>' + (f'<p>{escape(latest)}</p>' if latest is not None else ''))
            continue
        plain.append(title)
        for kind, a, b in passages(old, latest, [('[', ']'), ('[', ']')]):
            if kind == 'changed':
                plain.append(f'BEFORE: {a or "(not there)"}\nNOW: {b or "(taken out)"}')
        rows = ''.join('<tr><td class="gap" colspan="2">… the same on both …</td></tr>' if kind == 'gap' else
                       f'<tr class="{kind}"><td>{a or "(not there)"}</td><td>{b or "(taken out)"}</td></tr>'
                       for kind, a, b in passages(old, latest, [('<del>', '</del>'), ('<ins>', '</ins>')]))
        tables.append(f'<h2>{escape(title)}</h2><table><thead><tr><th>Before</th><th>Now</th></tr></thead><tbody>{rows}</tbody></table>')
    title = _fit(f'Confirm the changed fishing rule: {names}', 140)
    content = {
        'type': 'exception', 'line': 'skippercast', 'title': title,
        'details': _fit('\n'.join([*(f'{name}: {value}' for name, value in facts), until, '', *plain]), 4000),
        'words': None, 'target': _fit(f'{names} · {places}', 200), 'cost': 0, 'if_no': if_no,
        'evidence': [{'label': 'The official page', 'url': url}], 'rule': 'next-business-day',
        'started_at': int(datetime.fromisoformat(found_at).timestamp() * 1000), 'why': AGAIN if again else None, 'input': {}}
    page = (f'<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">'
            f'<title>{escape(title)}</title><style>{STYLE}</style><main><h1>{escape(title)}</h1>'
            + (f'<p><strong>{AGAIN}</strong></p>' if again else '')
            + f'<p>{escape(until)}</p><dl>' + ''.join(f'<dt>{escape(name)}</dt><dd>{escape(value)}</dd>' for name, value in facts)
            + f'<dt>The official page</dt><dd><a href="{escape(url)}" rel="noopener">{escape(url)}</a></dd></dl>'
            + ''.join(tables) + f'<h2>If you say no</h2><p>{escape(if_no)}</p></main></html>\n')
    return content, page


def write_cards(archive, documents, versions_of, text_of, all_read):
    """Bring ``archive/cards`` up to date and return the folders of the cards made or renewed now.

    ``all_read`` is False when a region's receipt was missing or old: such a day closes no card.
    """
    made = []
    for url, row in sorted(documents.items()):
        folder = archive / 'cards' / hashlib.sha256(url.encode()).hexdigest()[:16]
        record = folder / 'about.json'
        if not row['changed']:
            if all_read and row['matching'] and folder.is_dir():
                shutil.rmtree(folder)
            continue
        bundled = [d for d in row['changed'] if (archive / 'proposals' / d[:16] / 'meta.json').is_file()]
        if not bundled:
            continue  # the triage has said that this page could not be copied yet
        digest = max(bundled, key=lambda d: (row['seen'][d], d))
        about = {'url': url, 'content_sha256': digest, 'affected': sorted(row['affected'])}
        last = json.loads(record.read_text()) if record.is_file() else None
        if last and {**last, 'again': None} == {**about, 'again': None}:
            continue
        again = bool(last) and (last['again'] or last['content_sha256'] != digest)
        meta = json.loads((archive / 'proposals' / digest[:16] / 'meta.json').read_text())
        content, page = card(url, about['affected'], [(old, who) for _, old, who in versions_of(row['changed'][digest])],
                             text_of(digest), meta['found_at'], again)
        folder.mkdir(parents=True, exist_ok=True)
        (folder / 'card.html').write_text(page)
        atomic_json(folder / 'card.json', content, indent=2)
        atomic_json(record, {**about, 'again': again}, indent=2)  # last: a run stopped before this writes the card again
        made.append(str(folder))
    return made
