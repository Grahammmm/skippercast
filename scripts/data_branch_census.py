#!/usr/bin/env python3
"""Count restricted charter rows, sources and health markers across the staged snapshot."""
import argparse
import json
import os
from pathlib import Path
import sys


CATCH_MARKER_PREFIXES = ("catches-", "charter_reports", "charter-reports")


def counts(document):
    """Count withheld source strings in both object keys and values."""
    pending = [document]
    rows = sources = health_markers = 0
    while pending:
        node = pending.pop()
        if isinstance(node, dict):
            rows += "boat" in node and isinstance(node.get("catches"), list)
            sources += node.get("kind") == "charter-reports"
            health_markers += "recent_report_days_ok" in node
            pending.extend(node)
            pending.extend(node.values())
        elif isinstance(node, list):
            pending.extend(node)
        elif isinstance(node, str) and node.startswith(CATCH_MARKER_PREFIXES):
            health_markers += 1
    return rows, sources, health_markers


def unique_object(pairs):
    """Refuse ambiguous objects rather than silently discarding earlier values."""
    node = dict(pairs)
    if len(node) != len(pairs):
        raise ValueError("Duplicate JSON object key")
    return node


def walk_error(error):
    raise error


def census(root):
    if root.is_symlink() or not root.is_dir():
        raise ValueError("Expected a snapshot directory")
    files = files_with_rows = total_rows = total_sources = total_health_markers = 0
    for directory, folders, names in os.walk(root, onerror=walk_error):
        if Path(directory) == root and ".git" in folders:
            folders.remove(".git")
        if any((Path(directory) / name).is_symlink() for name in folders + names):
            raise ValueError("Symlink in staged snapshot")
        for name in names:
            if not name.endswith(".json"):
                continue
            document = json.loads((Path(directory) / name).read_bytes(), object_pairs_hook=unique_object)
            rows, sources, health_markers = counts(document)
            files += 1
            files_with_rows += rows > 0
            total_rows += rows
            total_sources += sources
            total_health_markers += health_markers
    return files, files_with_rows, total_rows, total_sources, total_health_markers


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("root", type=Path)
    args = parser.parse_args()
    try:
        files, with_rows, rows, sources, health_markers = census(args.root)
    except (OSError, ValueError, RecursionError):
        print("Catch census failed: snapshot could not be fully checked.", file=sys.stderr)
        return 2
    print(f"json_files={files} files_with_report_rows={with_rows} total_report_rows={rows} "
          f"charter_report_sources={sources} withheld_health_markers={health_markers}")
    return int(bool(rows or sources or health_markers))


if __name__ == "__main__":
    sys.exit(main())
