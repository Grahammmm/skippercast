"""scripts/request_daily_refresh.py (AGE-5157): an old daily feed gets one new run, and a broken one is not hammered."""
from datetime import datetime, timedelta, timezone
import json
import re
import subprocess
import unittest

from scripts import request_daily_refresh as refresh
from tests._support import ROOT

NOW = datetime(2026, 12, 21, 12, 52, tzinfo=timezone.utc)


def stamp(hours):
    return (NOW - timedelta(hours=hours)).strftime("%Y-%m-%dT%H:%M:%SZ")


class RequestDailyRefreshTests(unittest.TestCase):
    def dispatches(self, feed_hours, runs, *argv):
        """The real main(): what the public feed says, what GitHub lists, and the runs it then starts."""
        calls = []

        def fetch(url):
            self.assertTrue(url.endswith("/feeds/data/latest.json"), url)
            if isinstance(feed_hours, Exception):
                raise feed_hours
            return {"published_at": stamp(feed_hours)} if feed_hours is not None else {"sources": {}}

        def gh(*args):
            calls.append(args)
            return json.dumps([{"status": status, "createdAt": stamp(hours)} for hours, status in runs]) if args[0] == "run" else ""
        self.assertEqual(refresh.main(list(argv), fetch, gh, NOW), 0)
        return [call for call in calls if call[0] == "workflow"]

    def test_an_old_feed_asks_for_one_run_on_main(self):
        self.assertEqual(self.dispatches(4.6, [(4.8, "completed"), (30, "completed")]),
                         [("workflow", "run", "daily-data.yml", "--ref", "main")])
        self.assertEqual(self.dispatches(4.4, [(4.8, "completed")]), [])
        self.assertEqual(len(self.dispatches(30, [])), 1)

    def test_a_run_going_or_waiting_is_left_alone(self):
        for status in ("in_progress", "queued", "pending", "waiting", "requested"):
            with self.subTest(status=status):
                self.assertEqual(self.dispatches(8, [(5, "completed"), (6, status)]), [])

    def test_a_failing_job_is_retried_every_three_hours_only(self):
        self.assertEqual(self.dispatches(20, [(2.9, "completed"), (12, "completed")]), [])
        self.assertEqual(self.dispatches(20, [(12, "completed"), (2.9, "completed")]), [])  # whatever the list order
        self.assertEqual(len(self.dispatches(20, [(3.1, "completed")])), 1)

    def test_a_feed_that_cannot_be_read_counts_as_old_under_the_same_limits(self):
        for unreadable in (OSError("503"), None):
            with self.subTest(unreadable=unreadable):
                self.assertEqual(len(self.dispatches(unreadable, [(5, "completed")])), 1)
                self.assertEqual(self.dispatches(unreadable, [(1, "completed")]), [])

    def test_an_unknown_run_list_starts_nothing(self):
        def gh(*args):
            if args[0] == "run":
                raise subprocess.CalledProcessError(1, "gh")
            self.fail("started a run without knowing whether one was going")
        with self.assertRaises(subprocess.CalledProcessError):
            refresh.main([], lambda _url: {"published_at": stamp(9)}, gh, NOW)

    def test_a_dry_run_starts_nothing(self):
        self.assertEqual(self.dispatches(9, [(9, "completed")], "--dry-run"), [])

    def test_the_hourly_check_runs_it_and_may_dispatch(self):
        workflow = (ROOT / ".github/workflows/feed-freshness.yml").read_text(encoding="utf-8")
        step = re.search(r"- name: Ask for a daily refresh.*?(?=\n      (?:#|- ))", workflow, re.S)[0]
        self.assertIn("run: python scripts/request_daily_refresh.py", step)
        self.assertIn("GH_TOKEN: ${{ github.token }}", step)
        self.assertIn("if: always()", step)  # the live-loop step before it must not be able to skip it
        self.assertIn("continue-on-error: true", step)  # a refused dispatch must not hide the alarms that follow
        self.assertRegex(workflow, r"(?m)^  actions: write$")
        self.assertRegex((ROOT / ".github/workflows" / refresh.WORKFLOW).read_text(encoding="utf-8"), r"(?m)^  workflow_dispatch:$")


if __name__ == "__main__":
    unittest.main()
