"""scripts/request_daily_refresh.py (AGE-5157): an old daily feed gets one new run, and a broken one is not hammered."""
from datetime import datetime, timedelta, timezone
import json
import os
from pathlib import Path
import re
import subprocess
import tempfile
import unittest
from unittest import mock

from scripts import request_daily_refresh as refresh
from tests._support import ROOT

NOW = datetime(2026, 12, 21, 12, 52, tzinfo=timezone.utc)
REQUEST = ("workflow", "run", "daily-data.yml", "--ref", "main", "-f", "only_if_due=true")
RAN = [{"name": "refresh", "conclusion": "cancelled"}]  # whatever became of it: this one timed out
LEFT_OUT = [{"name": "due", "conclusion": "success"}, {"name": "refresh", "conclusion": "skipped"}]
REPLACED = []  # GitHub lists no jobs for a run that was replaced while it waited


def stamp(hours):
    return (NOW - timedelta(hours=hours)).strftime("%Y-%m-%dT%H:%M:%SZ")


class GitHub:
    """The daily runs as `gh` shows them. `between` holds what happens right after the next look at the list."""

    def __init__(self, *runs):
        self.runs, self.requests, self.between = [], [], []
        for run in runs:
            self.add(*run)

    def add(self, hours, status="completed", event="schedule", jobs=RAN, started=None):
        """A run created `hours` ago. Its jobs started then too, or `started` hours ago if it had to wait its turn."""
        started = hours if started is None else started
        self.runs.append({"databaseId": 100 + len(self.runs), "event": event, "status": status,
                          "createdAt": stamp(hours), "updatedAt": stamp(max(0, started - 0.2)),
                          "jobs": [{**job, "startedAt": stamp(started)} for job in jobs]})
        return self.runs[-1]

    def __call__(self, *args):
        if args[0] == "workflow":
            self.requests.append(args)
            return ""
        if args[1] == "view":
            run, = (run for run in self.runs if str(run["databaseId"]) == args[2])
            return json.dumps({"jobs": run["jobs"]})
        shown = json.dumps([{key: run[key] for key in args[-1].split(",")} for run in reversed(self.runs)])
        while self.between:
            self.between.pop()()
        return shown


class RequestDailyRefreshTests(unittest.TestCase):
    def requests(self, feed_hours, *runs, argv=(), github=None):
        """The real main(): what the public feed says, what GitHub lists, and the runs it then asks for."""
        github = github or GitHub(*runs)

        def fetch(url):
            self.assertTrue(url.endswith("/feeds/data/latest.json"), url)
            if isinstance(feed_hours, Exception):
                raise feed_hours
            return {"published_at": stamp(feed_hours)} if feed_hours is not None else {"sources": {}}
        self.assertEqual(refresh.main(list(argv), fetch, github, NOW), 0)
        return github.requests

    def confirmed(self, github, own):
        """The requested run's own question, asked when its turn has come, as the workflow reads the answer."""
        with tempfile.TemporaryDirectory() as directory:
            output = Path(directory) / "output"
            with mock.patch.dict(os.environ, GITHUB_RUN_ID=str(own["databaseId"]), GITHUB_OUTPUT=str(output)):
                self.assertEqual(refresh.main(["--confirm"], self.fail, github, NOW), 0)
            self.assertEqual(github.requests, [])
            return {"due=true\n": True, "due=false\n": False}[output.read_text(encoding="utf-8")]

    def test_an_old_feed_asks_for_one_run_on_main(self):
        self.assertEqual(self.requests(4.6, (30,), (4.8,)), [REQUEST])
        self.assertEqual(self.requests(4.4, (4.8,)), [])
        self.assertEqual(self.requests(30), [REQUEST])

    def test_a_run_going_or_waiting_is_left_alone(self):
        for status in ("in_progress", "queued", "pending", "waiting", "requested"):
            with self.subTest(status=status):
                self.assertEqual(self.requests(8, (6, status), (5,)), [])

    def test_a_failing_job_is_retried_every_three_hours_only(self):
        self.assertEqual(self.requests(20, (12,), (2.9,)), [])
        self.assertEqual(self.requests(20, (3.1,)), [REQUEST])

    def test_the_three_hours_run_from_the_refresh_not_from_when_its_run_was_created(self):
        # The run waited in the queue: created outside the three hours, but it read the providers inside them.
        github = GitHub((9,))
        github.add(3.1, started=0.3)
        self.assertEqual(self.requests(9, github=github), [])
        self.assertFalse(self.confirmed(github, github.add(0, "in_progress", "workflow_dispatch", [])))
        # It waited, and that was long enough ago. It ended 2.9 hours ago, but it asked the providers before that.
        github = GitHub((9,))
        github.add(6, started=3.1)
        self.assertEqual(self.requests(9, github=github), [REQUEST])
        github.requests.clear()
        self.assertTrue(self.confirmed(github, github.add(0, "in_progress", "workflow_dispatch", [])))

    def test_a_refresh_without_a_start_time_starts_nothing(self):
        github = GitHub((9,), (1,))
        github.runs[-1]["jobs"][0]["startedAt"] = None
        self.assertEqual(self.requests(9, github=github), [])
        self.assertFalse(self.confirmed(github, github.add(0, "in_progress", "workflow_dispatch", [])))

    def test_only_a_run_that_reached_its_refresh_counts_as_an_attempt(self):
        self.assertEqual(self.requests(20, (12,), (2, "completed", "workflow_dispatch", LEFT_OUT)), [REQUEST])
        self.assertEqual(self.requests(20, (2.5,), (2, "completed", "workflow_dispatch", LEFT_OUT)), [])

    def test_a_feed_that_cannot_be_read_counts_as_old_under_the_same_limits(self):
        # A time days ahead is a clock error, not a fresh feed: it would hold off every refresh until that day came.
        for unreadable in (OSError("503"), None, -72, -0.2):
            with self.subTest(unreadable=unreadable):
                self.assertEqual(self.requests(unreadable, (5,)), [REQUEST])
                self.assertEqual(self.requests(unreadable, (1,)), [])
        self.assertEqual(self.requests(-0.1, (5,)), [])  # the freshness check forgives ten minutes

    def test_an_unknown_run_list_starts_nothing(self):
        def gh(*args):
            if args[0] == "run":
                raise subprocess.CalledProcessError(1, "gh")
            self.fail("started a run without knowing whether one was going")
        with self.assertRaises(subprocess.CalledProcessError):
            self.requests(9, github=gh)
        with mock.patch.dict(os.environ, GITHUB_RUN_ID="1"), self.assertRaises(subprocess.CalledProcessError):
            refresh.main(["--confirm"], self.fail, gh, NOW)

    def test_a_run_that_starts_between_the_look_and_the_request_leaves_the_requested_one_nothing_to_do(self):
        for event in ("schedule", "push"):
            with self.subTest(event=event):
                github = GitHub((9,))
                github.between.append(lambda: github.add(0, "in_progress", event))
                self.assertEqual(self.requests(9, github=github), [REQUEST])  # both are now accepted
                github.requests.clear()
                own = github.add(0, "in_progress", "workflow_dispatch", [])
                github.runs[1]["status"] = "completed"  # the requested run waited for it
                self.assertFalse(self.confirmed(github, own))

    def test_a_requested_run_goes_ahead_when_nothing_else_did(self):
        github = GitHub((9,))
        self.assertTrue(self.confirmed(github, github.add(0, "in_progress", "workflow_dispatch", [])))

    def test_a_requested_run_makes_way_for_one_waiting_behind_it(self):
        github = GitHub((9,))
        own = github.add(0.1, "in_progress", "workflow_dispatch", [])
        github.add(0, "pending", "push")
        self.assertFalse(self.confirmed(github, own))

    def test_a_requested_run_delivers_the_push_it_replaced(self):
        # One run was going and a second push was waiting. The request took that push's place, so nobody else runs its code.
        github = GitHub((9,), (0.1, "completed", "push"), (0.05, "completed", "push", REPLACED))
        self.assertTrue(self.confirmed(github, github.add(0, "in_progress", "workflow_dispatch", [])))
        # A push replaced by a newer push that did run is already delivered.
        github = GitHub((0.2, "completed", "push", REPLACED), (0.1, "completed", "push"))
        self.assertFalse(self.confirmed(github, github.add(0, "in_progress", "workflow_dispatch", [])))

    def test_a_dry_run_starts_nothing(self):
        self.assertEqual(self.requests(9, (9,), argv=["--dry-run"]), [])

    def test_the_hourly_check_runs_it_and_may_dispatch(self):
        workflow = (ROOT / ".github/workflows/feed-freshness.yml").read_text(encoding="utf-8")
        step = re.search(r"- name: Ask for a daily refresh.*?(?=\n      (?:#|- ))", workflow, re.S)[0]
        self.assertIn("run: python scripts/request_daily_refresh.py", step)
        self.assertIn("GH_TOKEN: ${{ github.token }}", step)
        self.assertIn("if: always()", step)  # the live-loop step before it must not be able to skip it
        self.assertIn("continue-on-error: true", step)  # a refused dispatch must not hide the alarms that follow
        self.assertRegex(workflow, r"(?m)^  actions: write$")

    def test_the_daily_workflow_asks_again_inside_its_own_queue(self):
        import yaml

        workflow = yaml.safe_load((ROOT / ".github/workflows" / refresh.WORKFLOW).read_text(encoding="utf-8"))
        self.assertEqual(workflow["concurrency"], {"group": "daily-fishing-evidence", "cancel-in-progress": False})
        self.assertIn("only_if_due", workflow[True]["workflow_dispatch"]["inputs"])  # YAML reads the key `on` as true
        due, job = workflow["jobs"]["due"], workflow["jobs"][refresh.JOB]
        self.assertEqual(due["if"], "github.ref == 'refs/heads/main' && inputs.only_if_due")
        self.assertEqual(due["permissions"], {"contents": "read", "actions": "read"})
        self.assertEqual(due["steps"][-1]["run"], "python3 scripts/request_daily_refresh.py --confirm")
        self.assertEqual(due["outputs"]["due"], "${{ steps.%s.outputs.due }}" % due["steps"][-1]["id"])
        # A push, the schedule and a run started by hand skip the question. A question that failed is not a yes.
        self.assertEqual(job["needs"], "due")
        self.assertIn("(needs.due.result == 'skipped' || needs.due.outputs.due == 'true')", job["if"])
        self.assertIn("!cancelled()", job["if"])


if __name__ == "__main__":
    unittest.main()
