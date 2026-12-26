from __future__ import annotations

from datetime import datetime, timedelta, timezone
from contextlib import closing
import fcntl
import importlib.util
import sqlite3
import tempfile
import unittest
from unittest.mock import MagicMock, patch
from pathlib import Path
from types import SimpleNamespace
from zoneinfo import ZoneInfo

from tests._support import FIXTURES, ROOT

SCRIPT = ROOT / "scripts" / "fleet" / "schedule_evidence.py"
spec = importlib.util.spec_from_file_location("schedule_evidence", SCRIPT)
se = importlib.util.module_from_spec(spec)
spec.loader.exec_module(se)


class ScheduleEvidenceTests(unittest.TestCase):
    def test_dst_gap_is_unresolved_and_fold_preserves_both_utc_choices(self):
        zone = ZoneInfo("America/Los_Angeles")
        gap = datetime(2026, 3, 8, 2, 30)
        self.assertEqual(se.resolve_local(gap, zone), (None, None, "nonexistent-local-time"))
        fold = datetime(2026, 11, 1, 1, 30)
        utc, choices, uncertainty = se.resolve_local(fold, zone)
        self.assertIsNone(utc)
        self.assertEqual(uncertainty, "ambiguous-local-time")
        self.assertEqual(len(__import__("json").loads(choices)), 2)

    def test_local_day_window_respects_dst_day_length(self):
        start, end = se.local_midnight_window("2026-03-08", ZoneInfo("America/Los_Angeles"))
        self.assertEqual((end - start).total_seconds(), 23 * 3600)

    def test_schedule_revisions_are_append_only_and_idempotent(self):
        with tempfile.TemporaryDirectory() as tmp:
            conn = se.open_database(Path(tmp) / "db.sqlite3")
            row = observation()
            self.assertEqual(se.record_observation(conn, row), (True, 1))
            self.assertEqual(se.record_observation(conn, row), (False, 1))
            changed = dict(row, duration_hours=12.5)
            changed["content_sha256"] = se.digest(se.canonical({k: v for k, v in changed.items() if k != "content_sha256"}))
            self.assertEqual(se.record_observation(conn, changed), (True, 2))
            self.assertEqual(conn.execute("select count(*) from schedule_observations").fetchone()[0], 2)
            conn.close()

    def test_missing_listing_does_not_create_cancellation(self):
        with tempfile.TemporaryDirectory() as tmp:
            conn = se.open_database(Path(tmp) / "db.sqlite3")
            row = observation()
            se.record_observation(conn, row)
            conn.execute("update source_pages set listed_currently=0")
            # Listing disappearance is inventory metadata only; prior schedule claims remain untouched.
            stored = conn.execute("select schedule_status,cancellation_evidence from schedule_observations").fetchone()
            self.assertEqual(tuple(stored), ("listed", None))
            conn.close()

    def test_only_machine_readable_status_marker_is_explicit(self):
        def row(marker='', comment=''):
            return (f'<div data-trip-id="1" {marker}><div class="trip-info"><strong>Fixture Boat</strong>'
                    f'<br>1/2 Day</div><div class="trip-depart">10-1-26<br>6:00 AM</div>'
                    f'<div class="trip-comments">{comment}</div></div>').encode()
        args = ('1/2 Day', '2026-10-01', '06:00', 'Fixture Boat')
        self.assertEqual(se.explicit_annotations(row('data-status="cancelled"'), *args), ('explicitly-cancelled', None))
        self.assertEqual(se.explicit_annotations(row('class="trip-substituted" data-substitute-vessel="Replacement"'), *args),
                         ('explicitly-substituted', 'Replacement'))
        self.assertEqual(se.explicit_annotations(row(comment='Cancelled due to weather'), *args), (None, None))

    def test_status_marker_binds_exact_departure_and_abstains_on_ambiguity(self):
        def row(ident, boat='Fixture Boat', trip='Full Day', day='10-1-26', clock='6:00 AM', marker=''):
            return (f'<div data-trip-id="{ident}" {marker}><div class="trip-info"><strong>{boat}</strong>'
                    f'<br>{trip}</div><div class="trip-depart">{day}<br>{clock}</div></div>').encode()
        cancelled = row('one', marker='data-status="cancelled"')
        other = row('two', day='10-2-26')
        args = ('Full Day', '2026-10-02', '06:00', 'Fixture Boat')
        self.assertEqual(se.explicit_annotations(cancelled + other, *args), (None, None))
        for unrelated in (row('one', clock='7:00 AM', day='10-2-26', marker='data-status="cancelled"'),
                          row('one', boat='Another Boat', day='10-2-26', marker='data-status="cancelled"'),
                          row('one', trip='Extended Full Day', day='10-2-26', marker='data-status="cancelled"')):
            self.assertEqual(se.explicit_annotations(unrelated + other, *args), (None, None))
        exact = row('two', day='10-2-26', marker='data-status="cancelled"')
        self.assertEqual(se.explicit_annotations(exact, *args), ('explicitly-cancelled', None))
        self.assertEqual(se.explicit_annotations(exact + row('duplicate', day='10-2-26'), *args), (None, None))
        self.assertEqual(se.explicit_annotations(exact, 'Full Day', '2026-10-02', None, 'Fixture Boat'), (None, None))

    def test_discovered_boat_parses_with_prior_index_provenance_and_counts_assessments(self):
        # Reproduces the live failure: source_pages already contains discovered
        # links, but each run creates a fresh _Page with an empty times map.
        index_url = "https://schedule.example.test/fleet.php"
        boat_url = "https://schedule.example.test/boats/blueplaceholder.php"
        listed_at = "2026-10-12T02:26:01Z"
        binding = SimpleNamespace(id="synthetic", adapter="landing-pages", rights="facts-only",
                                  params={"url": index_url, "template": "fr-fleet-php",
                                          "landing": "test-landing"})
        region = SimpleNamespace(id="CA", timezone="America/Los_Angeles",
            landings=[SimpleNamespace(id="test-landing", name="Test Landing", port="test-port")],
            ports=[SimpleNamespace(id="test-port", name="Test Port")],
            enabled_sources=lambda: [binding])
        body = (FIXTURES / "fleet/landings/fr-boat-blue.html").read_bytes()

        class OfflineClient:
            def __init__(self):
                self.requests = []
                self.skips = []
                self.block_boat = False
            def get(self, url, as_binary=False):
                if url not in {boat_url, se.FISHCOUNTS_URL}:
                    raise AssertionError("unexpected fetch: " + url)
                if url == boat_url and self.block_boat:
                    self.skips.append({"url": url, "reason": "robots", "detail": "blocked"})
                    raise se.Skipped(url, "robots", "blocked")
                self.requests.append({"final_url": url, "http_status": 200})
                return body if url == boat_url else b"<html>synthetic fishcounts</html>"

        with tempfile.TemporaryDirectory() as tmp:
            fleet = Path(tmp)
            db_path = fleet / "CA/schedule-evidence/evidence.sqlite3"
            conn = se.open_database(db_path)
            se.init_sources(conn, region)
            conn.execute("update sources set last_index_ok_at=?,last_index_attempt_at=?",
                         (listed_at, listed_at))
            conn.execute("""insert into source_pages(source_id,page_url,boat_name,landing_id,port_id,
                         listing_order,last_listed_at) values(?,?,?,?,?,?,?)""",
                         ("synthetic", boat_url, "Blue Placeholder II", "test-landing",
                          "test-port", 0, listed_at))
            conn.commit()
            conn.close()
            client = OfflineClient()
            net = SimpleNamespace(skips=client.skips)
            now = datetime(2026, 10, 12, 3, tzinfo=timezone.utc)
            with patch.object(se.FleetSession, "for_region", return_value=net), \
                 patch.object(se, "teck_client", return_value=client):
                first = se.collect_run(region, db_path, fleet, now=now)
                second = se.collect_run(region, db_path, fleet, now=now+timedelta(hours=13))
                client.block_boat = True
                third = se.collect_run(region, db_path, fleet, now=now+timedelta(hours=26))
            self.assertEqual(first["status"], "ok")
            self.assertEqual(first["pages_reviewed"], 2)
            self.assertEqual(first["indexes_reviewed"], 0)
            self.assertEqual(first["schedule_rows_seen"], 1)
            self.assertEqual(first["new_ais_assessments"], 1)
            self.assertEqual(first["ais_trips_checked"], 1)
            self.assertEqual(second["status"], "ok")
            self.assertEqual(second["new_or_changed_schedule_revisions"], 0)
            self.assertEqual(second["new_ais_assessments"], 0)
            self.assertEqual(second["ais_trips_checked"], 1)
            self.assertEqual(third["status"], "ok")
            self.assertEqual([r["final_url"] for r in client.requests],
                             [se.FISHCOUNTS_URL, boat_url]*2 + [se.FISHCOUNTS_URL])
            conn = se.open_database(db_path)
            trip = conn.execute("select source_url,scheduled_date_local from schedule_observations").fetchone()
            self.assertEqual(tuple(trip), (boat_url, "2026-11-02"))
            self.assertEqual(conn.execute("select count(*) from ais_assessments").fetchone()[0], 1)
            self.assertEqual(conn.execute("select last_parse_status from source_pages where page_url=?",
                                          (boat_url,)).fetchone()[0], "fetch-failed")
            conn.close()

    def test_due_boat_pages_fairness_precedes_limit(self):
        with tempfile.TemporaryDirectory() as tmp:
            conn = se.open_database(Path(tmp) / "db.sqlite3")
            bindings = [
                SimpleNamespace(id="large", adapter="landing-pages", rights="facts-only",
                                params={"url": "https://large.example.test/fleet", "template": "fr-fleet-php"}),
                SimpleNamespace(id="small", adapter="landing-pages", rights="facts-only",
                                params={"url": "https://small.example.test/fleet", "template": "fr-fleet-php"}),
            ]
            region = SimpleNamespace(enabled_sources=lambda: bindings)
            se.init_sources(conn, region)
            for index in range(10):
                conn.execute("insert into source_pages(source_id,page_url,boat_name,listing_order,last_listed_at) values(?,?,?,?,?)",
                             ("large", f"https://large.example.test/boat/{index}", f"Boat {index}", index, "2026-10-01T00:00:00Z"))
            conn.execute("insert into source_pages(source_id,page_url,boat_name,listing_order,last_listed_at) values(?,?,?,?,?)",
                         ("small", "https://small.example.test/boat/0", "Small Boat", 0, "2026-10-01T00:00:00Z"))
            rows = se.due_boat_pages(conn, 2)
            self.assertEqual({row["source_id"] for row in rows}, {"large", "small"})
            conn.close()

    def test_identity_evidence_schema_is_field_allowlisted_and_source_separated(self):
        with tempfile.TemporaryDirectory() as tmp:
            conn = se.open_database(Path(tmp) / "db.sqlite3")
            row = observation()
            se.record_observation(conn, row)
            candidate = {"mmsi": 999000001, "identity_observations": [
                ("aisstream", field, value, "2026-10-01T00:00:00Z")
                for field, value in (("mmsi", "999000001"), ("vessel_name", "Test Boat"),
                                     ("call_sign", "TEST"), ("ship_type", "60"))
            ]}
            self.assertEqual(se.store_ais_identity_evidence(conn, "trip-a", 1, candidate,
                                                            "2026-10-01T01:00:00Z"), 4)
            columns = {row[1] for row in conn.execute("pragma table_info(identity_evidence)")}
            self.assertTrue({"source_class", "source_id", "source_record_id", "field_name", "rights_basis"} <= columns)
            self.assertFalse({"owner_name", "address", "phone", "email", "contact_name"} & columns)
            classes = {row[0] for row in conn.execute("select distinct source_class from identity_evidence")}
            self.assertEqual(classes, {"ais-self-reported"})
            fields = {row[0] for row in conn.execute("select distinct field_name from identity_evidence")}
            self.assertTrue(fields <= se.IDENTITY_FIELD_ALLOWLIST)
            conn.close()

    def test_page_budget_is_global_and_records_skip(self):
        class Client:
            requests = []
            def get(self, url, as_binary=False):
                self.requests.append({"final_url": url})
                return b"page"
        net = SimpleNamespace(skips=[])
        session = se.CachedPageSession(net, Client(), 1, se.monotonic_time.monotonic() + 60)
        self.assertEqual(session.get("https://example.test/a").body, b"page")
        with self.assertRaises(se.Skipped):
            session.get("https://example.test/b")
        self.assertEqual(session.pages_reviewed, 1)
        self.assertEqual(net.skips[0]["reason"], "page-limit")

    def test_raw_window_summary_keeps_receipt_gaps_not_coordinates(self):
        with tempfile.TemporaryDirectory() as tmp:
            fleet = Path(tmp)
            raw = fleet / "CA" / "ais" / "raw"
            raw.mkdir(parents=True)
            day = datetime(2026, 10, 1, tzinfo=timezone.utc)
            db = sqlite3.connect(raw / "2026-10-01.sqlite")
            for table in ("positions", "discovery"):
                db.execute(f"create table {table}(mmsi integer,ts integer,lat real,lon real,sog real,cog real,heading integer,nav_status integer,msg_type text,source text,received_at integer)")
            for minute in (0, 15):
                ms = int((day + timedelta(minutes=minute)).timestamp() * 1000)
                db.execute("insert into positions values(?,?,?,?,?,?,?,?,?,?,?)", (999000001, ms, 36.0, -122.0, 1.0, 2.0, 3, 0, "position", "aisstream", ms))
            db.commit()
            db.close()
            start = day
            result = se.raw_window_summary(fleet, "CA", 999000001, start, day + timedelta(hours=1), start, day + timedelta(days=1))
            self.assertEqual(result["messages"], 2)
            self.assertEqual(result["gaps"][0]["minutes"], 15)
            self.assertNotIn("lat", result)
            self.assertNotIn("lon", result)

    def test_concurrent_run_skips_without_opening_database(self):
        with tempfile.TemporaryDirectory() as tmp:
            db = Path(tmp) / "evidence.sqlite3"
            lock_path = db.with_suffix(db.suffix + ".lock")
            with lock_path.open("a") as lock:
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
                result = se.collect_run(None, db, Path(tmp), now=datetime(2026, 10, 1, tzinfo=timezone.utc))
                self.assertEqual(result["status"], "skipped-locked")
                self.assertFalse(db.exists())


class CollectorAlarmLifecycleTests(unittest.TestCase):
    NOW = datetime(2026, 10, 1, tzinfo=timezone.utc)

    def run_collect(self, tmp, *, opener=None, timer_error=None, init_error=None, close_error=None):
        calls = []
        previous = object()
        handlers = []

        def fake_signal(signum, handler):
            calls.append(("signal", handler))
            handlers.append(handler)
            return previous

        def fake_timer(which, seconds):
            calls.append(("timer", seconds))
            if timer_error is not None and seconds:
                raise timer_error

        conn = MagicMock()
        if close_error is not None:
            conn.close.side_effect = close_error
        db = Path(tmp) / "CA" / "evidence.sqlite3"
        patches = [patch.object(se.signal, "signal", side_effect=fake_signal),
                   patch.object(se.signal, "setitimer", side_effect=fake_timer),
                   patch.object(se.FleetSession, "for_region", side_effect=AssertionError("client reached"))]
        if opener is not None:
            patches.append(patch.object(se, "open_database", side_effect=opener))
        else:
            patches.append(patch.object(se, "open_database", return_value=conn))
        if init_error is not None:
            patches.append(patch.object(se, "init_sources", side_effect=init_error))
        for item in patches:
            item.start()
            self.addCleanup(item.stop)
        error = None
        try:
            se.collect_run(SimpleNamespace(id="CA"), db, Path(tmp), now=self.NOW)
        except BaseException as caught:  # noqa: BLE001 - propagation is the assertion
            error = caught
        return error, calls, previous, handlers, conn, db

    def assert_restored(self, calls, previous):
        self.assertEqual(calls[-2], ("timer", 0))
        self.assertIs(calls[-1][1], previous)
        self.assertIn(("timer", se.DEFAULT_DEADLINE_SECONDS), calls)

    def test_database_open_failure_restores_alarm(self):
        with tempfile.TemporaryDirectory() as tmp:
            db = Path(tmp) / "evidence.sqlite3"
            db.mkdir()
            calls, previous = [], object()
            with patch.object(se.signal, "signal", side_effect=lambda n, h: calls.append(("signal", h)) or previous), \
                 patch.object(se.signal, "setitimer", side_effect=lambda w, s: calls.append(("timer", s))), \
                 patch.object(se.FleetSession, "for_region", side_effect=AssertionError("client reached")):
                with self.assertRaises(sqlite3.OperationalError):
                    se.collect_run(SimpleNamespace(id="CA"), db, Path(tmp), now=self.NOW)
            self.assert_restored(calls, previous)

    def test_database_open_baseexception_restores_alarm(self):
        with tempfile.TemporaryDirectory() as tmp:
            error, calls, previous, _h, conn, _db = self.run_collect(tmp, opener=KeyboardInterrupt())
            self.assertIsInstance(error, KeyboardInterrupt)
            self.assert_restored(calls, previous)
            conn.close.assert_not_called()

    def test_timer_arm_failure_restores_handler(self):
        with tempfile.TemporaryDirectory() as tmp:
            sentinel = OSError("synthetic setitimer failure")
            error, calls, previous, _h, _c, _db = self.run_collect(tmp, timer_error=sentinel)
            self.assertIs(error, sentinel)
            self.assertEqual(calls[-2], ("timer", 0))
            self.assertIs(calls[-1][1], previous)
            se.open_database.assert_not_called()

    def test_close_failure_still_restores_alarm(self):
        with tempfile.TemporaryDirectory() as tmp:
            error, calls, previous, _h, conn, _db = self.run_collect(
                tmp, init_error=RuntimeError("body failure"), close_error=ValueError("close failure"))
            self.assertIsInstance(error, ValueError)
            self.assertEqual(conn.close.call_count, 1)
            self.assert_restored(calls, previous)

    def test_body_failure_restores_alarm_and_closes_once(self):
        with tempfile.TemporaryDirectory() as tmp:
            error, calls, previous, _h, conn, _db = self.run_collect(tmp, init_error=RuntimeError("body failure"))
            self.assertIsInstance(error, RuntimeError)
            self.assertEqual(conn.close.call_count, 1)
            self.assert_restored(calls, previous)

    def test_lock_contention_does_not_touch_signals(self):
        with tempfile.TemporaryDirectory() as tmp:
            db = Path(tmp) / "evidence.sqlite3"
            with db.with_suffix(".sqlite3.lock").open("a") as lock, \
                 patch.object(se.signal, "signal") as sig, patch.object(se.signal, "setitimer") as timer, \
                 patch.object(se, "open_database") as opener:
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
                result = se.collect_run(None, db, Path(tmp), now=self.NOW)
            self.assertEqual(result["status"], "skipped-locked")
            sig.assert_not_called()
            timer.assert_not_called()
            opener.assert_not_called()


def observation():
    row = {
        "trip_id": "trip-a", "source_trip_id": "src-trip-a", "source_id": "synthetic",
        "source_url": "https://example.test/boat", "boat_page_url": "https://example.test/boat",
        "boat_name": "Test Boat", "operator_name": "Test Landing", "operator_id": "test-landing",
        "port_name": "Test Port", "port_id": "test-port", "scheduled_date_local": "2026-11-01",
        "timezone": "America/Los_Angeles", "departure_local": "2026-11-01T01:30",
        "departure_utc": None, "departure_possible_utc_json": '["2026-11-01T08:30Z","2026-11-01T09:30Z"]',
        "departure_uncertainty": "ambiguous-local-time", "return_local": None, "return_utc": None,
        "return_possible_utc_json": None, "return_uncertainty": "no-return-time-published",
        "duration_hours": 12.0, "trip_type": "overnight", "target_species_json": None,
        "schedule_status": "listed", "cancellation_evidence": None, "substitute_vessel": None,
        "retrieved_at": "2026-10-01T00:00:00Z", "parser_version": "test", "rights": "facts-only",
        "rights_basis": "synthetic fixture", "content_sha256": "one",
    }
    row["content_sha256"] = se.digest(se.canonical({k: v for k, v in row.items() if k != "content_sha256"}))
    return row




class RawCoverageTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.fleet = Path(self.temp.name)
        self.raw = self.fleet / 'synthetic' / 'ais' / 'raw'
        self.raw.mkdir(parents=True)
        self.start = datetime(2026, 6, 1, tzinfo=timezone.utc)
        self.end = self.start + timedelta(days=2)
        self.days = ['2026-05-31', '2026-06-01', '2026-06-02', '2026-06-03', '2026-06-04']

    def database(self, day, tables=('positions', 'discovery')):
        path = self.raw / (day + '.sqlite')
        with closing(sqlite3.connect(path)) as conn, conn:
            for table in tables:
                conn.execute(f'create table {table}(mmsi integer,ts integer,received_at integer)')
        return path

    def summary(self):
        return se.raw_window_summary(self.fleet, 'synthetic', 999000123, self.start, self.end, self.start, self.end)

    def test_the_separate_open_waters_store_is_read_too(self):
        raw = self.fleet / 'synthetic' / 'ais' / 'open-waters' / 'raw'
        raw.mkdir(parents=True)
        for day in self.days[:2]:
            self.database(day)                      # aisstream's last days
        at = int((self.start + timedelta(days=1, hours=6)).timestamp() * 1000)
        for day in self.days[2:]:                   # after the switch only Open Waters writes
            with closing(sqlite3.connect(raw / (day + '.sqlite'))) as conn, conn:
                for table in ('positions', 'discovery'):
                    conn.execute(f'create table {table}(mmsi integer,ts integer,received_at integer)')
                conn.execute('create table statics(mmsi integer,ts integer,source text,name text,call_sign text,ship_type integer)')
                if day == '2026-06-02':
                    conn.execute('insert into positions values(?,?,?)', (999000123, at, at))
                    conn.execute('insert into statics values(?,?,?,?,?,?)', (999000123, at, 'open-waters', 'TEST BOAT', 'WTS1', 30))
        result = self.summary()
        self.assertEqual((result['coverage'], result['messages'], result['missing_days']), ('raw-window-readable', 1, []))
        found = se.read_identity_observations(self.fleet, 'synthetic', 999000123, self.start, self.end)
        self.assertEqual({(source, field, value) for source, field, value, _ in found},
                         {('open-waters', 'mmsi', '999000123'), ('open-waters', 'vessel_name', 'TEST BOAT'),
                          ('open-waters', 'call_sign', 'WTS1'), ('open-waters', 'ship_type', '30')})

    def test_one_unreadable_store_makes_the_day_unreadable(self):
        raw = self.fleet / 'synthetic' / 'ais' / 'open-waters' / 'raw'
        raw.mkdir(parents=True)
        self.database(self.days[1])
        (raw / (self.days[1] + '.sqlite')).write_bytes(b'not a database')
        self.assertEqual(self.summary()['unreadable_days'], [self.days[1]])

    def test_multiday_window_includes_return_partitions_and_missing_buffer_is_partial(self):
        start = datetime(2026, 10, 1, 14, tzinfo=timezone.utc)
        end = datetime(2026, 10, 4, 20, tzinfo=timezone.utc)
        day_start = start.replace(hour=7)
        day_end = day_start + timedelta(days=1)
        for day in ('2026-09-30', '2026-10-01', '2026-10-02', '2026-10-03', '2026-10-04'):
            self.database(day)
        at = int(datetime(2026, 10, 4, 18, tzinfo=timezone.utc).timestamp() * 1000)
        with closing(sqlite3.connect(self.raw / '2026-10-04.sqlite')) as conn, conn:
            conn.execute('insert into positions values(?,?,?)', (999000123, at, at))
        def summary():
            return se.raw_window_summary(self.fleet, 'synthetic', 999000123, start, end, day_start, day_end)
        result = summary()
        self.assertEqual(result['messages'], 1)
        self.assertIn('2026-10-04', result['readable_days'])
        self.assertEqual(result['missing_days'], ['2026-10-05'])
        self.assertFalse(result['messages_complete'])
        self.assertEqual(result['coverage'], 'raw-window-partial')
        self.database('2026-10-05')
        result = summary()
        self.assertEqual(result['messages'], 1)
        self.assertTrue(result['coverage_complete'])
        self.assertEqual(result['coverage'], 'raw-window-readable')

    def test_corrupt_file_is_unreadable_not_complete_empty(self):
        (self.raw / '2026-06-01.sqlite').write_bytes(b'not a sqlite database')
        result = self.summary()
        self.assertEqual(result['coverage'], 'raw-window-unreadable')
        self.assertEqual(result['unreadable_days'], ['2026-06-01'])
        self.assertFalse(result['messages_complete'])
        self.assertEqual(result['messages'], 0)

    def test_one_of_two_requested_days_is_partial_and_reports_missing_days(self):
        self.database('2026-06-01')
        result = self.summary()
        self.assertEqual(result['coverage'], 'raw-window-partial')
        self.assertEqual(result['readable_days'], ['2026-06-01'])
        self.assertIn('2026-06-02', result['missing_days'])
        self.assertFalse(result['coverage_complete'])
        self.assertFalse(result['messages_complete'])

    def test_all_scan_days_readable_empty_is_distinct_from_not_retained(self):
        for day in self.days:
            self.database(day)
        result = self.summary()
        self.assertEqual(result['coverage'], 'raw-window-readable-empty')
        self.assertTrue(result['messages_complete'])
        self.assertEqual(result['messages'], 0)
        self.assertEqual(result['readable_days'], self.days)
        self.assertEqual(result['missing_days'], [])
        self.assertEqual(result['unreadable_days'], [])

    def test_readable_populated_window_filters_identity_and_half_open_event_bounds(self):
        for day in self.days:
            self.database(day)
        begin, end = int(self.start.timestamp()*1000), int(self.end.timestamp()*1000)
        with closing(sqlite3.connect(self.raw / '2026-06-01.sqlite')) as conn, conn:
            conn.executemany('insert into positions values(?,?,?)', [(999000123, begin, begin),
                (999000123, begin+900000, begin+900000), (999000123, end, end), (999000124, begin, begin)])
        result = self.summary()
        self.assertEqual(result['coverage'], 'raw-window-readable')
        self.assertTrue(result['messages_complete'])
        self.assertEqual(result['messages'], 2)
        self.assertEqual(result['gaps'][0]['minutes'], 15)
        self.assertNotIn('mmsi', result)
        self.assertNotIn('source', result)
        self.assertNotIn('lat', result)

    def test_missing_table_holds_entire_day_even_after_positions_were_read(self):
        path = self.database('2026-06-01', ('positions',))
        begin = int(self.start.timestamp()*1000)
        with closing(sqlite3.connect(path)) as conn, conn:
            conn.execute('insert into positions values(?,?,?)', (999000123, begin, begin))
        result = self.summary()
        self.assertEqual(result['coverage'], 'raw-window-unreadable')
        self.assertEqual(result['messages'], 0)
        self.assertFalse(result['messages_complete'])

    def test_mixed_good_and_corrupt_days_are_partial_with_known_counts_only(self):
        path = self.database('2026-06-01')
        begin = int(self.start.timestamp()*1000)
        with closing(sqlite3.connect(path)) as conn, conn:
            conn.execute('insert into positions values(?,?,?)', (999000123, begin, begin))
        (self.raw / '2026-06-02.sqlite').write_bytes(b'bad database')
        result = self.summary()
        self.assertEqual(result['coverage'], 'raw-window-partial')
        self.assertEqual(result['messages'], 1)
        self.assertEqual(result['unreadable_days'], ['2026-06-02'])
        self.assertFalse(result['messages_complete'])

    def test_store_unavailable_and_window_not_retained_remain_distinct(self):
        self.assertEqual(self.summary()['coverage'], 'raw-window-not-retained')
        self.raw.rmdir()
        result = self.summary()
        self.assertEqual(result['coverage'], 'raw-store-unavailable')
        self.assertFalse(result['messages_complete'])

    def test_invalid_receipt_date_is_unreadable_without_exporting_errors(self):
        path = self.database('2026-06-01')
        begin = int(self.start.timestamp()*1000)
        with closing(sqlite3.connect(path)) as conn, conn:
            conn.execute('insert into positions values(?,?,?)', (999000123, begin, 9223372036854775807))
        result = self.summary()
        self.assertEqual(result['coverage'], 'raw-window-unreadable')
        self.assertFalse(result['messages_complete'])
        self.assertNotIn('error', result)


    def test_extreme_real_receipt_timestamp_holds_day_on_python313_and_preserves_database(self):
        path = self.database('2026-06-01')
        begin = int(self.start.timestamp()*1000)
        with closing(sqlite3.connect(path)) as conn, conn:
            conn.executemany('insert into positions values(?,?,?)',
                            [(999000123, begin, begin), (999000123, begin+1000, 1e20)])
        before = path.read_bytes()
        result = self.summary()
        self.assertEqual(result['coverage'], 'raw-window-unreadable')
        self.assertEqual(result['unreadable_days'], ['2026-06-01'])
        self.assertEqual(result['messages'], 0)
        self.assertFalse(result['messages_complete'])
        self.assertEqual(path.read_bytes(), before)


if __name__ == "__main__":
    unittest.main()
