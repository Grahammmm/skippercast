"""Fish Brain catch truth: dated private outcome rows from the daily dock totals (AGE-2171).

Contracts protected: released fish are never counted as kept (an unmarked count is "kept or unspecified");
a blank or unreadable count is flagged, never a zero catch; a trip printed twice is one trip while two
different trips sharing boat and trip type both stay; re-running a window rewrites nothing and keeps the
first as-of; a failed or not-published read never replaces a stored ok day, and only ok days feed the
outcomes file; store files are 0600 in 0700 directories outside the checkout and standard output carries
no boat or landing names. Synthetic, offline.
"""
import argparse
import json
import stat
import tempfile
import unittest
from pathlib import Path

from skippercast import http
from skippercast.fleet import catch_truth as ct
from skippercast.fleet.grounds import counts
from skippercast.paths import repo_root
import tests.unit.test_fleet_grounds_counts as fx

DAY = fx.DAY
MORRO = fx.panel("Central Coast",
                 fx.trip("Synthetic Star", "synthetic-star", "Synthetic Landing", "synthetic-landing", "Morro Bay, CA",
                         21, "3/4 Day Trip",
                         "40 Rockfish, 3 Lingcod, 12 Lingcod <font color='red'>Released</font>, 2 Lingcod"),
                 fx.trip("Second Wind", "second-wind", "Other Landing", "other-landing", "Avila Beach, CA", 8,
                         "1/2 Day Trip", ""))
ROBOTS = b"User-agent: *\nDisallow:\n"


def PORTS(city):  # stands in for the region config's port resolver
    return {"Morro Bay": "morro-bay", "Avila Beach": "port-san-luis"}.get(city or "")


def routes(day_page=None, **extra):
    return {f"https://{counts.HOST}/robots.txt": ROBOTS,
            counts.day_url("2026-07-03"): fx.page("2026-07-05").encode(),  # shows another day: not published
            counts.day_url(DAY): (day_page or fx.page(DAY, MORRO, fx.NORTH)).encode(),
            counts.day_url("2026-07-05"): http.TransportError("down"), **extra}


def collect(root, route_map, start="2026-07-03", end="2026-07-05", stamp="2026-07-06T01:00:00Z"):
    args = argparse.Namespace(start=start, end=end, region="XX")
    return ct.run_collect(args, http.FakeSession(route_map).get, ct.check_root(root), region_port=PORTS,
                          now=lambda: stamp)


class OutcomeRowTest(unittest.TestCase):
    def setUp(self):
        self.rows = counts.parse_scores(fx.page(DAY, MORRO), DAY).rows

    def test_released_split_from_kept_or_unspecified_and_fields(self):
        rows, dropped = ct.outcomes(self.rows, "2026-07-04T23:00:00Z", "Sat, 04 Jul 2026 23:00:00 GMT", PORTS)
        first = rows[0]
        self.assertEqual(dropped, 0)
        self.assertEqual((first["date"], first["port"], first["landing_slug"], first["boat_slug"]),
                         (DAY, "morro-bay", "synthetic-landing", "synthetic-star"))
        self.assertEqual((first["trip_class"], first["boats"], first["anglers"]), ("three-quarter", 1, 21))
        self.assertEqual(first["kept_or_unspecified"], {"Lingcod": 5, "Rockfish": 40})
        self.assertEqual(first["released"], {"Lingcod": 12})
        self.assertEqual(first["flags"], ["generic-label"])
        self.assertEqual(first["key"], "sfr:2026-07-04:synthetic-landing:synthetic-star:3-4-day-trip")
        self.assertEqual((first["as_of"], first["source"], first["v"]), ("2026-07-04T23:00:00Z", "sfr", 1))

    def test_blank_count_is_flagged_never_zero_catch(self):
        second = ct.outcomes(self.rows, "t", None, PORTS)[0][1]
        self.assertEqual((second["port"], second["kept_or_unspecified"], second["released"]),
                         ("port-san-luis", {}, {}))
        self.assertEqual((second["catch_status"], second["flags"]), ("empty", ["catch-empty"]))

    def test_repeat_is_one_trip_but_two_trips_on_one_key_both_stay(self):
        first = self.rows[0]
        other = counts.BoatDay(**{**first.to_json(), "catches": (counts.Catch("Lingcod", 1, False),)})
        rows, dropped = ct.outcomes([first, first, other], "t", None, PORTS)
        self.assertEqual((len(rows), dropped), (2, 1))
        self.assertEqual(rows[1]["key"], rows[0]["key"] + "#2")
        self.assertIn("repeat-key", rows[1]["flags"])

    def test_trip_classes(self):
        cases = {"1/2 Day Trip": "half", "6 Hour": "half", "1/4 Day Trip": "half", "3/4 Day Local": "three-quarter",
                 "8 Hour": "three-quarter", "Full Day Offshore": "full", "12 Hour": "full",
                 "Overnight Trip": "multi", "1.5 Day Trip": "multi", "Extended 1.5 Day": "multi",
                 "Lobster": "other", None: "other"}
        self.assertEqual({k: ct.trip_class(k) for k in cases}, cases)


class StoreTest(unittest.TestCase):
    def test_private_store_outcomes_and_counts_only_summary(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp) / "catch"
            summary = collect(root, routes())
            self.assertEqual(summary["window"]["ok"], 1)
            self.assertEqual((summary["window"]["not-published"], summary["window"]["failed"]), (1, 1))
            self.assertEqual(summary["window"]["trips"], 3)
            self.assertEqual(summary["store"]["days"], {"failed": 1, "not-published": 1, "ok": 1})
            one_day = {"days": 1, "first": DAY, "last": DAY}  # the Avila trip's blank count is not eligible
            self.assertEqual(summary["store"]["eligible_days"], {"morro-bay": one_day, "westport": one_day})
            lines = (root / ct.OUTCOMES).read_text(encoding="utf-8").splitlines()
            self.assertEqual(len(lines), 3)
            for path in [root, *root.rglob("*")]:
                if "http-cache" not in path.parts:
                    self.assertEqual(stat.S_IMODE(path.stat().st_mode), 0o700 if path.is_dir() else 0o600, path)
            printed = json.dumps(summary)
            for private in ("Synthetic", "Second Wind", "synthetic-star", "synthetic-landing", "other-landing"):
                self.assertNotIn(private, printed)

    def test_rerun_is_idempotent_and_keeps_first_as_of(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp) / "catch"
            collect(root, routes())
            day = ct.day_path(root, DAY)
            before = day.read_text(encoding="utf-8")
            summary = collect(root, routes(), stamp="2026-07-07T01:00:00Z")
            self.assertEqual(summary["store_writes"], {"unchanged": 3})  # ok, not-published and failed alike
            self.assertEqual(day.read_text(encoding="utf-8"), before)
            edited = fx.page(DAY, MORRO.replace("40 Rockfish", "41 Rockfish"), fx.NORTH)
            collect(root, routes(edited), stamp="2026-07-08T01:00:00Z")
            doc = json.loads(day.read_text(encoding="utf-8"))
            self.assertEqual((doc["fetched_at"], doc["rows"][0]["kept_or_unspecified"]["Rockfish"]),
                             ("2026-07-08T01:00:00Z", 41))

    def test_failed_or_unpublished_read_never_replaces_an_ok_day(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp) / "catch"
            collect(root, routes(), start=DAY, end=DAY)
            before = ct.day_path(root, DAY).read_text(encoding="utf-8")
            for broken in (http.TransportError("down"), fx.page("2026-07-03").encode()):
                summary = collect(root, {**routes(), counts.day_url(DAY): broken}, start=DAY, end=DAY)
                self.assertEqual(summary["store_writes"], {"kept-ok": 1})
                self.assertEqual(ct.day_path(root, DAY).read_text(encoding="utf-8"), before)
            self.assertEqual(summary["store"]["rows"], 3)

    def test_robots_refusal_fetches_no_count_page(self):
        with tempfile.TemporaryDirectory() as tmp:
            session = http.FakeSession({f"https://{counts.HOST}/robots.txt": b"User-agent: *\nDisallow: /dock_totals/\n"})
            args = argparse.Namespace(start=DAY, end=DAY)
            summary = ct.run_collect(args, session.get, ct.check_root(Path(tmp) / "catch"))
            self.assertEqual(summary["status"], "refused")
            self.assertEqual([c[1] for c in session.calls], [f"https://{counts.HOST}/robots.txt"])

    def test_store_inside_the_checkout_is_refused(self):
        with self.assertRaises(SystemExit):
            ct.check_root(repo_root() / "var" / "catch")


if __name__ == "__main__":
    unittest.main()
