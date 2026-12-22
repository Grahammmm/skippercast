#!/usr/bin/env python3
"""Raise a stale published feed to the team once, then age it (SC-LAUNCH-6).

Reads the `stale_feeds` events that scripts/check_feed_freshness.py --report writes (one per stale feed, never one
per missing record) and keeps one GitHub issue per feed per staleness event, labelled `feed-stale`:

  * first seen  -> the issue is opened. Its body is the one alert line: feed name, last successful publish, how late.
  * still stale -> one comment `still: N h ...` per STILL_HOURS since the issue opened, never one per hourly check.
                   A second pass inside the same interval changes nothing (the comments are the state).
  * changed     -> only the app event, which covers every region in one issue: one comment `changed: ...` as soon as
                   the regions or what they lack change.
  * recovered   -> the issue is closed with a comment saying how long the feed was stale.
  * unknown     -> a crashed check (or a stale report naming no feed) opens one `freshness-check` issue and leaves
                   every per-feed issue open: not knowing is not a recovery.

Same shape as the ops host's bin/unitfeed.py + bin/alertowner.py (modes/ALERTS.log: one line when first seen, a
`still: N h` line on a fixed interval, a closed line). Runs from the hourly Live feed freshness workflow
(.github/workflows/feed-freshness.yml); it replaces that workflow's old "comment the whole message every hour" and
"close everything" stale-feed steps. The issue lands in the repository's notifications: the owner and anyone
watching the repo see it.

Usage: feed_stale_alert.py --report FILE [--stale true|false] [--dry-run]
"""
import argparse
from datetime import datetime, timezone
import json
import math
import re
from pathlib import Path
import subprocess
import sys

LABEL = "feed-stale"
TITLE = "Published feed is stale: "
UNKNOWN_TITLE = "Feed freshness unknown: "
CHECK_TITLE = "Feed freshness check could not confirm results"
STILL_HOURS = 6
RUNBOOK = "docs/operations/runbooks/feed-stale.md"
CHECK_FEED = "freshness-check"  # sentinel feed: the check crashed or named no feed, so per-feed freshness is unknown
STILL_RE = re.compile(r"still: (\d+) h\b")


def parse(stamp):
    return datetime.fromisoformat(stamp.replace("Z", "+00:00"))


def describe(event):
    """Describe measured lateness or explain why freshness is unknown."""
    feed = event["feed"]
    if feed == CHECK_FEED:
        return "The check did not finish or reported a stale feed without naming it. Feed freshness is unknown."
    if event.get("says"):  # the app event: it has no publish time, and says itself what is missing where
        return event["says"]
    if event.get("last_published") is None:
        reason = f" Reason: {event['reason']}" if event.get("reason") else ""
        return f"Could not read the last publish time for {feed}.{reason}"
    return (f"STALE {feed}: last published {event['last_published']} ({event['age_hours']:.1f} h ago), "
            f"{event['late_hours']:.1f} h past its {event['limit_hours']:g} h limit.")


def still_line(event, opened_hours):
    return f"still: {opened_hours:d} h - {describe(event)}"


def app_state(text):
    """The region lines of an app event without their numbers, which change every hour. Empty: the app could not be checked."""
    return sorted(re.sub(r"\d+", "#", line.rstrip()) for line in text.splitlines() if re.match(r"- [a-z0-9-]+: ", line))


def last_said(issue):
    """The newest text this script put on the issue: its last `still:` or `changed:` comment, else the body."""
    ours = [c["body"] for c in issue.get("comments", []) if c.get("body", "").startswith(("still: ", "changed: "))]
    return ours[-1] if ours else issue.get("body") or ""


def last_still_hours(issue):
    """The latest interval already reported on the issue (the largest N among its `still: N h` comments), or 0.
    Tracking the interval, not the comment count, keeps a pass idempotent after a skipped interval."""
    sent = [0]
    for comment in issue.get("comments", []):
        match = STILL_RE.match(comment.get("body", ""))
        if match:
            sent.append(int(match.group(1)))
    return max(sent)


def issue_feed(title):
    """Read the stable feed identity from either title form; legacy titles have none."""
    if title == CHECK_TITLE:
        return CHECK_FEED
    for prefix in (TITLE, UNKNOWN_TITLE):
        if title.startswith(prefix):
            return title[len(prefix):]
    return None


def plan(events, issues, now, still_hours=STILL_HOURS):
    """Decide the actions for one pass. events: stale_feeds list; issues: open feed-stale issues
    [{number, title, body, createdAt, comments: [{body}]}]. Returns [("create"|"comment"|"close", payload...)].

    When the only event is the CHECK_FEED sentinel the check did not say which feeds are fresh, so freshness is
    unknown: existing per-feed issues stay open (an unknown is not a recovery)."""
    unknown = any(e["feed"] == CHECK_FEED for e in events)
    identified = [(issue_feed(i["title"]), i) for i in issues]
    by_feed = {feed: i for feed, i in identified if feed is not None}
    actions, wanted = [], set()
    for event in events:
        feed = event["feed"]
        wanted.add(feed)
        issue = by_feed.get(feed)
        if issue is None:
            if feed == CHECK_FEED:
                title = CHECK_TITLE
            else:
                known = event.get("last_published") is not None or event.get("known")
                title = (TITLE if known else UNKNOWN_TITLE) + feed
            actions.append(("create", title, describe(event)))
            continue
        opened = (now - parse(issue["createdAt"])).total_seconds() / 3600
        due_hours = math.floor(opened / still_hours) * still_hours
        if due_hours > last_still_hours(issue):
            actions.append(("comment", issue["number"], still_line(event, due_hours)))
        elif event.get("says") and app_state(event["says"]) != app_state(last_said(issue)):
            actions.append(("comment", issue["number"], f"changed: {event['says']}"))
    for feed, issue in identified:
        if feed in wanted:
            continue
        if feed is None:
            actions.append(("close", issue["number"], "Replaced by one issue per stale feed (SC-LAUNCH-6)."))
        elif unknown:
            continue
        elif feed == CHECK_FEED:
            actions.append(("close", issue["number"], "Recovered: the freshness check ran and named every stale feed."))
        else:
            hours = (now - parse(issue["createdAt"])).total_seconds() / 3600
            actions.append(("close", issue["number"], f"Recovered: published again after about {hours:.0f} h of alerts."))
    return actions


def gh(*args, **kw):
    return subprocess.run(["gh", *args], check=True, capture_output=True, text=True, **kw).stdout


def open_issues(runner=gh):
    return json.loads(runner("issue", "list", "--label", LABEL, "--state", "open", "--limit", "100",
                             "--json", "number,title,body,createdAt,comments"))


def apply(actions, runner=gh):
    for action in actions:
        if action[0] == "create":
            body = f"{action[2]}\n\nThis issue is the alert: it is not repeated every hour. A `still: N h` comment follows " \
                   f"every {STILL_HOURS} h while the feed stays stale, and the issue closes when it publishes again.\n\n" \
                   f"Runbook: {RUNBOOK}"
            runner("issue", "create", "--label", LABEL, "--title", action[1], "--body", body)
        elif action[0] == "comment":
            runner("issue", "comment", str(action[1]), "--body", action[2])
        else:
            runner("issue", "close", str(action[1]), "--comment", action[2])


def load_events(path, stale_flag):
    """stale_feeds from the report. A check that crashed before writing one (stale flag true, no events) still
    alerts, as a single `freshness-check` event: fail closed, never silent."""
    try:
        report = json.loads(Path(path).read_text())
        if not isinstance(report, dict) or not isinstance(report.get("stale"), bool) \
                or not isinstance(report.get("stale_feeds"), list):
            raise ValueError("report envelope needs a boolean `stale` and a list `stale_feeds`")
        events, stale = report["stale_feeds"], report["stale"]
    except (OSError, ValueError, RecursionError):  # RecursionError: report JSON nested past the decoder limit
        events, stale = [], stale_flag == "true"
    if stale and not events:
        events = [{"feed": CHECK_FEED, "last_published": None,
                   "reason": "the freshness check crashed or reported stale without naming a feed"}]
    return events


def main(argv=None, runner=gh, now=None):
    parser = argparse.ArgumentParser(description=(__doc__ or "").splitlines()[0])
    parser.add_argument("--report", required=True)
    parser.add_argument("--stale", default="false", choices=["true", "false"], help="used only when the report is unreadable")
    parser.add_argument("--dry-run", action="store_true")
    args = parser.parse_args(argv)
    actions = plan(load_events(args.report, args.stale), open_issues(runner), now or datetime.now(timezone.utc))
    for action in actions:
        print(" | ".join(str(part) for part in action))
    if not args.dry_run:
        apply(actions, runner)
    print(f"feed_stale_alert: {len(actions)} action(s)")
    return 0


if __name__ == "__main__":
    sys.exit(main())
