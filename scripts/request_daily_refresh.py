#!/usr/bin/env python3
"""Ask for a daily-data run when the published daily feed is getting old (AGE-5157).

GitHub starts the 04:17 Pacific schedule 3 to 23 hours late (median 9), so between code pushes the feed was over 6 hours
old in a third of the hourly checks (11-21 to 12-21), and one failed run left it a day old. Several of its sources (buoys,
water level, CDIP waves, river gauges) state a 6-hour limit. The hourly freshness workflow is dispatched on time, so it
runs this. Dispatched runs start at once.

Nothing is asked while a run is going or waiting, or within RETRY_HOURS of the last attempt, whatever became of it: a
provider that breaks the job is not asked every hour.

A push or the schedule can start a run between that decision and the request. Daily runs go one at a time, so the
requested run asks again with --confirm once its turn has come, before it reads any provider, and leaves the refresh out
if another run went first. The schedule and code pushes never ask; they always refresh.

Usage: request_daily_refresh.py [--dry-run | --confirm]
"""
import argparse
from datetime import datetime, timedelta, timezone
import json
import os
import subprocess
import sys

if __package__:
    from .check_feed_freshness import FUTURE_TOLERANCE, feed_age, fetch_json, parse_time, public_url
else:
    from check_feed_freshness import FUTURE_TOLERANCE, feed_age, fetch_json, parse_time, public_url

WORKFLOW = "daily-data.yml"
JOB = "refresh"  # the job in it that reads the providers
FEED = "/feeds/data/latest.json"
# The check is hourly and a run takes about 11 minutes, so asking at 4.5 h keeps the feed under 6 h.
REFRESH_HOURS = 4.5
RETRY_HOURS = 3


def gh(*args):
    return subprocess.run(["gh", *args], check=True, capture_output=True, text=True, timeout=60).stdout


def attempted(run, runner):
    """Whether this finished run got as far as its refresh. GitHub lists no jobs for a run that was replaced while it
    waited, and shows the job as skipped in a run that left the refresh out."""
    jobs = json.loads(runner("run", "view", str(run["databaseId"]), "--json", "jobs"))["jobs"]
    return any(job["name"] == JOB and job["conclusion"] != "skipped" for job in jobs)


def allowed(now, runner, own=None):
    """(yes, reason): whether one more refresh keeps to the limits, judged by every daily run except `own`."""
    # Without the run list there is no telling a stalled feed from one being renewed, so a failure here stops the step.
    listed = json.loads(runner("run", "list", "--workflow", WORKFLOW, "--limit", "20",
                               "--json", "databaseId,event,status,createdAt"))
    runs = [run for run in listed if str(run["databaseId"]) != own]
    if any(run["status"] != "completed" for run in runs):
        return False, "a daily run is already going or waiting"
    if any(parse_time(run["createdAt"]) is None for run in runs):
        return False, "GitHub gave a run without a start time"
    recent = [run for run in runs if now - parse_time(run["createdAt"]) < timedelta(hours=RETRY_HOURS)]
    replaced_push = False
    for run in sorted(recent, key=lambda run: run["databaseId"], reverse=True):
        if attempted(run, runner):
            if replaced_push:
                return True, "a code change that was waiting for its turn never ran"
            return False, f"the last run started under {RETRY_HOURS} h ago"
        # GitHub keeps one waiting run, so a request can replace a push that was waiting. Its code still has to run.
        replaced_push = replaced_push or run["event"] == "push"
    return True, f"no refresh started in the last {RETRY_HOURS} h"


def published_age(fetch, now):
    """The published feed's age, or None when it cannot be known, which is not fresh."""
    try:
        age = feed_age(fetch(public_url(path=FEED)), now)
        if age < -FUTURE_TOLERANCE:  # the freshness check's own rule: such a time says nothing about the feed
            raise ValueError("published in the future (clock or stamp error)")
        return age
    except Exception as error:  # network, HTTP, JSON or a feed without a usable time
        print(f"Daily feed age unknown: {error}")
        return None


def tell(variable, line):
    """Add a line to one of the files GitHub gives a step."""
    if os.environ.get(variable):
        with open(os.environ[variable], "a", encoding="utf-8") as sink:
            sink.write(line + "\n")


def main(argv=None, fetch=fetch_json, runner=gh, now=None):
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--dry-run", action="store_true", help="say what would be done; start nothing")
    mode.add_argument("--confirm", action="store_true", help="inside a requested run: is its refresh still due?")
    args = parser.parse_args(argv)
    now = now or datetime.now(timezone.utc)
    if args.confirm:
        due, reason = allowed(now, runner, own=os.environ["GITHUB_RUN_ID"])
        message = f"This refresh is {'still due' if due else 'left out'}: {reason}."
        print(message)
        tell("GITHUB_OUTPUT", f"due={str(due).lower()}")
        tell("GITHUB_STEP_SUMMARY", message)
        return 0
    age = published_age(fetch, now)
    reason = "the daily feed " + ("could not be read" if age is None else f"is {age.total_seconds() / 3600:.1f} h old")
    ask = age is None or age >= timedelta(hours=REFRESH_HOURS)
    if ask:
        ask, limit = allowed(now, runner)
        reason += f", {limit}"
    if ask and not args.dry_run:
        runner("workflow", "run", WORKFLOW, "--ref", "main", "-f", "only_if_due=true")
    message = f"{'Asked for' if ask else 'No'} daily refresh: {reason}." + (" (dry run)" if ask and args.dry_run else "")
    print(message)
    if ask:
        tell("GITHUB_STEP_SUMMARY", message)
    return 0


if __name__ == "__main__":
    sys.exit(main())
