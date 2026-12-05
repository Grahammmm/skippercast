"""Pro Grounds daily counts: page parser, polite collection and registry matching (spec 007, check 1).

Contracts protected: a day the publisher has no counts for is never read as zero trips; a changed page
raises instead of returning nothing; a failed day does not stop the others; a boat name only matches
a registry vessel with landing, port or length agreement (never a guess between two boats, never with
a disagreeing length); private outputs are 0600 and standard output carries no boat names or ids.
Synthetic, in memory, offline.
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


def vessel(vid, name_norm, port, landing, owner, length=None, aliases=(), call_sign=False):
    return match.Vessel(vid, name_norm, frozenset(aliases), port, landing, owner, length, call_sign, False)


REGISTRY = [vessel("v-star", "SYNTHETICSTAR", "synthetic-harbor", "synthetic-landing", "op-1", 55.0, call_sign=True),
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


class MatchTest(unittest.TestCase):
    def test_name_with_landing_agreement_matches(self):
        found = match.match(row(), REGISTRY)
        self.assertEqual((found.vessel_id, found.operator_id, found.basis, found.call_sign),
                         ("v-star", "op-1", "landing", True))

    def test_disambiguated_alias_and_port_agreement(self):
        registry = [vessel("v-a", "PATRIOT", "morro-bay", "landing-a", "op-1", aliases=("PATRIOTAVILABEACH",)),
                    vessel("v-b", "PATRIOT", "port-san-luis", "landing-b", "op-1")]
        found = match.match(row("Patriot (Avila Beach)", landing_slug="unknown", city="Avila Beach"), registry,
                            region_port={"Avila Beach": "port-san-luis"}.get)
        self.assertEqual((found.vessel_id, found.basis), ("v-b", "port"))
        self.assertEqual(match.port_id("Avila Beach"), "avila-beach")  # no region port: the city's slug

    def test_two_boats_agreeing_equally_are_ambiguous_not_guessed(self):
        registry = [vessel("v-a", "SYNTHETICSTAR", "synthetic-harbor", "synthetic-landing", "op-1"),
                    vessel("v-b", "SYNTHETICSTAR", "synthetic-harbor", "synthetic-landing", "op-2")]
        self.assertEqual(match.match(row(), registry).reason, "ambiguous")
        far = [vessel("v-a", "SYNTHETICSTAR", "a", "x", "op-1"), vessel("v-b", "SYNTHETICSTAR", "b", "y", "op-2")]
        self.assertEqual(match.match(row(), far).reason, "ambiguous")

    def test_name_in_another_harbour_needs_length_agreement(self):
        visiting = row(landing_slug="elsewhere", city="Ventura")
        self.assertEqual(match.match(visiting, REGISTRY).reason, "port-and-landing-disagree")
        self.assertEqual(match.match(visiting, REGISTRY, 56.0).basis, "length")
        self.assertEqual(match.match(visiting, REGISTRY, 70.0).reason, "port-and-landing-disagree")

    def test_disagreeing_length_refuses_even_with_landing(self):
        found = match.match(row(), REGISTRY, 30.0)
        self.assertEqual((found.vessel_id, found.reason, found.length_agrees), (None, "length-disagrees", False))

    def test_unknown_name_is_listed_unmatched(self):
        self.assertEqual(match.match(row("Nobody Here"), REGISTRY).reason, "no-registry-name")

    def test_company_suffix_on_the_landing_slug_still_agrees(self):
        registry = [vessel("v-a", "SYNTHETICSTAR", "x", "synthetic-sportfishing", "op-1"),
                    vessel("v-b", "SYNTHETICSTAR", "y", "other-landing", "op-2")]
        found = match.match(row(landing_slug="synthetic-sportfishing-llc", city="Elsewhere"), registry)
        self.assertEqual((found.vessel_id, found.basis), ("v-a", "landing"))

    def test_two_printed_boats_on_one_vessel_the_same_day_are_both_refused(self):
        registry = [vessel("v-a", "ISLANDA", "synthetic-harbor", "synthetic-landing", "op-1", aliases=("ISLANDB",))]
        a, b = row("Island A", slug="island-a"), row("Island B", slug="island-b")
        second_trip = row("Island A", slug="island-a")
        later = counts.BoatDay(**{**a.to_json(), "date": "2026-07-05", "catches": ()})
        pairs = match.refuse_shared([(r, match.match(r, registry)) for r in (a, b, second_trip, later)])
        self.assertEqual([p[1].reason for p in pairs], ["shared-vessel", "shared-vessel", "shared-vessel", None])
        alone = match.refuse_shared([(r, match.match(r, registry)) for r in (a, second_trip)])
        self.assertEqual([p[1].vessel_id for p in alone], ["v-a", "v-a"])

    def test_registry_loader_skips_inactive_and_removal_requests(self):
        doc = {"snapshot": {"vessels": [
            {"id": "a", "name": "Synthetic Star", "status": "active", "length_ft": 55,
             "aliases": [{"alias": "Synthetic Star (SH)"}], "call_sign": "WXY0000"},
            {"id": "b", "name": "Gone", "status": "inactive"},
            {"id": "c", "name": "Asked", "status": "active", "removal_requested": True}]}}
        (only,) = match.load_registry(doc)
        self.assertEqual((only.id, only.name_norm, only.aliases, only.length_ft, only.call_sign),
                         ("a", "SYNTHETICSTAR", frozenset({"SYNTHETICSTARSH"}), 55.0, True))
        with self.assertRaises(ValueError):
            match.load_registry({"vessels": None})


class CountsCommandTest(unittest.TestCase):
    def run_command(self, routes, out, boat_pages=False):
        registry = out.parent / "registry.json"
        registry.write_text(json.dumps({"snapshot": {"vessels": [
            {"id": "v-star", "name": "Synthetic Star", "name_norm": "SYNTHETICSTAR", "status": "active",
             "port_id": "synthetic-harbor", "landing_id": "synthetic-landing", "operator_id": "op-1",
             "length_ft": 55}]}}), encoding="utf-8")
        args = argparse.Namespace(start="2026-07-03", end="2026-07-05", registry=str(registry), region="CA",
                                  out=str(out), boat_pages=boat_pages)
        return cli.run_counts(args, http.FakeSession(routes).get, region_port=lambda city: None)

    def routes(self):
        return {f"https://{counts.HOST}/robots.txt": b"User-agent: *\nDisallow:\n",
                counts.day_url("2026-07-03"): page("2026-07-05").encode(),  # shows another day: not published
                counts.day_url(DAY): page(DAY, CENTRAL, NORTH).encode(),
                counts.day_url("2026-07-05"): http.TransportError("down")}

    def test_private_outputs_and_counts_only_summary(self):
        with tempfile.TemporaryDirectory() as tmp:
            out = Path(tmp) / "counts"
            summary = self.run_command(self.routes(), out)
            self.assertEqual(summary["days"], {"ok": 1, "not-published": 1, "failed": 1})
            self.assertEqual(summary["out_of_region_boat_days"], 1)
            whole = summary["match"]["all"]
            self.assertEqual((whole["boat_days"], whole["matched"], whole["unmatched"]),
                             (2, 1, {"no-registry-name": 1}))
            self.assertEqual(stat.S_IMODE(out.stat().st_mode), 0o700)
            files = sorted(p.name for p in out.iterdir())
            self.assertEqual(files, ["counts-2026-07-03_2026-07-05.jsonl", "summary-2026-07-03_2026-07-05.json"])
            for name in files:
                self.assertEqual(stat.S_IMODE((out / name).stat().st_mode), 0o600)
            lines = (out / files[0]).read_text(encoding="utf-8").splitlines()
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

    def test_boat_page_length_rescues_a_visiting_boat(self):
        visiting = panel("Ventura Coast", trip("Synthetic Star", "synthetic-star", "Far Landing", "far-landing",
                                               "Ventura, CA", 12, "Full Day Trip", "5 Rockfish"))
        boat_page = (b"<html><div><h3>Boat Information</h3><table><tr><td>Boat</td><td>Synthetic Star</td></tr>"
                     b"<tr><td>Dimensions</td><td>56' x 18'</td></tr></table></div></html>")
        with tempfile.TemporaryDirectory() as tmp:
            routes = {**self.routes(), counts.day_url(DAY): page(DAY, visiting).encode(),
                      cli.BOAT_PAGE.format("synthetic-star"): boat_page}
            summary = self.run_command(routes, Path(tmp) / "counts", boat_pages=True)
            self.assertEqual(summary["boat_pages_used"], 1)
            self.assertEqual(summary["match"]["all"]["basis"], {"length": 1})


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
