"""The rules triage: nothing on an unchanged day, one bundle and at most one reading per new change (AGE-7408)."""
from copy import deepcopy
from datetime import datetime, timedelta, timezone
import hashlib
import json
from pathlib import Path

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


def run(official, archive, receipt=None, reader=None):
    return triage(JURISDICTIONS, archive, NOW, receipt or official.receipt, official.fetch, pause=lambda seconds: None,
                  reader=reader)


def test_a_change_is_read_once_and_a_quote_that_is_not_on_the_page_is_marked(tmp_path):
    official, prompts = Official(), []

    def reader(prompt):
        prompts.append(prompt.read_text())
        return 'Here it is: ' + json.dumps({'rule_change': True, 'why': 'later opener', 'test': 't', 'changes': [
            {'record': 'lingcod', 'quote': 'Season opens May 1.'}, {'record': 'lingcod', 'quote': 'Season opens June 1.'}]})

    assert run(official, tmp_path, reader=reader)['model_calls'] == 0  # unchanged: nobody is asked
    official.text = NEW
    first = run(official, tmp_path, reader=reader)
    assert first['model_calls'] == 1 and run(official, tmp_path, reader=reader)['model_calls'] == 0
    [prompt] = prompts
    assert '+Season opens May 1.' in prompt and 'Opens April 1' in prompt and 'All year' not in prompt
    proposal = json.loads((tmp_path / 'proposals' / sha(NEW)[:16] / 'proposal.json').read_text())
    assert [c['quote_on_page'] for c in proposal['changes']] == [True, False]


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
    assert run(official, tmp_path, reader=lambda prompt: '{"rule_change": false, "changes": []}')['proposals']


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
