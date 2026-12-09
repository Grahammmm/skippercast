"""Fish Brain feed intake (AGE-2170): the daily feed reads USNO sun and moon (D0107) for the region's local day at
its harbor, under its own kind. Each UTC day the local day touches is read in UTC and only the events between the
day's local midnights in the region's zone are kept (exact on 23 h and 25 h DST days); a mismatched or empty response
fails and a missing illumination stays None."""
from datetime import date, datetime, timezone
from zoneinfo import ZoneInfo

import pytest

from skippercast.pipeline import collect, parsers

LA = ZoneInfo('America/Los_Angeles')
NOW = datetime(2026, 12, 8, 12, 17, tzinfo=timezone.utc)
STAMP = '2026-12-08T12:17:00Z'


def reply(day, moon, sun, fracillum, curphase, closest):
    """USNO rstt/oneday at Morro Bay harbor (coords=35.3667,-120.8680, tz=0), trimmed to the fields read."""
    return {'apiversion': '4.0.1', 'type': 'Feature', 'properties': {'data': {
        'year': day.year, 'month': day.month, 'day': day.day, 'tz': 0.0, 'isdst': False, 'curphase': curphase,
        'fracillum': fracillum, 'closestphase': closest,
        'moondata': [{'phen': p, 'time': t} for p, t in moon], 'sundata': [{'phen': p, 'time': t} for p, t in sun]}}}


NEW = {'day': 9, 'month': 12, 'phase': 'New Moon', 'time': '00:52', 'year': 2026}
# The live replies for 2026-12-08 and 2026-12-09 (read 2026-12-08).
DEC = {date(2026, 12, 8): reply(date(2026, 12, 8), [('Rise', '14:58'), ('Upper Transit', '19:43')],
                                [('Set', '00:51'), ('End Civil Twilight', '01:19'), ('Begin Civil Twilight', '14:32'), ('Rise', '15:00'),
                                 ('Upper Transit', '19:55')], '0%', 'New Moon', NEW),
       date(2026, 12, 9): reply(date(2026, 12, 9), [('Set', '00:26'), ('Rise', '15:52'), ('Upper Transit', '20:34')],
                                [('Set', '00:51'), ('End Civil Twilight', '01:19'), ('Begin Civil Twilight', '14:33'), ('Rise', '15:01'),
                                 ('Upper Transit', '19:56')], '0%', 'New Moon', NEW)}
LOADERS = {}


def fake_source(ident, name, kind, url, max_age, loader, now, previous=None, client_factory=None):
    LOADERS[ident] = loader
    return {'id': ident, 'name': name, 'kind': kind, 'url': url, 'checked_at': STAMP, 'max_age_hours': max_age,
            'status': 'ok', 'data': {'sample_at': STAMP}, 'requests': [], 'last_success_at': STAMP,
            'data_retrieved_at': STAMP}


def test_astronomy_keeps_the_local_day_events_in_utc():
    r = parsers.astronomy(DEC, date(2026, 12, 8), LA)
    assert (r['date'], r['timezone'], r['sample_at'], r['coverage_start'], r['coverage_end']) == (
        '2026-12-08', 'America/Los_Angeles', '2026-12-08T08:00:00Z', '2026-12-08T08:00:00Z', '2026-12-09T08:00:00Z')
    # 0 % is a real reading (new moon), kept as 0.0; only an unreadable value is None.
    assert (r['phase'], r['illumination_pct']) == ('New Moon', 0.0)
    # Local 06:58 rise, 11:43 transit, 16:26 set: the set is on the next UTC day; the previous evening's sunset is not.
    assert r['moon'] == [{'event': 'Rise', 'time': '2026-12-08T14:58:00Z'}, {'event': 'Upper Transit', 'time': '2026-12-08T19:43:00Z'},
                         {'event': 'Set', 'time': '2026-12-09T00:26:00Z'}]
    assert [e['time'] for e in r['sun']] == ['2026-12-08T14:32:00Z', '2026-12-08T15:00:00Z', '2026-12-08T19:55:00Z',
                                             '2026-12-09T00:51:00Z', '2026-12-09T01:19:00Z']
    assert r['closest_phase'] == {'phase': 'New Moon', 'time': '2026-12-09T00:52:00Z'}


def test_astronomy_dst_days_use_the_zone_midnights():
    q = {'day': 15, 'month': 3, 'phase': 'First Quarter', 'time': '16:25', 'year': 2027}
    # Spring forward 2027-03-14: midnight is UTC-8 (08:00Z), the next midnight UTC-7 (07:00Z), a 23 h day. Live replies,
    # plus a synthetic moonset at 07:30Z on 03-15 that falls in the next local day and must be left out.
    spring = {date(2027, 3, 14): reply(date(2027, 3, 14), [('Upper Transit', '00:32'), ('Set', '08:11'), ('Rise', '17:49')],
                                       [('Set', '02:09'), ('Rise', '14:16')], '37%', 'Waxing Crescent', q),
              date(2027, 3, 15): reply(date(2027, 3, 15), [('Upper Transit', '01:31'), ('Set', '07:30'), ('Rise', '18:48')],
                                       [('Set', '02:10'), ('Rise', '14:14')], '48%', 'Waxing Crescent', q)}
    r = parsers.astronomy(spring, date(2027, 3, 14), LA)
    assert (r['sample_at'], r['coverage_end']) == ('2027-03-14T08:00:00Z', '2027-03-15T07:00:00Z')
    assert [e['time'] for e in r['moon']] == ['2027-03-14T08:11:00Z', '2027-03-14T17:49:00Z', '2027-03-15T01:31:00Z']
    assert [e['time'] for e in r['sun']] == ['2027-03-14T14:16:00Z', '2027-03-15T02:10:00Z']
    # Phase and illumination come from the UTC day holding local noon (19:00Z on 03-14).
    assert r['illumination_pct'] == 37.0
    # Fall back 2027-11-07: midnight is UTC-7 (07:00Z), the next midnight UTC-8 (08:00Z), a 25 h day. Live replies plus
    # synthetic moon events at 06:30Z on 11-07 (previous local day, left out) and 07:30Z on 11-08 (the 25th hour, kept).
    q = {'day': 6, 'month': 11, 'phase': 'First Quarter', 'time': '08:00', 'year': 2027}
    fall = {date(2027, 11, 7): reply(date(2027, 11, 7), [('Upper Transit', '02:38'), ('Rise', '06:30'), ('Set', '08:14'), ('Rise', '21:35')],
                                     [('Set', '01:04'), ('Rise', '14:31')], '61%', 'Waxing Gibbous', q),
            date(2027, 11, 8): reply(date(2027, 11, 8), [('Upper Transit', '03:19'), ('Set', '07:30'), ('Rise', '21:59')],
                                     [('Set', '01:03'), ('Rise', '14:32')], '70%', 'Waxing Gibbous', q)}
    r = parsers.astronomy(fall, date(2027, 11, 7), LA)
    assert (r['sample_at'], r['coverage_end']) == ('2027-11-07T07:00:00Z', '2027-11-08T08:00:00Z')
    assert [e['time'] for e in r['moon']] == ['2027-11-07T08:14:00Z', '2027-11-07T21:35:00Z', '2027-11-08T03:19:00Z', '2027-11-08T07:30:00Z']
    assert [e['time'] for e in r['sun']] == ['2027-11-07T14:31:00Z', '2027-11-08T01:03:00Z']
    assert parsers.local_day_bounds(date(2027, 11, 7), LA) == (datetime(2027, 11, 7, 7, tzinfo=timezone.utc), datetime(2027, 11, 8, 8, tzinfo=timezone.utc))


def test_astronomy_missing_illumination_is_none_and_bad_replies_fail():
    day = date(2026, 12, 8)
    blank = {**DEC, day: {**DEC[day], 'properties': {'data': {**DEC[day]['properties']['data'], 'fracillum': ''}}}}
    assert parsers.astronomy(blank, day, LA)['illumination_pct'] is None
    props = DEC[day]['properties']['data']
    for bad in [{day: DEC[day]},  # one UTC day missing
                {**DEC, day: {'error': 'bad'}},
                {**DEC, day: DEC[date(2026, 12, 9)]},  # date mismatch
                {**DEC, day: {'properties': {'data': {**props, 'tz': -8.0}}}},
                {k: {'properties': {'data': {**v['properties']['data'], 'moondata': [], 'sundata': []}}} for k, v in DEC.items()}]:
        with pytest.raises(ValueError):
            parsers.astronomy(bad, day, LA)


def test_astronomy_job_reads_both_utc_days_of_the_local_day(monkeypatch):
    original = collect.settings
    monkeypatch.setattr(collect, 'settings', lambda region_id: {**original(region_id), 'report_ports': {}})
    monkeypatch.setattr(collect, 'grid_loader', lambda kind, bounds=None, config=None: None)
    monkeypatch.setattr(collect, 'source', fake_source)
    # 04:17 PST on 2026-12-08 is the local day 2026-12-08: UTC days 12-08 and 12-09, both read at tz=0.
    astro = collect.collect(NOW, region_id='morro-bay')['sources']['astronomy']
    assert (astro['kind'], astro['max_age_hours']) == ('astronomy', 25)
    base = collect.USNO_ONEDAY + '?date={}&coords=35.3667%2C-120.8680&tz=0'
    assert astro['url'] == base.format('2026-12-08')

    class Client:
        def __init__(self):
            self.urls = []

        def get(self, url, as_json=False):
            self.urls.append(url)
            return DEC[date.fromisoformat(url.split('date=')[1][:10])]

    client = Client()
    data = LOADERS['astronomy'](client)
    assert client.urls == [base.format('2026-12-08'), base.format('2026-12-09')]
    assert (data['coverage_start'], data['coverage_end'], len(data['moon'])) == ('2026-12-08T08:00:00Z', '2026-12-09T08:00:00Z', 3)
