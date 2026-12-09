"""Fish Brain feed intake (AGE-2170): the daily feed reads CDIP real-time wave buoys (D0075) from CDIP's network file
for the stations inside the region, under its own kind. Only good-QC records are kept, a fill value stays None, a
contract change in the metadata fails, and a region with no CDIP station gets no job (so no daily failure)."""
from datetime import datetime, timezone

import pytest

from skippercast.pipeline import collect, parsers

NOW = datetime(2026, 12, 9, 1, 30, tzinfo=timezone.utc)
STAMP = '2026-12-09T01:30:00Z'
T0 = 1796776200  # 2026-12-09T00:30:00Z

# Trimmed from the live latest_3day.nc replies of 2026-12-09 (.dds, .das, ASCII); three stations, three records.
DDS = """Dataset {
    Int32 waveTime[waveTime = 144];
    Float32 waveHs[waveTime = 144][stationCount = 3];
    String metaSiteLabel[stationCount = 3];
} cdip/realtime/latest_3day.nc;
"""
DAS = """Attributes {
    waveTime {
        String units "seconds since 1970-01-01 00:00:00 UTC";
    }
    waveFlagPrimary {
        Byte flag_values 1, 2, 3, 4, 9;
        String flag_meanings "good not_evaluated questionable bad missing";
    }
    waveHs {
        String units "meter";
        Float32 _FillValue -999.99;
    }
    waveTp {
        String units "second";
    }
    waveDp {
        String units "degreeT";
        String standard_name "sea_surface_wave_from_direction";
    }
    waveTa {
        String units "second";
    }
}
"""


def ascii(flags=((1, 1, 9), (1, 4, 9), (9, 9, 9)), hs2=-999.99, labels=('"076p1"', '"285p1"', '"071p1"')):
    t = [T0 - 3600, T0 - 1800, T0]
    grid = lambda rows: "\n".join(f"[{i}], " + ", ".join(str(v) for v in row) for i, row in enumerate(rows))
    return f"""Dataset {{
    Int32 waveTime[waveTime = 3];
}} cdip/realtime/latest_3day.nc;
---------------------------------------------
metaSiteLabel[3]
{", ".join(labels)}

metaStationName[3]
"DIABLO CANYON, CA BUOY - 076p1______", "AVILA BEACH NEARSHORE, CA BUOY - 285p1___", "HARVEST, CA BUOY - 071p1___"

metaWMOid[3]
"46215", "46286", "46218"

waveTime[3]
{", ".join(map(str, t))}

waveTimeOffset[3][3]
{grid([(0, 0, -99999), (0, 0, -99999), (0, -99999, -99999)])}

waveFlagPrimary[3][3]
{grid(flags)}

waveHs[3][3]
{grid([(2.7, 1.2, -999.99), (2.9, 1.3, -999.99), (3.0, hs2, -999.99)])}

waveTp[3][3]
{grid([(22.22, 22.22, -999.99), (22.22, -999.99, -999.99), (20.0, 20.0, -999.99)])}

waveDp[3][3]
{grid([(245.4, 203.2, -999.99), (245.44, 203.25, -999.99), (240.0, 200.0, -999.99)])}

waveTa[3][3]
{grid([(13.0, 14.4, -999.99), (13.04, 14.41, -999.99), (13.1, 14.5, -999.99)])}
"""


def test_query_slices_the_newest_six_hours_of_every_station():
    assert parsers.cdip_query(DDS) == ("metaSiteLabel,metaStationName,metaWMOid,waveTime[132:1:143],"
                                       "waveTimeOffset[132:1:143][0:1:2],waveFlagPrimary[132:1:143][0:1:2],"
                                       "waveHs[132:1:143][0:1:2],waveTp[132:1:143][0:1:2],waveDp[132:1:143][0:1:2],waveTa[132:1:143][0:1:2]")
    with pytest.raises(ValueError):
        parsers.cdip_query("Dataset { } x;")


def test_good_records_only_and_fill_stays_none():
    r = parsers.cdip_buoys(DAS, ascii(), ("076p1", "285p1", "071p1", "999p1"))
    assert [s["site"] for s in r["stations"]] == ["076p1", "285p1"]
    diablo, avila = r["stations"]
    assert (diablo["wmo"], diablo["name"]) == ("46215", "DIABLO CANYON, CA")
    # The newest record is flagged missing (9): the two good ones are kept, in time order.
    assert diablo["observations"] == [
        {"time": "2026-12-08T23:30:00Z", "waveHs": 2.7, "waveTp": 22.22, "waveDp": 245.4, "waveTa": 13.0},
        {"time": "2026-12-09T00:00:00Z", "waveHs": 2.9, "waveTp": 22.22, "waveDp": 245.44, "waveTa": 13.04}]
    # 285p1: the second record is flagged bad (4) and dropped; in the good one nothing is filled.
    assert avila["observations"] == [{"time": "2026-12-08T23:30:00Z", "waveHs": 1.2, "waveTp": 22.22, "waveDp": 203.2, "waveTa": 14.4}]
    # 071p1 has no good record, 999p1 is not in the file: both listed, never zero.
    assert r["missing_sites"] == ["071p1", "999p1"]
    assert (r["sample_at"], r["units"]["waveHs"], r["units"]["waveDp"]) == ("2026-12-09T00:00:00Z", "meter", "degreeT")


def test_a_fill_value_in_a_good_record_is_none_not_zero():
    r = parsers.cdip_buoys(DAS, ascii(flags=((1, 1, 9), (1, 1, 9), (9, 9, 9))), ("285p1",))
    assert r["stations"][0]["observations"][-1] == {"time": "2026-12-09T00:00:00Z", "waveHs": 1.3, "waveTp": None, "waveDp": 203.25, "waveTa": 14.41}


@pytest.mark.parametrize("old,new", [('String units "meter"', 'String units "feet"'),
                                     ('"sea_surface_wave_from_direction"', '"sea_surface_wave_to_direction"'),
                                     ('1970-01-01 00:00:00 UTC', '2000-01-01 00:00:00 UTC'),
                                     ('"good not_evaluated', '"bad not_evaluated')])
def test_metadata_contract_change_fails(old, new):
    with pytest.raises(ValueError):
        parsers.cdip_buoys(DAS.replace(old, new), ascii(), ("076p1",))


# RETURN 1 on #4135: the numeric flag mapping is checked with the meanings, so a remap (good and bad swapped, same
# meanings) or a missing, repeated or malformed flag_values declaration fails instead of accepting bad records as good.
@pytest.mark.parametrize("new", ["Byte flag_values 4, 2, 3, 1, 9;", "", "Byte flag_values 1, 2, 3, 4;",
                                 "Float32 flag_values 1, 2, 3, 4, 9;", "Byte flag_values 1, 2, 3, 4, 9",
                                 "Byte flag_values 1, 2, 3, 4, 9;\n        Byte flag_values 4, 2, 3, 1, 9;"])
def test_flag_values_remapped_or_unreadable_fails(new):
    with pytest.raises(ValueError, match="quality flag contract"):
        parsers.cdip_buoys(DAS.replace("Byte flag_values 1, 2, 3, 4, 9;", new), ascii(), ("076p1",))


def test_no_good_record_or_misshaped_reply_fails():
    with pytest.raises(ValueError, match="No named CDIP station"):
        parsers.cdip_buoys(DAS, ascii(), ("071p1",))
    with pytest.raises(ValueError):
        parsers.cdip_buoys(DAS, ascii().replace("[1], ", "[2], ", 1), ("076p1",))
    with pytest.raises(ValueError):
        parsers.cdip_buoys(DAS, ascii(labels=('"076p1"', '"285p1"')), ("076p1",))


LOADERS = {}


def fake_source(ident, name, kind, url, max_age, loader, now, previous=None, client_factory=None):
    LOADERS[ident] = loader
    return {'id': ident, 'name': name, 'kind': kind, 'url': url, 'checked_at': STAMP, 'max_age_hours': max_age,
            'status': 'ok', 'data': {'sample_at': STAMP}, 'requests': [], 'last_success_at': STAMP,
            'data_retrieved_at': STAMP}


def build(monkeypatch, region):
    original = collect.settings
    with monkeypatch.context() as mp:
        mp.setattr(collect, 'settings', lambda region_id: {**original(region_id), 'report_ports': {}})
        mp.setattr(collect, 'grid_loader', lambda kind, bounds=None, config=None: None)
        mp.setattr(collect, 'source', fake_source)
        return collect.collect(NOW, region_id=region)


class Client:
    def __init__(self):
        self.urls = []

    def get(self, url, as_json=False):
        self.urls.append(url)
        return DDS if url.endswith('.dds') else DAS if url.endswith('.das') else ascii()


def test_wave_buoys_job_reads_the_region_stations(monkeypatch):
    buoys = build(monkeypatch, 'morro-bay')['sources']['wave-buoys']
    assert (buoys['kind'], buoys['max_age_hours']) == ('wave-buoy', 6)
    client = Client()
    data = LOADERS['wave-buoys'](client)
    assert [u.rsplit('.nc', 1)[1][:6] for u in client.urls] == ['.dds', '.das', '.ascii']
    assert all(u.startswith('https://thredds.cdip.ucsd.edu/thredds/dodsC/cdip/realtime/latest_3day.nc') for u in client.urls)
    assert [s['site'] for s in data['stations']] == ['076p1', '285p1'] and data['missing_sites'] == []


def test_no_wave_buoys_job_where_no_cdip_station_lies(monkeypatch):
    feed = build(monkeypatch, 'cambria-san-simeon')
    assert 'wave-buoys' not in feed['sources']
    assert 'wave-buoys' not in feed['health']['issues']
