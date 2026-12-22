"""The rules triage: nothing to do when nothing changed, one bundle per new change, never a model (AGE-7408)."""
from datetime import datetime, timedelta, timezone
import hashlib
import json

from scripts.rules_triage import triage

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
        return {'checked_at': self.checked.isoformat(),
                'checks': {'rules-area': {'status': status, 'content_sha256': sha(self.text)}},
                'species': {'lingcod': {'name': 'Lingcod', 'required_sources': ['rules-area']}}, 'areas': {}}


JURISDICTIONS = [('california-central', {'watches': {'rules-area': {'url': URL}}},
                  {'jurisdiction_id': 'california-central', 'reviewed_regions': [{'id': 'morro-bay'}],
                   'sources': {'rules-area': {'url': URL, 'approved_content_sha256': sha(OLD)}}})]


def run(official, archive, receipt=None):
    return triage(JURISDICTIONS, archive, NOW, receipt or official.receipt, official.fetch, pause=lambda seconds: None)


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
