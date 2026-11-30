"""FE-87: the coast report base from SkipperCast collectors (synthetic NWS, CO-OPS, live and daily feeds; offline).

`tests/fixtures/coast/skippercast-report.json` is `assemble(FakeSession(routes()), live(), NOW)` written as
compact JSON; `tests/test_coast_data.mjs` runs it through `packages/coast` readiness and the Worker switch.
"""

import copy
from datetime import datetime, timezone
import json
import math
import re
import tempfile
from pathlib import Path
from unittest import TestCase
from unittest.mock import patch

from tests import http_fixture

from skippercast import http
from skippercast.pipeline import coast_report as cr
from tests._support import ROOT

NOW = datetime(2026, 10, 8, 21, 0, tzinfo=timezone.utc)
FIXTURE = ROOT / "tests/fixtures/coast/skippercast-report.json"
GRIDS = {"north": "LOX/10,30", "central": "LOX/20,20", "south": "LOX/30,10"}
LAND_ZONES = {"north": "CAZ340", "central": "CAZ087", "south": "CAZ087"}


def body(value):
    return json.dumps(value).encode()


def field(uom, first, second):
    """Two intervals covering 2026-10-08T18:00Z to 2026-10-10T21:00Z, plus one malformed row that stays unavailable."""
    return {"uom": uom, "values": [{"validTime": "2026-10-08T18:00:00+00:00/PT27H", "value": first},
                                   {"validTime": "2026-10-09T21:00:00+00:00/P1D", "value": second},
                                   {"validTime": "not-a-time/PT1H", "value": 99}]}


def grid():
    return {"properties": {"updateTime": "2026-10-08T18:26:38+00:00", "validTimes": "2026-10-08T12:00:00+00:00/P7DT13H",
                           "windSpeed": field("wmoUnit:km_h-1", 14.8, 22.2), "windGust": field("wmoUnit:km_h-1", 24.1, 31.5),
                           "waveHeight": field("wmoUnit:m", 1.22, 1.83), "wavePeriod": field("wmoUnit:s", 11, 9),
                           "primarySwellHeight": field("wmoUnit:m", 1.1, 1.5), "primarySwellPeriod": field("wmoUnit:s", 12, 10),
                           "windWaveHeight": field("wmoUnit:m", 0.3, 0.6), "windDirection": field("wmoUnit:degree_(angle)", 315, 320),
                           "temperature": field("wmoUnit:degC", 16.1, 15.0), "probabilityOfPrecipitation": field("wmoUnit:percent", 0, 10),
                           "skyCover": field("wmoUnit:percent", 20, 140), "relativeHumidity": field("wmoUnit:percent", 70, 75)}}


def tide_rows(events):
    if events:
        times = [f"2026-10-{d:02d} {h:02d}:{m:02d}" for d in range(7, 11) for h, m in ((3, 30), (9, 56), (16, 12), (22, 40))]
        return [{"t": t, "v": f"{1.6 if i % 2 == 0 else 0.1:.3f}", "type": "H" if i % 2 == 0 else "L"} for i, t in enumerate(times)]
    return [{"t": f"2026-10-{7 + h // 24:02d} {h % 24:02d}:00", "v": f"{0.9 + 0.7 * math.sin(h / 2):.3f}"} for h in range(97)]


def alerts():
    point = lambda zones=(), ugc=(), geometry=None, **p: {"id": p["id"], "geometry": geometry, "properties": {
        "@id": p["id"], "event": p["event"], "headline": p.get("headline"), "description": "Synthetic alert text.",
        "effective": "2026-10-08T14:00:00-07:00", "expires": "2026-10-09T03:00:00-07:00",
        "affectedZones": [f"https://api.weather.gov/zones/forecast/{z}" for z in zones], "geocode": {"UGC": list(ugc)}}}
    south = {"type": "Polygon", "coordinates": [[[-120.9, 35.1], [-120.6, 35.1], [-120.6, 35.25], [-120.9, 35.25], [-120.9, 35.1]]]}
    return {"type": "FeatureCollection", "features": [
        point(id="https://api.weather.gov/alerts/urn:fixture:1", event="Small Craft Advisory", headline="Fixture marine advisory", zones=["PZZ645"]),
        point(id="https://api.weather.gov/alerts/urn:fixture:2", event="Beach Hazards Statement", ugc=["CAZ340"]),
        point(id="https://api.weather.gov/alerts/urn:fixture:3", event="Dense Fog Advisory", geometry=south),
        point(id="https://api.weather.gov/alerts/urn:fixture:4", event="Gale Warning", zones=["PZZ999"])]}


def routes():
    out = {}
    for ident, name, lat, lon, land_lat, land_lon, zone in cr.AREAS:
        out[f"{cr.NWS}points/{lat},{lon}"] = body({"properties": {"forecastGridData": f"{cr.NWS}gridpoints/{GRIDS[ident]}",
                                                                  "forecastZone": f"{cr.NWS}zones/forecast/{zone}"}})
        out[f"{cr.NWS}points/{land_lat},{land_lon}"] = body({"properties": {"forecastZone": f"{cr.NWS}zones/forecast/{LAND_ZONES[ident]}",
                                                                            "county": f"{cr.NWS}zones/county/CAC079"}})
        out[f"{cr.NWS}gridpoints/{GRIDS[ident]}"] = body(grid())
    out[cr.tide_url(NOW, "6")] = body({"predictions": tide_rows(False)})
    out[cr.tide_url(NOW, "hilo")] = body({"predictions": tide_rows(True)})
    out[cr.ALERTS_URL] = body(alerts())
    out[cr.DAILY_URL] = body(daily())
    return out


def buoy(station, rows, status="ok"):
    units = {"WDIR": "degT", "WSPD": "m/s", "GST": "m/s", "WVHT": "m", "DPD": "sec", "MWD": "degT", "WTMP": "degC"}
    return {"url": f"https://www.ndbc.noaa.gov/data/realtime2/{station}.txt", "status": status, "checked_at": "2026-10-08T20:37:07Z",
            "data_retrieved_at": "2026-10-08T20:37:08Z", "issue": None if status == "ok" else "HTTPStatusError: HTTP 503",
            "data": {"station": station, "sample_at": rows[0]["time"], "units": units, "observations": rows}}


def live():
    row = lambda time, **v: {"time": time, "WVHT": None, "DPD": None, "WTMP": None, "WSPD": None, "GST": None, "MWD": None, **v}
    return {"schema_version": 1, "region_id": "morro-bay", "generated_at": "2026-10-08T20:37:07Z", "sources": {
        "diablo": buoy("46215", [row("2026-10-08T20:26:00Z", WVHT=1.3, DPD=11.0, WTMP=14.2, MWD=280.0),
                                 row("2026-10-08T19:56:00Z", WVHT=1.2, DPD=12.0, WTMP=14.1)]),
        "diablo-spectrum": {**buoy("46215", [row("2026-10-08T20:26:00Z", WVHT=1.3)]), "url": "https://www.ndbc.noaa.gov/data/realtime2/46215.spec"},
        "offshore": buoy("46028", [row("2026-10-08T20:30:00Z", WSPD=6.0, GST=8.0, WTMP=15.0),  # newer wind-only row is not mixed in
                                   row("2026-10-08T20:20:00Z", WVHT=2.0, DPD=10.0, WTMP=15.1, WSPD=5.0, GST=7.0, MWD=300.0)])}}


TRIP = {"id": "0123456789abcdef", "date": "2026-10-06", "boat": "Fixture Vessel", "port": "Morro Bay", "trip_type": "1/2 Day AM",
        "anglers": 12, "ground": None, "catches": [{"species": "rockfish", "label": "Vermilion Rockfish", "count": 40, "disposition": "reported"},
                                                   {"species": "lingcod", "label": "Lingcod", "count": 2, "disposition": "released"}],
        "source_url": "https://www.socalfishreports.com/dock_totals/boats.php?date=2026-10-06", "coordinates": None}


def daily(trips=(TRIP,)):
    day = lambda date, reports: {"id": f"catches-{date}", "status": "ok", "kind": "charter-reports", "checked_at": "2026-10-08T11:18:00Z",
                                 "url": f"https://www.socalfishreports.com/dock_totals/boats.php?date={date}", "data": {"date": date, "reports": reports}}
    sst = {"time": "2026-10-07T12:00:00Z", "mask": 1}
    return {"schema_version": 1, "region_id": "morro-bay", "generated_at": "2026-10-08T11:20:00Z",
            "report_window": {"start": "2026-09-08", "end": "2026-10-07", "days": 30}, "reports": list(trips), "sources": {
                "catches-2026-10-06": day("2026-10-06", [TRIP]), "catches-2026-10-07": day("2026-10-07", []),
                "sst": {"status": "ok", "url": "https://coastwatch.noaa.gov/cwn/products/fixture.html", "checked_at": "2026-10-08T11:18:00Z",
                        "data_retrieved_at": "2026-10-08T11:18:40Z", "data": {
                            "kind": "sst", "sample_at": "2026-10-07T12:00:00Z", "native_resolution_degrees": [0.05, 0.05],
                            "units": {"analysed_sst": "degree_C", "analysis_error": "degree_C", "mask": "flag"},
                            "query_url": "https://coastwatch.noaa.gov/thredds/ncss/grid/fixture.nc?var=analysed_sst",
                            "samples": [{**sst, "latitude": 35.3, "longitude": -121.0, "analysed_sst": 15.5, "analysis_error": 0.3},
                                        {**sst, "latitude": 35.3, "longitude": -120.95, "analysed_sst": 15.9, "analysis_error": 0.2},
                                        {**sst, "latitude": 35.35, "longitude": -120.85, "mask": 2, "analysed_sst": None, "analysis_error": None}]}},
                "mpa-boundaries": {"status": "ok", "url": "https://services2.arcgis.com/fixture/FeatureServer/0/query?f=geojson",
                                   "checked_at": "2026-10-08T11:18:00Z", "data_retrieved_at": "2026-10-08T11:18:41Z", "data": {"geojson": {
                                       "type": "FeatureCollection", "crs": {}, "features": [{"type": "Feature", "properties": {"NAME": "Fixture SMR"},
                                           "geometry": {"type": "Polygon", "coordinates": [[[-121, 35.4], [-120.98, 35.4], [-120.98, 35.42], [-121, 35.4]]]}}]}}}}}


def report(session=None, feed=None):
    return cr.assemble(session or http.FakeSession(routes()), live() if feed is None else feed, NOW)


# --- `Report` from packages/coast/src/types.ts, read structurally ---------------------------------------------------

def _split(text, sep):
    parts, depth, cur = [], 0, ""
    for ch in text:
        depth += ch in "{[(<"
        depth -= ch in "}])>"
        if ch == sep and depth == 0:
            parts.append(cur)
            cur = ""
        else:
            cur += ch
    return [p.strip() for p in parts + [cur] if p.strip()]


def _fields(literal):
    out = {}
    for part in _split(literal.strip()[1:-1], ";"):
        key, _, kind = part.partition(":")
        out[key.strip().rstrip("?")] = (key.strip().endswith("?"), kind.strip())
    return out


def types():
    found = {}
    for path in ("packages/coast/src/types.ts", "packages/coast/src/spatial-types.ts"):
        for name, text in re.findall(r"^export type (\w+) ?= ?(.*);\s*$", (ROOT / path).read_text(), re.M):
            parts = _split(text, "&")
            found[name] = {k: v for p in parts for k, v in (_fields(p) if p.startswith("{") else found[p]).items()} \
                if all(p.startswith("{") or p in found for p in parts) and "{" in text else text
    return found


def conforms(value, kind, known):
    for option in _split(kind, "|"):
        if option.endswith("[]"):
            ok = isinstance(value, list) and all(conforms(v, option[:-2], known) for v in value)
        elif option.startswith("{") or isinstance(known.get(option), dict):
            fields = _fields(option) if option.startswith("{") else known[option]
            ok = isinstance(value, dict) and not set(value) - set(fields) and all(
                (k in value or optional) and (k not in value or conforms(value[k], t, known)) for k, (optional, t) in fields.items())
        elif option in known:
            ok = conforms(value, known[option], known)
        elif option.startswith("["):
            ok = isinstance(value, list) and len(value) == len(_split(option[1:-1], ",")) and all(map(cr._number, value))
        else:
            simple = {"string": isinstance(value, str), "number": cr._number(value), "null": value is None, "any": True,
                      "boolean": isinstance(value, bool)}
            ok = simple[option] if option in simple else value == (option[1:-1] if option[0] == "'" else json.loads(option))
        if ok:
            return True
    return False


class ReportShape(TestCase):
    def test_the_fixture_is_the_assembled_report_and_validates_against_report(self):
        built, known = report(), types()
        self.assertEqual(built, json.loads(FIXTURE.read_text()), "rebuild tests/fixtures/coast/skippercast-report.json from report()")
        self.assertTrue(conforms(built, "Report", known))
        for bad in ({**built, "extra": 1}, {**built, "sources": [{**built["sources"][0], "outcome": "partial"}]},
                    {**built, "forecasts": [{**built["forecasts"][0], "validThrough": "2026-10-16T01:00:00.000Z"}]}):
            self.assertFalse(conforms(bad, "Report", known))  # the check itself rejects shapes Report does not allow

    def test_areas_buoys_and_tide_station_are_the_packages_county(self):
        county = (ROOT / "packages/coast/src/counties.ts").read_text()
        areas = re.findall(r"\{id:'(\w+)',name:'([^']+)'.*?,lat:([-\d.]+),lon:([-\d.]+),landLat:([-\d.]+),landLon:([-\d.]+).*?forecastZone:'(\w+)'", county)
        self.assertEqual([(a, n, *map(float, c), z) for a, n, *c, z in areas], [tuple(a) for a in cr.AREAS])
        self.assertEqual(re.findall(r"\{id:'(\d{5})',name:'([^']+)'", county), list(cr.BUOYS))
        self.assertIn(f"tideStation:{{id:'{cr.TIDE_STATION}',name:'{cr.TIDE_NAME}'", county)


class Sources(TestCase):
    def test_each_source_keeps_its_own_clocks_and_outcome(self):
        built = report()
        status = {s["id"]: s for s in built["sources"]}
        self.assertEqual(list(status), ["nws-north", "nws-central", "nws-south", "ndbc-46215", "ndbc-46028", "coops-tides",
                                        "coops-tide-events", "nws-alerts", "noaa-blended-sst", "cdfw-protected-areas", "landing-reports"])
        self.assertTrue(all(s["outcome"] == "ok" for s in built["sources"]))
        self.assertEqual((status["nws-central"]["issuedAt"], status["nws-central"]["validThrough"], status["nws-central"]["url"]),
                         ("2026-10-08T18:26:38.000Z", "2026-10-16T01:00:00.000Z", f"{cr.NWS}gridpoints/LOX/20,20"))
        self.assertEqual(status["ndbc-46215"]["fetchedAt"], "2026-10-08T20:37:08.000Z")  # the live collector's retrieval
        self.assertEqual((status["noaa-blended-sst"]["fetchedAt"], built["spatial"]["surfaceTemperature"]["analysedAt"]),
                         ("2026-10-08T11:18:40.000Z", "2026-10-07T12:00:00.000Z"))
        self.assertEqual(built["catches"][0]["retrievedAt"], "2026-10-08T11:18:00Z")  # the day receipt's own clock
        self.assertEqual(built["catchContext"]["feedGeneratedAt"], "2026-10-08T11:20:00Z")
        self.assertEqual(status["coops-tides"]["validThrough"], built["tides"][-1]["at"])

    def test_forecast_hours_convert_units_from_this_hour_and_keep_gaps(self):
        hours = report()["forecasts"][1]["hours"]
        self.assertEqual((hours[0]["at"], hours[-1]["at"], len(hours)), ("2026-10-08T21:00:00.000Z", "2026-10-10T20:00:00.000Z", 48))
        first = hours[0]
        self.assertAlmostEqual(first["windKnots"], 14.8 / cr.KMH_PER_KT)
        self.assertEqual(cr.convert(14.8, "wmoUnit:km_h-1", "knots"), 14.8 / 1.852)  # byte-identical to the old literal
        for v in (0, 0.1, 299.9):
            self.assertEqual(cr.convert(v, "wmoUnit:km_h-1", "knots"), v / 1.852)
        for bad in (True, float("nan")):
            self.assertIsNone(cr.convert(bad, "wmoUnit:km_h-1", "knots"))
        self.assertIsNone(cr.convert(14.8, "wmoUnit:km_h-1", "feet"))
        self.assertAlmostEqual(first["waveFt"], 1.22 * cr.FT)
        self.assertAlmostEqual(first["airTempF"], 16.1 * 1.8 + 32)
        self.assertIsNone(hours[-1]["cloudCoverPct"])  # 140 % is not a percentage; never clamped

    def test_buoys_take_one_row_per_station(self):
        diablo, offshore = report()["observations"]
        self.assertEqual((diablo["observedAt"], diablo["windKnots"], diablo["directionDeg"]), ("2026-10-08T20:26:00.000Z", None, 280.0))
        self.assertEqual((offshore["observedAt"], offshore["waveFt"] / cr.FT, offshore["windKnots"] / cr.KT), ("2026-10-08T20:20:00.000Z", 2.0, 5.0))
        feed = live()
        feed["sources"]["offshore"] = {**buoy("46028", feed["sources"]["offshore"]["data"]["observations"], "retained")}
        rows, statuses = cr.buoys(feed, "fallback")
        self.assertEqual([r["stationId"] for r in rows], ["46215"])
        self.assertEqual({k: statuses[1][k] for k in ("outcome", "fetchedAt", "error")},
                         {"outcome": "error", "fetchedAt": "2026-10-08T20:37:07.000Z", "error": "HTTPStatusError: HTTP 503"})
        self.assertEqual([s["outcome"] for s in cr.buoys(None, "2026-10-08T21:00:00.000Z")[1]], ["error", "error"])

    def test_alerts_reach_areas_by_marine_zone_shore_zone_or_polygon(self):
        found = {a["event"]: a["areaIds"] for a in report()["alerts"]}
        self.assertEqual(found, {"Small Craft Advisory": ["north", "central", "south"], "Beach Hazards Statement": ["north"],
                                 "Dense Fog Advisory": ["south"]})
        paged = {**alerts(), "pagination": {"next": "https://api.weather.gov/alerts?cursor=2"}}
        with self.assertRaisesRegex(ValueError, "pagination"):
            cr.alerts(paged, {})

    def test_a_failed_source_is_an_error_with_no_rows_and_the_rest_stand(self):
        bad = routes()
        bad[f"{cr.NWS}points/35.35,-120.95"] = http.HTTPStatusError("HTTP 500", 500)
        bad[cr.tide_url(NOW, "hilo")] = body({"predictions": [{"t": "2026-10-08 03:30", "v": "1.2", "type": "X"}]})
        bad[cr.ALERTS_URL] = (503, b"unavailable")
        bad[cr.DAILY_URL] = http.TransportError("connection reset")
        built = report(http.FakeSession(bad))
        status = {s["id"]: s for s in built["sources"]}
        self.assertEqual([f["hours"] != [] for f in built["forecasts"]], [True, False, True])
        self.assertEqual((status["nws-central"]["outcome"], status["nws-central"]["error"]), ("error", "HTTP 500"))
        self.assertEqual((built["tideEvents"], status["coops-tide-events"]["error"]), ([], "Invalid tide value/time"))
        self.assertEqual(len(built["tides"]), 97)
        self.assertEqual((built["alerts"], status["nws-alerts"]["outcome"]), ([], "error"))
        self.assertEqual((built["catches"], built["spatial"], "catchContext" in built), ([], {}, False))
        for ident in ("landing-reports", "noaa-blended-sst", "cdfw-protected-areas"):
            self.assertEqual((status[ident]["outcome"], status[ident]["error"]), ("error", "connection reset"))
        self.assertEqual(built["catchStatus"], "Dated local catch facts unavailable for this edition. Published reports remain linked.")


class UnnamedAlerts(TestCase):  # SC2007-03: no readable event name is kept under a generic name (fail closed)
    ZONES = {a[0]: [a[6]] for a in cr.AREAS}
    URN = "https://api.weather.gov/alerts/urn:fixture:unnamed"

    def feature(self, zone="PZZ645", ident=URN, **p):
        props = {"@id": ident, "headline": None, "affectedZones": [f"https://api.weather.gov/zones/forecast/{zone}"], **p}
        return {k: v for k, v in (("id", ident), ("geometry", None), ("properties", props)) if v is not None}

    def run_alerts(self, *features):
        return cr.alerts({"type": "FeatureCollection", "features": list(features)}, self.ZONES)

    def test_null_missing_non_string_or_blank_event_is_kept_as_unnamed(self):
        (row,) = self.run_alerts(self.feature(event=None, headline="Small Craft Advisory until 3 AM"))
        self.assertEqual((row["event"], row["headline"], row["areaIds"]), (cr.UNNAMED_ALERT, "Small Craft Advisory until 3 AM",
                                                                           ["north", "central", "south"]))
        missing = self.feature()
        del missing["properties"]["headline"]
        (row,) = self.run_alerts(missing)
        self.assertEqual((row["event"], row["headline"]), (cr.UNNAMED_ALERT, cr.UNNAMED_ALERT))  # never "None"
        for event in (42, "   ", "", ["Small Craft Advisory"]):
            (row,) = self.run_alerts(self.feature(event=event, headline=None))
            self.assertEqual((row["event"], row["headline"]), (cr.UNNAMED_ALERT, cr.UNNAMED_ALERT), event)
        (row,) = self.run_alerts(self.feature(event=None, headline="  "))  # a blank headline falls back too
        self.assertEqual(row["headline"], cr.UNNAMED_ALERT)

    def test_unnamed_alert_reaching_no_area_or_without_id_is_still_dropped(self):
        self.assertEqual(self.run_alerts(self.feature(zone="PZZ999", event=None)), [])
        nameless = self.feature(ident=None, event=None)
        self.assertNotIn("id", nameless)
        self.assertEqual(self.run_alerts(nameless), [])

    def test_duplicate_ids_with_one_unnamed_stay_one_row(self):
        rows = self.run_alerts(self.feature(event="Small Craft Advisory"), self.feature(event=None))
        self.assertEqual([(r["id"], r["event"]) for r in rows], [(self.URN, cr.UNNAMED_ALERT)])  # last wins, as before
        rows = self.run_alerts(self.feature(event=None), self.feature(event="Small Craft Advisory"))
        self.assertEqual([(r["id"], r["event"]) for r in rows], [(self.URN, "Small Craft Advisory")])

    def test_named_fixture_rows_are_unchanged(self):
        zones = {"north": ["PZZ645", "CAZ340"], "central": ["PZZ645", "CAZ087"], "south": ["PZZ645", "CAZ087"]}
        rows = cr.alerts(alerts(), zones)
        self.assertEqual([(r["event"], r["headline"], r["areaIds"]) for r in rows], [
            ("Small Craft Advisory", "Fixture marine advisory", ["north", "central", "south"]),
            ("Beach Hazards Statement", "Beach Hazards Statement", ["north"]), ("Dense Fog Advisory", "Dense Fog Advisory", ["south"])])
        self.assertEqual(report()["alerts"], json.loads(FIXTURE.read_text())["alerts"])

    def test_end_to_end_an_unnamed_alert_on_the_marine_zone_is_published(self):
        bad = routes()
        bad[cr.ALERTS_URL] = body({"type": "FeatureCollection", "features": [self.feature(event=None)]})
        built = report(http.FakeSession(bad))
        self.assertEqual([(a["event"], a["areaIds"]) for a in built["alerts"]], [(cr.UNNAMED_ALERT, ["north", "central", "south"])])
        self.assertEqual({s["id"]: s["outcome"] for s in built["sources"]}["nws-alerts"], "ok")


class HazardTimes(TestCase):  # SCB2222-02: onset/ends (the hazard) travel beside effective/expires (the message)
    # Contract: a reader that wants the hazard window finds it in the report. Bug caught: the producer keeping only the
    # message's issue and expiry, so a High Surf Advisory that ends days after its message expires reads as over.
    MORRO_BAY = {"event": "High Surf Advisory", "effective": "2026-11-21T19:06:00-08:00", "onset": "2026-11-22T06:00:00-08:00",
                 "expires": "2026-11-22T09:30:00-08:00", "ends": "2026-11-26T15:00:00-08:00"}
    ZONES, feature, run_alerts = UnnamedAlerts.ZONES, UnnamedAlerts.feature, UnnamedAlerts.run_alerts

    def row(self, **over):
        (row,) = self.run_alerts(self.feature(**{**self.MORRO_BAY, **over}))
        return row

    def test_all_four_times_are_carried_as_normalised_instants(self):
        row = self.row()
        self.assertEqual((row["effective"], row["onset"], row["expires"], row["ends"]), (
            "2026-11-22T03:06:00.000Z", "2026-11-22T14:00:00.000Z", "2026-11-22T17:30:00.000Z", "2026-11-26T23:00:00.000Z"))
        self.assertNotIn("unreadableHazardTime", row)

    def test_absent_or_null_hazard_times_are_null_so_readers_fall_back_to_the_message(self):
        absent = {k: v for k, v in self.MORRO_BAY.items() if k not in ("onset", "ends")}
        (row,) = self.run_alerts(self.feature(**absent))
        self.assertEqual((row["onset"], row["ends"]), (None, None))
        self.assertEqual((row["effective"], row["expires"]), ("2026-11-22T03:06:00.000Z", "2026-11-22T17:30:00.000Z"))
        row = self.row(onset=None, ends="")
        self.assertEqual((row["onset"], row["ends"]), (None, None))
        self.assertNotIn("unreadableHazardTime", row)

    def test_a_present_but_unreadable_hazard_time_is_marked_not_mistaken_for_absent(self):
        row = self.row(onset="soon", ends=5)
        self.assertEqual((row["onset"], row["ends"], row["unreadableHazardTime"]), (None, None, ["onset", "ends"]))
        self.assertEqual(self.row(ends="never")["unreadableHazardTime"], ["ends"])
        self.assertNotIn("soon", repr(self.row(onset="soon")))  # the raw bad value is not carried
        self.assertEqual(self.row(onset="soon")["effective"], "2026-11-22T03:06:00.000Z")  # message times stay as read


class Catches(TestCase):
    def test_trips_are_checked_against_their_day_receipt_and_window(self):
        now = cr._ms("2026-10-08T21:00:00Z")
        changed = {**TRIP, "id": "fedcba9876543210"}  # not in its day receipt
        foreign = {**TRIP, "id": "aaaaaaaaaaaaaaaa", "port": "Santa Barbara"}
        with self.assertRaisesRegex(ValueError, "identity"):
            cr._normalized({**TRIP, "id": 1234567890123456}, "2026-10-08T11:18:00Z")  # a numeric id is not a trip id
        trips, status, text, context = cr.catches(daily([TRIP, TRIP, changed, foreign]), now, "2026-10-08T21:00:00.000Z")
        self.assertEqual([t["id"] for t in trips], [TRIP["id"]])
        self.assertEqual(trips[0]["species"][1], {"name": "Lingcod", "count": 2, "disposition": "released", "released": True})
        self.assertEqual(status["outcome"], "error")
        self.assertIn("2 records unavailable. 1 exact duplicates ignored.", text)
        self.assertEqual((context["latestTripDate"], context["rights"]["scope"]), ("2026-10-06", "linked-factual-counts"))
        other = {**TRIP, "date": "2026-10-07", "source_url": "https://www.socalfishreports.com/dock_totals/boats.php?date=2026-10-07"}
        feed = daily([TRIP, other])
        feed["sources"]["catches-2026-10-07"]["data"]["reports"] = [other]
        self.assertEqual(cr.catches(feed, now, "x")[:3:2], ([], "No verified dated local trip facts in this feed edition; "
                                                           "2 records unavailable. Missing reports do not establish zero fishing or catches."))
        old = cr.catches(daily(), cr._ms("2026-10-11T12:00:00Z"), "x")  # the feed is over 72 hours old
        self.assertEqual((old[0], old[1]["error"], old[3]), ([], "Catch source clock is future dated or older than 72 hours", None))
        for change in ({"region_id": "monterey-point-sur"}, {"report_window": {"start": "2026-09-08", "end": "2026-10-08", "days": 31}}):
            self.assertEqual(cr.catches({**daily(), **change}, now, "x")[0], [])

    def test_no_prose_photos_or_positions_are_carried(self):
        trip = report()["catches"][0]
        self.assertEqual(set(trip), {"id", "tripDate", "boat", "landing", "anglers", "tripType", "species", "sourceUrl", "retrievedAt"})
        self.assertNotIn("coordinates", json.dumps(report()["catches"]))


class Publication(TestCase):
    def test_default_session_spaces_only_nws_requests(self):
        expected = report()
        session_type = http.Session
        elapsed = [100.0]
        sleeps = []
        requested_at = []

        def sleep(seconds):
            sleeps.append(seconds)
            elapsed[0] += seconds

        script = http_fixture.Scripted(*[(200, b"{}") for _ in range(7)])

        def default_session(**options):
            return session_type(**options, resolver=http_fixture.public_resolver, proxies={},
                                connection_factory=script, context=object(),
                                clock=lambda: elapsed[0], sleep=sleep)

        def assemble(session, feed, now):
            self.assertEqual(feed, live())
            self.assertEqual(now, NOW)
            for url in (cr.NWS + "points/1,2", cr.NWS + "gridpoints/LOX/1,2",
                        cr.tide_url(NOW, "6"), cr.tide_url(NOW, "hilo"),
                        cr.DAILY_URL, cr.DAILY_URL, cr.ALERTS_URL):
                session.get(url)
                requested_at.append(elapsed[0])
            return expected

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "regions/morro-bay").mkdir(parents=True)
            (root / "regions/morro-bay/latest.json").write_text(json.dumps(live()))
            with patch.object(cr.http, "Session", side_effect=default_session) as constructor, \
                    patch.object(cr, "assemble", side_effect=assemble):
                with patch.object(cr, "HIDE_RESTRICTED_CATCH", False):
                    self.assertEqual(cr.main(["--root", tmp], now=NOW), 0)
            constructor.assert_called_once_with(allowed_hosts=cr.HOSTS, min_interval={"api.weather.gov": 1.0})
            self.assertEqual(json.loads((root / "regions/morro-bay/coast-report.json").read_text()), expected)
        self.assertEqual(sleeps, [1.0, 1.0])
        self.assertEqual(requested_at, [100.0, 101.0, 101.0, 101.0, 101.0, 101.0, 102.0])
        self.assertEqual(len(script.requests), 7)

    def test_main_writes_a_usable_report_and_keeps_the_last_one_otherwise(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "regions/morro-bay").mkdir(parents=True)
            (root / "regions/morro-bay/latest.json").write_text(json.dumps(live()))
            with patch.object(cr.http, "Session") as constructor:
                self.assertEqual(cr.main(["--root", tmp], session=http.FakeSession(routes()), now=NOW), 0)
            constructor.assert_not_called()
            path = root / "regions/morro-bay/coast-report.json"
            raw = json.loads(FIXTURE.read_text())
            expected = {k: v for k, v in raw.items() if k != "catchContext"}
            expected.update(catches=[], catchStatus="No local charter reports are available for this area.",
                            sources=[s for s in raw["sources"] if s["id"] != "landing-reports"])
            self.assertEqual(json.loads(path.read_text()), expected)
            clean = path.read_bytes()
            down = {url: http.TransportError("offline") for url in routes()}
            (root / "regions/morro-bay/latest.json").write_text(json.dumps({**live(), "sources": {}}))
            # A failed refresh must not republish the restricted fields of a carried-over report.
            path.write_text(json.dumps(raw))
            self.assertEqual(cr.main(["--root", tmp], session=http.FakeSession(down), now=NOW), 3)
            self.assertEqual(path.read_bytes(), clean)
            with patch.object(cr, "atomic_json", side_effect=AssertionError("clean retry rewrites report")):
                self.assertEqual(cr.main(["--root", tmp], session=http.FakeSession(down), now=NOW), 3)
            self.assertEqual(path.read_bytes(), clean)
            # A readable but uncheckable carry-over must also stop publication.
            for bad, error in [("{", json.JSONDecodeError), ('{"previous":"useful edition"}', ValueError)]:
                with self.subTest(carry_over=bad):
                    path.write_text(bad)
                    with self.assertRaises(error):
                        cr.main(["--root", tmp], session=http.FakeSession(down), now=NOW)
                    self.assertEqual(path.read_text(), bad)

    def test_inputs_are_not_changed(self):
        feed = live()
        before = copy.deepcopy(feed)
        report(feed=feed)
        self.assertEqual(feed, before)


class UnknownUnits(TestCase):  # SC2007-04: a unit convert() does not know is named in that area's status, never silent blanks
    def central(self, **fields):
        """Report with the central area's grid fields replaced; returns (central forecast, its status, all statuses)."""
        out, props = routes(), grid()["properties"]
        for key, value in fields.items():
            props[key] = {**props[key], **value}
        out[f"{cr.NWS}gridpoints/{GRIDS['central']}"] = body({"properties": props})
        built = report(http.FakeSession(out))
        status = {s["id"]: s for s in built["sources"]}
        return built["forecasts"][1], status["nws-central"], status

    def test_critical_unknown_unit_fails_the_area_by_name_and_the_rest_stand(self):
        forecast, status, all_ = self.central(windGust={"uom": "wmoUnit:furlong_per_fortnight"})
        self.assertEqual((status["outcome"], status["error"], forecast["hours"]),
                         ("error", "NWS unit not understood: gustKnots (wmoUnit:furlong_per_fortnight)", []))
        self.assertEqual((all_["nws-north"]["outcome"], "error" in all_["nws-north"]), ("ok", False))
        for key in ("windSpeed", "waveHeight", "wavePeriod"):  # each critical field fails the area on its own
            self.assertEqual(self.central(**{key: {"uom": "wmoUnit:okta"}})[1]["outcome"], "error", key)

    def test_missing_or_blank_uom_with_number_values_is_named_none(self):
        for uom in (None, ""):
            forecast, status, _ = self.central(waveHeight={"uom": uom})
            self.assertEqual((status["outcome"], status["error"], forecast["hours"]),
                             ("error", "NWS unit not understood: waveFt (none)", []))
        props = grid()["properties"]
        del props["waveHeight"]["uom"]
        self.assertEqual(cr.unknown_units(props), [("waveFt", "none")])

    def test_critical_and_non_critical_unknowns_fail_naming_both_in_fields_order(self):
        _, status, _ = self.central(skyCover={"uom": "wmoUnit:okta"}, wavePeriod={"uom": "wmoUnit:min"})
        self.assertEqual(status["error"], "NWS unit not understood: wavePeriodS (wmoUnit:min), cloudCoverPct (wmoUnit:okta)")

    def test_non_critical_unknown_keeps_hours_and_names_the_field(self):
        forecast, status, _ = self.central(skyCover={"uom": "wmoUnit:okta"})
        baseline = report()["forecasts"][1]["hours"]
        self.assertEqual((status["outcome"], status["error"]), ("ok", "Unconverted NWS fields: cloudCoverPct (wmoUnit:okta)"))
        self.assertEqual(len(forecast["hours"]), len(baseline))
        self.assertTrue(all(h["cloudCoverPct"] is None for h in forecast["hours"]))
        self.assertEqual([{**h, "cloudCoverPct": None} for h in baseline], forecast["hours"])
        self.assertEqual(status["issuedAt"], "2026-10-08T18:26:38.000Z")  # the ok clocks stay

    def test_two_non_critical_unknowns_are_both_named_in_fields_order(self):
        _, status, _ = self.central(relativeHumidity={"uom": "wmoUnit:g_kg-1"}, temperature={"uom": "wmoUnit:K"})
        self.assertEqual((status["outcome"], status["error"]),
                         ("ok", "Unconverted NWS fields: airTempF (wmoUnit:K), relativeHumidityPct (wmoUnit:g_kg-1)"))

    def test_known_alternate_units_stay_clean(self):
        _, status, _ = self.central(windGust={"uom": "wmoUnit:km_h-1"}, temperature={"uom": "wmoUnit:degF"},
                                    windSpeed={"uom": "wmoUnit:kt"}, waveHeight={"uom": "ft"})
        self.assertEqual((status["outcome"], "error" in status), ("ok", False))

    def test_unknown_unit_with_no_number_value_is_not_reported(self):
        nulls = {"uom": "wmoUnit:okta", "values": [{"validTime": "2026-10-08T18:00:00+00:00/PT27H", "value": v}
                                                   for v in (None, "12", True, float("nan"))]}
        _, status, _ = self.central(windGust=nulls, skyCover={"uom": "wmoUnit:okta", "values": []})
        self.assertEqual((status["outcome"], "error" in status), ("ok", False))

    def test_out_of_range_percent_is_a_value_not_a_unit_problem(self):
        props = grid()["properties"]  # skyCover already holds 140 with wmoUnit:percent
        self.assertEqual(cr.unknown_units(props), [])
        self.assertIsNone(cr.convert(140, "wmoUnit:percent", "percent"))
        forecast, status, _ = self.central(probabilityOfPrecipitation={"uom": "wmoUnit:percent", "values": [
            {"validTime": "2026-10-08T18:00:00+00:00/PT27H", "value": 140}]})
        self.assertEqual((status["outcome"], "error" in status, forecast["hours"][0]["precipPct"]), ("ok", False, None))

    def test_fixture_grid_statuses_have_no_error_key(self):
        built = report()
        self.assertEqual([s["id"] for s in built["sources"] if "error" in s], [])
        self.assertEqual(built, json.loads(FIXTURE.read_text()))
