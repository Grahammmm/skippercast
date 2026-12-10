"""skippercast.fleet.ais.process: the AIS processor job (CF-45, design.md section 11).

Synthetic throughout: a made-up MMSI (999xxxxxx) sailing out of a square harbor
geofence drawn in open ocean, written fix by fix into a raw store under a
temporary FLEET_VAR, and a fake Worker that records what the processor sends.
The region is the committed CA config with those ports, so its thresholds,
seasons and timezone are exercised. The workflows' shape is checked here too.
"""
from dataclasses import replace
import json
import math
from pathlib import Path
import re
import sqlite3
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

from skippercast.fleet.ais import process
from skippercast.fleet.ais.events import iso_utc
from skippercast.fleet.ais.process import HOUR, MINUTE, State, VesselRef, derive, downsample
from skippercast.fleet.ais.sources.base import AisPosition, AisStatic
from skippercast.fleet.ais.store import AisStore
from skippercast.fleet.config import Port, load_region
from skippercast.fleet.ops import id32
from tests._support import ROOT

DAY = 24 * HOUR
MMSI = 999000123
VESSEL = id32("CA", "test-boat-1")
T0 = 1_791_190_800_000   # 2026-10-05T09:00:00Z, on the hour


def square(lat, lon, half_deg):
    s, n, w, e = lat - half_deg, lat + half_deg, lon - half_deg, lon + half_deg
    return ((w, s), (e, s), (e, n), (w, n), (w, s))


PORT = Port('port-a', 'Port A', (10.0, -150.0), None, None, ('ocean',), square(10.0, -150.0, 0.02), 'drawn')
REGION = replace(load_region('CA'), ports=(PORT,))


def track(t0=T0, mmsi=MMSI, come_back=True):
    """In port 30 min, out 25 min at 8 kn, drift 40 min, troll 30 min, back in at 8 kn, in port 30 min: 2 fixes a minute."""
    fixes, lat, lon, t = [], 10.0, -150.0, t0

    def emit(sog, cog):
        fixes.append(AisPosition(mmsi, t, round(lat, 7), round(lon, 7), sog, cog, None, None, 'PositionReport',
                                 'aisstream', t + 2_000))

    def run(minutes, heading, sog, wiggle=0):
        nonlocal lat, lon, t
        for k in range(minutes * 2):
            h = heading + (wiggle if (k // 4) % 2 else -wiggle)
            d = sog / 120.0
            lat += d * math.cos(math.radians(h)) / 60.0
            lon += d * math.sin(math.radians(h)) / (60.0 * math.cos(math.radians(lat)))
            t += 30_000
            emit(sog, h % 360)

    run(30, 0, 0.0)
    run(25, 90, 8.0)
    run(40, 0, 0.5, wiggle=120)
    run(30, 0, 6.0, wiggle=80)
    if come_back:
        while abs(lon + 150.0) > 0.01 or abs(lat - 10.0) > 0.01:
            dy, dx = (10.0 - lat) * 60.0, (-150.0 - lon) * 60.0 * math.cos(math.radians(lat))
            run(1, math.degrees(math.atan2(dx, dy)) % 360, 8.0)
        run(30, 0, 0.0)
    return fixes


class FakeWorker:
    """Records every call; the snapshot lists one vessel with the test MMSI."""

    def __init__(self, vessels=None):
        self.calls = []
        self.vessels = [{"id": VESSEL, "mmsi": str(MMSI), "vessel_class": "inspected-party", "port_id": "port-a",
                         "status": "active"}] if vessels is None else vessels

    def get(self, path, **params):
        self.calls.append(("GET", path, params))
        return {"vessels": self.vessels, "next": "r:"}

    def post(self, path, body):
        body = json.loads(json.dumps(body))
        self.calls.append(("POST", path, body))
        for window in body.get("replace", []):   # the Worker's replace-window over its trips
            self.stored = {i: t for i, t in getattr(self, "stored", {}).items() if not (
                t["mmsi"] == window["mmsi"] and t["source"] == body["source"]
                and window["from"] <= t["departed_at"] < window["to"])}
        self.stored = {**getattr(self, "stored", {}), **{t["id"]: t for t in body.get("trips", [])}}
        return {"ok": True}

    def posts(self, path, key=None):
        return [b for m, p, b in self.calls if m == "POST" and p == path and (key is None or key in b)]


class ProcessTestCase(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name) / "CA" / "ais"
        self.store = AisStore(self.root)

    def run_once(self, worker, now_ms, **options):
        return process.run(REGION, worker, root=self.root, now_ms=now_ms, hook_table=options.pop("hook_table", {}),
                           **options)


class DeriveTests(ProcessTestCase):
    def test_downsample_keeps_the_first_fix_of_each_minute(self):
        rows = downsample(track()[:10])
        self.assertEqual([p.ts // MINUTE for p in rows], sorted({p.ts // MINUTE for p in track()[:10]}))

    def test_a_trip_with_its_segments_and_events_and_the_derived_ids(self):
        d = derive(track(), MMSI, VesselRef(VESSEL, "inspected-party", "port-a"), REGION, source="aisstream",
                   window_from=T0, window_to=T0 + 6 * HOUR, now_ms=T0 + 6 * HOUR, computed_at=iso_utc(T0 + 6 * HOUR))
        self.assertEqual(len(d.trips), 1)
        trip = d.trips[0]
        self.assertEqual((trip["status"], trip["depart_port_id"], trip["return_port_id"]), ("closed", "port-a", "port-a"))
        self.assertEqual(trip["id"], id32(str(MMSI), trip["departed_at"], "aisstream"))
        self.assertEqual((trip["rights"], trip["season"], trip["local_date"]), ("internal-only", "2026", "2026-10-05"))
        self.assertEqual(trip["vessel_id"], VESSEL)
        kinds = [s["kind"] for s in d.segments]
        self.assertIn("drift-anchor", kinds)
        for seg in d.segments:
            self.assertEqual(seg["geometry"] is None, seg["kind"] in ("transit", "gap"), seg["kind"])
            self.assertIn("p90_sog", seg)
            self.assertIn("distance_nm", seg)
        for seg in d.segments:
            self.assertEqual(seg["id"], id32(trip["id"], str(seg["seq"])))
        self.assertTrue(d.events)
        for event in d.events:
            self.assertEqual(event.basis, "inferred-from-movement")
            self.assertEqual(event.vessel_id, VESSEL)
            self.assertIn(event.segment_id, {s["id"] for s in d.segments})
        self.assertEqual(d.resume_ms, T0 + 6 * HOUR, "no open trip: the next window starts at this one's end")

    def test_an_open_trip_holds_the_resume_time_at_its_departure(self):
        d = derive(track(come_back=False), MMSI, VesselRef(VESSEL), REGION, source="aisstream", window_from=T0,
                   window_to=T0 + 3 * HOUR, now_ms=T0 + 3 * HOUR, computed_at=iso_utc(T0))
        self.assertEqual([t["status"] for t in d.trips], ["open"])
        self.assertIsNone(d.trips[0]["returned_at"])
        self.assertEqual(iso_utc(d.resume_ms), d.trips[0]["departed_at"])

    def test_a_long_window_splits_at_departures_and_tiles_the_window(self):
        d = derive([p for day in range(4) for p in track(T0 + day * 6 * HOUR)], MMSI, VesselRef(VESSEL), REGION,
                   source="aisstream", window_from=T0, window_to=T0 + 24 * HOUR, now_ms=T0 + 24 * HOUR,
                   computed_at=iso_utc(T0))
        self.assertEqual(len(d.trips), 4)
        units = process._units(d, limit=1)
        self.assertEqual([len(u["trips"]) for u in units], [1, 1, 1, 1])
        self.assertEqual(units[0]["window"][1], T0)
        self.assertEqual(units[-1]["window"][2], T0 + 24 * HOUR)
        for a, b in zip(units, units[1:]):
            self.assertEqual(a["window"][2], b["window"][1])
            self.assertEqual(iso_utc(b["window"][1]), b["trips"][0]["departed_at"])


class RunTests(ProcessTestCase):
    def test_paused_run_preserves_raw_history_and_sends_pause(self):
        self.store.write(positions=track())
        now = 1_798_675_200_000  # 2026-12-31 UTC
        (self.root / 'heartbeat.json').write_text(json.dumps({
            'written_at': iso_utc(now), 'paused': True, 'source': 'aisstream'}))
        worker = FakeWorker(vessels=[])
        with patch.object(AisStore, 'apply_retention', side_effect=AssertionError('history retention ran')):
            counts = self.run_once(worker, now)
        self.assertTrue(self.store.days())
        self.assertTrue(worker.posts('heartbeat')[0]['heartbeat']['paused'])
        self.assertNotIn('retention', counts)
        self.assertNotIn('backfill_retention', counts)

    def test_a_run_crossing_the_cutoff_decides_the_pause_at_retention(self):
        cutoff = 1_798_675_200_000   # 2026-12-31 UTC
        old = cutoff - 100 * DAY     # past every raw table's retention (static_days 90)
        for crosses in (False, True):
            with self.subTest(crosses=crosses):
                self.store.write(positions=track(old))
                clock = [(cutoff - 2_000) / 1000]
                aggregate = process.push_aggregates

                def slow_aggregates(*args, **kwargs):
                    counts = aggregate(*args, **kwargs)
                    if crosses:
                        clock[0] = (cutoff + 2_000) / 1000
                    return counts

                with patch.object(process, 'push_aggregates', slow_aggregates):
                    counts = process.run(REGION, FakeWorker(vessels=[]), root=self.root, hook_table={},
                                         clock=lambda: clock[0])
                if crosses:
                    self.assertEqual(len(self.store.days()), 1, 'retention after the cutoff kept raw history')
                    self.assertNotIn('retention', counts)
                else:
                    self.assertEqual(self.store.days(), [], 'before the cutoff retention runs')
                    self.assertEqual(counts['retention']['deleted'], 1)

    def test_a_live_retention_pass_leaves_the_next_day_once_the_cutoff_passes_inside_it(self):
        cutoff = 1_798_675_200_000   # 2026-12-31 UTC
        old = cutoff - 100 * DAY     # past every raw table's retention (static_days 90)
        for crosses in (False, True):
            with self.subTest(crosses=crosses):
                self.root = Path(self.tmp.name) / f'crosses-{crosses}' / 'ais'
                self.store = AisStore(self.root)
                self.store.write(positions=track(old - 3 * DAY) + track(old))
                first, second = (self.store.day_path(day) for day in self.store.days())

                def clock():   # the cutoff passes while the first expired day is deleted
                    return (cutoff + 2_000 if crosses and not first.exists() else cutoff - 2_000) / 1000
                counts = process.run(REGION, FakeWorker(vessels=[]), root=self.root, hook_table={}, clock=clock)
                self.assertFalse(first.exists(), 'a day already started finishes')
                if crosses:
                    self.assertTrue(second.exists(), 'the next expired day stays after the cutoff')
                    self.assertEqual(counts['retention'], {'deleted': 1, 'emptied': 0, 'stopped': True})
                    self.assertNotIn('backfill_retention', counts)
                else:
                    self.assertFalse(second.exists())
                    self.assertEqual(counts['retention'], {'deleted': 2, 'emptied': 0})

    def test_resume_heartbeat_and_stale_cutoff(self):
        now = 1_798_675_200_000
        self.root.mkdir(parents=True, exist_ok=True)
        beat = self.root / 'heartbeat.json'
        beat.write_text(json.dumps({'written_at': iso_utc(now), 'paused': False, 'resume_live': True}))
        self.assertFalse(process.live_positions_paused(self.root, now))
        self.assertTrue(process.live_positions_paused(self.root, now + 181_000))

    def test_pre_pause_heartbeat_does_not_override_pause_marker_or_deadline(self):
        self.root.mkdir(parents=True, exist_ok=True)
        beat = self.root / 'heartbeat.json'
        beat.write_text(json.dumps({'written_at': iso_utc(1_798_675_199_000), 'paused': False, 'resume_live': False}))
        self.assertTrue(process.live_positions_paused(self.root, 1_798_675_200_000))
        beat.write_text(json.dumps({'written_at': iso_utc(T0), 'paused': False, 'resume_live': False}))
        (self.root / 'aisstream-paused.json').write_text('{}')
        self.assertTrue(process.live_positions_paused(self.root, T0))

    def test_reprocessing_a_window_twice_sends_identical_rows(self):
        self.store.write(positions=track())
        window, now = (T0 - HOUR, T0 + 12 * HOUR), T0 + 24 * HOUR
        first, second = FakeWorker(), FakeWorker()
        self.run_once(first, now, window=window)
        self.run_once(second, now, window=window)
        sent = first.posts("activity", "replace")
        self.assertEqual(len(sent), 1)
        self.assertEqual(sent, second.posts("activity", "replace"))
        self.assertEqual(sent[0]["replace"], [{"mmsi": str(MMSI), "from": iso_utc(window[0]), "to": iso_utc(window[1])}])
        self.assertEqual(len(sent[0]["trips"]), 1)
        self.assertEqual(first.posts("heartbeat"), [], "a re-run window sends no heartbeat")
        self.assertEqual(first.posts("activity", "processed"), [], "nor marks the scheduled processor as run")
        # The first run sends the season's cells whole, but a state younger than the season never prunes
        # the Worker's older cells (aggregates are permanent); the same events again change no cell.
        seeded = first.posts("activity", "aggregates")[0]["aggregates"]
        self.assertEqual(seeded["module"], "grid")
        self.assertNotIn("prune", seeded)
        self.assertEqual(second.posts("activity", "aggregates"), [])

    def test_a_full_rebuild_prunes_only_when_allowed(self):
        self.store.write(positions=track())
        worker = FakeWorker()
        self.run_once(worker, T0 + 24 * HOUR, window=(T0 - HOUR, T0 + 12 * HOUR), allow_prune=True)
        self.assertEqual(worker.posts("activity", "aggregates")[-1]["aggregates"]["prune"], iso_utc(T0 + 24 * HOUR))

    def test_consecutive_scheduled_runs_across_a_return_store_exactly_one_trip(self):
        """Every 30 minutes, at several phase offsets: the closed trip's tail is never pushed as a second trip."""
        fixes = track()
        for offset in range(0, 30, 5):
            with self.subTest(offset=offset):
                tmp = tempfile.TemporaryDirectory()
                self.addCleanup(tmp.cleanup)
                root = Path(tmp.name) / "CA" / "ais"
                AisStore(root).write(positions=fixes)
                worker = FakeWorker()
                for k in range(16):
                    process.run(REGION, worker, root=root, now_ms=T0 + offset * MINUTE + k * 30 * MINUTE, hook_table={})
                trips = list(worker.stored.values())
                self.assertEqual([t["status"] for t in trips], ["closed"], [(t["departed_at"], t["status"]) for t in trips])

    def test_a_scheduled_run_in_order_with_hooks_and_resume(self):
        self.store.write(positions=track(come_back=False))
        (self.root / "heartbeat.json").write_text(json.dumps({
            "schema_version": 1, "region": "CA", "source": "aisstream", "written_at": iso_utc(T0 + 2 * HOUR),
            "started_at": "2026-10-05T00:00:00Z", "last_message_at": iso_utc(T0 + 2 * HOUR), "reconnects": 2,
            "drops": {"positions": 0, "discovery": 5, "statics": 1, "write_error": 0}, "queue_max": 50000}))
        order = []
        hook_table = {"refresh_watch": lambda ctx: order.append("refresh_watch"),
                      "match": lambda ctx: order.append("match") or {MMSI: VesselRef(VESSEL, "six-pack")}}
        worker = FakeWorker(vessels=[])
        now = T0 + 2 * HOUR + 10 * MINUTE
        counts = self.run_once(worker, now, hook_table=hook_table)
        self.assertEqual(order, ["refresh_watch", "match"])
        paths = [(m, p, next((k for k in ("replace", "aggregates", "processed") if k in b), None) if m == "POST" else None)
                 for m, p, b in worker.calls]
        self.assertEqual(paths[0], ("POST", "heartbeat", None))
        self.assertEqual(paths[-1], ("POST", "activity", "processed"))
        self.assertLess(paths.index(("POST", "activity", "replace")), paths.index(("POST", "activity", "aggregates")))
        trips = worker.posts("activity", "replace")[0]["trips"]
        self.assertEqual([t["status"] for t in trips], ["open"])
        self.assertEqual(counts["trips"]["trips"], 1)

        beat = worker.posts("heartbeat")[0]
        self.assertEqual(beat["heartbeat"]["dropped"], 6)
        self.assertNotIn("drops", beat["heartbeat"])
        hours = {h["hour"]: h for h in beat["hours"]}
        self.assertEqual(hours[iso_utc(T0)]["watched_messages"], sum(p.ts < T0 + HOUR for p in track(come_back=False)))
        self.assertEqual(hours[iso_utc(T0 + 2 * HOUR)]["reconnects"], 2)
        self.assertEqual(beat["messages_24h"], len(track(come_back=False)))

        # Next run: the open trip's window again (from its departure minus 1 h); listener counters as deltas.
        departed = trips[0]["departed_at"]
        (self.root / "heartbeat.json").write_text(json.dumps({
            "written_at": iso_utc(now), "started_at": "2026-10-05T00:00:00Z", "reconnects": 3, "drops": {"statics": 1}}))
        later = FakeWorker(vessels=[])
        self.run_once(later, now + 30 * MINUTE, hook_table=hook_table)
        window = later.posts("activity", "replace")[0]["replace"][0]
        self.assertEqual(window["from"], departed, "the open trip's departure, read with an hour's lead")
        self.assertEqual(later.posts("activity", "replace")[0]["trips"][0]["id"], trips[0]["id"])
        current = {h["hour"]: h for h in later.posts("heartbeat")[0]["hours"]}[iso_utc(T0 + 2 * HOUR)]
        self.assertEqual(current["reconnects"], 3, "2 before plus 1 since")

    def test_an_mmsi_on_two_registry_vessels_is_left_out(self):
        worker = FakeWorker(vessels=[{"id": VESSEL, "mmsi": str(MMSI)}, {"id": id32("CA", "x"), "mmsi": str(MMSI)},
                                     {"id": id32("CA", "y"), "mmsi": "999000124", "vessel_class": "six-pack"},
                                     {"id": id32("CA", "z"), "mmsi": None}])
        self.assertEqual(process.registry_targets(worker, "CA"), {999000124: VesselRef(id32("CA", "y"), "six-pack")})

    def test_hour_counts_cover_every_table_and_the_longest_silence(self):
        self.store.write(positions=[AisPosition(MMSI, T0 + 60_000, 10.0, -150.0, 0.0, 0.0, None, None, 'p', 'aisstream', T0 + 61_000)],
                         discovery=[AisPosition(999000200, T0 + 20 * MINUTE, 10.0, -150.0, 0.0, 0.0, None, None, 'p', 'aisstream', T0 + 20 * MINUTE)],
                         statics=[AisStatic(999000300, T0 + 30 * MINUTE, 'TEST', None, None, 37, 5, 5, 2, 2, 'B', 'aisstream')])
        counts = process.hour_counts(self.store, T0, T0 + 2 * HOUR)
        self.assertEqual(counts, {"messages": 3, "watched_messages": 1, "vessels": 3, "max_gap_s": 30 * 60})
        self.assertEqual(process.hour_counts(self.store, T0 + HOUR, T0 + 2 * HOUR)["max_gap_s"], 3600)

    def test_mirrored_events_with_a_legacy_kind_stay_out_of_the_aggregates(self):
        """Run 38194870723: cells built from pre-rename events were refused (aggregates.cells[7].kind: invalid)."""
        state = State(self.root / "state.sqlite")
        d = derive(track(), MMSI, VesselRef(VESSEL), REGION, source="aisstream", window_from=T0,
                   window_to=T0 + 6 * HOUR, now_ms=T0 + 6 * HOUR, computed_at=iso_utc(T0))
        legacy = [replace(e, id=id32("legacy", e.id), kind="fishing-drift", started_at=e.started_at - 40 * DAY,
                          ended_at=e.ended_at - 40 * DAY) for e in d.events[:1]]
        departures = {t["id"]: (MMSI, process._ms(t["departed_at"]) - 40 * DAY) for t in d.trips}
        state.replace_events("aisstream", [(MMSI, T0 - 41 * DAY, T0 - 39 * DAY)], legacy, departures)
        state.close()
        self.store.write(positions=track())
        worker = FakeWorker()
        counts = process.run(REGION, worker, root=self.root, now_ms=T0 + 8 * HOUR, hook_table={})
        self.assertEqual(counts["aggregates"]["legacy_events"], 1)
        kinds = {c["kind"] for post in worker.posts("activity", "aggregates") for c in post["aggregates"]["cells"]}
        self.assertTrue(kinds, "the current trip's cells were posted")
        self.assertNotIn("fishing-drift", kinds)

    def test_state_mirror_replaces_a_window_of_events(self):
        state = State(self.root / "state.sqlite")
        self.addCleanup(state.close)
        d = derive(track(), MMSI, VesselRef(VESSEL), REGION, source="aisstream", window_from=T0,
                   window_to=T0 + 6 * HOUR, now_ms=T0 + 6 * HOUR, computed_at=iso_utc(T0))
        departures = {t["id"]: (MMSI, process._ms(t["departed_at"])) for t in d.trips}
        state.replace_events("aisstream", [(MMSI, T0, T0 + 6 * HOUR)], d.events, departures)
        self.assertEqual([e.id for e in state.season_events("2026")], sorted(e.id for e in d.events))
        state.replace_events("marinecadastre", [(MMSI, T0, T0 + 6 * HOUR)], [], {})
        self.assertEqual(len(state.season_events("2026")), len(d.events), "another source's window leaves these")
        state.replace_events("aisstream", [(MMSI, T0, T0 + 6 * HOUR)], [], {})
        self.assertEqual(state.season_events("2026"), [])


class AggregateRetryTests(ProcessTestCase):
    @staticmethod
    def cells(count, *, season="2026", computed_at=None):
        return [process.aggregate.Cell(
            id32("aggregate-retry", season, str(i)), REGION.id, "grid", "{}", f"synthetic-{i}", 10.0, -150.0,
            season, None, "drift-anchor", 3, 3, 60, "2026-10-05", "2026-10-05", "internal-only",
            computed_at or iso_utc(T0)) for i in range(count)]

    class Remote(FakeWorker):
        """Apply cell upserts/deletes and the Worker's computed_at prune, with an injected failure."""
        def __init__(self, *, fail_at=None, lose_response=False):
            super().__init__()
            self.remote = {"stale": {"computed_at": "old"}}
            self.fail_at, self.lose_response, self.attempts = fail_at, lose_response, 0

        def post(self, path, body):
            if "aggregates" not in body:
                return super().post(path, body)
            self.attempts += 1
            failing = self.attempts == self.fail_at
            if failing and not self.lose_response:
                raise process.WorkerError("synthetic interrupted aggregate upload")
            a = body["aggregates"]
            self.remote.update({c["id"]: c for c in a["cells"]})
            for key in a["delete"]:
                self.remote.pop(key, None)
            if "prune" in a:
                self.remote = {key: row for key, row in self.remote.items() if row["computed_at"] == a["prune"]}
            result = super().post(path, body)
            if failing:
                raise process.WorkerError("synthetic lost aggregate response")
            return result

    def context(self, worker, now_ms=T0):
        state = State(self.root / "state.sqlite")
        self.addCleanup(state.close)
        return process.Context(REGION, worker, self.store, state, self.root, now_ms)

    def reopen(self, ctx, now_ms):
        ctx.state.close()
        return self.context(ctx.worker, now_ms)

    def compute(self, count, *, season="2026"):
        return patch.object(process.aggregate, "compute", side_effect=lambda *a, **kw:
                            self.cells(count, season=season, computed_at=kw["computed_at"]))

    def test_failed_full_upload_does_not_acknowledge_partial_local_digests(self):
        ctx = self.context(self.Remote(fail_at=2))
        with self.compute(501), self.assertRaises(process.WorkerError):
            process.push_aggregates(ctx, {"2026"}, allow_prune=True)
        self.assertEqual(len(ctx.worker.remote), 501, "500 posted cells and the stale remote cell")
        self.assertEqual(ctx.state.cells("2026"), {}, "the complete season has not been acknowledged")

    def test_restart_replays_pending_season_and_prunes_with_one_new_generation(self):
        for fail_at in (1, 2):
            for lose_response in (False, True):
                with self.subTest(fail_at=fail_at, lose_response=lose_response):
                    # Each interruption gets its own persistent state and remote store.
                    self.root = Path(self.tmp.name) / f"failure-{fail_at}-{lose_response}"
                    self.store = AisStore(self.root)
                    worker = self.Remote(fail_at=fail_at, lose_response=lose_response)
                    ctx = self.context(worker)
                    with self.compute(501), self.assertRaises(process.WorkerError):
                        process.push_aggregates(ctx, {"2026"}, allow_prune=True)
                    worker.fail_at = None
                    retry = self.reopen(ctx, T0 + HOUR)
                    with self.compute(501):
                        counts = process.push_aggregates(retry, set())
                    desired = {c.id for c in self.cells(501)}
                    self.assertEqual(set(worker.remote), desired)
                    self.assertEqual(set(retry.state.cells("2026")), desired)
                    self.assertEqual({c["computed_at"] for c in worker.remote.values()}, {iso_utc(T0 + HOUR)})
                    self.assertEqual((counts["cells"], counts["requests"]), (501, 2))
                    self.assertEqual(worker.posts("activity", "aggregates")[-1]["aggregates"]["prune"],
                                     iso_utc(T0 + HOUR))
                    with self.compute(501):
                        self.assertEqual(process.push_aggregates(retry, {"2026"})["requests"], 0)

    def test_restarted_partial_state_does_not_acquire_prune_authority(self):
        ctx = self.context(self.Remote(fail_at=2))
        with self.compute(501), self.assertRaises(process.WorkerError):
            process.push_aggregates(ctx, {"2026"})
        ctx.worker.fail_at = None
        retry = self.reopen(ctx, T0 + HOUR)
        with self.compute(501):
            process.push_aggregates(retry, {"2026"})
        self.assertEqual(len(retry.state.cells("2026")), 501)
        self.assertIn("stale", retry.worker.remote)
        self.assertFalse(any("prune" in p["aggregates"] for p in retry.worker.posts("activity", "aggregates")))

    def test_pending_empty_season_can_finish_after_a_lost_final_response(self):
        ctx = self.context(self.Remote(fail_at=1, lose_response=True))
        with self.compute(0), self.assertRaises(process.WorkerError):
            process.push_aggregates(ctx, {"2026"}, allow_prune=True)
        ctx.worker.fail_at = None
        retry = self.reopen(ctx, T0 + HOUR)
        with self.compute(0):
            self.assertEqual(process.push_aggregates(retry, set())["requests"], 1)
            self.assertEqual(process.push_aggregates(retry, set())["requests"], 0)
        self.assertEqual(retry.worker.remote, {})

    def test_failed_local_acknowledgement_retains_replay_intent_and_rolls_back_digests(self):
        ctx = self.context(self.Remote())
        ctx.state.db.executescript("""CREATE TRIGGER fail_rebuild_ack BEFORE DELETE ON aggregate_rebuilds
            BEGIN SELECT RAISE(ABORT, 'synthetic local acknowledgement failure'); END;""")
        with self.compute(501), self.assertRaisesRegex(sqlite3.IntegrityError, "acknowledgement failure"):
            process.push_aggregates(ctx, {"2026"}, allow_prune=True)
        self.assertEqual(ctx.state.cells("2026"), {}, "the failed transaction cannot acknowledge any cells")
        ctx.state.db.execute("DROP TRIGGER fail_rebuild_ack")
        retry = self.reopen(ctx, T0 + HOUR)
        with self.compute(501):
            counts = process.push_aggregates(retry, set())
        desired = {c.id for c in self.cells(501)}
        self.assertEqual((counts["cells"], counts["requests"]), (501, 2))
        self.assertEqual(set(retry.worker.remote), desired)
        self.assertEqual(set(retry.state.cells("2026")), desired)

    def test_pending_rebuild_cannot_prune_a_different_module(self):
        ctx = self.context(self.Remote())
        ctx.state.start_aggregate_rebuild("2026", "another-module")
        with self.assertRaisesRegex(process.WorkerError, "finish it before changing modules"):
            process.push_aggregates(ctx, set())
        self.assertEqual(ctx.worker.posts("activity", "aggregates"), [])
        self.assertEqual(ctx.worker.remote, {"stale": {"computed_at": "old"}})

    def test_incremental_retry_deletes_an_early_chunk_cell_that_disappears(self):
        ctx = self.context(self.Remote(fail_at=2))
        cells = self.cells(502)
        anchor = cells[0]
        ctx.state.update_cells("2026", {anchor.id: process._digest(anchor)}, [], full=True)
        ctx.worker.remote[anchor.id] = anchor.as_row()
        with self.compute(502), self.assertRaises(process.WorkerError):
            process.push_aggregates(ctx, {"2026"})
        vanished = cells[1].id
        self.assertIn(vanished, ctx.worker.remote)
        ctx.worker.fail_at = None
        retry = self.reopen(ctx, T0 + HOUR)
        current = cells[:1] + cells[2:]
        with patch.object(process.aggregate, "compute", side_effect=lambda *a, **kw:
                          [replace(c, computed_at=kw["computed_at"]) for c in current]):
            counts = process.push_aggregates(retry, {"2026"})
            self.assertEqual(process.push_aggregates(retry, {"2026"})["requests"], 0)
        desired = {c.id for c in current}
        self.assertEqual(counts["deleted"], 1)
        self.assertEqual(set(retry.state.cells("2026")), desired)
        self.assertEqual(set(retry.worker.remote), desired | {"stale"})
        self.assertNotIn(vanished, retry.worker.remote)
        self.assertFalse(any("prune" in p["aggregates"] for p in retry.worker.posts("activity", "aggregates")))


class HookTests(unittest.TestCase):
    def test_process_runs_without_any_watch_or_match_module(self):
        """Acceptance 5: with skippercast.fleet.ais.match and .watch unimportable, a full scheduled run completes.

        The child runs in the repository root, so ``tests`` imports from there.
        """
        script = f"""
import sys
sys.modules['skippercast.fleet.ais.match'] = None
sys.modules['skippercast.fleet.ais.watch'] = None
from tests.unit.test_fleet_process import FakeWorker, REGION, T0, HOUR, track
from skippercast.fleet.ais import process
from skippercast.fleet.ais.store import AisStore
import pathlib, tempfile
root = pathlib.Path(tempfile.mkdtemp()) / 'CA' / 'ais'
AisStore(root).write(positions=track())
assert process.hooks() == {{}}
worker = FakeWorker()
counts = process.run(REGION, worker, root=root, now_ms=T0 + 8 * HOUR)
assert counts['trips']['trips'] == 1, counts
assert worker.posts('activity', 'processed'), worker.calls
print('ok')
"""
        result = subprocess.run([sys.executable, "-c", script], capture_output=True, text=True, cwd=ROOT, timeout=120)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stdout.strip().splitlines()[-1], "ok")
        source = (ROOT / "src/skippercast/fleet/ais/process.py").read_text()
        self.assertEqual(re.findall(r"^\s*(?:from|import)\s+\S*\b(?:match|watch)\b.*$", source, re.M), [],
                         "process.py never imports them at module level")


def _header(path):
    text = (ROOT / ".github" / "workflows" / path).read_text()
    return text, "\n".join(line for line in text.split("\njobs:", 1)[0].splitlines() if not line.lstrip().startswith("#"))


class WorkflowTests(unittest.TestCase):
    def test_fleet_health_runs_hosted_with_exactly_two_permissions(self):
        text, header = _header("fleet-health.yml")
        self.assertEqual(re.findall(r"^\s*runs-on:\s*(.+?)\s*$", text, re.M), ["ubuntu-latest"])
        block = re.search(r"\npermissions:\n((?:  .*\n)+)", header + "\n").group(1)
        granted = sorted(re.sub(r"\s*#.*", "", line).strip() for line in block.splitlines())
        self.assertEqual(granted, ["id-token: write", "issues: write"])
        self.assertEqual(text.count("permissions:"), 1, "no job widens them")
        self.assertNotIn("actions/checkout", text, "nothing from the repository runs on it")
        self.assertIn("fleet-ais-stale", text)
        self.assertIn("/api/fleet/jobs/health", text)
        for trigger in ("push:", "pull_request"):
            self.assertNotIn(trigger, header)


if __name__ == "__main__":
    unittest.main()
