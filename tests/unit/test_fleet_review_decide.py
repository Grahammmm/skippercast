"""review decide: reviewer-approved agent decisions on registry reviews (#3879 slice 1b).

Synthetic review ids, vessel ids, MMSIs and agent names only.
"""
from __future__ import annotations

from contextlib import redirect_stderr, redirect_stdout
import io
import json
from pathlib import Path
import tempfile
import unittest
from unittest import mock

from skippercast.fleet import cli, review
from skippercast.fleet.ais import label as labelling
from skippercast.fleet.ais.process import WorkerError

R1, R2, R3 = "1" * 32, "2" * 32, "3" * 32
VESSEL, MMSI = "a" * 32, "366000001"
PROPOSER, APPROVER = "agent:proposer", "agent:checker"
# decision_commitment(1, "A1", R1, PROPOSER, {"action": "dismiss"}): sha256 of
# "skippercast-fleet-registry-review-v1\n1\nA1\n<R1>\nagent:proposer\n{\"action\":\"dismiss\"}"
PINNED_COMMITMENT = "0b0d7257c11669c684f226136bfc70d9"


class FakeWorker:
    def __init__(self, refuse_at=None, repeated=()):
        self.calls, self.refuse_at, self.repeated = [], refuse_at, set(repeated)

    def post(self, path, body):
        if len(self.calls) == self.refuse_at:
            raise WorkerError("other: HTTP 400 http_error")
        self.calls.append((path, body))
        return {"review": {}, **({"repeated": True} if body["id"] in self.repeated else {})}


def entry(rid=R1, key="A1", decision=None, **extra):
    return {"id": rid, "proposer": PROPOSER, "approver": APPROVER, "review_key": key,
            "decision": decision if decision is not None else {"action": "dismiss"}, **extra}


def batch():
    return [entry(R1, "A1", {"action": "set-mmsi", "vessel_id": VESSEL, "mmsi": MMSI}),
            entry(R2, "A2", {"action": "confirm", "note": "same operator page, same call sign"}),
            entry(R3, "A3", {"action": "dismiss"})]


def verdict_text(entries, reject=(), approver="checker", number=1, extra_lines=()):
    lines = []
    for e in entries:
        commit = review.decision_commitment(number, e["review_key"], e["id"], e["proposer"], e["decision"])
        lines.append(f"{e['review_key']} {commit} " + ("REJECT does not match the evidence" if e["review_key"] in reject
                                                      else "APPROVE"))
    lines += list(extra_lines)
    approved = sum(1 for e in entries if e["review_key"] not in reject)
    lines.append(f"BATCH {number} approver={approver} approved={approved} rejected={len(entries) - approved}")
    return "\n".join(lines) + "\n"


class ReviewDecideTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.dir = Path(tmp.name)

    def file(self, entries, name="decide.json"):
        path = self.dir / name
        path.write_text(json.dumps(entries))
        return path

    def verdict(self, text):
        path = self.dir / "verdict.md"
        path.write_text(text)
        return path

    def test_pinned_commitment_formula_with_its_own_salt(self):
        e = entry()
        self.assertEqual(review.decision_commitment(1, "A1", R1, PROPOSER, {"action": "dismiss"}), PINNED_COMMITMENT)
        # the same key cannot reuse a label commitment
        label = {"started_at": "2026-10-05T10:00Z", "ended_at": "2026-10-05T10:30:00Z", "label": "drift-anchor"}
        self.assertNotEqual(labelling.review_commitment(1, "A1", R1, label), PINNED_COMMITMENT)
        # key order inside the decision does not change it; a value does
        d = {"action": "set-mmsi", "vessel_id": VESSEL, "mmsi": MMSI}
        self.assertEqual(review.decision_commitment(1, "A1", R1, PROPOSER, d),
                         review.decision_commitment(1, "A1", R1, PROPOSER, dict(reversed(list(d.items())))))
        self.assertNotEqual(review.decision_commitment(1, "A1", R1, PROPOSER, d),
                            review.decision_commitment(1, "A1", R1, PROPOSER, {**d, "mmsi": "366000002"}))
        self.assertEqual(e["decision"], {"action": "dismiss"})

    def test_dry_run_checks_without_a_verdict_and_posts_nothing(self):
        counts = review.decide(self.file(batch()))
        self.assertEqual(counts, {"decisions": 3, "posted": 0, "decided": 0, "repeated": 0})

    def test_bodies_drop_the_review_key(self):
        bodies, errors = review.check(batch())
        self.assertEqual(errors, [])
        self.assertEqual(bodies[0], {"id": R1, "proposer": PROPOSER, "approver": APPROVER,
                                     "decision": {"action": "set-mmsi", "vessel_id": VESSEL, "mmsi": MMSI}})
        self.assertTrue(all("review_key" not in b for b in bodies))

    def test_refuses_locally_by_position_and_posts_nothing(self):
        cases = {
            "too many": [entry(f"{n:032x}", f"A{n}") for n in range(1, 27)],
            "empty": [],
            "not a list": {"id": R1},
            "unknown entry field": [entry(score=0.9)],
            "missing review key": [{k: v for k, v in entry().items() if k != "review_key"}],
            "bad id": [entry("XYZ")],
            "id twice": [entry(R1, "A1"), entry(R1, "A2")],
            "same agent": [entry(approver=PROPOSER)],
            "not an agent": [entry(approver="G")],
            "profile_status": [entry(decision={"action": "set-status", "vessel_id": VESSEL, "status": "active",
                                               "profile_status": "listed"})],
            "map consent": [entry(decision={"action": "dismiss", "map_display_consent": True})],
            "unknown action": [entry(decision={"action": "publish"})],
            "set-mmsi without mmsi": [entry(decision={"action": "set-mmsi", "vessel_id": VESSEL})],
            "set-mmsi without vessel": [entry(decision={"action": "set-mmsi", "mmsi": MMSI})],
            "same-vessel without vessel": [entry(decision={"action": "same-vessel"})],
            "set-class without class": [entry(decision={"action": "set-class", "vessel_id": VESSEL})],
            "set-status without status": [entry(decision={"action": "set-status", "vessel_id": VESSEL})],
            "dismiss with vessel": [entry(decision={"action": "dismiss", "vessel_id": VESSEL})],
            "new-vessel with mmsi": [entry(decision={"action": "new-vessel", "mmsi": MMSI})],
            "bad mmsi": [entry(decision={"action": "reject-mmsi", "mmsi": "36600000"})],
            "bad vessel": [entry(decision={"action": "same-vessel", "vessel_id": "b" * 31})],
            "number mmsi": [entry(decision={"action": "reject-mmsi", "mmsi": 366000001})],
            "long note": [entry(decision={"action": "confirm", "note": "\U0001F41F" * 1001})],
            "key twice": [entry(R1, "A1"), entry(R2, "A1")],
        }
        for name, entries in cases.items():
            with self.subTest(name):
                worker = FakeWorker()
                with self.assertRaises(ValueError) as caught:
                    review.decide(self.file(entries), worker, self.verdict(verdict_text(batch())))
                self.assertEqual(worker.calls, [])
                for secret in (R1, R2, VESSEL, MMSI, "366000002"):
                    self.assertNotIn(secret, str(caught.exception))

    def test_accepts_every_action_with_its_fields(self):
        decisions = [{"action": "same-vessel", "vessel_id": VESSEL}, {"action": "new-vessel"},
                     {"action": "set-mmsi", "vessel_id": VESSEL, "mmsi": MMSI}, {"action": "reject-mmsi", "mmsi": MMSI},
                     {"action": "reject-mmsi", "mmsi": MMSI, "vessel_id": VESSEL},
                     {"action": "set-class", "vessel_id": VESSEL, "vessel_class": "inspected-party"},
                     {"action": "set-status", "vessel_id": VESSEL, "status": "inactive"},
                     {"action": "confirm", "note": "\U0001F41F" * 1000}, {"action": "dismiss"}]
        entries = [entry(f"{n:032x}", f"A{n}", d) for n, d in enumerate(decisions, 1)]
        bodies, errors = review.check(entries)
        self.assertEqual(errors, [])
        self.assertEqual([b["decision"] for b in bodies], decisions)

    def test_posting_without_a_verdict_is_refused(self):
        worker = FakeWorker()
        with self.assertRaises(ValueError):
            review.decide(self.file(batch()), worker)
        self.assertEqual(worker.calls, [])

    def test_posts_exactly_the_verdicts_approved_decisions(self):
        entries = batch()
        worker = FakeWorker(repeated={R3})
        counts = review.decide(self.file(entries), worker, self.verdict(verdict_text(entries)))
        self.assertEqual(counts, {"decisions": 3, "posted": 3, "decided": 2, "repeated": 1})
        self.assertEqual([p for p, _ in worker.calls], ["reviews/decide"] * 3)
        self.assertEqual([b["id"] for _, b in worker.calls], [R1, R2, R3])
        self.assertTrue(all(set(b) == {"id", "proposer", "approver", "decision"} for _, b in worker.calls))

    def test_a_file_not_bound_to_the_verdict_posts_nothing(self):
        reviewed = batch()
        text = verdict_text(reviewed, reject={"A3"})
        changed = {
            "rejected key included": reviewed,
            "approved key left out": reviewed[:1],
            "unreviewed key": reviewed[:2] + [entry("4" * 32, "A9")],
            "decision changed": [entry(R1, "A1", {"action": "set-mmsi", "vessel_id": VESSEL, "mmsi": "366000002"}),
                                 reviewed[1]],
            "action changed": [entry(R1, "A1", {"action": "reject-mmsi", "mmsi": MMSI}), reviewed[1]],
            "note added": [reviewed[0], entry(R2, "A2", {"action": "confirm", "note": "another reason"})],
            "review id changed": [entry("4" * 32, "A1", reviewed[0]["decision"]), reviewed[1]],
            "keys swapped": [{**reviewed[0], "review_key": "A2"}, {**reviewed[1], "review_key": "A1"}],
            "proposer changed": [{**reviewed[0], "proposer": "agent:someone-else"}, reviewed[1]],
            "approver changed": [{**reviewed[0], "approver": "agent:another"}, reviewed[1]],
        }
        for name, entries in changed.items():
            with self.subTest(name):
                worker = FakeWorker()
                with self.assertRaises(ValueError) as caught:
                    review.decide(self.file(entries), worker, self.verdict(text))
                self.assertEqual(worker.calls, [])
                for secret in (R1, R2, VESSEL, MMSI, "366000002"):
                    self.assertNotIn(secret, str(caught.exception))
        # the bound file posts
        worker = FakeWorker()
        self.assertEqual(review.decide(self.file(reviewed[:2]), worker, self.verdict(text))["posted"], 2)
        # the same decision lines under another batch number do not bind it (the batch is in the commitment)
        worker = FakeWorker()
        with self.assertRaises(ValueError):
            review.decide(self.file(reviewed[:2]), worker, self.verdict(text.replace("BATCH 1 ", "BATCH 2 ")))
        self.assertEqual(worker.calls, [])

    def test_an_unusable_verdict_posts_nothing(self):
        entries = batch()
        good = verdict_text(entries)
        bad = {
            "no batch line": "\n".join(good.splitlines()[:-1]),
            "counts differ": good.replace("approved=3", "approved=2"),
            "reject without reason": good.replace(" APPROVE\n", " REJECT\n", 1),
            "stray line": good + "looks fine to me\n",
            "no commitment": good.replace(good.split()[1] + " ", "", 1),
        }
        for name, text in bad.items():
            with self.subTest(name):
                worker = FakeWorker()
                with self.assertRaises(ValueError):
                    review.decide(self.file(entries), worker, self.verdict(text))
                self.assertEqual(worker.calls, [])

    def test_a_worker_refusal_stops_by_position(self):
        entries = batch()
        worker = FakeWorker(refuse_at=1)
        with self.assertRaises(WorkerError) as caught:
            review.decide(self.file(entries), worker, self.verdict(verdict_text(entries)))
        self.assertEqual(len(worker.calls), 1)
        message = str(caught.exception)
        self.assertIn("entry 2", message)
        self.assertIn("HTTP 400", message)
        self.assertIn("1 of 3", message)
        self.assertNotIn(R2, message)

    def run_cli(self, argv, env=None):
        out, err = io.StringIO(), io.StringIO()
        with mock.patch.dict("os.environ", env or {}, clear=env is not None), redirect_stdout(out), redirect_stderr(err):
            code = cli.main(["review", *argv])
        return code, out.getvalue(), err.getvalue()

    def test_cli_dry_run_prints_counts_only(self):
        code, out, err = self.run_cli(["decide", str(self.file(batch())), "--dry-run"])
        self.assertEqual((code, err), (0, ""))
        self.assertEqual(json.loads(out), {"decisions": 3, "posted": 0, "decided": 0, "repeated": 0})

    def test_cli_refuses_posting_without_a_verdict_or_a_job_token(self):
        path = self.file(batch())
        code, out, err = self.run_cli(["decide", str(path)], env={})
        self.assertEqual((code, out), (2, ""))
        self.assertIn("--verdict", err)
        code, out, err = self.run_cli(["decide", str(path), "--verdict", str(self.verdict(verdict_text(batch())))],
                                      env={})
        self.assertEqual((code, out), (2, ""))
        self.assertIn("no job token", err)

    def test_cli_error_names_positions_not_ids(self):
        code, out, err = self.run_cli(["decide", str(self.file([entry(decision={"action": "set-mmsi", "mmsi": MMSI})])),
                                       "--dry-run"])
        self.assertEqual((code, out), (2, ""))
        self.assertIn("entry 1", err)
        self.assertNotIn(MMSI, err)
        self.assertNotIn(R1, err)

    def test_a_later_locally_invalid_decision_posts_nothing(self):
        # Everything the Worker would refuse for its value or type is refused here first, for the whole batch.
        bad = {
            "unsupported status": {"action": "set-status", "vessel_id": VESSEL, "status": "retired"},
            "unsupported class": {"action": "set-class", "vessel_id": VESSEL, "vessel_class": "yacht"},
            "status of another type": {"action": "set-status", "vessel_id": VESSEL, "status": ["active"]},
            "non-ASCII digits in the mmsi": {"action": "reject-mmsi", "mmsi": "\u0663" * 9},
            "an action that is a list": {"action": ["dismiss"]},
            "an action that is an object": {"action": {"dismiss": True}},
            "an action that is a number": {"action": 3},
        }
        for name, decision in bad.items():
            with self.subTest(name):
                entries = batch()[:2] + [entry(R3, "A3", decision)]
                worker = FakeWorker()
                with self.assertRaises(ValueError) as caught:
                    review.decide(self.file(entries), worker, self.verdict(verdict_text(entries)))
                self.assertEqual(worker.calls, [], "no decision of the batch is posted")
                self.assertIn("entry 3", str(caught.exception))
        # every supported class and status passes
        ok = [{"action": "set-status", "vessel_id": VESSEL, "status": s} for s in ("active", "inactive", "sold", "excluded")]
        ok += [{"action": "set-class", "vessel_id": VESSEL, "vessel_class": c} for c in ("six-pack", "inspected-party", "long-range")]
        bodies, errors = review.check([entry(f"{n:032x}", f"A{n}", d) for n, d in enumerate(ok, 1)])
        self.assertEqual((len(bodies), errors), (len(ok), []))

    def test_errors_never_quote_caller_text_or_paths(self):
        secret_field = f"vessel-{VESSEL}-{MMSI}"
        code, out, err = self.run_cli(["decide", str(self.file([entry(decision={"action": "dismiss", secret_field: 1})])),
                                       "--dry-run"])
        self.assertEqual((code, out), (2, ""))
        self.assertIn("entry 1", err)
        for secret in (secret_field, VESSEL, MMSI):
            self.assertNotIn(secret, err)
        # unreadable decision file and unreadable verdict: fixed text, never the path
        hidden = self.dir / f"trip-{R2}" / f"{MMSI}.json"
        for argv in (["decide", str(hidden), "--dry-run"],
                     ["decide", str(self.file(batch())), "--verdict", str(hidden), "--dry-run"]):
            with self.subTest(argv[-2] if "--verdict" in argv else "file"):
                code, out, err = self.run_cli(argv)
                self.assertEqual((code, out), (2, ""))
                self.assertIn("cannot read", err)
                for secret in (R2, MMSI, str(self.dir)):
                    self.assertNotIn(secret, err)


if __name__ == "__main__":
    unittest.main()
