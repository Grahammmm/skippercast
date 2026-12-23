"""Pro Grounds daily counts: page parser, polite collection and registry matching (spec 007, check 1).

Contracts protected: a day the publisher has no counts for is never read as zero trips; a changed page
(or one changed panel or trip row) fails the day instead of returning nothing or part of it; a failed day
does not stop the others; every page fetched is robots-permitted; a boat name only matches the one registry
vessel of that name at the printed landing or port, with an agreeing length (never a guess between two boats,
never without or against a length), and only as "likely"; private outputs are 0600 and standard output
carries no boat names or ids. Synthetic, in memory, offline.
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
from datetime import date, timedelta
from unittest import mock

from skippercast import http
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


def vessel(vid, name_norm, port, landing, owner, length=None, aliases=()):
    return match.Vessel(vid, name_norm, frozenset(aliases), port, landing, owner, length, False)


REGISTRY = [vessel("v-star", "SYNTHETICSTAR", "synthetic-harbor", "synthetic-landing", "op-1", 55.0),
            vessel("v-wind", "SECONDWIND", "port-san-luis", "other-landing", "op-2", 40.0)]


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

    def test_one_renamed_or_unmarked_panel_among_intact_ones_fails_the_day(self):
        self.assertEqual(counts.parse_scores(page(DAY, CENTRAL, NORTH), DAY).status, "ok")
        for old, new in (("Washington Coast Fish Counts", "Washington Coast Scores"), ("<h2", "<h4"),
                         ("<div class='panel'><h2 class='text-center'>Washington Coast Fish Counts</h2>", "<div>")):
            changed = NORTH.replace(old, new, 1)
            self.assertNotEqual(changed, NORTH)
            with self.assertRaises(counts.LayoutError):
                counts.parse_scores(page(DAY, CENTRAL, changed), DAY)
        both = NORTH.replace("Washington Coast Fish Counts", "Washington Scores").replace("/charter_boats/", "/boats/")
        with self.assertRaises(counts.LayoutError):  # renamed and its rows changed too: the heading still tells
            counts.parse_scores(page(DAY, CENTRAL, both), DAY)

    def test_one_changed_trip_row_fails_the_day_even_when_others_parse(self):
        unlinked = CENTRAL.replace('href="/charter_boats/synthetic-star-sh.php"', 'href="/boats/synthetic-star-sh"')
        with self.assertRaises(counts.LayoutError):
            counts.parse_scores(page(DAY, unlinked), DAY)
        anglers = CENTRAL.replace("21 Anglers", "21 people", 1)
        with self.assertRaises(counts.LayoutError):
            counts.parse_scores(page(DAY, anglers), DAY)

    def test_negative_anglers_typo_is_no_anglers_not_a_failed_day(self):
        typo = CENTRAL.replace("21 Anglers", "-8 Anglers", 1)
        result = counts.parse_scores(page(DAY, typo), DAY)
        self.assertEqual((result.status, [r.anglers for r in result.rows]), ("ok", [None, 8]))
        self.assertEqual(result.rows[0].catches[0], counts.Catch("Rockfish", 40, False))

    def test_boat_link_without_a_name_keeps_the_trip_and_never_matches(self):
        nameless = CENTRAL.replace('href="/charter_boats/synthetic-star-sh.php"><b>Synthetic Star (SH)</b>',
                                   'href="/charter_boats/.php">', 1)
        result = counts.parse_scores(page(DAY, nameless), DAY)
        first = result.rows[0]
        self.assertEqual((result.status, first.boat, first.boat_name, first.boat_slug), ("ok", "", "", None))
        self.assertEqual((first.landing_slug, first.city, first.anglers), ("synthetic-landing", "Synthetic Harbor", 21))
        self.assertEqual(match.match(first, REGISTRY, 55.0).reason, "no-registry-name")
        self.assertEqual(match.reused_names(result.rows), frozenset())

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
    def test_name_home_and_length_agreement_is_likely_never_confirmed(self):
        found = match.match(row(), REGISTRY, 56.0)
        self.assertEqual((found.vessel_id, found.operator_id, found.basis, found.length_agrees,
                          found.confidence), ("v-star", "op-1", "landing", True, "likely"))
        self.assertIsNone(match.match(row(), REGISTRY).confidence)

    def test_name_alone_never_matches_without_both_lengths(self):
        self.assertEqual(match.match(row(), REGISTRY).reason, "no-boat-length")
        lengthless = [vessel("v-star", "SYNTHETICSTAR", "synthetic-harbor", "synthetic-landing", "op-1")]
        found = match.match(row(), lengthless, 55.0)
        self.assertEqual((found.vessel_id, found.reason), (None, "no-registry-length"))

    def test_disagreeing_length_refuses_even_with_landing(self):
        found = match.match(row(), REGISTRY, 30.0)
        self.assertEqual((found.vessel_id, found.reason, found.length_agrees), (None, "length-disagrees", False))

    def test_name_reused_in_another_port_matches_only_the_vessel_at_the_printed_place(self):
        far = vessel("v-b", "SYNTHETICSTAR", "far-harbor", "far-landing", "op-2", 55.0)
        registry = [REGISTRY[0], far]
        self.assertEqual(match.match(row(), registry, 55.0).vessel_id, "v-star")
        self.assertEqual(match.match(row(landing_slug="far-landing", city="Far Harbor"), registry, 55.0).vessel_id, "v-b")
        # The vessel at the printed place has another length: the far namesake never takes the boat-day instead.
        self.assertEqual(match.match(row(), [vessel("v-a", "SYNTHETICSTAR", "synthetic-harbor", "x", "op-1", 30.0),
                                             far], 55.0).reason, "length-disagrees")

    def test_two_possible_vessels_at_one_place_are_reused(self):
        same_port = vessel("v-b", "SYNTHETICSTAR", "synthetic-harbor", "other-landing", "op-2", 70.0)
        self.assertEqual(match.match(row(), [REGISTRY[0], same_port], 55.0).reason, "reused-name")
        homeless = vessel("v-c", "SYNTHETICSTAR", None, None, "op-3", 70.0)  # it could be based anywhere, so here too
        self.assertEqual(match.match(row(), [REGISTRY[0], homeless], 55.0).reason, "reused-name")

    def test_name_printed_by_two_boat_pages_at_one_place_is_reused(self):
        home, twin = row(slug="synthetic-star"), row("Synthetic Star (B)", slug="synthetic-star-b")
        reused = match.reused_names([home, twin, home])
        self.assertEqual(match.match(home, REGISTRY, 55.0, reused=reused).reason, "reused-name")
        no_city = counts.BoatDay(**{**twin.to_json(), "city": None, "catches": ()})  # the landing still tells
        self.assertEqual(match.match(home, REGISTRY, 55.0, reused=match.reused_names([home, no_city])).reason,
                         "reused-name")
        away = row("Synthetic Star (SD)", landing_slug="far-landing", city="Far Harbor", slug="synthetic-star-sd")
        for others in ([home], [away]):
            self.assertEqual(match.match(home, REGISTRY, 55.0, reused=match.reused_names([home, *others])).vessel_id,
                             "v-star")

    def test_boat_reported_away_from_its_registry_home_is_unmatched(self):
        visiting = row(landing_slug="elsewhere", city="Ventura")
        self.assertEqual(match.match(visiting, REGISTRY, 55.0).reason, "not-at-home-port")
        nowhere = counts.BoatDay(**{**row(landing_slug=None).to_json(), "city": None, "catches": ()})
        self.assertEqual(match.match(nowhere, REGISTRY, 55.0).reason, "not-at-home-port")

    def test_port_and_company_suffix_landing_bases(self):
        registry = [vessel("v-b", "SEAEXAMPLE", "port-san-luis", "landing-b", "op-1", 40.0)]
        found = match.match(row("Sea Example (Avila Beach)", landing_slug="unknown", city="Avila Beach"), registry, 40.0,
                            region_port={"Avila Beach": "port-san-luis"}.get)
        self.assertEqual((found.vessel_id, found.basis), ("v-b", "port"))
        self.assertEqual(match.port_id("Avila Beach"), "avila-beach")  # no region port: the city's slug
        suffixed = [vessel("v-a", "SYNTHETICSTAR", "x", "synthetic-sportfishing", "op-1", 55.0)]
        found = match.match(row(landing_slug="synthetic-sportfishing-llc", city="Elsewhere"), suffixed, 55.0)
        self.assertEqual((found.vessel_id, found.basis), ("v-a", "landing"))

    def test_unknown_name_is_listed_unmatched(self):
        self.assertEqual(match.match(row("Nobody Here"), REGISTRY).reason, "no-registry-name")

    def test_two_printed_boats_on_one_vessel_the_same_day_are_both_refused(self):
        registry = [vessel("v-a", "ISLANDA", "synthetic-harbor", "synthetic-landing", "op-1", 55.0,
                           aliases=("ISLANDB",))]
        a, b = row("Island A", slug="island-a"), row("Island B", slug="island-b")
        second_trip = row("Island A", slug="island-a")
        later = counts.BoatDay(**{**a.to_json(), "date": "2026-07-05", "catches": ()})
        pairs = match.refuse_shared([(r, match.match(r, registry, 55.0)) for r in (a, b, second_trip, later)])
        self.assertEqual([p[1].reason for p in pairs], ["shared-vessel", "shared-vessel", "shared-vessel", None])
        alone = match.refuse_shared([(r, match.match(r, registry, 55.0)) for r in (a, second_trip)])
        self.assertEqual([p[1].vessel_id for p in alone], ["v-a", "v-a"])

    def test_one_boat_page_on_two_vessels_is_refused_on_every_day(self):
        registry = [REGISTRY[0], vessel("v-b", "SYNTHETICSTAR", "far-harbor", "far-landing", "op-2", 55.0), REGISTRY[1]]
        home, away = row(), row(landing_slug="far-landing", city="Far Harbor")
        away = counts.BoatDay(**{**away.to_json(), "date": "2026-09-01", "catches": ()})
        other = row("Second Wind", landing_slug="other-landing", city="x", slug="second-wind")
        lengths = {"synthetic-star": 55.0, "second-wind": 40.0}
        pairs = match.refuse_shared([(r, match.match(r, registry, lengths[r.boat_slug])) for r in (home, other, away)])
        self.assertEqual([(p[1].reason, p[1].vessel_id) for p in pairs],
                         [("shared-page", None), (None, "v-wind"), ("shared-page", None)])

    def test_registry_loader_gives_one_owner_one_id(self):
        names = {"a": "Example Sportfishing", "b": "EXAMPLE Charters, L.L.C.", "c": "Example's Boats", "d": "Sport Fishing Inc",
                 "e": "Charter Boats", "f": ""}
        doc = {"operators": [{"id": k, "name": v} for k, v in names.items()],
               "vessels": [{"id": f"v-{k}", "name": k, "operator_id": k} for k in [*names, "unlisted", None]]}
        # Only generic words, or no name, say nothing about the owner: those keep their own ids.
        self.assertEqual([v.operator_id for v in match.load_registry(doc)],
                         ["a", "a", "c", "d", "e", "f", "unlisted", None])

    def test_registry_loader_skips_inactive_and_removal_requests(self):
        doc = {"snapshot": {"vessels": [
            {"id": "a", "name": "Synthetic Star", "status": "active", "length_ft": 55,
             "aliases": [{"alias": "Synthetic Star (SH)"}]},
            {"id": "b", "name": "Gone", "status": "inactive"},
            {"id": "c", "name": "Asked", "status": "active", "removal_requested": True}]}}
        (only,) = match.load_registry(doc)
        self.assertEqual((only.id, only.name_norm, only.aliases, only.length_ft),
                         ("a", "SYNTHETICSTAR", frozenset({"SYNTHETICSTARSH"}), 55.0))
        with self.assertRaises(ValueError):
            match.load_registry({"vessels": None})


BOAT_PAGE_56 = (b"<html><div><h3>Boat Information</h3><table><tr><td>Boat</td><td>Synthetic Star</td></tr>"
                b"<tr><td>Dimensions</td><td>56' x 18'</td></tr></table></div></html>")


class CountsCommandTest(unittest.TestCase):
    def run_command(self, routes, out, today=None, more_vessels=()):
        registry = out.parent / "registry.json"
        registry.write_text(json.dumps({"snapshot": {"vessels": [
            {"id": "v-star", "name": "Synthetic Star", "name_norm": "SYNTHETICSTAR", "status": "active",
             "port_id": "synthetic-harbor", "landing_id": "synthetic-landing", "operator_id": "op-1",
             "length_ft": 55}, *more_vessels]}}), encoding="utf-8")
        args = argparse.Namespace(start="2026-07-03", end="2026-07-05", registry=str(registry), region="CA",
                                  out=str(out))
        self.session = http.FakeSession(routes)
        return cli.run_counts(args, self.session.get, region_port=lambda city: None,
                              today=today or date(2026, 7, 6))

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
            stored = json.loads(lines[0])["match"]
            self.assertEqual((stored["vessel_id"], stored["confidence"], summary["match_confidence"]),
                             ("v-star", "likely", "likely"))
            printed = json.dumps(summary)
            for private in ("Synthetic Star", "Second Wind", "v-star", "op-1", "synthetic-landing"):
                self.assertNotIn(private, printed)

    def test_a_second_boat_page_at_the_same_port_in_another_window_leaves_the_name_unmatched(self):
        with tempfile.TemporaryDirectory() as tmp:
            out = Path(tmp) / "counts"
            out.mkdir()
            twin = {**row("Synthetic Star (B)", landing_slug="x", slug="synthetic-star-b").to_json(), "date": "2026-05-01"}
            older = out / "counts-2026-05-01_2026-05-02.jsonl"
            older.write_text(json.dumps({**twin, "city": "Elsewhere"}) + "\n", encoding="utf-8")
            self.assertEqual(self.run_command(self.routes(), out)["match"]["all"]["matched"], 1)
            older.write_text(json.dumps(twin) + "\n", encoding="utf-8")
            self.assertEqual(self.run_command(self.routes(), out)["match"]["all"]["unmatched"],
                             {"no-registry-name": 1, "reused-name": 1})

    def test_a_boat_page_on_another_vessel_in_another_window_is_unmatched(self):
        namesake = {"id": "v-b", "name": "Synthetic Star", "port_id": "far-harbor", "length_ft": 55, "operator_id": "op-2"}
        with tempfile.TemporaryDirectory() as tmp:
            out = Path(tmp) / "counts"
            out.mkdir()
            far = {**row("Synthetic Star (SH)", landing_slug="x", city="Far Harbor", slug="synthetic-star-sh").to_json(),
                   "date": "2026-05-01"}
            (out / "counts-2026-05-01_2026-05-02.jsonl").write_text(json.dumps(far) + "\n", encoding="utf-8")
            self.assertEqual(self.run_command(self.routes(), out)["match"]["all"]["matched"], 1)
            whole = self.run_command(self.routes(), out, more_vessels=[namesake])["match"]["all"]
            self.assertEqual((whole["boat_days"], whole["unmatched"]), (2, {"no-registry-name": 1, "shared-page": 1}))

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


if __name__ == "__main__":
    unittest.main()
