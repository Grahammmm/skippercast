"""The rules triage: nothing on an unchanged day, one bundle and at most one reading per new change (AGE-7408)."""
from copy import deepcopy
from datetime import datetime, timedelta, timezone
import fcntl
import hashlib
import json
from pathlib import Path
import threading
import time

import pytest

from scripts.rules_triage import command_reader, review_due, triage

NOW = datetime(2026, 12, 23, 12, tzinfo=timezone.utc)
URL = 'https://wildlife.ca.gov/rules'
OLD, NEW = 'Season opens April 1.\n', 'Season opens May 1.\n'


def sha(text):
    return hashlib.sha256(text.encode()).hexdigest()


class Official:
    """The one cited page and the receipt the daily job would publish about it."""

    def __init__(self, text=OLD):
        self.text, self.fetches, self.checked = text, 0, NOW

    def fetch(self, watch, source_id, folder, now):
        self.fetches += 1
        (folder / (source_id + '.txt')).write_text(self.text)
        return sha(self.text)

    def receipt(self, region, now):
        status = 'unchanged' if self.text == OLD else 'changed'
        return {'checked_at': self.checked.isoformat(), 'rules_watch': {'state': status},
                'checks': {'rules-area': {'status': status, 'content_sha256': sha(self.text)}},
                'species': {'lingcod': {'name': 'Lingcod', 'required_sources': ['rules-area']}}, 'areas': {}}


JURISDICTIONS = [('california-central', {'watches': {'rules-area': {'url': URL}}},
                  {'jurisdiction_id': 'california-central', 'reviewed_regions': [{'id': 'morro-bay'}],
                   'timezone': 'America/Los_Angeles', 'valid_through': '2027-03-31',
                   'sources': {'rules-area': {'url': URL, 'approved_content_sha256': sha(OLD)}},
                   'species': {'lingcod': {'season': 'Opens April 1', 'source_ids': ['rules-area']},
                               'crab': {'season': 'All year', 'source_ids': ['rules-other']}}})]


NOTHING = '{"rule_change": false, "why": "wording only", "changes": [], "test": ""}'


def _change(quote):
    return {'jurisdiction': 'california-central', 'record': 'lingcod', 'field': 'season', 'old': 'April 1', 'new': 'May 1',
            'quote': quote}


def run(official, archive, receipt=None, reader=None):
    return triage(JURISDICTIONS, archive, NOW, receipt or official.receipt, official.fetch, pause=lambda seconds: None,
                  reader=reader)


def test_a_change_is_read_once_and_a_quote_that_is_not_on_the_page_is_marked(tmp_path):
    official, prompts = Official(), []

    def reader(prompt):
        prompts.append(prompt.read_text())
        return 'Here it is: ' + json.dumps({'rule_change': True, 'why': 'later opener', 'test': 't', 'changes': [
            _change('Season opens May 1.'), _change('Season opens June 1.')]})

    assert run(official, tmp_path, reader=reader)['model_calls'] == 0  # unchanged: nobody is asked
    official.text = NEW
    first = run(official, tmp_path, reader=reader)
    assert first['model_calls'] == 1 and run(official, tmp_path, reader=reader)['model_calls'] == 0
    [prompt] = prompts
    assert '+Season opens May 1.' in prompt and 'Opens April 1' in prompt and 'All year' not in prompt
    proposal = json.loads((tmp_path / 'proposals' / sha(NEW)[:16] / 'proposal.json').read_text())
    assert [c['quote_on_page'] for c in proposal['changes']] == [True, False]


def test_a_federal_rule_published_after_the_first_run_is_saved_once_for_a_person(tmp_path):
    def rows(*numbers):
        return {'results': [{'document_number': n, 'title': 'Groundfish inseason', 'action': 'Final rule.',
                             'effective_on': '2027-01-01',
                             'html_url': f'https://www.federalregister.gov/documents/{n}'} for n in numbers]}

    def day(answer):
        return triage(JURISDICTIONS, tmp_path, NOW, Official().receipt, Official().fetch, pause=lambda seconds: None,
                      reader=lambda prompt: pytest.fail('a federal notice is never read by a model'),
                      notices=lambda now, url: answer)

    assert day(rows('2026-1'))['federal_notices'] == []  # already published when the watch began
    [folder] = day(rows('2026-2', '2026-1'))['federal_notices']
    assert json.loads((Path(folder) / 'proposal.json').read_text())['unread'] is True
    assert json.loads((Path(folder) / 'meta.json').read_text())['url'].endswith('/2026-2')
    assert day(rows('2026-2', '2026-1'))['federal_notices'] == []
    for broken in (None, {'results': []}, rows('../x')):
        result = day(broken)
        assert result['federal_notices'] == [] and result['problems'][0].startswith('federal register: not read')
    assert json.loads((tmp_path / 'federal-register.json').read_text()) == ['2026-1', '2026-2']


def test_federal_rules_from_a_long_stop_are_all_saved_by_paging_back_to_a_recorded_one(tmp_path):
    site = 'https://www.federalregister.gov/'
    published = []  # newest first

    def publish(first, last):
        published[:0] = [{'document_number': f'2027-{n}', 'title': 't', 'action': 'a', 'effective_on': None,
                          'html_url': f'{site}d/2027-{n}'} for n in range(last, first - 1, -1)]

    def page(now, url):
        start = int(url.rsplit('=', 1)[1]) if url.startswith(site + 'next') else 0
        more = f'{site}next?at={start + 20}' if start + 20 < len(published) else None
        return {'results': published[start:start + 20], 'next_page_url': more}

    def day():
        return triage(JURISDICTIONS, tmp_path, NOW, Official().receipt, Official().fetch, pause=lambda seconds: None,
                      notices=page)

    publish(1, 30)
    assert day()['federal_notices'] == []  # the first run records one page and announces nothing
    publish(31, 75)
    saved = day()['federal_notices']
    assert sorted(Path(folder).name for folder in saved) == sorted(f'fr-2027-{n}' for n in range(31, 76))
    record = (tmp_path / 'federal-register.json').read_text()
    publish(76, 96)  # 21 new, and an answer that lost its next page: not complete, so nothing is recorded
    cut = triage(JURISDICTIONS, tmp_path, NOW, Official().receipt, Official().fetch, pause=lambda seconds: None,
                 notices=lambda now, url: {'results': published[:20]})
    assert cut['federal_notices'] == [] and 'federal register: not read' in cut['problems'][0]
    assert (tmp_path / 'federal-register.json').read_text() == record
    assert len(day()['federal_notices']) == 21
    record = (tmp_path / 'federal-register.json').read_text()
    publish(97, 320)  # more than the pages read: said, and nothing recorded as seen
    result = day()
    assert result['federal_notices'] == [] and 'federal register: not read' in result['problems'][0]
    assert (tmp_path / 'federal-register.json').read_text() == record


def test_a_run_reports_the_drafts_it_was_asked_to_open(tmp_path):
    official, asked = Official(NEW), []

    def drafts(archive, documents):
        asked.append((archive, sorted(documents)))
        return ['https://example.invalid/pull/1'], ['abc: draft pull request failed (CalledProcessError)']

    assert run(official, tmp_path)['draft_prs'] == []
    result = triage(JURISDICTIONS, tmp_path, NOW, official.receipt, official.fetch, pause=lambda seconds: None,
                    drafts=drafts)
    assert asked == [(tmp_path, [URL])] and result['draft_prs'] == ['https://example.invalid/pull/1']
    assert result['problems'] == ['abc: draft pull request failed (CalledProcessError)']


def test_a_document_with_no_text_goes_to_a_person_without_a_model_call(tmp_path):
    official = Official(NEW)

    def scan(watch, source_id, folder, now):
        (folder / (source_id + '.pdf')).write_bytes(b'%PDF-1.7')
        return sha(official.text)
    official.fetch = scan
    result = run(official, tmp_path, reader=lambda prompt: pytest.fail('asked about a document with no text'))
    [path] = result['proposals']
    assert result['model_calls'] == 0 and json.loads(Path(path).read_text())['unread'] is True


def test_an_unusable_answer_saves_no_proposal_and_is_asked_again_next_run(tmp_path):
    official = Official(NEW)
    first = run(official, tmp_path, reader=lambda prompt: 'I could not tell.')
    assert first['model_calls'] == 1 and first['proposals'] == [] and 'reading failed' in first['problems'][0]
    assert run(official, tmp_path, reader=lambda prompt: NOTHING)['proposals']


def test_the_reader_command_gets_the_prompt_file(tmp_path):
    prompt = tmp_path / 'prompt.md'
    prompt.write_text('{"asked": true}')
    assert command_reader('cat {prompt}')(prompt) == '{"asked": true}'


def test_an_unchanged_day_copies_the_approved_page_once_and_then_asks_nothing(tmp_path):
    official = Official()
    assert run(official, tmp_path)['fetched'] == 1
    again = run(official, tmp_path)
    assert (again['fetched'], again['new_bundles'], again['problems'], again['model_calls']) == (0, [], [], 0)
    assert official.fetches == 1


def test_a_changed_page_makes_one_bundle_with_the_old_text_the_new_text_and_who_it_touches(tmp_path):
    official = Official()
    run(official, tmp_path)
    official.text = NEW
    first = run(official, tmp_path)
    [folder] = first['new_bundles']
    bundle = tmp_path / 'proposals' / sha(NEW)[:16]
    assert folder == str(bundle) and first['model_calls'] == 0
    diff = (bundle / 'diff.txt').read_text()
    assert '-Season opens April 1.' in diff and '+Season opens May 1.' in diff
    assert first['regions'] == {'morro-bay': 'changed'}
    meta = json.loads((bundle / 'meta.json').read_text())
    assert meta['used_by'] == ['california-central:rules-area'] and meta['affected'] == ['morro-bay: Lingcod']
    assert run(official, tmp_path)['new_bundles'] == [] and official.fetches == 2


def test_a_page_the_receipt_does_not_call_unchanged_is_never_fetched_just_for_a_copy(tmp_path):
    official = Official()

    def mismatch(region, now):
        data = official.receipt(region, now)
        data['checks']['rules-area']['status'] = 'normalization-mismatch'
        return data
    result = run(official, tmp_path, mismatch)
    assert official.fetches == 0 and result['problems'] == ['california-central:rules-area: normalization-mismatch']


@pytest.mark.parametrize('day, due', [('2027-03-09', False), ('2027-03-10', True), ('2027-04-02', True)])
def test_a_reviewed_period_is_announced_three_weeks_before_it_ends(day, due):
    now = datetime.fromisoformat(day + 'T20:00:00+00:00')
    assert review_due(JURISDICTIONS, now) == ({'california-central': '2027-03-31'} if due else {})


def test_a_one_line_page_is_compared_by_sentence(tmp_path):
    keep = ' '.join(f'Rule {n} stays.' for n in range(40))
    official = Official(OLD)
    official.text = f'{keep} Season opens April 1. {keep}'
    old, new = official.text, official.text.replace('April 1', 'May 1')
    jurisdictions = deepcopy(JURISDICTIONS)
    jurisdictions[0][2]['sources']['rules-area']['approved_content_sha256'] = sha(old)

    def receipt(region, now):
        data = official.receipt(region, now)
        data['checks']['rules-area']['status'] = 'unchanged' if official.text == old else 'changed'
        return data
    def day():
        return triage(jurisdictions, tmp_path, NOW, receipt, official.fetch, pause=lambda seconds: None)
    day()
    official.text = new
    day()
    diff = (tmp_path / 'proposals' / sha(new)[:16] / 'diff.txt').read_text()
    assert '-Season opens April 1.' in diff and '+Season opens May 1.' in diff and len(diff) < 200


def test_without_an_approved_copy_the_bundle_says_so(tmp_path):
    [folder] = run(Official(NEW), tmp_path)['new_bundles']
    meta = json.loads((tmp_path / 'proposals' / sha(NEW)[:16] / 'meta.json').read_text())
    assert meta['approved_copy'] is False and folder and not (tmp_path / 'proposals' / sha(NEW)[:16] / 'old.txt').exists()


def test_a_stopped_daily_job_or_a_missing_receipt_is_a_problem_not_a_quiet_day(tmp_path):
    official = Official()
    official.checked = NOW - timedelta(hours=80)
    assert run(official, tmp_path)['problems'] == ['morro-bay: daily check is 80 h old']

    def gone(region, now):
        raise OSError('offline')
    assert run(official, tmp_path, gone)['problems'] == ['morro-bay: receipt unreadable (OSError)']


def test_each_jurisdiction_is_compared_with_the_copy_it_approved(tmp_path):
    older = 'Season opens March 1.\n'
    jurisdictions = deepcopy(JURISDICTIONS)
    second = deepcopy(jurisdictions[0])
    second[2].update(jurisdiction_id='california-northern', reviewed_regions=[{'id': 'crescent-city'}],
                     sources={'rules-area': {'url': URL, 'approved_content_sha256': sha(older)}})
    jurisdictions.append(('california-northern', second[1], second[2]))
    held = tmp_path / 'pages' / sha(older)
    held.mkdir(parents=True)
    (held / 'page.txt').write_text(older)
    official = Official(NEW)
    triage(jurisdictions, tmp_path, NOW, official.receipt, official.fetch, pause=lambda seconds: None)
    bundle = tmp_path / 'proposals' / sha(NEW)[:16]
    assert '-Season opens March 1.' in (bundle / f'diff-{sha(older)[:16]}.txt').read_text()
    assert not (bundle / f'diff-{sha(OLD)[:16]}.txt').exists()
    prompt = (bundle / 'prompt.md').read_text()
    assert 'PAGE california-northern REVIEWED' in prompt and 'no copy of the reviewed page is held for california-central' in prompt
    meta = json.loads((bundle / 'meta.json').read_text())
    assert meta['approved_copy'] is False and meta['without_approved_copy'] == ['california-central']


def test_a_page_that_no_longer_matches_the_receipt_is_reported_and_tried_again(tmp_path):
    official = Official(NEW)

    def moved(watch, source_id, folder, now):
        (folder / (source_id + '.txt')).write_text('Season opens June 1.\n')
        return sha('Season opens June 1.\n')
    first = triage(JURISDICTIONS, tmp_path, NOW, official.receipt, moved, pause=lambda seconds: None)
    assert first['new_bundles'] == [] and 'no longer matches the daily check' in first['problems'][0]
    assert len(run(official, tmp_path)['new_bundles']) == 1


@pytest.mark.parametrize('changes', ['[null]', '["text"]', '[{"quote": 3}]'])
def test_a_malformed_change_is_a_reading_failure_not_a_crash(tmp_path, changes):
    result = run(Official(NEW), tmp_path, reader=lambda prompt: '{"rule_change": true, "changes": ' + changes + '}')
    assert result['proposals'] == [] and 'reading failed (ValueError)' in result['problems'][0]


def test_a_run_stopped_while_writing_leaves_no_bundle_and_the_next_one_makes_it(tmp_path, monkeypatch):
    official = Official(NEW)

    def full_disk(*args, **kwargs):
        raise OSError('no space left')
    with monkeypatch.context() as patched:
        patched.setattr('scripts.rules_triage.atomic_json', full_disk)
        with pytest.raises(OSError):
            run(official, tmp_path)
    assert list((tmp_path / 'proposals').iterdir()) == []
    [folder] = run(official, tmp_path)['new_bundles']
    assert (Path(folder) / 'prompt.md').is_file() and (Path(folder) / 'meta.json').is_file()


def test_two_runs_at_once_ask_about_a_change_once(tmp_path):
    official, asked, results = Official(NEW), [], []

    def slow(prompt):
        asked.append(prompt)
        time.sleep(0.3)
        return NOTHING
    threads = [threading.Thread(target=lambda: results.append(run(official, tmp_path, reader=slow))) for _ in range(2)]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join(30)
    assert len(asked) == 1 and sorted(r['model_calls'] for r in results) == [0, 1]


def test_a_caller_holding_its_own_lock_in_the_archive_does_not_stall_the_run(tmp_path):
    official, done = Official(NEW), []
    with open(tmp_path / '.lock', 'w') as caller:  # what the daily job holds while it runs this script
        fcntl.flock(caller, fcntl.LOCK_EX)
        thread = threading.Thread(target=lambda: done.append(run(official, tmp_path)), daemon=True)
        thread.start()
        thread.join(20)
        assert done and len(done[0]['new_bundles']) == 1



@pytest.mark.parametrize('answer', [
    {'rule_change': True, 'why': 'w', 'test': 't', 'changes': [{}]},
    {'rule_change': True, 'why': 'w', 'test': 't', 'changes': []},
    {'rule_change': False, 'changes': [], 'test': ''},
    {'rule_change': False, 'why': 'w', 'changes': []},
    {'rule_change': True, 'why': 'w', 'test': '', 'changes': [_change('q')]},
    *({'rule_change': True, 'why': 'w', 'test': 't', 'changes': [{k: v for k, v in _change('q').items() if k != field}]}
      for field in ('jurisdiction', 'record', 'field', 'old', 'new', 'quote')),
])
def test_an_answer_missing_a_field_is_not_saved_and_is_asked_again(tmp_path, answer):
    official = Official(NEW)
    first = run(official, tmp_path, reader=lambda prompt: json.dumps(answer))
    assert first['proposals'] == [] and 'reading failed (ValueError)' in first['problems'][0]
    assert run(official, tmp_path, reader=lambda prompt: NOTHING)['proposals']
