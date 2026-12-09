"""Fish Brain feed intake (AGE-2170): the daily feed reads USNO sun and moon (D0107) for the region's local day at
its harbor, under its own kind; a mismatched or empty response fails and a missing illumination stays None."""
from datetime import date, datetime, timezone

import pytest

from skippercast.pipeline import collect, parsers

NOW = datetime(2026, 12, 8, 12, 17, tzinfo=timezone.utc)
STAMP = '2026-12-08T12:17:00Z'
# The live reply to rstt/oneday?date=2026-12-08&coords=35.3667,-120.8680&tz=-8 (read 2026-12-08).
USNO = {'apiversion': '4.0.1', 'geometry': {'coordinates': [-120.868, 35.3667], 'type': 'Point'}, 'type': 'Feature',
        'properties': {'data': {'closestphase': {'day': 8, 'month': 12, 'phase': 'New Moon', 'time': '16:52', 'year': 2026},
                                'curphase': 'New Moon', 'day': 8, 'day_of_week': 'Tuesday', 'fracillum': '0%', 'isdst': False,
                                'label': None, 'month': 12,
                                'moondata': [{'phen': 'Rise', 'time': '06:58'}, {'phen': 'Upper Transit', 'time': '11:43'},
                                             {'phen': 'Set', 'time': '16:26'}],
                                'sundata': [{'phen': 'Begin Civil Twilight', 'time': '06:32'}, {'phen': 'Rise', 'time': '07:00'},
                                            {'phen': 'Upper Transit', 'time': '11:55'}, {'phen': 'Set', 'time': '16:51'},
                                            {'phen': 'End Civil Twilight', 'time': '17:19'}],
                                'tz': -8.0, 'year': 2026}}}


def fake_source(ident, name, kind, url, max_age, loader, now, previous=None, client_factory=None):
    return {'id': ident, 'name': name, 'kind': kind, 'url': url, 'checked_at': STAMP, 'max_age_hours': max_age,
            'status': 'ok', 'data': {'sample_at': STAMP}, 'requests': [], 'last_success_at': STAMP,
            'data_retrieved_at': STAMP}


def test_astronomy_events_are_utc_for_the_local_day():
    r = parsers.astronomy(USNO, date(2026, 12, 8), -8.0)
    # 0 % is a real reading (new moon), kept as 0.0; only an unreadable value is None.
    assert (r['date'], r['sample_at'], r['phase'], r['illumination_pct']) == ('2026-12-08', '2026-12-08T08:00:00Z', 'New Moon', 0.0)
    assert r['moon'][0] == {'event': 'Rise', 'time': '2026-12-08T14:58:00Z'}
    assert r['sun'][1:4:2] == [{'event': 'Rise', 'time': '2026-12-08T15:00:00Z'}, {'event': 'Set', 'time': '2026-12-09T00:51:00Z'}]
    assert len(r['sun']) == 5
    assert r['closest_phase'] == {'phase': 'New Moon', 'time': '2026-12-09T00:52:00Z'}


def test_astronomy_missing_illumination_is_none_and_bad_replies_fail():
    data = {**USNO, 'properties': {'data': {**USNO['properties']['data'], 'fracillum': ''}}}
    assert parsers.astronomy(data, date(2026, 12, 8), -8.0)['illumination_pct'] is None
    props = USNO['properties']['data']
    for bad, day, tz in [({'error': 'bad'}, date(2026, 12, 8), -8.0),
                         (USNO, date(2026, 12, 9), -8.0),
                         (USNO, date(2026, 12, 8), -7.0),
                         ({'properties': {'data': {**props, 'moondata': [], 'sundata': []}}}, date(2026, 12, 8), -8.0)]:
        with pytest.raises(ValueError):
            parsers.astronomy(bad, day, tz)


def test_astronomy_job_reads_the_local_day_at_the_harbor(monkeypatch):
    original = collect.settings
    monkeypatch.setattr(collect, 'settings', lambda region_id: {**original(region_id), 'report_ports': {}})
    monkeypatch.setattr(collect, 'grid_loader', lambda kind, bounds=None, config=None: None)
    monkeypatch.setattr(collect, 'source', fake_source)
    # 04:17 PST on 2026-12-08 is the local day 2026-12-08 at UTC-8.
    astro = collect.collect(NOW, region_id='morro-bay')['sources']['astronomy']
    assert (astro['kind'], astro['max_age_hours']) == ('astronomy', 36)
    assert astro['url'] == collect.USNO_ONEDAY + '?date=2026-12-08&coords=35.3667%2C-120.8680&tz=-8'
