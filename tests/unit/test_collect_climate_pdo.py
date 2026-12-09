"""Fish Brain feed intake (AGE-2170): the daily feed reads the monthly NOAA NCEI ERSST v6 PDO index (D0113) under its own
kind. The newest month's value is dated at that month's end; the 99.99 placeholders for months not yet computed are never
read as values; any other change to the file's shape fails; past the 45-day limit the source is stale."""
from datetime import datetime, timezone
import json

import pytest

from skippercast.pipeline import collect, parsers

NOW = datetime(2026, 12, 9, 8, 0, tzinfo=timezone.utc)
STAMP = '2026-12-09T08:00:00Z'
URL = 'https://www.ncei.noaa.gov/pub/data/cmb/ersst/v5/v6/index/ersst.v6.pdo.dat'
HEAD = 'ERSST PDO Index:\nYear  Jan   Feb   Mar   Apr   May   Jun   Jul   Aug   Sep   Oct   Nov   Dec\n'
# The live file of 2026-12-09 (Last-Modified 2026-12-03), trimmed to its last three years.
ROWS = ('2024 -1.48 -1.33 -1.27 -1.99 -3.01 -2.93 -2.62 -2.37 -3.10 -3.24 -2.58 -1.57\n'
        '2025 -0.97 -1.20 -0.81 -1.07 -1.84 -2.62 -3.83 -2.54 -1.71 -1.82 -1.02 -0.39\n'
        '2026 -0.87 -0.79 -1.18 -1.28 -1.64 -1.32 -1.35 -1.12 -0.73 -1.34 -0.49 99.99\n')
LIVE = HEAD + ROWS


def test_pdo_newest_month_dated_at_month_end():
    r = parsers.pdo_index(LIVE)
    assert (r['index'], r['month'], r['value'], r['sample_at']) == ('PDO', '2026-11', -0.49, '2026-12-01T00:00:00Z')
    assert [x['month'] for x in r['recent']] == ['2025-11', '2025-12'] + [f'2026-{m:02d}' for m in range(1, 12)]
    assert r['recent'][0]['value'] == -1.02 and r['recent'][-1]['value'] == -0.49
    assert r['units'] == {'pdo': 'index'} and 'NCEI' in r['license']
    json.dumps(r, allow_nan=False)


def test_pdo_december_value_dates_into_the_next_year():
    r = parsers.pdo_index(HEAD + ROWS.replace('-0.49 99.99', '-0.49 -0.12'))
    assert (r['month'], r['value'], r['sample_at']) == ('2026-12', -0.12, '2027-01-01T00:00:00Z')
    # A new year's row of placeholders only (posted before January is computed) changes nothing.
    r = parsers.pdo_index(HEAD + ROWS.replace('-0.49 99.99', '-0.49 -0.12') + '2027' + ' 99.99' * 12 + '\n')
    assert r['month'] == '2026-12'


@pytest.mark.parametrize('bad', [
    '', '<html>Service unavailable</html>',
    HEAD,  # no rows
    HEAD.replace('ERSST PDO', 'ERSST AMO') + ROWS,  # another index
    HEAD.replace('Dec', 'Annual') + ROWS,  # changed columns
    HEAD + ROWS.replace('-1.12 -0.73', '99.99 -0.73'),  # a missing month inside the series
    HEAD + ROWS.replace('2025 ', '2023 '),  # years not consecutive
    HEAD + ROWS.replace(' -0.49 99.99', ' 99.99'),  # short row
    HEAD + ROWS.replace('-1.34', '12.30'),  # out of range
    HEAD + ROWS.replace('-1.34', 'nan'),
    HEAD + '2026' + ' 99.99' * 12 + '\n',  # nothing computed
])
def test_pdo_changed_or_broken_file_fails(bad):
    with pytest.raises(ValueError):
        parsers.pdo_index(bad)


class FileClient:
    urls = []

    def __init__(self, _now):
        self.requests = []

    def get(self, url, as_json=False):
        FileClient.urls.append((url, as_json))
        return LIVE


def test_pdo_source_is_ok_inside_45_days_of_month_end_and_stale_after():
    url, kind, max_age = URL, 'climate-index', 45 * 24
    loader = lambda c: parsers.pdo_index(c.get(url))
    ok = collect.source('climate-pdo', 'PDO', kind, url, max_age, loader, NOW, client_factory=FileClient)
    assert (ok['status'], ok['data']['month']) == ('ok', '2026-11')
    late = datetime(2027, 1, 15, 8, tzinfo=timezone.utc)  # 45 d 8 h after 2026-12-01, December not posted
    stale = collect.source('climate-pdo', 'PDO', kind, url, max_age, loader, late, client_factory=FileClient)
    assert stale['status'] == 'stale'


LOADERS = {}


def fake_source(ident, name, kind, url, max_age, loader, now, previous=None, client_factory=None):
    LOADERS[ident] = loader
    return {'id': ident, 'name': name, 'kind': kind, 'url': url, 'checked_at': STAMP, 'max_age_hours': max_age,
            'status': 'ok', 'data': {'sample_at': STAMP}, 'requests': [], 'last_success_at': STAMP, 'data_retrieved_at': STAMP}


def build(monkeypatch, region):
    original = collect.settings
    with monkeypatch.context() as mp:
        mp.setattr(collect, 'settings', lambda region_id: {**original(region_id), 'report_ports': {}})
        mp.setattr(collect, 'grid_loader', lambda kind, bounds=None, config=None: None)
        mp.setattr(collect, 'source', fake_source)
        return collect.collect(NOW, region_id=region)


@pytest.mark.parametrize('region', ['morro-bay', 'humboldt-bay-cape-mendocino'])
def test_every_daily_region_reads_the_pdo_file_once(monkeypatch, region):
    job = build(monkeypatch, region)['sources']['climate-pdo']
    assert (job['kind'], job['max_age_hours'], job['url']) == ('climate-index', 1080, URL)
    FileClient.urls = []
    data = LOADERS['climate-pdo'](FileClient(NOW))
    assert FileClient.urls == [(URL, False)] and data['month'] == '2026-11'
