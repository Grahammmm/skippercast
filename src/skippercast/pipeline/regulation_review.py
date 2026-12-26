"""Collect official review evidence; apply explicit, hash-bound review decisions.

Collection never approves a rule. Read the packet, edit the registry, then supply
a decision for each source and a fingerprint of the reviewed legal content.
"""
import argparse
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from copy import deepcopy
from datetime import date, datetime, timezone
from difflib import unified_diff
import hashlib
from itertools import islice
import json
import os
import re
import subprocess
from pathlib import Path
import sys
from zoneinfo import ZoneInfo

from ..platform.contracts import REPO, ID, atomic_json, read_json, within
from .collect import Client, source, stamp
from .parsers import watch_content_v4
from .regulations import content_hash, legal_content, regulatory_snapshot, validate_bindings, watch_jobs


def jurisdiction_files(ident, root=REPO):
    if not ID.fullmatch(ident):
        raise ValueError('Invalid jurisdiction ID')
    jurisdiction = read_json(within(root, f'jurisdictions/{ident}.json'))
    registry_path = within(root / 'dist', jurisdiction['regulations_asset'])
    registry = read_json(registry_path)
    validate_bindings(jurisdiction, registry)
    return jurisdiction, registry, registry_path


COLLECTION_MARKER = '.collection-in-progress'


@contextmanager
def _reserve_packet_dir(output):
    """Own a packet folder while one collection fetches and writes into it.

    Cooperating collectors only: the marker is created exclusively, so one wins.
    A stale marker is evidence and is never reclaimed. Only our own marker is
    removed, and never in place of an original exception.
    """
    output.mkdir(parents=True, exist_ok=True)
    marker = output / COLLECTION_MARKER
    try:
        os.close(os.open(marker, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600))
    except FileExistsError:
        raise ValueError('Use a new packet directory; preserve previous evidence') from None
    try:
        # A competitor may have finished between the early preflight and the marker.
        if any(entry.name != COLLECTION_MARKER for entry in output.iterdir()):
            raise ValueError('Use a new packet directory; preserve previous evidence')
        yield
    except BaseException:
        try:
            marker.unlink()
        except OSError:
            pass
        raise
    marker.unlink()


def collect_packet(ident, output, root=REPO, now=None):
    now = now or datetime.now(timezone.utc)
    jurisdiction, registry, _ = jurisdiction_files(ident, root)
    output = Path(output)
    if output.exists() and not output.is_dir():
        raise ValueError('Packet output is not a folder')
    if output.exists() and any(output.iterdir()):
        raise ValueError('Use a new packet directory; preserve previous evidence')
    with _reserve_packet_dir(output):
        return _collect_into(ident, output, jurisdiction, registry, now)


def keeping_client(output, source_id):
    """A collector client that also saves the document it read, beside the hash it reports."""
    class ReviewClient(Client):
        def get(self, url, as_json=False, as_pdf=False, as_binary=False):
            if as_pdf:
                body = super().get(url, as_pdf=True, as_binary=True)
                if not body.startswith(b'%PDF-'):
                    raise ValueError('Expected PDF')
                (output / (source_id + '.pdf')).write_bytes(body)
                return {'content_sha256': hashlib.sha256(body).hexdigest(), 'normalization': 'pdf-bytes-v1',
                        'interpretation': 'manual review required', 'permission_to_fish': None}
            body = super().get(url, as_json, as_pdf, as_binary)
            if isinstance(body, str):
                (output / (source_id + '.html')).write_text(body)
                (output / (source_id + '.txt')).write_text(watch_content_v4(body))
            return body
    return ReviewClient


def _collect_into(ident, output, jurisdiction, registry, now):
    def fetch(job):
        source_id = job[0]
        if not ID.fullmatch(source_id):
            raise ValueError('Invalid source ID')
        return source_id, source(*job, now=now, client_factory=keeping_client(output, source_id))

    with ThreadPoolExecutor(max_workers=4) as pool:
        sources = dict(pool.map(fetch, watch_jobs(jurisdiction['watches'])))
    packet = {'schema_version': 1, 'jurisdiction_id': ident, 'collected_at': stamp(now),
              'completed_at': stamp(), 'rules_content_sha256': content_hash(registry), 'sources': sources}
    atomic_json(output / 'packet.json', packet)
    atomic_json(output / 'coverage.json', coverage(registry, sources, now))
    return packet


def coverage(registry, sources, now, source_scope_ids=None):
    snapshot = regulatory_snapshot(sources, now, registry, source_scope_ids)
    local_date = now.astimezone(ZoneInfo(registry['timezone'])).date().isoformat()
    report = {'jurisdiction_id': registry['jurisdiction_id'], 'revision': registry['revision'],
            'reviewed_at': registry['reviewed_at'], 'valid_through': registry['valid_through'],
            'rules_review_status': snapshot['rules_review_status'],
            'source_scope_ids': snapshot.get('source_scope_ids'),
            'valid_for_current_date': registry['valid_from'] <= local_date <= registry['valid_through'],
            'checked_at': snapshot['checked_at'], 'review_required': snapshot['review_required'],
            'checks': snapshot['checks'],
            'areas': {p['id']: {'name': p['name'], 'required_sources': p['source_ids'],
                'live_clearance_required': p.get('live_clearance_required', False),
                'issues': [s for s in p['source_ids'] if snapshot['checks'][s]['status'] != 'unchanged']}
                for p in registry.get('area_notices', [])},
            'species': {ident: {'name': p['name'], 'required_sources': p['source_ids'],
                'issues': [s for s in p['source_ids'] if snapshot['checks'][s]['status'] != 'unchanged']}
                for ident, p in registry['species'].items()}}
    if source_scope_ids is not None:
        # Assessment describes coverage, never approval. Keep conservative legacy
        # issues (including omitted sources) and required_sources unchanged.
        for group in ('species', 'areas'):
            for row in report[group].values():
                omitted = [s for s in row['required_sources']
                           if snapshot['checks'][s]['status'] == 'out-of-scope']
                row['out_of_scope_sources'] = omitted
                row['assessment_status'] = ('evaluated' if not omitted else
                    'not-evaluated' if len(omitted) == len(row['required_sources']) else 'partial')
    return report


def _check_shapes(packet, decision):
    """Name a malformed field (never its value) before any review rule runs."""
    def _iso(value):
        try:
            return isinstance(value, str) and bool(datetime.fromisoformat(value.replace('Z', '+00:00')))
        except ValueError:
            return False
    if not isinstance(packet, dict) or not isinstance(decision, dict):
        raise ValueError('packet and decision must be objects')
    if not _iso(decision.get('reviewed_at')):
        raise ValueError('decision.reviewed_at must be an ISO time string')
    species = decision.get('reviewed_species', [])
    if not isinstance(species, list) or not all(isinstance(s, str) for s in species):
        raise ValueError('decision.reviewed_species must be a list of species ids')
    if not isinstance(decision.get('sources', {}), dict):
        raise ValueError('decision.sources must be an object')
    for ident, choice in decision.get('sources', {}).items():
        if not isinstance(choice, dict) or not isinstance(choice.get('note', ''), str):
            raise ValueError(f'decision.sources.{ident} must be an object')
        if not isinstance(choice.get('content_sha256'), (str, type(None))):
            raise ValueError(f'decision.sources.{ident}.content_sha256 must be a string')
    if not isinstance(packet.get('sources'), dict):
        raise ValueError('packet.sources must be an object')
    for ident, record in packet['sources'].items():
        if not isinstance(record, dict) or not isinstance(record.get('data') or {}, dict):
            raise ValueError(f'packet.sources.{ident} must be an object')
        if record.get('data_retrieved_at') not in (None, '') and not _iso(record['data_retrieved_at']):
            raise ValueError(f'packet.sources.{ident}.data_retrieved_at must be an ISO time string')


SAME_MEANING, MEANING_CHANGED = 'same meaning', 'meaning changed'
NO_PAGE_DATE = 'the page gives no date'


def _day(value):
    """A real YYYY-MM-DD day, or None."""
    if not isinstance(value, str) or not re.fullmatch(r'\d{4}-\d{2}-\d{2}', value):
        return None
    try:
        return date.fromisoformat(value)
    except ValueError:
        return None


def _check_reading(ident, choice, review_day):
    """Who read a page, who checked that, the page's date, and whether the rules on it still mean the same."""
    reader, checker = (''.join(name.split()).casefold() if isinstance(name := choice.get(key), str) else ''
                       for key in ('read_by', 'checked_by'))
    if not reader:
        raise ValueError(f'{ident}: say who read it (read_by)')
    if not checker:
        raise ValueError(f'{ident}: say who checked it (checked_by)')
    if reader == checker:
        raise ValueError(f'{ident}: read_by and checked_by are the same name, and it takes two people')
    page_day = _day(choice.get('page_date'))
    if not page_day and choice.get('page_date') != NO_PAGE_DATE:
        raise ValueError(f'{ident}: give the page\'s own date (page_date) as YYYY-MM-DD, or "{NO_PAGE_DATE}"')
    if page_day and page_day > review_day:
        raise ValueError(f'{ident}: page_date is after the review')
    if choice.get('meaning') not in (SAME_MEANING, MEANING_CHANGED):
        raise ValueError(f'{ident}: say "{SAME_MEANING}" or "{MEANING_CHANGED}" (meaning)')
    if choice['meaning'] == SAME_MEANING:
        return
    yes = choice.get('graham_yes')
    if not isinstance(yes, dict):
        raise ValueError(f"{ident}: its meaning changed, so it waits for Graham's yes (graham_yes: card and date)")
    if not isinstance(yes.get('card'), str) or not yes['card'].strip():
        raise ValueError(f"{ident}: give the number of Graham's card (graham_yes.card)")
    yes_day = _day(yes.get('date'))
    if not yes_day:
        raise ValueError(f"{ident}: give the date of Graham's yes as YYYY-MM-DD (graham_yes.date)")
    if yes_day > review_day:
        raise ValueError(f"{ident}: the date of Graham's yes is after the review")
    if page_day and yes_day < page_day:
        raise ValueError(f"{ident}: Graham's yes is older than the page, so he has not seen this text")


NUMBER_WORDS = {word: str(n) for n, word in enumerate(
    'zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen twenty'.split())}
NUMBER_WORDS.update({word: str(n) for n, word in zip(range(30, 100, 10), 'thirty forty fifty sixty seventy eighty ninety'.split())}, hundred='100', half='1/2',
                    dozen='12', score='20', couple='2', pair='2', single='1', double='2', thirtieth='30')
ORDINALS = ('first second third fourth fifth sixth seventh eighth ninth tenth eleventh twelfth thirteenth fourteenth fifteenth sixteenth '
            'seventeenth eighteenth nineteenth twentieth').split()
NUMBER_WORDS.update({prefix + word: str(n) for tens, prefix, last in ((0, '', 20), (20, 'twenty-', 9), (30, 'thirty-', 1))
                     for n, word in enumerate(ORDINALS[:last], tens + 1)})
MONTH = 'Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|June?|July?|Aug(?:ust)?|Sept?(?:ember)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?'
NUMBERS = re.compile(r'\d+(?:[.,/]\d+)*|[¼½¾]|\b(?:' + '|'.join([MONTH, *sorted(NUMBER_WORDS, key=len, reverse=True)]) + r')\b', re.I)
PERIOD = ('valid_from', 'valid_through')  # how long the approval holds; the rules in it are compared one by one


def _numbers(value, name=False):
    """``value`` with each sentence and each name cut down to the numbers and months in it. The rest stays whole: dates, codes
    and addresses (one word), lists of pages, yes or no. No list of words is complete: this only guards the readers' answer."""
    if isinstance(value, dict):
        return {key: part if key == 'windows' else _numbers(part, key == 'name') for key, part in value.items()}
    if isinstance(value, list):
        return [_numbers(part) for part in value]
    if isinstance(value, str) and (name or ' ' in value.strip()):
        return tuple(NUMBER_WORDS.get(found, found[:3] if found[0].isalpha() else found) for found in NUMBERS.findall(value.lower()))
    return value


def _rules_of(registry):
    """All legal content (``legal_content``) as {key: (name, content, pages it cites)}. What names no page of its own,
    such as the notes for every fish, rests on all of them."""
    content, every = legal_content(registry), set(registry['sources'])
    rules = {('species', ident): (rule['name'], rule, set(rule['source_ids'])) for ident, rule in content.pop('species').items()}
    for notice in content.pop('area_notices') or []:
        key = ('area', notice.get('id'))
        while key in rules:  # a second notice with the same id hides nothing
            key = (*key, 'again')
        rules[key] = (notice.get('name') or notice.get('id'), notice, set(notice['source_ids']))
    for ident, spec in content.pop('sources').items():
        rules['source', ident] = (spec['name'] or ident, spec, {ident})
    return rules | {('all', key): (key, {key: value}, every) for key, value in content.items() if key not in PERIOD}


def _check_meaning(registry, before, choices, review_day):
    """Two names on every page that changed since ``before`` was approved, and an answer for every rule that did.

    A rule whose page changed, now or before, needs Graham's yes on one of those changed pages. When none of them did, a
    page that the rule cites now answers: with "same meaning" by two people, or with his yes, which another number,
    month, date, line or page always needs."""
    approved = {ident: choice for ident, choice in choices.items() if choice['decision'] == 'approve'}
    old = {ident: spec.get('approved_content_sha256') for ident, spec in before['sources'].items()}
    # A changed page on hold counts too: until somebody has read it, no other page answers for it.
    changed = {ident for ident, choice in choices.items() if choice['content_sha256'] != old.get(ident)}
    read = {ident for ident, choice in approved.items() if choice.get('meaning') is not None}
    for ident in sorted(approved.keys() & changed | read):
        _check_reading(ident, approved[ident], review_day)
    answered = {ident for ident in read if approved[ident]['meaning'] == MEANING_CHANGED}
    was, now = _rules_of(before), _rules_of(registry)
    for key in sorted(was.keys() | now.keys(), key=str):
        (_, then, left), (_, rule, cited) = (rules.get(key, ('', {}, set())) for rules in (was, now))
        written = lambda side, field: (field in side, json.dumps(side.get(field), sort_keys=True))  # as the fingerprint sees it: 1 is not yes
        fields = [field for field in dict.fromkeys([*then, *rule]) if written(then, field) != written(rule, field)]
        moved = (left | cited) & changed
        # What was taken out cites nothing now: its last pages answer, or any page when those are gone as well.
        last = moved or cited or left & choices.keys()
        pages = last or set(choices)
        wording = not moved and _numbers(then) == _numbers(rule)
        if not fields or pages & (read if wording else answered):
            continue
        # Of any page, the best ones to name are those that the rules on a removed page cite now.
        best = last or set().union(*(now[k][2] for k in was.keys() & now.keys() if k[0] != 'all' and left & was[k][2]))
        where = ' or '.join(sorted(best or pages))
        raise ValueError(f"{(now.get(key) or was[key])[0]}: {', '.join(fields)} changed in the rules, so say " + (
            f'"{SAME_MEANING}" with two names (read_by, checked_by) or "{MEANING_CHANGED}" with Graham\'s yes for {where}' if wording else
            f"\"{MEANING_CHANGED}\" for {where}, with Graham's yes: {MEANING_CHANGED} is not {SAME_MEANING}"))


def approved_on_main(path):
    """The registry at ``path`` as origin/main has it. What was last approved is read there and never handed in."""
    try:
        # The whole name of the ref, so that a local branch called origin/main is not taken for it.
        shown = subprocess.run(['git', '-C', str(path.parent), 'show', f'refs/remotes/origin/main:./{path.name}'],
                               capture_output=True, timeout=60, check=True).stdout
    except (OSError, subprocess.SubprocessError):
        raise ValueError('Could not read the last approved rules from origin/main. Run "git fetch origin main" and try again.') from None
    try:
        return json.loads(shown)
    except ValueError:
        raise ValueError('The rules on origin/main are not readable, so there is nothing to compare with.') from None


def approved_registry(registry, jurisdiction, packet, decision, now=None, *, before):
    """Pure review gate: fail on stale, changed, cross-jurisdiction or incomplete evidence.

    ``before`` is the registry as last approved. It says which pages and rules changed since, so there is no default:
    ``approved_on_main`` reads it.
    """
    now = now or datetime.now(timezone.utc)
    _check_shapes(packet, decision)
    validate_bindings(jurisdiction, registry)
    if packet.get('jurisdiction_id') != jurisdiction['id'] or decision.get('jurisdiction_id') != jurisdiction['id']:
        raise ValueError('Review belongs to another jurisdiction')
    if decision.get('rules_content_sha256') != content_hash(registry):
        raise ValueError('Legal content changed since the review decision')
    if set(decision.get('reviewed_species', [])) != set(registry['species']):
        raise ValueError('Every published species needs an explicit review')
    if set(decision.get('sources', {})) != set(registry['sources']):
        raise ValueError('Every required source needs a review decision')
    reviewed = datetime.fromisoformat(decision['reviewed_at'].replace('Z', '+00:00'))
    if reviewed.tzinfo is None or not -1 <= (now-reviewed).total_seconds()/3600 <= 36:
        raise ValueError('Review time must be recent and timezone-aware')
    if not isinstance(decision.get('revision'), str) or not decision['revision']:
        raise ValueError('A review revision is required')
    data = deepcopy(registry)
    for ident, spec in data['sources'].items():
        record = packet['sources'].get(ident, {})
        choice = decision['sources'][ident]
        observed = record.get('data') or {}
        retrieved = datetime.fromisoformat(record['data_retrieved_at'].replace('Z', '+00:00')) if record.get('data_retrieved_at') else None
        if choice.get('content_sha256') != observed.get('content_sha256') or len(choice.get('note', '').strip()) < 20:
            raise ValueError(f'Review must name the inspected hash and conclusion: {ident}')
        if choice.get('decision') not in ('approve', 'hold'):
            raise ValueError(f'Choose approve or hold for {ident}')
        if record.get('url') != spec['url']:
            raise ValueError(f'Source identity changed for {ident}')
        if choice['decision'] == 'approve':
            if record.get('status') != 'ok' or not retrieved or retrieved.tzinfo is None or not -1 <= (now-retrieved).total_seconds()/3600 <= 36:
                raise ValueError(f'No fresh matching source for {ident}')
            if not re.fullmatch(r'[a-f0-9]{64}', choice.get('content_sha256') or '') or not observed.get('normalization'):
                raise ValueError(f'Approval requires a valid fingerprint and normalizer: {ident}')
            if retrieved > reviewed:
                raise ValueError(f'Review predates source retrieval: {ident}')
        spec['approved_content_sha256'] = choice['content_sha256'] if choice['decision'] == 'approve' else None
        spec['reviewed_at'] = decision['reviewed_at']
        spec['review_note'] = choice['note']
        if choice['decision'] == 'approve' and spec['normalization'] != observed['normalization']:
            raise ValueError(f'Normalizer changed after source review: {ident}')
    if before.get('jurisdiction_id') != jurisdiction['id'] or before.get('approved_rules_content_sha256') != content_hash(before):
        raise ValueError('The rules to compare with are not an approved registry of this jurisdiction')
    _check_meaning(registry, before, decision['sources'], reviewed.astimezone(ZoneInfo(registry['timezone'])).date())
    data['revision'] = decision['revision']
    data['reviewed_at'] = decision['reviewed_at']
    data['review_record'] = decision.get('record_path')
    data['approved_rules_content_sha256'] = decision['rules_content_sha256']
    return regulatory_snapshot(packet['sources'], now, data)


def _packet_sources(folder):
    path = folder / 'packet.json'
    if not path.is_file():
        raise ValueError('missing packet.json')
    packet = read_json(path)
    sources = packet.get('sources') if isinstance(packet, dict) else None
    if not isinstance(sources, dict):
        raise ValueError('packet.sources must be an object')
    for ident, record in sources.items():
        if not isinstance(record, dict):
            raise ValueError(f'packet.sources.{ident} must be an object')
        if record.get('data') is not None and not isinstance(record['data'], dict):
            raise ValueError(f'packet.sources.{ident}.data must be an object or null')
    return sources


def _unavailable_reason(record):
    if record.get('status') != 'ok':
        return f"status {record.get('status')!r}"
    data = record.get('data')
    if data is None:
        return 'no data'
    digest = data.get('content_sha256')
    if not isinstance(digest, str) or not re.fullmatch(r'[a-f0-9]{64}', digest):
        return 'missing or invalid content_sha256'
    normalization = data.get('normalization')
    if not isinstance(normalization, str) or not normalization:
        return 'missing or invalid normalization'
    return None


def _saved_text(folder, ident):
    try:
        path = within(folder, ident + '.txt')
        if path.is_file():
            return path.read_text(encoding='utf-8').splitlines()
    except (ValueError, OSError, RuntimeError):
        # An unreadable, undecodable or out-of-packet sidecar isn't review evidence.
        pass
    return None


def _changed_details(ident, old_dir, new_dir, before, after):
    normalization = before['normalization']
    note = 'hash-only: manual review (no saved text to diff)'
    if normalization == 'text-and-links-v4':
        old_text = _saved_text(old_dir, ident)
        new_text = _saved_text(new_dir, ident)
        if old_text is not None and new_text is not None:
            lines = list(islice(unified_diff(old_text, new_text, f'old/{ident}.txt',
                                            f'new/{ident}.txt', lineterm=''), 201))
            return [*lines[:200], 'truncated'] if len(lines) > 200 else lines
    elif normalization == 'pdf-bytes-v1':
        note = 'PDF bytes changed: read both files'
    elif normalization == 'ecfr-section-text-v1':
        # The collector's generic text sidecar is not what the eCFR adapter hashes.
        note = 'hash-only: manual review (no saved eCFR-normalized text to diff)'
    return [f"old sha256: {before['content_sha256']}", f"new sha256: {after['content_sha256']}", note]


def _diff_packets(old_dir, new_dir, source_id):
    packets = []
    for side, folder in [('old', old_dir), ('new', new_dir)]:
        try:
            packets.append(_packet_sources(folder))
        except (OSError, ValueError) as error:
            print(f'regulation review diff refused: {side}: {error}', file=sys.stderr)
            return 2
    old, new = packets
    ids = old.keys() | new.keys()
    if source_id is not None:
        ids &= {source_id}
    for ident in sorted(ids):
        if ident not in old:
            print(f'{ident}: added')
            continue
        if ident not in new:
            print(f'{ident}: removed')
            continue
        unavailable = [f'{side} {reason}' for side, record in [('old', old[ident]), ('new', new[ident])]
                       if (reason := _unavailable_reason(record))]
        if unavailable:
            print(f'{ident}: unavailable: ' + '; '.join(unavailable))
            continue
        before, after = old[ident]['data'], new[ident]['data']
        a, b = before['normalization'], after['normalization']
        if a != b:
            print(f'{ident}: incomparable: normalization {a} vs {b}')
        elif before['content_sha256'] == after['content_sha256']:
            print(f'{ident}: unchanged')
        else:
            print(f'{ident}: changed')
            for line in _changed_details(ident, old_dir, new_dir, before, after):
                print(line)
    return 0


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest='command', required=True)
    collect = commands.add_parser('collect')
    collect.add_argument('--jurisdiction', required=True)
    collect.add_argument('--output', type=Path, required=True)
    apply = commands.add_parser('apply')
    apply.add_argument('--jurisdiction', required=True)
    apply.add_argument('--packet', type=Path, required=True)
    apply.add_argument('--decision', type=Path, required=True)
    fingerprint = commands.add_parser('fingerprint')
    fingerprint.add_argument('--jurisdiction', required=True)
    diff = commands.add_parser('diff', help='Compare saved review packets offline')
    diff.add_argument('--old', type=Path, required=True)
    diff.add_argument('--new', type=Path, required=True)
    diff.add_argument('--source')
    args = parser.parse_args()
    if args.command == 'diff':
        return _diff_packets(args.old, args.new, args.source)
    try:
        _run(args)
    except (ValueError, OSError) as e:
        if args.command == 'fingerprint':
            raise
        print(f'regulation review refused: {e}', file=sys.stderr)
        return 1
    return 0


def _run(args):
    if args.command == 'collect':
        result = collect_packet(args.jurisdiction, args.output)
        print(json.dumps({'jurisdiction_id': args.jurisdiction, 'sources': {k: v['status'] for k,v in result['sources'].items()}}))
    else:
        jurisdiction, registry, path = jurisdiction_files(args.jurisdiction)
        if args.command == 'fingerprint':
            print(content_hash(registry))
        else:
            result = approved_registry(registry, jurisdiction, read_json(args.packet), read_json(args.decision),
                                       before=approved_on_main(path))
            atomic_json(path, result, indent=2)
            print(json.dumps({'revision': result['revision'], 'review_required': result['review_required']}))


if __name__ == '__main__':
    raise SystemExit(main())
