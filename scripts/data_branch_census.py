#!/usr/bin/env python3
"""Count restricted charter rows and sources across the staged snapshot, not just daily feeds."""
import argparse
import json
import os
from pathlib import Path
import sys


def counts(document):
    pending = [document]
    rows = sources = 0
    while pending:
        node = pending.pop()
        if isinstance(node, dict):
            rows += "boat" in node and isinstance(node.get("catches"), list)
            sources += node.get("kind") == "charter-reports"
            pending.extend(node.values())
        elif isinstance(node, list):
            pending.extend(node)
    return rows, sources


def walk_error(error):
    raise error


def census(root):
    if root.is_symlink() or not root.is_dir():
        raise ValueError("Expected a snapshot directory")
    files = files_with_rows = total_rows = total_sources = 0
    for directory, folders, names in os.walk(root, onerror=walk_error):
        if Path(directory) == root and ".git" in folders:
            folders.remove(".git")
        if any((Path(directory) / name).is_symlink() for name in folders + names):
            raise ValueError("Symlink in staged snapshot")
        for name in names:
            if not name.endswith(".json"):
                continue
            rows, sources = counts(json.loads((Path(directory) / name).read_bytes()))
            files += 1
            files_with_rows += rows > 0
            total_rows += rows
            total_sources += sources
    return files, files_with_rows, total_rows, total_sources


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("root", type=Path)
    args = parser.parse_args()
    try:
        files, with_rows, rows, sources = census(args.root)
    except (OSError, ValueError, RecursionError):
        print("Catch census failed: snapshot could not be fully checked.", file=sys.stderr)
        return 2
    print(f"json_files={files} files_with_report_rows={with_rows} total_report_rows={rows} charter_report_sources={sources}")
    return int(bool(rows or sources))


if __name__ == "__main__":
    sys.exit(main())
