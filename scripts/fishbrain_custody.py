#!/usr/bin/env python3
"""Validate a local-only research source manifest without printing its contents.

The manifest is written by the host custodian after inspecting the active
mirror, backup, sync and indexing policies. The top-level exclusion_evidence
applies to store. A source outside store requires source_scope with its own
canonical root and exclusion_evidence for that root. This validator checks
receipt structure and path coverage; it does not attest host policy itself.
"""

import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import stat


EXCLUSIONS = {"backup", "indexing", "mirror", "sync"}


def local_path(path: Path, *, directory: bool) -> Path:
    if not path.is_absolute() or path.resolve(strict=True) != path:
        raise ValueError("path must be absolute and canonical")
    if any(os.path.lexists(parent / ".git") for parent in (path, *path.parents)):
        raise ValueError("path is inside a checkout")
    info = path.stat()
    mode = 0o700 if directory else 0o600
    kind = stat.S_ISDIR if directory else stat.S_ISREG
    if not kind(info.st_mode) or info.st_uid != os.getuid() or stat.S_IMODE(info.st_mode) != mode:
        raise ValueError("path permissions or ownership are not private")
    if not directory and info.st_nlink != 1:
        raise ValueError("file has additional links")
    return path


def verify_exclusions(evidence: object) -> None:
    if (
        not isinstance(evidence, dict)
        or evidence.keys() != EXCLUSIONS
        or any(not isinstance(note, str) or not note.strip() for note in evidence.values())
    ):
        raise ValueError("an exclusion receipt is missing")


def verify(manifest: Path, store: Path) -> None:
    store = local_path(store, directory=True)
    if manifest.parent != store / "manifests":
        raise ValueError("manifest is not under the designated store")
    local_path(manifest.parent, directory=True)
    record = json.loads(local_path(manifest, directory=False).read_text(encoding="utf-8"))
    if (
        not isinstance(record, dict)
        or type(record.get("schema_version")) is not int
        or record["schema_version"] != 1
        or record.get("rights") != "internal-only"
        or record.get("surface_allowed") is not False
        or record.get("store") != str(store)
    ):
        raise ValueError("manifest has no matching internal store and rights")
    verify_exclusions(record.get("exclusion_evidence"))
    digest = record.get("sha256")
    name = record.get("source")
    if not isinstance(digest, str) or not re.fullmatch(r"[a-f0-9]{64}", digest) or not isinstance(name, str):
        raise ValueError("invalid source pin")
    source = local_path(Path(name), directory=False)
    if not source.is_relative_to(store):
        scope = record.get("source_scope")
        if not isinstance(scope, dict) or not isinstance(scope.get("root"), str):
            raise ValueError("source is outside the demonstrated exclusion scope")
        root = local_path(Path(scope["root"]), directory=True)
        verify_exclusions(scope.get("exclusion_evidence"))
        if not source.is_relative_to(root):
            raise ValueError("source is outside the demonstrated exclusion scope")
    with source.open("rb") as data:
        if hashlib.file_digest(data, "sha256").hexdigest() != digest:
            raise ValueError("source digest does not match")


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("manifest", type=Path)
    parser.add_argument("store", type=Path)
    args = parser.parse_args()
    try:
        verify(args.manifest, args.store)
    except (OSError, ValueError, RuntimeError):
        print("HOLD: local research custody validation failed")
        return 1
    print("PASS: local research receipt and source digest verified")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
