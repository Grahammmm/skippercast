#!/usr/bin/env python3
"""Apply the daily-feed shape of server/catch-boundary.ts before publication."""
import argparse
import json
import os
from pathlib import Path
import re
import sys
import tempfile

DAILY = re.compile(r"(?:regions/[a-z0-9-]+/)?(?:latest|history/\d{4}-\d{2}-\d{2})\.json")


def catch_source(ident, value):
    return ident.startswith("catches-") or (isinstance(value, dict) and value.get("kind") == "charter-reports")


def without_catch(feed):
    if not isinstance(feed, dict):
        raise ValueError("Daily feed is not an object")
    rows = sum(len(feed[k]) for k in ("reports", "report_ports") if isinstance(feed.get(k), list))
    out = dict(feed)
    out["reports"] = []
    out["report_ports"] = []
    out.pop("charter_reports", None)
    removed = 0
    if isinstance(feed.get("sources"), dict):
        keep = {k: v for k, v in feed["sources"].items() if not catch_source(k, v)}
        removed = len(feed["sources"]) - len(keep)
        out["sources"] = keep
    if isinstance(feed.get("health"), dict):
        health = dict(feed["health"])
        health.pop("recent_report_days_ok", None)
        if isinstance(health.get("issues"), list):
            health["issues"] = [i for i in health["issues"] if not (isinstance(i, str) and i.startswith("catches-"))]
        out["health"] = health
    return out, rows, removed


def scrub(root):
    if root.is_symlink() or not root.is_dir():
        raise ValueError("Expected a snapshot directory")
    changed = rows = sources = 0
    paths = (list(root.glob("latest.json")) + list(root.glob("history/*.json"))
             + list(root.glob("regions/*/latest.json")) + list(root.glob("regions/*/history/*.json")))
    # Interruption leaves each file intact or fully rewritten. Temp files live outside the published tree.
    with tempfile.TemporaryDirectory(dir=root.parent) as scratch:
        temp = Path(scratch) / "feed.json"
        for path in sorted(paths):
            relative = path.relative_to(root)
            if not DAILY.fullmatch(relative.as_posix()):
                continue
            if any(p.is_symlink() for p in (path, *relative_parents(root, relative))):
                raise ValueError("Symlink in daily feed path")
            feed = json.loads(path.read_bytes())
            clean, count, removed = without_catch(feed)
            if clean != feed:
                temp.write_text(json.dumps(clean, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
                os.replace(temp, path)
                changed += 1
                rows += count
                sources += removed
    return changed, rows, sources


def relative_parents(root, relative):
    return (root / parent for parent in relative.parents if parent != Path('.'))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("root", type=Path)
    args = parser.parse_args()
    try:
        changed, rows, sources = scrub(args.root)
    except (OSError, ValueError, RecursionError):
        print("Catch withholding failed: snapshot could not be safely rewritten.", file=sys.stderr)
        return 2
    print(f"files_changed={changed} rows_removed={rows} sources_removed={sources}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
