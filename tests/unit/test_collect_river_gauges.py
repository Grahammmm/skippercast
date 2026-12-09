"""Fish Brain feed intake (AGE-2170): the daily feed reads USGS river gauges (D0099), instantaneous discharge and gage
height for the region's coastal-stream gauges over the last 24 h, under its own kind. A no-data value (a rating being
developed) stays None, never 0, while a real 0 ft3/s is kept; a contract change fails; a region with no listed gauge
gets no job (so no daily failure)."""
from datetime import datetime, timezone
import json

import pytest

from skippercast.pipeline import collect, parsers

NOW = datetime(2026, 12, 9, 6, 30, tzinfo=timezone.utc)
STAMP = '2026-12-09T06:30:00Z'
NODATA = -999999.0


def series(site, code, unit, values, name='GAUGE', blocks=1, statistic='00000', nodata=NODATA):
    """One WaterML-JSON time series shaped as the live waterservices.usgs.gov/nwis/iv reply of 2026-12-09."""
    return {'name': f'USGS:{site}:{code}:{statistic}',
            'sourceInfo': {'siteName': name, 'siteCode': [{'value': site, 'network': 'NWIS', 'agencyCode': 'USGS'}]},
            'variable': {'variableCode': [{'value': code, 'network': 'NWIS'}], 'unit': {'unitCode': unit}, 'noDataValue': nodata,
                         'options': {'option': [{'name': 'Statistic', 'optionCode': statistic}]}},
            'values': [{'value': [{'value': v, 'qualifiers': q, 'dateTime': t} for t, v, q in values], 'method': [{'methodID': i}]}
                       for i in range(blocks)]}


def reply(*ts):
    return {'name': 'ns1:timeSeriesResponseType', 'value': {'queryInfo': {}, 'timeSeries': list(ts)}}


# Values from the live reply of 2026-12-09 (Avila Beach: discharge -999999 with 'Rat' while its rating is developed,
# stage 6.35 ft; Salinas near Spreckels: a dry river at 0.00 ft3/s; Big Sur River 43.2 -> 41.2 ft3/s), trimmed.
AVILA_Q = series('11142010', '00060', 'ft3/s', [('2026-12-08T21:45:00.000-08:00', '-999999', ['P', 'Rat']),
                                               ('2026-12-08T21:50:00.000-08:00', '-999999', ['P', 'Rat'])], 'SAN LUIS OBISPO C A AVILA BEACH CA')
AVILA_H = series('11142010', '00065', 'ft', [('2026-12-07T22:20:00.000-08:00', '6.10', ['P']),
                                            ('2026-12-08T21:50:00.000-08:00', '6.35', ['P'])], 'SAN LUIS OBISPO C A AVILA BEACH CA')
SALINAS_Q = series('11152500', '00060', 'ft3/s', [('2026-12-07T22:30:00.000-08:00', '0.00', ['P']),
                                                 ('2026-12-08T22:00:00.000-08:00', '0.00', ['P'])], 'SALINAS R NR SPRECKELS CA')
BIGSUR_Q = series('11143000', '00060', 'ft3/s', [('2026-12-07T22:30:00.000-08:00', '43.2', ['P']),
                                                ('2026-12-08T03:00:00.000-08:00', '44.0', ['P']),
                                                ('2026-12-08T22:00:00.000-08:00', '41.2', ['A'])], 'BIG SUR R NR BIG SUR CA')
SITES = ('11142010', '11152500', '11143000', '11160000')


def test_river_gauges_keep_real_zero_and_drop_no_data():
    r = parsers.river_gauges(reply(AVILA_Q, AVILA_H, SALINAS_Q, BIGSUR_Q), SITES)
    assert r['sample_at'] == '2026-12-09T06:00:00Z'
    assert r['missing_sites'] == ['11160000'] and r['issues'] == []
    assert r['units'] == {'discharge_cfs': 'ft3/s', 'gage_height_ft': 'ft'}
    avila, salinas, bigsur = r['stations']
    # Avila: the -999999 discharge is no reading (None, never 0); its stage is read.
    assert (avila['site'], avila['name'], avila['discharge_cfs']) == ('11142010', 'SAN LUIS OBISPO C A AVILA BEACH CA', None)
    assert avila['gage_height_ft'] == {'time': '2026-12-09T05:50:00Z', 'value': 6.35, 'provisional': True, 'first_time': '2026-12-08T06:20:00Z',
                                       'first_value': 6.1, 'min': 6.1, 'max': 6.35, 'readings': 2}
    # Salinas: a dry river's real 0 ft3/s is kept; no stage series -> None.
    assert (salinas['discharge_cfs']['value'], salinas['discharge_cfs']['max'], salinas['gage_height_ft']) == (0.0, 0.0, None)
    # Big Sur: newest, first, min and max over the window; an approved ('A') newest reading is not provisional.
    q = bigsur['discharge_cfs']
    assert (q['time'], q['value'], q['first_value'], q['min'], q['max'], q['provisional']) == ('2026-12-09T06:00:00Z', 41.2, 43.2, 41.2, 44.0, False)
    json.dumps(r, allow_nan=False)


def test_river_gauges_two_series_for_one_parameter_are_withheld():
    twin = series('11143000', '00060', 'ft3/s', [('2026-12-08T22:00:00.000-08:00', '41.2', ['P'])], blocks=2)
    r = parsers.river_gauges(reply(AVILA_H, twin), SITES)
    assert [s['site'] for s in r['stations']] == ['11142010'] and '11143000' in r['missing_sites']
    assert r['issues'] == ['11143000 discharge_cfs: more than one series; withheld']
    r = parsers.river_gauges(reply(AVILA_H, BIGSUR_Q, BIGSUR_Q), SITES)
    assert r['issues'] == ['11143000 discharge_cfs: more than one series; withheld']
    assert '11143000' in r['missing_sites']


@pytest.mark.parametrize('bad', [
    reply(),  # nothing at all
    reply(AVILA_Q),  # only no-data values
    {'value': {}},  # no time series
    '<html>Service unavailable</html>',
    reply(AVILA_H, series('11999999', '00060', 'ft3/s', [('2026-12-08T22:00:00.000-08:00', '1', ['P'])])),  # gauge not asked for
    reply(series('11143000', '00060', 'm3/s', [('2026-12-08T22:00:00.000-08:00', '1', ['P'])])),  # units changed
    reply(series('11143000', '00060', 'ft3/s', [('2026-12-08T22:00:00.000-08:00', '1', ['P'])], statistic='00003')),  # a daily mean
    reply(series('11143000', '00060', 'ft3/s', [('2026-12-08T22:00:00.000', '1', ['P'])])),  # time without an offset
])
def test_river_gauges_bad_replies_fail(bad):
    with pytest.raises(ValueError):
        parsers.river_gauges(bad, SITES)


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


def test_river_gauges_job_reads_the_region_gauges_in_one_request(monkeypatch):
    job = build(monkeypatch, 'morro-bay')['sources']['river-gauges']
    assert (job['kind'], job['max_age_hours']) == ('river-gauge', 6)
    assert job['url'] == ('https://waterservices.usgs.gov/nwis/iv/?format=json&sites=11142010&parameterCd=00060%2C00065'
                          '&period=P1D&siteStatus=all')
    urls = []

    class Client:
        def get(self, url, as_json=False):
            urls.append((url, as_json))
            return reply(AVILA_Q, AVILA_H)

    data = LOADERS['river-gauges'](Client())
    assert urls == [(job['url'], True)]
    assert [s['site'] for s in data['stations']] == ['11142010'] and data['stations'][0]['discharge_cfs'] is None
    socal = build(monkeypatch, 'southern-california')['sources']['river-gauges']['url']
    assert 'sites=' + '%2C'.join(collect.RIVER_SITES['southern-california']) in socal


def test_no_river_gauges_job_where_no_gauge_is_listed(monkeypatch):
    feed = build(monkeypatch, 'cambria-san-simeon')
    assert 'river-gauges' not in feed['sources']
    assert 'river-gauges' not in feed['health']['issues']


def test_river_sites_are_daily_regions_and_usgs_site_numbers():
    for region, sites in collect.RIVER_SITES.items():
        assert collect.settings(region)  # a draft region (no daily feed) would raise here
        assert sites and len(set(sites)) == len(sites) and all(s.isdigit() and 8 <= len(s) <= 15 for s in sites)
