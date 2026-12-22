"""Fish Brain catch truth: dated private outcome rows from the daily dock totals (AGE-2171).

Contracts protected: released fish are never counted as kept (an unmarked count is "kept or unspecified");
a blank or unreadable count is flagged, never a zero catch; a trip printed twice is one trip while two
different trips sharing boat and trip type both stay; a city that is no region port keeps its slug, flagged;
re-running a window rewrites nothing and keeps the
first as-of; a failed or not-published read never replaces a stored ok day, and only ok days feed the
outcomes file; store files (the HTTP cache too) are 0600 in 0700 directories and the store is refused, before
anything is written, outside ~/.local/share (a configured XDG data home is never followed), inside any
checkout or synced folder, on another filesystem or on one that drops 0700; an older 0644 cache entry is made
0600 before use or not used;
requests to the publisher are at least 10 seconds apart; standard output carries
no boat or landing names. Synthetic, offline.
"""
import argparse
import json
import os
import stat
import tempfile
import types
import unittest
from pathlib import Path
from unittest import mock

from skippercast import http
from skippercast.fleet import catch_truth as ct
from skippercast.fleet.grounds import counts
from skippercast.paths import repo_root
from tests import http_fixture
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


def store(root):  # the temporary directory stands in for the private data home
    return ct.check_root(root, home=root.parent)


def collect(root, route_map, start="2026-07-03", end="2026-07-05", stamp="2026-07-06T01:00:00Z"):
    args = argparse.Namespace(start=start, end=end, region="XX")
    return ct.run_collect(args, http.FakeSession(route_map).get, store(root), region_port=PORTS,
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

    def test_negative_anglers_typo_keeps_the_trip_flagged_no_anglers(self):
        row = counts.parse_scores(fx.page(DAY, MORRO.replace("21 Anglers", "-8 Anglers", 1)), DAY).rows[0]
        first = ct.outcomes([row], "t", None, PORTS)[0][0]
        self.assertEqual((first["anglers"], first["kept_or_unspecified"]), (None, {"Lingcod": 5, "Rockfish": 40}))
        self.assertIn("no-anglers", first["flags"])

    def test_boat_link_without_a_name_keeps_the_trip_flagged_no_boat(self):
        nameless = MORRO.replace('href="/charter_boats/synthetic-star.php"><b>Synthetic Star</b>',
                                 'href="/charter_boats/.php">', 1)
        row = counts.parse_scores(fx.page(DAY, nameless), DAY).rows[0]
        first = ct.outcomes([row], "t", None, PORTS)[0][0]
        self.assertEqual((first["port"], first["anglers"], first["boat_slug"]), ("morro-bay", 21, None))
        self.assertEqual(first["flags"], ["no-boat", "generic-label"])
        self.assertEqual(first["key"], "sfr:2026-07-04:synthetic-landing:-:3-4-day-trip")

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

    def test_city_that_is_not_a_region_port_keeps_its_slug_flagged(self):
        far = counts.parse_scores(fx.page(DAY, fx.NORTH), DAY).rows
        rows, _ = ct.outcomes([*self.rows, *far], "t", None, PORTS)
        self.assertEqual([(r["port"], "not-region-port" in r["flags"]) for r in rows],
                         [("morro-bay", False), ("port-san-luis", False), ("westport", True)])

    def test_region_port_of_a_city_in_two_port_names_or_a_harbor_named_port(self):
        port = lambda pid, name: types.SimpleNamespace(id=pid, name=name)  # noqa: E731
        region = types.SimpleNamespace(ports=[port("town-a", "Town A · North Pier"),
                                              port("east-cove", "Town A · East Cove"),
                                              port("town-b", "Town B Harbor"), port("cove-c", "Cove C · Town C")])
        port_of = ct.region_port_of(region)
        self.assertEqual([port_of(c) for c in ("Town C", "Town A", "Town B", "Town D", None)],
                         ["cove-c", "town-a", "town-b", None, None])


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
            summary = ct.run_collect(args, session.get, store(Path(tmp) / "catch"))
            self.assertEqual(summary["status"], "refused")
            self.assertEqual([c[1] for c in session.calls], [f"https://{counts.HOST}/robots.txt"])


class BoundaryTest(unittest.TestCase):
    """The store may only live in the private data home, outside every checkout; refusals create nothing."""

    def assert_refused(self, root, home):
        with self.assertRaises(SystemExit):
            ct.check_root(root, home=home)
        self.assertFalse(root.exists(), root)

    def test_store_inside_this_checkout_is_refused_even_as_the_data_home(self):
        self.assert_refused(repo_root() / "var" / "catch-boundary-test", repo_root())

    def test_store_in_a_sibling_repository_or_worktree_is_refused(self):
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp)
            (home / "repo" / ".git").mkdir(parents=True)  # a clone
            (home / "worktree").mkdir()
            (home / "worktree" / ".git").write_text("gitdir: elsewhere\n", encoding="utf-8")  # a linked worktree
            self.assert_refused(home / "repo" / "catch", home)
            self.assert_refused(home / "worktree" / "deep" / "catch", home)

    def test_store_outside_the_data_home_is_refused(self):  # a mirrored workspace or a backup mount
        with tempfile.TemporaryDirectory() as tmp:
            self.assert_refused(Path(tmp) / "mirror" / "catch", Path(tmp) / "data-home")

    def test_store_in_a_synced_or_mirrored_folder_inside_the_data_home_is_refused(self):
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp)
            for marker in (".stfolder", ".dropbox", ".rclone-mirror"):
                (home / marker[1:] / marker).mkdir(parents=True)  # a synthetic synced folder
                self.assert_refused(home / marker[1:] / "skippercast" / "catch", home)

    def test_store_on_another_filesystem_than_the_data_home_is_refused(self):  # a backup drive mounted inside
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp).resolve()
            with mock.patch.object(ct, "_device", lambda path: 1 if path == home else 2):
                self.assert_refused(home / "mnt" / "catch", home)

    def test_a_configured_xdg_data_home_is_never_followed(self):
        with tempfile.TemporaryDirectory() as tmp:
            mirrored = Path(tmp) / "mirrored-data-home"
            target = mirrored / "skippercast" / "catch"
            env = {"XDG_DATA_HOME": str(mirrored), "SKIPPERCAST_CATCH_DIR": str(target)}
            with mock.patch.dict(os.environ, env), mock.patch.object(ct, "run_collect") as run:
                self.assertEqual(ct.data_home(), Path.home() / ".local" / "share")
                with self.assertRaises(SystemExit):
                    ct.main(["collect", "--start", DAY, "--end", DAY, "--region", "XX"])
            run.assert_not_called()
            self.assertFalse(mirrored.exists())

    def test_filesystem_that_drops_0700_is_refused(self):
        with tempfile.TemporaryDirectory() as tmp:
            def loose(path):  # what an exFAT/FAT mount does with chmod
                path.mkdir(parents=True, exist_ok=True)
                path.chmod(0o755)
                return path
            with mock.patch.object(ct, "_private_dir", loose), self.assertRaises(SystemExit):
                ct.check_root(Path(tmp) / "catch", home=Path(tmp))

    def test_configured_and_flag_roots_in_a_checkout_are_refused_before_any_write(self):
        target = repo_root() / "var" / "catch-boundary-test"
        argv = ["collect", "--start", DAY, "--end", DAY, "--region", "XX"]
        with mock.patch.dict(os.environ, {"SKIPPERCAST_CATCH_DIR": str(target)}), \
                mock.patch.object(ct, "run_collect") as run, self.assertRaises(SystemExit):
            ct.main(argv)
        with mock.patch.object(ct, "run_collect") as run, self.assertRaises(SystemExit):
            ct.main([*argv, "--root", str(target)])
        run.assert_not_called()
        self.assertFalse(target.exists())


class RateAndCacheTest(unittest.TestCase):
    def test_interval_below_ten_seconds_or_not_finite_is_refused(self):
        for bad in ("2", "9.99", "-1", "nan", "inf", "soon"):
            with self.assertRaises(argparse.ArgumentTypeError, msg=bad):
                ct.interval_seconds(bad)
            with mock.patch("sys.stderr"), self.assertRaises(SystemExit):  # argparse exits before any write
                ct.main(["collect", "--start", DAY, "--end", DAY, "--region", "XX", "--interval", bad])
        self.assertEqual(ct.interval_seconds("12.5"), 12.5)

    def test_session_waits_at_least_ten_seconds_and_caches_inside_the_store(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = store(Path(tmp) / "catch")
            session = ct.session_for(root)
            self.assertEqual(session.min_interval, {counts.HOST: 10.0})
            self.assertEqual(getattr(session.cache, "directory", None), root / "http-cache")
            self.assertEqual(ct.session_for(root, 30).min_interval, {counts.HOST: 30.0})
            with self.assertRaises(argparse.ArgumentTypeError):
                ct.session_for(root, 2.0)

    def test_cached_pages_are_0600_under_a_permissive_umask(self):
        with tempfile.TemporaryDirectory() as tmp:
            cache = http.HTTPCache(Path(tmp) / "http-cache")
            old = os.umask(0)
            try:
                cache.store(counts.day_url(DAY), b"<html>page</html>", http.Headers([("ETag", '"v1"')]))
            finally:
                os.umask(old)
            files = list(cache.directory.rglob("*"))
            self.assertEqual(len([p for p in files if p.is_file()]), 2)  # body and metadata
            for path in files:
                if path.is_file():
                    self.assertEqual(stat.S_IMODE(path.stat().st_mode), 0o600, path)

    def test_existing_0644_cache_entry_is_made_0600_before_a_cache_hit(self):
        url = "https://reports.example.org/day"  # not the publisher: the client refuses it (http.REPORT_SITES)
        with tempfile.TemporaryDirectory() as tmp:
            cache = http.HTTPCache(Path(tmp) / "http-cache")
            cache.store(url, b"<html>page</html>", http.Headers([("ETag", '"v1"')]))
            entry = [p for p in cache.directory.iterdir() if p.is_file()]
            for path in entry:  # what an older head left behind
                path.chmod(0o644)
            old = os.umask(0)
            try:
                session, script, _ = http_fixture.session((304, b"", {"ETag": '"v1"'}), cache=cache,
                                                          allowed_hosts=["reports.example.org"])
                hit = session.get(url)  # the rerun: conditional GET answered 304, body served from the cache
            finally:
                os.umask(old)
            self.assertEqual((hit.status, hit.body, hit.receipt.from_cache), (304, b"<html>page</html>", True))
            self.assertEqual(script.requests[0]["headers"]["If-None-Match"], '"v1"')
            self.assertEqual(len(entry), 2)
            for path in entry:
                self.assertEqual(stat.S_IMODE(path.stat().st_mode), 0o600, path)

    def test_cache_entry_that_cannot_be_made_private_is_not_used(self):
        with tempfile.TemporaryDirectory() as tmp:
            cache = http.HTTPCache(Path(tmp) / "http-cache")
            url = counts.day_url(DAY)
            cache.store(url, b"<html>page</html>", http.Headers([("ETag", '"v1"')]))
            for path in cache.directory.iterdir():
                path.chmod(0o644)
            with mock.patch("os.chmod", side_effect=PermissionError("read-only")):
                self.assertIsNone(cache.lookup(url))  # no validators sent: a full refetch rewrites it 0600
                self.assertIsNone(cache.body(url, {"sha256": "x"}))


if __name__ == "__main__":
    unittest.main()
