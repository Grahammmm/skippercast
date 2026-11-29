"""label approve: a second agent's approval of an agent's label set, and the agent-approved labeller kind.

Synthetic trip ids, agent names and times only.
"""
from __future__ import annotations

from contextlib import redirect_stderr, redirect_stdout
import io
import json
from pathlib import Path
import tempfile
import unittest
from unittest import mock

from skippercast.fleet.ais import label as labelling
from skippercast.fleet.ais.process import WorkerError
from skippercast.fleet.ais.validate import LabelledTrip

FIRST, SECOND = "a" * 32, "b" * 32
SPAN = {"started_at": "2026-10-05T10:00Z", "ended_at": "2026-10-05T10:30:00Z", "label": "drift-anchor"}


class FakeWorker:
    def __init__(self, refuse_at=None):
        self.calls, self.refuse_at = [], refuse_at

    def post(self, path, body):
        if len(self.calls) == self.refuse_at:
            raise WorkerError("HTTP 409: the labeller's labels on this trip differ from the reviewed set")
        self.calls.append((path, body))
        return {"ok": True, "approved": len(body["labels"])}


def entry(trip=FIRST, **extra):
    return {"trip_id": trip, "labeller": "agent:proposer", "approver": "agent:checker", "labels": [dict(SPAN)], **extra}


class LabelApproveTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.dir = Path(tmp.name)

    def file(self, entries):
        path = self.dir / "approve.json"
        path.write_text(json.dumps(entries))
        return path

    def test_checks_and_normalises_the_reviewed_set_per_trip(self):
        bodies, errors = labelling.approve_check([entry(), entry(SECOND)])
        self.assertEqual(errors, [])
        self.assertEqual(len(bodies), 2)
        self.assertEqual(bodies[0], {"trip_id": FIRST, "labeller": "agent:proposer", "approver": "agent:checker",
                                     "labels": [{"started_at": "2026-10-05T10:00:00.000Z",
                                                 "ended_at": "2026-10-05T10:30:00.000Z", "label": "drift-anchor"}]})

    def test_refuses_locally_and_posts_nothing(self):
        cases = [
            (entry(approver="agent:proposer"), "different agent"),        # an agent never approves itself
            (entry(approver="admin-1"), "must be agent:<name>"),
            ({**entry(), "region": "CA"}, "only"),
            (entry(labels=[]), "1 to 200"),
            (entry(labels=[{**SPAN, "basis": "x y"}]), "label 1"),         # the reviewed set carries no basis
            (entry(labels=[{**SPAN, "label": "fishing"}]), "label 1"),
            (entry(labels=[{**SPAN, "started_at": "2026-02-30T10:00Z"}]), "label 1"),
            ([entry(), entry()], "once per file"),
        ]
        for entries, message in cases:
            with self.subTest(message=message), self.assertRaises(ValueError) as error:
                labelling.approve_labels(self.file(entries))
            self.assertIn(message, str(error.exception))
            self.assertNotIn(FIRST, str(error.exception), "errors never name a trip id")

    def test_cli_dry_run_checks_only(self):
        out = io.StringIO()
        with redirect_stdout(out):
            code = labelling.main(["approve", str(self.file([entry()])), "--dry-run"])
        self.assertEqual(code, 0)
        self.assertEqual(json.loads(out.getvalue()), {"trips": 1, "labels": 1, "approved": 0, "posted": 0})
        with redirect_stderr(io.StringIO()) as err:
            self.assertEqual(labelling.main(["approve", str(self.file([entry(approver="agent:proposer")])), "--dry-run"]), 2)
        self.assertIn("different agent", err.getvalue())


class VerdictBindingTests(unittest.TestCase):
    """Posting needs the independent reviewer's verdict, and the file must hold exactly its APPROVEd labels."""

    VERDICT = "A1 APPROVE\nA2 REJECT too few samples\nB1 APPROVE\nBATCH 1 approver=model-x/reviewer approved=2 rejected=1\n"
    APPROVER = "agent:model-x-reviewer"

    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.dir = Path(tmp.name)
        self.verdict = self.dir / "verdict.md"
        self.verdict.write_text(self.VERDICT)

    def file(self, entries):
        path = self.dir / "approve.json"
        path.write_text(json.dumps(entries))
        return path

    def bound(self, trip=FIRST, key="A1", **extra):
        return entry(trip, approver=self.APPROVER, labels=[{**SPAN, "review_key": key}], **extra)

    def test_posts_exactly_the_approved_keys_without_the_key(self):
        worker = FakeWorker()
        counts = labelling.approve_labels(self.file([self.bound(), self.bound(SECOND, "B1")]), worker, self.verdict)
        self.assertEqual(counts["posted"], 2)
        self.assertEqual([body["labels"][0] for _, body in worker.calls],
                         [{"started_at": "2026-10-05T10:00:00.000Z", "ended_at": "2026-10-05T10:30:00.000Z",
                           "label": "drift-anchor"}] * 2, "review_key never reaches the Worker")
        self.assertEqual({body["approver"] for _, body in worker.calls}, {self.APPROVER})

    def test_a_worker_refusal_stops_at_that_trip_without_its_id(self):
        worker = FakeWorker(refuse_at=1)
        with self.assertRaises(WorkerError) as error:
            labelling.approve_labels(self.file([self.bound(), self.bound(SECOND, "B1")]), worker, self.verdict)
        self.assertIn("at entry 2; 1 of 2 trips approved", str(error.exception))
        self.assertNotIn(SECOND, str(error.exception))

    def test_a_file_not_bound_to_the_verdict_posts_nothing(self):
        cases = [
            ([self.bound(), self.bound(SECOND, "A2")], "not an APPROVEd key"),     # a REJECTed label slipped in
            ([self.bound(), self.bound(SECOND, "C9")], "not an APPROVEd key"),     # a label nobody reviewed
            ([self.bound()], "1 APPROVEd label(s) of the verdict are missing"),    # an approved label left out
            ([self.bound(), self.bound(SECOND, "A1")], "used twice"),
            ([self.bound(), {**self.bound(SECOND, "B1"), "approver": "agent:checker"}], "the verdict's approver"),
            ([{**entry(), "approver": self.APPROVER}, self.bound(SECOND, "B1")], "with its review_key"),  # unbound
        ]
        for entries, message in cases:
            worker = FakeWorker()
            with self.subTest(message=message), self.assertRaises(ValueError) as error:
                labelling.approve_labels(self.file(entries), worker, self.verdict)
            self.assertIn(message, str(error.exception))
            self.assertEqual(worker.calls, [], "a file not bound to the verdict posts nothing")
            self.assertNotIn(FIRST, str(error.exception))

    def test_a_malformed_verdict_is_refused(self):
        cases = [
            ("A1 APPROVE\nB1 APPROVE\n", "exactly one"),
            ("A1 APPROVE\nA1 REJECT no\nBATCH 1 approver=x approved=1 rejected=1\n", "decided twice"),
            ("A1 REJECT\nBATCH 1 approver=x approved=0 rejected=1\n", "needs its reason"),
            ("A1 APPROVE\nBATCH 1 approver=x approved=2 rejected=0\n", "counts differ"),
            ("A1 APPROVE\nlooks fine to me\nBATCH 1 approver=x approved=1 rejected=0\n", "line 2"),
            ("A1 APPROVE\nBATCH 1 approver=-x approved=1 rejected=0\n", "usable agent name"),
        ]
        for text, message in cases:
            with self.subTest(message=message), self.assertRaises(ValueError) as error:
                labelling.read_verdict(text)
            self.assertIn(message, str(error.exception))

    def test_posting_without_a_verdict_is_refused(self):
        with self.assertRaises(ValueError) as error:
            labelling.approve_labels(self.file([entry()]), FakeWorker())
        self.assertIn("--verdict", str(error.exception))
        worker = FakeWorker()
        with redirect_stderr(io.StringIO()) as err, mock.patch.object(labelling, "job_worker", return_value=worker):
            self.assertEqual(labelling.main(["approve", str(self.file([entry()]))]), 2)
        self.assertIn("--verdict", err.getvalue())
        self.assertEqual(worker.calls, [])
        with redirect_stdout(io.StringIO()) as out, mock.patch.object(labelling, "job_worker", return_value=worker):
            code = labelling.main(["approve", str(self.file([self.bound(), self.bound(SECOND, "B1")])),
                                   "--verdict", str(self.verdict)])
        self.assertEqual(code, 0)
        self.assertEqual(json.loads(out.getvalue())["posted"], 2)


class LabellerKindTests(unittest.TestCase):
    def test_agent_approved_labels_are_their_own_kind(self):
        def lab(start, labeller):
            return {"started_at": f"2026-10-05T{start}:00Z", "ended_at": f"2026-10-05T{start}:30Z", "label": "transit",
                    "labeller": labeller}
        trip = LabelledTrip.from_row({"id": FIRST, "mmsi": 999000001, "source": "aisstream",
                                      "departed_at": "2026-10-05T09:00Z", "returned_at": "2026-10-05T13:00Z",
                                      "labels": [lab("10", "admin-1"), lab("11", "agent:proposer"),
                                                 lab("12", "agent-approved:checker")]})
        starts = {kind: [i.start for i in trip.intervals(kind)] for kind in ("admin", "agent", "agent-approved", "all")}
        self.assertEqual([len(starts[k]) for k in ("admin", "agent", "agent-approved", "all")], [1, 1, 1, 3])
        self.assertNotEqual(starts["admin"], starts["agent-approved"], "an agent-approved label never counts as an admin's")


if __name__ == "__main__":
    unittest.main()
