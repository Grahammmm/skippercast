"""skippercast.fleet.ais.identity: an agent's MMSI evidence from public AIS history as mmsi reviews (#3868).

Synthetic throughout: invented boats, MMSIs 999xxxxxx, and a fake Worker standing
in for ``/api/fleet/jobs/snapshot`` and ``/api/fleet/jobs/watch``. The region is the
committed CA config (its id only).
"""
import contextlib
import io
import json
from pathlib import Path
import tempfile
import unittest
from unittest import mock

from skippercast.fleet.ais import identity
from skippercast.fleet.ais.__main__ import main as ais_main
from skippercast.fleet.ops import id32, review_id, validate_ops

NOW_MS = 1_791_190_800_000
BOAT, HELD, OTHER, GONE = (id32("CA", n) for n in ("boat-example", "held-example", "other-example", "gone-example"))
FREE, TAKEN, OWN = "999000401", "999000402", "999000403"


def vessels():
    return [
        {"id": BOAT, "name": "Sea Example", "name_norm": "SEAEXAMPLE", "port_id": "santa-barbara", "mmsi": None,
         "status": "active", "pinned": [], "aliases": []},
        {"id": HELD, "name": "Held Example", "name_norm": "HELDEXAMPLE", "port_id": "ventura", "mmsi": OWN,
         "status": "active", "pinned": [], "aliases": []},
        {"id": OTHER, "name": "Other Example", "name_norm": "OTHEREXAMPLE", "port_id": "ventura", "mmsi": TAKEN,
         "status": "active", "pinned": [], "aliases": []},
        {"id": GONE, "name": "Gone Example", "name_norm": "GONEEXAMPLE", "port_id": "ventura", "mmsi": None,
         "status": "excluded", "pinned": [], "aliases": []},
    ]


class FakeWorker:
    def __init__(self, reviews=()):
        self.reviews, self.posts = list(reviews), []

    def get(self, path, **params):
        assert path == "snapshot", path
        if params["cursor"].startswith("v:"):
            return {"vessels": vessels(), "next": "r:"}
        return {"reviews": self.reviews, "next": None}

    def post(self, path, body):
        self.posts.append((path, json.loads(json.dumps(body))))
        return {"ok": True}


def entry(vessel_id=BOAT, mmsi=FREE, **over):
    return {"vessel_id": vessel_id, "mmsi": mmsi, "ais_name": "SEA EXAMPLE", "matched_days": 46, "unmatched_days": 5,
            "unreported_trip_days": 1, "median_trip_hours": 9.6, **over}


def doc(*entries, **over):
    return {"format": "ais-identity-v1", "region": "CA", "source": "marinecadastre", "method": "schedule-correlation",
            "from": "2019-01-01", "to": "2025-12-31", "sampled_days": 70, "entries": list(entries) or [entry()], **over}


class IdentityImportTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)

    def write(self, body) -> Path:
        path = Path(self.tmp.name) / "identity.json"
        path.write_text(json.dumps(body), encoding="utf-8")
        return path

    def run_import(self, body, worker):
        return identity.import_identity(self.write(body), "CA", worker, now_ms=NOW_MS)

    def test_evidence_opens_one_mmsi_review_and_nothing_else(self):
        worker = FakeWorker()
        counts = self.run_import(doc(), worker)
        self.assertEqual(counts["proposed"], 1)
        self.assertEqual(counts["posted"], 1)
        (path, body), = worker.posts
        self.assertEqual(path, "watch")
        self.assertEqual(set(body), {"region", "run_id", "ops"})   # no watch rows: an MMSI is never set here
        (op,) = body["ops"]
        self.assertEqual((op["op"], op["kind"], op["fingerprint"], op["subject_id"]),
                         ("review.open", "mmsi", f"{BOAT}|{FREE}", BOAT))
        self.assertEqual(op["proposal_json"], {"vessel_id": BOAT, "mmsi": FREE, "match_method": "schedule-correlation",
                                               "reason": "history-schedule"})
        history = op["candidate_json"]["history"]
        self.assertEqual((history["matched_days"], history["unmatched_days"], history["unreported_trip_days"]), (46, 5, 1))
        self.assertTrue(history["name_agrees"])
        self.assertTrue(history["source_url"].startswith("https://hub.marinecadastre.gov/#ais-identity-v1-"))
        self.assertEqual(op["score"], round(46 / 51, 3))
        self.assertEqual(validate_ops(body["ops"], "CA")[1], [])   # the registry's own operation checks

    def test_name_that_does_not_agree_is_recorded_not_hidden(self):
        worker = FakeWorker()
        self.run_import(doc(entry(ais_name="ANOTHER NAME")), worker)
        self.assertFalse(worker.posts[0][1]["ops"][0]["candidate_json"]["history"]["name_agrees"])

    def test_registry_is_never_overridden_and_decided_reviews_are_not_reopened(self):
        decided = {"id": review_id("mmsi", f"{BOAT}|{FREE}"), "kind": "mmsi", "status": "decided",
                   "decision": {"action": "reject-mmsi", "mmsi": FREE}}
        cases = [(doc(entry(HELD, "999000409")), (), "vessel-has-mmsi"),
                 (doc(entry(mmsi=TAKEN)), (), "mmsi-held-by-another-vessel"),
                 (doc(), (decided,), "decided-review")]
        for body, reviews, reason in cases:
            with self.subTest(reason):
                worker = FakeWorker(reviews)
                counts = self.run_import(body, worker)
                self.assertEqual(counts["skipped"][reason], 1)
                self.assertEqual((counts["proposed"], counts["posted"]), (0, 0))
                self.assertEqual(worker.posts, [])

    def test_a_vessel_outside_the_registry_posts_nothing_and_names_no_id(self):
        for vessel_id, why in ((id32("CA", "nobody"), "not a vessel"), (GONE, "excluded")):
            with self.subTest(why):
                worker = FakeWorker()
                with self.assertRaises(ValueError) as caught:
                    self.run_import(doc(entry(), entry(vessel_id, "999000408")), worker)
                self.assertIn("entry 2", str(caught.exception))
                self.assertIn(why, str(caught.exception))
                self.assertNotIn(vessel_id, str(caught.exception))
                self.assertEqual(worker.posts, [])   # the good entry is not posted either

    def test_file_shape_errors_are_by_position_only(self):
        bad = [doc(format="ais-identity-v0"), doc(region="XX"), doc(source="aisstream"), doc(method="geofence-presence"),
               doc(entry(), entry(BOAT, "999000407")), doc(entry(mmsi="099000401")), doc(entry(matched_days=0)),
               doc(entry(median_trip_hours=float("nan"))), doc(entry(extra=1)), doc(to="2018-12-31"), doc(sampled_days=0),
               {**doc(), "note": "x"}]
        for n, body in enumerate(bad):
            with self.subTest(n):
                with self.assertRaises(ValueError) as caught:
                    self.run_import(body, FakeWorker())
                self.assertNotIn(FREE, str(caught.exception))

    def test_cli_dry_run_checks_the_file_and_prints_counts_only(self):
        path = self.write(doc())
        out = io.StringIO()
        with mock.patch.object(identity, "read_snapshot") as snapshot, contextlib.redirect_stdout(out):
            code = ais_main(["identity", "import", str(path), "--region", "CA", "--dry-run"])
        self.assertEqual(code, 0)
        snapshot.assert_not_called()
        printed = out.getvalue()
        self.assertEqual(json.loads(printed), {"dry_run": True, "entries": 1, "posted": 0, "proposed": 0})
        for secret in (BOAT, FREE, "SEA EXAMPLE"):
            self.assertNotIn(secret, printed)

    def test_cli_refuses_to_post_outside_the_job(self):
        err = io.StringIO()
        with mock.patch.dict("os.environ", {}, clear=True), contextlib.redirect_stderr(err):
            code = ais_main(["identity", "import", str(self.write(doc())), "--region", "CA"])
        self.assertEqual(code, 2)
        self.assertIn("--dry-run", err.getvalue())

    def cli(self, path):
        """The job's own command (no --dry-run) with a fake Worker: (exit code, stderr, worker)."""
        worker, err = FakeWorker(), io.StringIO()
        with mock.patch.object(identity, "job_worker", return_value=worker), contextlib.redirect_stderr(err):
            code = ais_main(["identity", "import", str(path), "--region", "CA"])
        return code, err.getvalue(), worker

    def test_cli_refuses_wrongly_typed_ids_by_position_without_a_worker_call(self):
        # Lists and objects where text belongs used to crash the duplicate check (unhashable) instead of refusing.
        for bad in ({"vessel_id": [BOAT]}, {"mmsi": {"n": FREE}}, {"vessel_id": {"id": BOAT}, "mmsi": [FREE]}):
            with self.subTest(sorted(bad)):
                body = doc(entry(), entry(OTHER, "999000405"), {**entry(), **bad})
                code, err, worker = self.cli(self.write(body))
                self.assertEqual(code, 2)
                self.assertIn("entry 3", err)
                self.assertNotIn("entry 1", err)
                self.assertNotIn("entry 2", err)
                for secret in (BOAT, FREE, OTHER, "SEA EXAMPLE"):
                    self.assertNotIn(secret, err)
                self.assertEqual(worker.posts, [])          # nothing posted, the good entries neither
                self.assertNotIn("Traceback", err)

    def test_cli_unreadable_or_unparsable_file_is_refused_without_its_path(self):
        private = Path(self.tmp.name) / f"evidence-{BOAT}-{FREE}"
        cases = {"missing": private / "identity.json", "a directory": private, "not json": private / "notes.txt"}
        private.mkdir()
        (private / "notes.txt").write_bytes(b"\xff\xfe not json")
        for why, path in cases.items():
            with self.subTest(why):
                code, err, worker = self.cli(path)
                self.assertEqual(code, 2)
                self.assertTrue(err.startswith("fleet ais identity: the evidence file "), err)
                for secret in (BOAT, FREE, self.tmp.name):
                    self.assertNotIn(secret, err)
                self.assertEqual(worker.posts, [])


if __name__ == "__main__":
    unittest.main()
