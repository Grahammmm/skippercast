"""Pro Grounds daily counts: page parser, polite collection and registry matching (spec 007, check 1).

Contracts protected: a day the publisher has no counts for is never read as zero trips; a changed page
(or one changed trip row) fails the day instead of returning nothing or part of it; a failed day does not
stop the others; every page fetched is robots-permitted; a boat name only matches a registry vessel when
the name is not reused and the boat page's length agrees with the registry length (never a guess between
two boats, never without or against a length, and never without an agreeing call sign heard under the
printed name from a transmitter that left the reported port that day); private outputs are 0600 and
standard output carries no boat names or ids. Synthetic, in memory, offline.
"""
import argparse
import io
import json
import os
from pathlib import Path
import stat
import tempfile
import unittest
from contextlib import redirect_stdout
from datetime import date, datetime, time, timedelta
from types import SimpleNamespace
from unittest import mock
from zoneinfo import ZoneInfo

from skippercast import http
from skippercast.fleet.ais.sources.base import AisPosition, AisStatic
from skippercast.fleet.ais.store import AisStore
from skippercast.fleet.config import Port
from skippercast.fleet.grounds import __main__ as cli
from skippercast.fleet.grounds import counts, match

DAY = "2026-07-04"


def trip(boat, slug, landing, landing_slug, city, anglers, trip_type, catch):
    return f"""
  <div style='background-color: #FFFFFF; padding: 10px;'>
    <div class="row">
      <div class="col-xs-12 col-md-4">
        <a href="/charter_boats/{slug}.php"><b>{boat}</b></a><br>
        <a href="/landings/{landing_slug}.php">{landing}</a>
        <br>{city}<br class="visible-xs-block">
      </div>
      <div class="col-xs-3">{anglers} Anglers</div>
      <div class="col-xs-3">{trip_type}</div>
      <div class="col-xs-3">&nbsp;</div>
      <div class="col-xs-11">{catch}</div>
    </div>
  </div>"""


def panel(region, *rows):
    header = """<div style="padding: 10px;"><div class="row"><div class="col-xs-12"><strong>Landing</strong></div>
      <div class="col-xs-3"><strong>Anglers</strong></div></div></div>"""
    return f"<div class='panel'><h2 class='text-center'>{region} Fish Counts</h2>{header}{''.join(rows)}</div>"


def page(shown=DAY, *panels):
    month, day, year = {"2026-07-04": ("July", 4, 2026), "2026-07-05": ("July", 5, 2026),
                        "2026-07-03": ("July", 3, 2026)}[shown]
    return (f"<html><body><h1>Party Boat Scores - <br class='visible-xs-block'>{month} {day}, {year}</h1>"
            + "".join(panels) + "</body></html>")


CENTRAL = panel("Central Coast",
                trip("Synthetic Star (SH)", "synthetic-star-sh", "Synthetic Landing", "synthetic-landing",
                     "Synthetic Harbor, CA", 21, "3/4 Day Trip",
                     "40 Rockfish, 3 Lingcod (up to 20 pounds), 12 Lingcod <font color='red'>Released</font>"),
                trip("Second Wind", "second-wind", "Other Landing", "other-landing", "Avila Beach, CA", 8,
                     "1/2 Day Trip", ""))
NORTH = panel("Washington Coast",
              trip("Far Boat", "far-boat", "Far Landing", "far-landing", "Westport, WA", 10, "Full Day Trip",
                   "10 Rockfish"))


def vessel(vid, name_norm, port, landing, owner, length=None, aliases=(), call_sign: str | None = "WXY0001"):
    return match.Vessel(vid, name_norm, frozenset(aliases), port, landing, owner, length, call_sign, False)


REGISTRY = [vessel("v-star", "SYNTHETICSTAR", "synthetic-harbor", "synthetic-landing", "op-1", 55.0),
            vessel("v-wind", "SECONDWIND", "port-san-luis", "other-landing", "op-2", 40.0, call_sign=None)]
# Call signs heard with each name (AIS statics); every synthetic boat below is heard with "WXY0001".
HEARD = match.call_sign_evidence([("Synthetic Star", "WXY 0001"), ("Patriot", "WXY0001"), ("Island A", "WXY0001"),
                                  ("Island B", "WXY0001"), ("Second Wind", None)])
# Trips (region-local day, port id) those transmitters made (match.trip_evidence): each reported boat-day
# below matches only where the transmitter with its name and call sign left the reported port that day.
TRIPS = {("SYNTHETICSTAR", "WXY0001"): frozenset({(DAY, "synthetic-harbor"), (DAY, "ventura"), (DAY, "elsewhere")}),
         ("PATRIOT", "WXY0001"): frozenset({(DAY, "port-san-luis")}),
         ("ISLANDA", "WXY0001"): frozenset({(DAY, "synthetic-harbor"), ("2026-07-05", "synthetic-harbor")}),
         ("ISLANDB", "WXY0001"): frozenset({(DAY, "synthetic-harbor")})}


def row(boat="Synthetic Star", landing_slug="synthetic-landing", city="Synthetic Harbor", slug="synthetic-star"):
    return counts.BoatDay(date=DAY, region="Central Coast", boat=boat, boat_name=boat.split(" (")[0],
                          boat_slug=slug, landing="L", landing_slug=landing_slug, city=city, state="CA",
                          anglers=10, trip_type="1/2 Day Trip")


class ParseScoresTest(unittest.TestCase):
    def test_rows_carry_boat_landing_city_anglers_trip_and_catch(self):
        result = counts.parse_scores(page(DAY, CENTRAL), DAY)
        self.assertEqual(result.status, "ok")
        first, second = result.rows
        self.assertEqual((first.region, first.boat, first.boat_name, first.boat_slug), (
            "Central Coast", "Synthetic Star (SH)", "Synthetic Star", "synthetic-star-sh"))
        self.assertEqual((first.landing, first.landing_slug, first.city, first.state),
                         ("Synthetic Landing", "synthetic-landing", "Synthetic Harbor", "CA"))
        self.assertEqual((first.anglers, first.trip_type), (21, "3/4 Day Trip"))
        self.assertEqual(first.catches, (counts.Catch("Rockfish", 40, False), counts.Catch("Lingcod", 3, False),
                                         counts.Catch("Lingcod", 12, True)))
        self.assertEqual(first.catch_status, "ok")

    def test_blank_or_unreadable_count_is_never_zero_catch(self):
        second = counts.parse_scores(page(DAY, CENTRAL), DAY).rows[1]
        self.assertEqual((second.catches, second.catch_status), ((), "empty"))
        self.assertEqual(counts.parse_catch("see report"), ((), "unreadable"))
        self.assertEqual(counts.parse_catch("1,204 Rockfish"), ((counts.Catch("Rockfish", 1204, False),), "ok"))

    def test_page_showing_another_day_is_not_published_not_zero_trips(self):
        result = counts.parse_scores(page("2026-07-03", CENTRAL), DAY)
        self.assertEqual((result.status, result.rows), ("not-published", ()))

    def test_changed_layout_raises(self):
        with self.assertRaises(counts.LayoutError):
            counts.parse_scores("<html><h1>Something else</h1></html>", DAY)
        with self.assertRaises(counts.LayoutError):
            counts.parse_scores(page(DAY, panel("Central Coast")), DAY)
        broken = CENTRAL.replace('<div class="col-xs-3">&nbsp;</div>', "", 1).replace(
            '<div class="col-xs-11">40 Rockfish', '<span>40 Rockfish', 1)
        with self.assertRaises(counts.LayoutError):
            counts.parse_scores(page(DAY, broken), DAY)

    def test_dated_page_without_panels_fails_closed_not_an_empty_day(self):
        with self.assertRaises(counts.LayoutError):
            counts.parse_scores(page(DAY), DAY)
        renamed = CENTRAL.replace("Central Coast Fish Counts", "Central Coast Scores")
        with self.assertRaises(counts.LayoutError):
            counts.parse_scores(page(DAY, renamed), DAY)

    def test_one_renamed_panel_among_intact_panels_fails_the_day(self):
        renamed = NORTH.replace("Washington Coast Fish Counts", "Washington Coast Scores")
        with self.assertRaises(counts.LayoutError):
            counts.parse_scores(page(DAY, CENTRAL, renamed), DAY)
        headless = NORTH.replace("<h2 class='text-center'>Washington Coast Fish Counts</h2>", "")
        with self.assertRaises(counts.LayoutError):
            counts.parse_scores(page(DAY, CENTRAL, headless), DAY)
        # A boat link outside the trip rows (the site's navigation) is not a trip and changes nothing.
        nav = "<ul><li><a href='/charter_boats/some-boat.php'>Some Boat</a></li></ul>"
        self.assertEqual(len(counts.parse_scores(page(DAY, CENTRAL, NORTH) + nav, DAY).rows), 3)

    def test_one_changed_trip_row_fails_the_day_even_when_others_parse(self):
        unlinked = CENTRAL.replace('href="/charter_boats/synthetic-star-sh.php"', 'href="/boats/synthetic-star-sh"')
        with self.assertRaises(counts.LayoutError):
            counts.parse_scores(page(DAY, unlinked), DAY)
        anglers = CENTRAL.replace("21 Anglers", "21 people", 1)
        with self.assertRaises(counts.LayoutError):
            counts.parse_scores(page(DAY, anglers), DAY)

    def test_window_is_bounded(self):
        self.assertEqual(counts.days("2026-07-03", "2026-07-05"), ["2026-07-03", "2026-07-04", "2026-07-05"])
        with self.assertRaises(ValueError):
            counts.days("2026-07-05", "2026-07-03")
        with self.assertRaises(ValueError):
            counts.days("2026-01-01", "2026-03-31")


class CollectTest(unittest.TestCase):
    def test_a_failed_day_is_recorded_and_the_others_continue(self):
        session = http.FakeSession({counts.day_url("2026-07-03"): http.TransportError("reset"),
                                    counts.day_url(DAY): page(DAY, CENTRAL).encode(),
                                    counts.day_url("2026-07-05"): (503, b"busy")})
        results = counts.collect(["2026-07-03", DAY, "2026-07-05"], session.get)
        self.assertEqual([r.status for r in results], ["failed", "ok", "failed"])
        self.assertEqual(len(results[1].rows), 2)
        self.assertIn("TransportError", results[0].error or "")
        self.assertIn("HTTPStatusError", results[2].error or "")

    def test_a_robots_refused_day_is_failed_and_never_fetched(self):
        session = http.FakeSession({counts.day_url(DAY): page(DAY, CENTRAL).encode()})
        (result,) = counts.collect([DAY], session.get, can_fetch=lambda url: False)
        self.assertEqual((result.status, session.calls), ("failed", []))


class MatchTest(unittest.TestCase):
    def test_name_length_and_call_sign_agreement_matches(self):
        found = match.match(row(), REGISTRY, 56.0, evidence=HEARD, trips=TRIPS)
        self.assertEqual((found.vessel_id, found.operator_id, found.basis, found.length_agrees,
                          found.call_sign_agrees), ("v-star", "op-1", "landing", True, True))

    def test_name_alone_never_matches_without_both_lengths(self):
        self.assertEqual(match.match(row(), REGISTRY, evidence=HEARD, trips=TRIPS).reason, "no-boat-length")
        lengthless = [vessel("v-star", "SYNTHETICSTAR", "synthetic-harbor", "synthetic-landing", "op-1")]
        found = match.match(row(), lengthless, 55.0, evidence=HEARD, trips=TRIPS)
        self.assertEqual((found.vessel_id, found.reason), (None, "no-registry-length"))

    def test_disagreeing_length_refuses_even_with_landing(self):
        found = match.match(row(), REGISTRY, 30.0, evidence=HEARD, trips=TRIPS)
        self.assertEqual((found.vessel_id, found.reason, found.length_agrees), (None, "length-disagrees", False))

    def test_missing_call_sign_on_either_side_never_matches(self):
        found = match.match(row(), REGISTRY, 55.0)  # no evidence for the printed name
        self.assertEqual((found.vessel_id, found.reason), (None, "no-call-sign-evidence"))
        signless = [vessel("v-star", "SYNTHETICSTAR", "synthetic-harbor", "synthetic-landing", "op-1", 55.0,
                           call_sign=None)]
        found = match.match(row(), signless, 55.0, evidence=HEARD, trips=TRIPS)
        self.assertEqual((found.vessel_id, found.reason), (None, "no-registry-call-sign"))
        wind = match.match(row("Second Wind", slug="second-wind"), REGISTRY, 40.0, evidence=HEARD, trips=TRIPS)
        self.assertEqual(wind.reason, "no-registry-call-sign")  # a name heard without a call sign is no evidence

    def test_conflicting_call_sign_refuses_even_with_name_length_and_landing(self):
        other = match.call_sign_evidence([("Synthetic Star", "WZZ9999")])
        found = match.match(row(), REGISTRY, 55.0, evidence=other)
        self.assertEqual((found.vessel_id, found.reason, found.call_sign_agrees),
                         (None, "call-sign-disagrees", False))

    def test_name_heard_with_two_call_signs_is_reused_even_when_one_agrees(self):
        two = match.call_sign_evidence([("Synthetic Star", "WXY0001"), ("SYNTHETIC STAR", "WZZ9999")])
        self.assertEqual(match.match(row(), REGISTRY, 55.0, evidence=two).reason, "reused-name")

    def test_name_on_two_registry_vessels_is_reused_even_with_landing_and_length(self):
        registry = [vessel("v-a", "SYNTHETICSTAR", "synthetic-harbor", "synthetic-landing", "op-1", 55.0),
                    vessel("v-b", "SYNTHETICSTAR", "far-harbor", "far-landing", "op-2", 70.0)]
        found = match.match(row(), registry, 55.0, evidence=HEARD, trips=TRIPS)
        self.assertEqual((found.vessel_id, found.reason), (None, "reused-name"))
        alias = [vessel("v-a", "PATRIOT", "morro-bay", "x", "op-1", 55.0),
                 vessel("v-b", "OTHER", "port-san-luis", "y", "op-2", 55.0, aliases=("PATRIOTAVILABEACH",))]
        self.assertEqual(match.match(row("Patriot (Avila Beach)"), alias, 55.0, evidence=HEARD, trips=TRIPS).reason,
                         "reused-name")

    def test_name_printed_by_two_boat_pages_is_reused(self):
        home, other = row(slug="synthetic-star"), row("Synthetic Star (SD)", slug="synthetic-star-sd")
        reused = match.reused_names([home, other, row(slug="synthetic-star")])
        self.assertEqual(reused, frozenset({"SYNTHETICSTAR"}))
        self.assertEqual(match.match(home, REGISTRY, 55.0, reused=reused, evidence=HEARD, trips=TRIPS).reason,
                         "reused-name")
        self.assertEqual(match.reused_names([home, row(slug="synthetic-star")]), frozenset())

    def test_name_reused_only_in_an_earlier_window_is_still_reused(self):
        earlier = {**row("Synthetic Star (SD)", slug="synthetic-star-sd").to_json(), "date": "2026-05-01"}
        self.assertEqual(match.reused_names([row(slug="synthetic-star"), earlier]), frozenset({"SYNTHETICSTAR"}))

    def test_visiting_boat_with_agreeing_length_matches_elsewhere(self):
        visiting = row(landing_slug="elsewhere", city="Ventura")
        self.assertEqual(match.match(visiting, REGISTRY, 56.0, evidence=HEARD, trips=TRIPS).basis, "elsewhere")
        self.assertEqual(match.match(visiting, REGISTRY, 70.0, evidence=HEARD, trips=TRIPS).reason, "length-disagrees")
        self.assertEqual(match.match(visiting, REGISTRY, evidence=HEARD, trips=TRIPS).reason, "no-boat-length")

    def test_port_and_company_suffix_landing_bases(self):
        registry = [vessel("v-b", "PATRIOT", "port-san-luis", "landing-b", "op-1", 40.0)]
        found = match.match(row("Patriot (Avila Beach)", landing_slug="unknown", city="Avila Beach"), registry, 40.0,
                            region_port={"Avila Beach": "port-san-luis"}.get, evidence=HEARD, trips=TRIPS)
        self.assertEqual((found.vessel_id, found.basis), ("v-b", "port"))
        self.assertEqual(match.port_id("Avila Beach"), "avila-beach")  # no region port: the city's slug
        suffixed = [vessel("v-a", "SYNTHETICSTAR", "x", "synthetic-sportfishing", "op-1", 55.0)]
        found = match.match(row(landing_slug="synthetic-sportfishing-llc", city="Elsewhere"), suffixed, 55.0,
                            evidence=HEARD, trips=TRIPS)
        self.assertEqual((found.vessel_id, found.basis), ("v-a", "landing"))

    def test_same_name_boat_whose_own_call_sign_is_unobserved_is_not_the_ais_vessel(self):
        """The registry boat's transmitter (name + registry call sign) is heard, but it made no trip from the
        reported port that day: the reported same-name, same-size boat may be another, non-AIS boat."""
        elsewhere = {("SYNTHETICSTAR", "WXY0001"): frozenset({(DAY, "far-harbor"), ("2026-07-03", "synthetic-harbor")})}
        for trips in (elsewhere, {}, None):
            found = match.match(row(), REGISTRY, 55.0, evidence=HEARD, trips=trips)
            self.assertEqual((found.vessel_id, found.reason, found.call_sign_agrees),
                             (None, "trip-not-corroborated", None))
        # A boat whose city is no geofenced region port cannot be connected to any trip either.
        found = match.match(row(city=""), REGISTRY, 55.0, evidence=HEARD, trips=TRIPS)
        self.assertEqual(found.reason, "trip-not-corroborated")
        # The trip must be the printed name's transmitter: another name with the same call sign is no evidence.
        other = {("OTHERNAME", "WXY0001"): frozenset({(DAY, "synthetic-harbor")})}
        self.assertEqual(match.match(row(), REGISTRY, 55.0, evidence=HEARD, trips=other).reason,
                         "trip-not-corroborated")

    def test_unknown_name_is_listed_unmatched(self):
        self.assertEqual(match.match(row("Nobody Here"), REGISTRY).reason, "no-registry-name")

    def test_two_printed_boats_on_one_vessel_the_same_day_are_both_refused(self):
        registry = [vessel("v-a", "ISLANDA", "synthetic-harbor", "synthetic-landing", "op-1", 55.0,
                           aliases=("ISLANDB",))]
        a, b = row("Island A", slug="island-a"), row("Island B", slug="island-b")
        second_trip = row("Island A", slug="island-a")
        later = counts.BoatDay(**{**a.to_json(), "date": "2026-07-05", "catches": ()})
        pairs = match.refuse_shared([(r, match.match(r, registry, 55.0, evidence=HEARD, trips=TRIPS))
                                     for r in (a, b, second_trip, later)])
        self.assertEqual([p[1].reason for p in pairs], ["shared-vessel", "shared-vessel", "shared-vessel", None])
        alone = match.refuse_shared([(r, match.match(r, registry, 55.0, evidence=HEARD, trips=TRIPS))
                                     for r in (a, second_trip)])
        self.assertEqual([p[1].vessel_id for p in alone], ["v-a", "v-a"])

    def test_registry_loader_skips_inactive_and_removal_requests(self):
        doc = {"snapshot": {"vessels": [
            {"id": "a", "name": "Synthetic Star", "status": "active", "length_ft": 55,
             "aliases": [{"alias": "Synthetic Star (SH)"}], "call_sign": "wxy 0000"},
            {"id": "b", "name": "Gone", "status": "inactive"},
            {"id": "c", "name": "Asked", "status": "active", "removal_requested": True}]}}
        (only,) = match.load_registry(doc)
        self.assertEqual((only.id, only.name_norm, only.aliases, only.length_ft, only.call_sign),
                         ("a", "SYNTHETICSTAR", frozenset({"SYNTHETICSTARSH"}), 55.0, "WXY0000"))
        with self.assertRaises(ValueError):
            match.load_registry({"vessels": None})


BOAT_PAGE_56 = (b"<html><div><h3>Boat Information</h3><table><tr><td>Boat</td><td>Synthetic Star</td></tr>"
                b"<tr><td>Dimensions</td><td>56' x 18'</td></tr></table></div></html>")
ZONE = ZoneInfo("America/Los_Angeles")
HARBOR = Port("synthetic-harbor", "Synthetic Harbor", (34.5, -120.5), None, None, (),
              ((-120.6, 34.4), (-120.4, 34.4), (-120.4, 34.6), (-120.6, 34.6), (-120.6, 34.4)), "test")
REGION = SimpleNamespace(timezone="America/Los_Angeles", ports=(HARBOR,))
IN_HARBOR, AT_SEA = (34.5, -120.5), (34.3, -120.9)


def local_ms(day, hour):
    return int(datetime.combine(date.fromisoformat(day), time(hour), ZONE).timestamp() * 1000)


def position(mmsi, ts, at):
    return AisPosition(mmsi, ts, at[0], at[1], 8.0, 180.0, None, None, "1", "test", ts)


def static(mmsi, name="SYNTHETIC STAR", sign="WXY0001"):
    return AisStatic(mmsi, local_ms(DAY, 5), name, sign, None, 60, 10, 7, 3, 3, "B", "test")


class TripEvidenceTest(unittest.TestCase):
    def test_a_trip_is_in_port_and_at_sea_on_one_region_local_day(self):
        positions = [position(1, local_ms(DAY, 6), IN_HARBOR), position(1, local_ms(DAY, 23), AT_SEA),
                     # 2026-07-05: in port only (no trip); 2026-07-03: at sea only (no trip)
                     position(1, local_ms("2026-07-05", 9), IN_HARBOR), position(1, local_ms("2026-07-03", 9), AT_SEA),
                     # a transmitter without a static message (no name, no call sign) says nothing
                     position(2, local_ms(DAY, 6), IN_HARBOR), position(2, local_ms(DAY, 9), AT_SEA)]
        trips = match.trip_evidence([static(1), static(3, "OTHER", None)], positions, [HARBOR], ZONE)
        # 23:00 local on DAY is the next UTC day but still the trip's region-local day
        self.assertEqual(trips, {("SYNTHETICSTAR", "WXY0001"): frozenset({(DAY, "synthetic-harbor")})})
        self.assertEqual(match.trip_evidence([static(1)], positions[:1], [HARBOR], ZONE), {})


class CountsCommandTest(unittest.TestCase):
    def run_command(self, routes, out, today=None, heard=True, tripped=True):
        registry = out.parent / "registry.json"
        registry.write_text(json.dumps({"snapshot": {"vessels": [
            {"id": "v-star", "name": "Synthetic Star", "name_norm": "SYNTHETICSTAR", "status": "active",
             "port_id": "synthetic-harbor", "landing_id": "synthetic-landing", "operator_id": "op-1",
             "length_ft": 55, "call_sign": "WXY0001"}]}}), encoding="utf-8")
        ais = out.parent / "ais"
        if heard:  # the boat's own AIS static message: name and call sign together
            AisStore(ais).write(statics=[static(338000001)])
        if tripped:  # and its trip from the reported harbour on the reported day
            AisStore(ais).write(positions=[position(338000001, local_ms(DAY, 6), IN_HARBOR),
                                           position(338000001, local_ms(DAY, 9), AT_SEA)])
        args = argparse.Namespace(start="2026-07-03", end="2026-07-05", registry=str(registry), region="CA",
                                  out=str(out), ais_root=str(ais))
        self.session = http.FakeSession(routes)
        return cli.run_counts(args, self.session.get, region_port=lambda city: None,
                              today=today or date(2026, 7, 6), region=REGION)

    def routes(self, robots=b"User-agent: *\nDisallow:\n"):
        return {f"https://{counts.HOST}/robots.txt": robots,
                counts.day_url("2026-07-03"): page("2026-07-05").encode(),  # shows another day: not published
                counts.day_url(DAY): page(DAY, CENTRAL, NORTH).encode(),
                counts.day_url("2026-07-05"): http.TransportError("down"),
                cli.BOAT_PAGE.format("synthetic-star-sh"): BOAT_PAGE_56}

    def fetched(self, url):
        return any(call[1] == url for call in self.session.calls)

    def test_private_outputs_and_counts_only_summary(self):
        with tempfile.TemporaryDirectory() as tmp:
            out = Path(tmp) / "counts"
            summary = self.run_command(self.routes(), out)
            self.assertEqual(summary["days"], {"ok": 1, "not-published": 1, "failed": 1})
            self.assertEqual(summary["out_of_region_boat_days"], 1)
            self.assertEqual((summary["boat_pages"]["fetched"], summary["boat_pages"]["with_length"]), (1, 1))
            whole = summary["match"]["all"]
            self.assertEqual((whole["boat_days"], whole["matched"], whole["unmatched"]),
                             (2, 1, {"no-registry-name": 1}))
            self.assertEqual(stat.S_IMODE(out.stat().st_mode), 0o700)
            files = sorted(p.name for p in out.iterdir())
            self.assertEqual(files, ["boat-pages.json", "counts-2026-07-03_2026-07-05.jsonl",
                                     "summary-2026-07-03_2026-07-05.json"])
            for name in files:
                self.assertEqual(stat.S_IMODE((out / name).stat().st_mode), 0o600)
            lines = (out / files[1]).read_text(encoding="utf-8").splitlines()
            self.assertEqual(json.loads(lines[0])["match"]["vessel_id"], "v-star")
            printed = json.dumps(summary)
            for private in ("Synthetic Star", "Second Wind", "v-star", "op-1", "synthetic-landing"):
                self.assertNotIn(private, printed)

    def test_robots_refusal_fetches_no_count_page(self):
        with tempfile.TemporaryDirectory() as tmp:
            routes = {f"https://{counts.HOST}/robots.txt": b"User-agent: *\nDisallow: /dock_totals/\n"}
            summary = self.run_command(routes, Path(tmp) / "counts")
            self.assertEqual(summary["status"], "refused")
            self.assertFalse((Path(tmp) / "counts").exists())

    def test_boat_pages_disallowed_by_robots_are_never_fetched(self):
        with tempfile.TemporaryDirectory() as tmp:
            routes = self.routes(robots=b"User-agent: *\nDisallow: /charter_boats/\n")
            summary = self.run_command(routes, Path(tmp) / "counts")
            self.assertFalse(self.fetched(cli.BOAT_PAGE.format("synthetic-star-sh")))
            self.assertTrue(self.fetched(counts.day_url(DAY)))
            self.assertEqual(summary["boat_pages"]["robots_refused"], 1)
            self.assertEqual(summary["match"]["all"]["unmatched"], {"no-boat-length": 1, "no-registry-name": 1})

    def test_stored_boat_page_is_reused_until_it_is_old(self):
        with tempfile.TemporaryDirectory() as tmp:
            out = Path(tmp) / "counts"
            self.run_command(self.routes(), out)
            routes = {**self.routes(), cli.BOAT_PAGE.format("synthetic-star-sh"): http.TransportError("unused")}
            summary = self.run_command(routes, out, today=date(2026, 8, 1))
            self.assertEqual((summary["boat_pages"]["stored"], summary["match"]["all"]["matched"]), (1, 1))
            self.assertFalse(self.fetched(cli.BOAT_PAGE.format("synthetic-star-sh")))
            later = date(2026, 7, 6) + timedelta(days=cli.BOAT_PAGE_MAX_AGE_DAYS + 1)
            summary = self.run_command(routes, out, today=later)
            self.assertTrue(self.fetched(cli.BOAT_PAGE.format("synthetic-star-sh")))
            self.assertEqual((summary["boat_pages"]["failed"], summary["match"]["all"]["matched"]), (1, 1))

    def test_without_call_sign_evidence_nothing_matches(self):
        with tempfile.TemporaryDirectory() as tmp:
            summary = self.run_command(self.routes(), Path(tmp) / "counts", heard=False, tripped=False)
            self.assertEqual(summary["call_sign_evidence"]["ais_days"], 0)
            self.assertEqual((summary["match"]["all"]["matched"], summary["match"]["all"]["unmatched"]),
                             (0, {"no-call-sign-evidence": 1, "no-registry-name": 1}))

    def test_heard_call_sign_without_a_trip_from_the_reported_port_never_matches(self):
        """The registry boat's transmitter is heard (name + call sign) but made no trip that day from the
        reported harbour: the reported boat's own call sign is unobserved, so it stays unmatched."""
        with tempfile.TemporaryDirectory() as tmp:
            summary = self.run_command(self.routes(), Path(tmp) / "counts", tripped=False)
            self.assertEqual((summary["call_sign_evidence"]["names"], summary["call_sign_evidence"]["trips"]), (1, 0))
            self.assertEqual((summary["match"]["all"]["matched"], summary["match"]["all"]["unmatched"]),
                             (0, {"trip-not-corroborated": 1, "no-registry-name": 1}))

    def test_name_reused_only_in_an_earlier_window_file_is_refused(self):
        with tempfile.TemporaryDirectory() as tmp:
            out = Path(tmp) / "counts"
            out.mkdir()
            earlier = {**row("Synthetic Star (SD)", slug="synthetic-star-sd").to_json(), "date": "2026-05-01"}
            (out / "counts-2026-05-01_2026-05-01.jsonl").write_text(json.dumps(earlier) + "\n", encoding="utf-8")
            summary = self.run_command(self.routes(), out)
            self.assertEqual((summary["earlier_windows"], summary["reused_names"]), (1, 1))
            self.assertEqual(summary["match"]["all"]["unmatched"], {"no-registry-name": 1, "reused-name": 1})


class WritePrivateTest(unittest.TestCase):
    def test_replaces_a_wider_file_with_0600(self):
        with tempfile.TemporaryDirectory() as tmp:
            target = Path(tmp) / "x.json"
            target.write_text("old", encoding="utf-8")
            os.chmod(target, 0o644)
            cli.write_private(target, "new")
            self.assertEqual((target.read_text(encoding="utf-8"), stat.S_IMODE(target.stat().st_mode)),
                             ("new", 0o600))


class MainTest(unittest.TestCase):
    def test_stdout_is_the_summary_and_exit_reflects_status(self):
        with tempfile.TemporaryDirectory() as tmp, mock.patch.object(cli, "run_counts",
                                                                     return_value={"status": "failed"}):
            buffer = io.StringIO()
            with redirect_stdout(buffer):
                code = cli.main(["counts", "--start", DAY, "--end", DAY, "--registry", "r.json", "--region", "XX",
                                 "--out", str(Path(tmp) / "counts")])
            self.assertEqual((code, json.loads(buffer.getvalue())), (1, {"status": "failed"}))

    def test_documented_counts_command_still_parses(self):
        """The PR's acceptance command: ``counts ... --boat-pages`` (boat pages are always read)."""
        with tempfile.TemporaryDirectory() as tmp, mock.patch.object(cli, "run_counts",
                                                                     return_value={"status": "ok"}) as run:
            with redirect_stdout(io.StringIO()):
                code = cli.main(["counts", "--region", "CA", "--start", DAY, "--end", DAY, "--registry", "r.json",
                                 "--out", str(Path(tmp) / "counts"), "--boat-pages", "--ais-root", "a"])
            args = run.call_args.args[0]
            self.assertEqual((code, args.boat_pages, args.ais_root), (0, True, "a"))


if __name__ == "__main__":
    unittest.main()
