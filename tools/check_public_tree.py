#!/usr/bin/env python3
"""Blocking committed-tree privacy scan: exit 1 on any finding (counts only, never the matching text)."""

from pathlib import Path

from host_identity import run


if __name__ == '__main__':
    raise SystemExit(run(Path(__file__).resolve().parents[1], fail_on_match=True))
