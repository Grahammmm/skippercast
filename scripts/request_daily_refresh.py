#!/usr/bin/env python3
"""Ask for a daily-data run when the published daily feed is getting old (AGE-5157).

GitHub starts the 04:17 Pacific schedule 3 to 23 hours late (median 9), so between code pushes the feed was over 6 hours
old in a third of the hourly checks (11-21 to 12-21), and one failed run left it a day old. Several of its sources (buoys,
water level, CDIP waves, river gauges) state a 6-hour limit. The hourly freshness workflow is dispatched on time, so it
runs this. Dispatched runs start at once.

Nothing is asked while a run is going or waiting, or within RETRY_HOURS of the last attempt, whatever became of it: a
provider that breaks the job is not asked every hour. The run reads main, so it also covers a push that was waiting.

Usage: request_daily_refresh.py [--dry-run]
"""
import argparse
from datetime import datetime, timedelta, timezone
import json
import os
import subprocess
import sys

if __package__:
    from .check_feed_freshness import feed_age, fetch_json, parse_time, public_url
else:
    from check_feed_freshness import feed_age, fetch_json, parse_time, public_url

WORKFLOW = "daily-data.yml"
FEED = "/feeds/data/latest.json"
# The check is hourly and a run takes about 11 minutes, so asking at 4.5 h keeps the feed under 6 h.
REFRESH_HOURS = 4.5
RETRY_HOURS = 3


def decide(age, runs, now):
    """(ask, reason). `age` is the published feed's age, or None when it could not be read; `runs` are the newest runs."""
    if age is not None and age < timedelta(hours=REFRESH_HOURS):
        return False, f"the daily feed is {age.total_seconds() / 3600:.1f} h old"
    if any(run["status"] != "completed" for run in runs):
        return False, "a daily run is already going or waiting"
    started = [parse_time(run["createdAt"]) for run in runs]
    if None in started:
        return False, "GitHub gave a run without a start time"
    if started and now - max(started) < timedelta(hours=RETRY_HOURS):
        return False, f"the last run started under {RETRY_HOURS} h ago and did not renew the feed"
    old = "could not be read" if age is None else f"is {age.total_seconds() / 3600:.1f} h old"
    return True, f"the daily feed {old}"


def gh(*args):
    return subprocess.run(["gh", *args], check=True, capture_output=True, text=True, timeout=60).stdout


def main(argv=None, fetch=fetch_json, runner=gh, now=None):
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--dry-run", action="store_true", help="say what would be done; start nothing")
    args = parser.parse_args(argv)
    now = now or datetime.now(timezone.utc)
    try:
        age = feed_age(fetch(public_url(path=FEED)), now)
    except Exception as error:  # network, HTTP, JSON or a feed without a time: its age is unknown, which is not fresh
        print(f"Daily feed age unknown: {error}")
        age = None
    # Without the run list there is no telling a stalled feed from one being renewed, so a failure here stops the step.
    runs = json.loads(runner("run", "list", "--workflow", WORKFLOW, "--limit", "20", "--json", "status,createdAt"))
    ask, reason = decide(age, runs, now)
    if ask and not args.dry_run:
        runner("workflow", "run", WORKFLOW, "--ref", "main")
    message = f"{'Asked for' if ask else 'No'} daily refresh: {reason}." + (" (dry run)" if ask and args.dry_run else "")
    print(message)
    if ask and os.environ.get("GITHUB_STEP_SUMMARY"):
        with open(os.environ["GITHUB_STEP_SUMMARY"], "a", encoding="utf-8") as summary:
            summary.write(message + "\n")
    return 0


if __name__ == "__main__":
    sys.exit(main())
