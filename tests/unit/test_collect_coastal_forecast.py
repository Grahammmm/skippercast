"""Fish Brain feed intake (AGE-2170): the daily feed reads the NWS Coastal Waters Forecast (D0086) for each region marine
zone, under its own kind. The zone's segment is found by its UGC line; its issuance (checked against the WMO header),
expiry and periods are dated in UTC, periods in the region's zone (exact across a DST change); wind, gust and seas
numbers a period does not give stay None. A product without the zone, a weekday that does not fit its date or a header
that disagrees fails."""
from datetime import datetime, timezone
from zoneinfo import ZoneInfo

import pytest

from skippercast.pipeline import collect, parsers

LA = ZoneInfo('America/Los_Angeles')
# The live PZZ670 product read 2026-12-08 (tgftp.nws.noaa.gov/data/forecasts/marine/coastal/pz/pzz670.txt), last
# periods trimmed.
PZZ670 = """Expires:202612091130;;692784
FZUS56 KLOX 082216
CWFLOX

Coastal Waters Forecast for California
National Weather Service Los Angeles/Oxnard CA
Issued by National Weather Service San Diego CA
216 PM PST Tue Dec 8 2026

Point Piedras Blancas to San Mateo Point CA out 60 NM including the
Channel Islands National Marine Sanctuary.


PZZ670-091130-
Point Piedras Blancas to Point Sal from 10 to 60 NM-
216 PM PST Tue Dec 8 2026

...SMALL CRAFT ADVISORY IN EFFECT THROUGH WEDNESDAY AFTERNOON...

.TODAY...N wind 10 to 20 kt. Gusts to 25 kt. Seas 9 to 11 ft. Wave
Detail: N 2 ft at 5 seconds and NW 10 ft at 15 seconds.
.TONIGHT...N wind 10 to 20 kt. Gusts to 25 kt. Seas 10 to 12 ft.
Wave Detail: N 2 ft at 5 seconds and NW 11 ft at 14 seconds.
.WED...NE wind 10 to 20 kt, becoming N 10 to 15 kt in the
afternoon. Gusts to 25 kt. Seas 10 to 12 ft. Wave Detail: N 2 ft at
6 seconds and NW 11 ft at 16 seconds.
.WED NIGHT...N wind 10 to 15 kt. Seas 10 to 11 ft. Wave Detail: N
2 ft at 6 seconds and NW 11 ft at 17 seconds.
.THU NIGHT...NW wind 20 to 25 kt, becoming 25 to 30 kt after
midnight. Seas 10 to 11 ft. Wave Detail: NW 7 ft at 7 seconds and
NW 9 ft at 15 seconds.

$$
"""


def test_coastal_forecast_dates_the_zone_segment_in_utc():
    r = parsers.coastal_forecast(PZZ670, 'PZZ670', LA)
    assert (r['zone'], r['zone_name'], r['office']) == ('PZZ670', 'Point Piedras Blancas to Point Sal from 10 to 60 NM', 'KLOX')
    assert (r['issued_at'], r['sample_at'], r['expires_at']) == ('2026-12-08T22:16:00Z', '2026-12-08T22:16:00Z', '2026-12-09T11:30:00Z')
    assert r['headlines'] == ['SMALL CRAFT ADVISORY IN EFFECT THROUGH WEDNESDAY AFTERNOON']
    p = r['periods']
    # TODAY runs from the issuance to 18:00 PST, nights 18:00 to 06:00 PST, one after another (THU is trimmed out, so
    # THU NIGHT starts at the 18:00 after WED NIGHT ends).
    assert [(x['name'], x['start'], x['end']) for x in p] == [
        ('TODAY', '2026-12-08T22:16:00Z', '2026-12-09T02:00:00Z'), ('TONIGHT', '2026-12-09T02:00:00Z', '2026-12-09T14:00:00Z'),
        ('WED', '2026-12-09T14:00:00Z', '2026-12-10T02:00:00Z'), ('WED NIGHT', '2026-12-10T02:00:00Z', '2026-12-10T14:00:00Z'),
        ('THU NIGHT', '2026-12-11T02:00:00Z', '2026-12-11T14:00:00Z')]
    assert r['coverage_end'] == '2026-12-11T14:00:00Z'
    assert [(x['wind_kt_min'], x['wind_kt_max'], x['gust_kt'], x['seas_ft_min'], x['seas_ft_max']) for x in p] == [
        (10, 20, 25, 9, 11), (10, 20, 25, 10, 12), (10, 20, 25, 10, 12), (10, 15, None, 10, 11), (20, 30, None, 10, 11)]
    assert p[0]['text'] == 'N wind 10 to 20 kt. Gusts to 25 kt. Seas 9 to 11 ft. Wave Detail: N 2 ft at 5 seconds and NW 10 ft at 15 seconds.'


@pytest.mark.parametrize('suffix', ['AAA', 'AAB', 'CCA', 'RRA'])
def test_an_updated_corrected_or_late_bulletin_is_read(suffix):
    # KLOX updated both Morro Bay zones for a gale warning on 2026-12-21 ("FZUS56 KLOX 211635 AAA"); the daily feed kept
    # the previous day's text instead.
    text = PZZ670.replace('FZUS56 KLOX 082216', 'FZUS56 KLOX 082216 ' + suffix).replace(
        'Coastal Waters Forecast for California', 'Coastal Waters Forecast for California...UPDATED')
    assert parsers.coastal_forecast(text, 'PZZ670', LA) == parsers.coastal_forecast(PZZ670, 'PZZ670', LA)


def _new_year(header, line):
    return PZZ670.replace('FZUS56 KLOX 082216', 'FZUS56 KLOX ' + header).replace('216 PM PST Tue Dec 8 2026', line).replace(
        'PZZ670-091130-', 'PZZ670-011130-').split('.TODAY...')[0] + '.TONIGHT...N wind 10 to 20 kt. Seas 9 to 11 ft.\n\n$$\n'


@pytest.mark.parametrize('header, line, issued', [
    ('010001', '359 PM PST Thu Dec 31 2026', '2026-12-31T23:59:00Z'),    # the header is past 00Z, in the next year
    ('312358', '401 PM PST Thu Dec 31 2026', '2027-01-01T00:01:00Z'),    # the issuance line is
    ('010500', '900 PM PST Thu Dec 31 2026', '2027-01-01T05:00:00Z'),
])
def test_a_bulletin_sent_across_00z_at_the_year_end_is_read(header, line, issued):
    r = parsers.coastal_forecast(_new_year(header, line), 'PZZ670', LA)
    assert (r['issued_at'], r['expires_at']) == (issued, '2027-01-01T11:30:00Z')


@pytest.mark.parametrize('header', ['312100', '010300', '020001', '300001', '990001'])
def test_a_header_that_disagrees_at_the_year_end_is_still_refused(header):
    with pytest.raises(ValueError, match='does not match the WMO header'):
        parsers.coastal_forecast(_new_year(header, '401 PM PST Thu Dec 31 2026'), 'PZZ670', LA)


def test_coastal_forecast_multi_zone_ugc_gaps_dst_and_missing_numbers():
    # A segment for a UGC range, issued at noon with TONIGHT first (as San Diego does), across the 2027-11-07 fall back:
    # TONIGHT is 18:00 PDT (01:00Z) to 06:00 PST (14:00Z), 13 h. "Seas" left out of SUN stays None; the "..." inside a
    # period does not end its seas sentence.
    text = """Expires:202711071000;;1
FZUS56 KSGX 061913
CWFSGX

Coastal Waters Forecast for California
National Weather Service San Diego CA
1213 PM PDT Sat Nov 6 2027


PZZ740>745-750-071000-
Coastal Waters from San Mateo Point to the Mexican Border and out
to 30 nm-
1213 PM PDT Sat Nov 6 2027

.TONIGHT...Wind NE 10 kt...becoming SE with gusts to 20 kt
after midnight. Seas 3 ft...building to 4 to 5 ft late. SW 1 foot at 4 seconds.
.SUN...Wind variable less than 10 kt.

$$
"""
    r = parsers.coastal_forecast(text, 'PZZ744', LA)
    assert (r['issued_at'], r['expires_at'], r['headlines']) == ('2027-11-06T19:13:00Z', '2027-11-07T10:00:00Z', [])
    assert r['zone_name'] == 'Coastal Waters from San Mateo Point to the Mexican Border and out to 30 nm'
    assert [(x['name'], x['start'], x['end']) for x in r['periods']] == [
        ('TONIGHT', '2027-11-07T01:00:00Z', '2027-11-07T14:00:00Z'), ('SUN', '2027-11-07T14:00:00Z', '2027-11-08T02:00:00Z')]
    assert [(x['wind_kt_min'], x['wind_kt_max'], x['gust_kt'], x['seas_ft_min'], x['seas_ft_max']) for x in r['periods']] == [
        (10, 10, 20, 3, 5), (None, 10, None, None, None)]
    assert parsers.coastal_forecast(text, 'PZZ750', LA)['zone'] == 'PZZ750'
    with pytest.raises(ValueError, match='no PZZ746 segment'):
        parsers.coastal_forecast(text, 'PZZ746', LA)


@pytest.mark.parametrize('words, unit, expected', [
    ('Wind variable less than 10 kt.', 'kt', (None, 10)),
    ('W wind 10 kt or less.', 'kt', (None, 10)),
    ('Wind variable less than 10 kt, becoming W 10 to 15 kt.', 'kt', (None, 15)),
    ('N wind 10 to 20 kt, becoming 15 to 25 kt.', 'kt', (10, 25)),
    ('NE wind 10 kt.', 'kt', (10, 10)),
    (' 3 ft or less', '(?:ft|foot|feet)', (None, 3)),
    (' less than 1 foot', '(?:ft|foot|feet)', (None, 1)),
    (' up to 5 ft', '(?:ft|foot|feet)', (None, 5)),
    (' 8 ft or greater', '(?:ft|foot|feet)', (8, None)),
    (' 10 ft or more', '(?:ft|foot|feet)', (10, None)),
    (' 9 to 11 ft', '(?:ft|foot|feet)', (9, 11)),
    (' 3 ft...building to 4 to 5 ft late', '(?:ft|foot|feet)', (3, 5)),
    (' building', '(?:ft|foot|feet)', (None, None)),
])
def test_coastal_forecast_one_sided_amounts_keep_the_open_bound_none(words, unit, expected):
    assert parsers._cwf_range(words, unit) == expected


def test_coastal_forecast_one_sided_amounts_in_a_product():
    text = PZZ670.replace('Seas 9 to 11 ft.', 'Seas 3 ft or less.').replace('N wind 10 to 15 kt. Seas 10 to 11 ft.', 'Wind variable less than 10 kt. Seas 10 ft or more.')
    p = parsers.coastal_forecast(text, 'PZZ670', LA)['periods']
    assert [(x['name'], x['wind_kt_min'], x['wind_kt_max'], x['seas_ft_min'], x['seas_ft_max']) for x in (p[0], p[3])] == [
        ('TODAY', 10, 20, None, 3), ('WED NIGHT', None, 10, 10, None)]


def test_coastal_forecast_bad_products_fail():
    for bad in [PZZ670.replace('FZUS56 KLOX 082216', 'FZUS56 KLOX 090216'),  # header disagrees with the issuance
                PZZ670.replace('FZUS56 KLOX 082216', 'FZUS56 KLOX 090216 AAA'),  # so does an updated one
                PZZ670.replace('FZUS56 KLOX 082216', 'FZUS56 KLOX 082216 XYZ'),  # not a WMO suffix
                PZZ670.replace('.WED...', '.THU...'),  # weekday does not fall on its date
                PZZ670.replace('216 PM PST', '216 PM EST'),  # unknown zone abbreviation
                PZZ670.replace('PZZ670-091130-', 'PZZ670-091130'),  # UGC line without its end
                PZZ670.replace('CWFLOX', 'OFFLOX'),  # not a coastal waters forecast
                PZZ670.split('.TODAY')[0] + '$$\n',  # no periods
                '<html>Not Found</html>']:
        with pytest.raises(ValueError):
            parsers.coastal_forecast(bad, 'PZZ670', LA)


def test_coastal_forecast_jobs_read_each_region_zone(monkeypatch):
    original = collect.settings
    loaders = {}

    def fake_source(ident, name, kind, url, max_age, loader, now, previous=None, client_factory=None):
        loaders[ident] = loader
        return {'id': ident, 'name': name, 'kind': kind, 'url': url, 'max_age_hours': max_age, 'status': 'ok', 'data': {}, 'requests': []}

    monkeypatch.setattr(collect, 'settings', lambda region_id: {**original(region_id), 'report_ports': {}})
    monkeypatch.setattr(collect, 'grid_loader', lambda kind, bounds=None, config=None: None)
    monkeypatch.setattr(collect, 'source', fake_source)
    sources = collect.collect(datetime(2026, 12, 8, 23, 0, tzinfo=timezone.utc), region_id='morro-bay')['sources']
    cwf = {k: v for k, v in sources.items() if k.startswith('coastal-forecast-')}
    assert {k: (v['kind'], v['url'], v['max_age_hours']) for k, v in cwf.items()} == {
        'coastal-forecast-PZZ645': ('marine-forecast', 'https://tgftp.nws.noaa.gov/data/forecasts/marine/coastal/pz/pzz645.txt', 36),
        'coastal-forecast-PZZ670': ('marine-forecast', 'https://tgftp.nws.noaa.gov/data/forecasts/marine/coastal/pz/pzz670.txt', 36)}

    class Client:
        def get(self, url, as_json=False):
            assert (url, as_json) == (cwf['coastal-forecast-PZZ670']['url'], False)
            return PZZ670

    assert loaders['coastal-forecast-PZZ670'](Client())['expires_at'] == '2026-12-09T11:30:00Z'
    # A zone without a CWF zone file gets no job.
    monkeypatch.setattr(collect, 'CWF_ZONES', frozenset({'PZZ645'}))
    assert [k for k in collect.collect(datetime(2026, 12, 8, 23, 0, tzinfo=timezone.utc), region_id='morro-bay')['sources']
            if k.startswith('coastal-forecast-')] == ['coastal-forecast-PZZ645']
