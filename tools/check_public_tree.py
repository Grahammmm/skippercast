#!/usr/bin/env python3
"""Report committed-tree privacy counts; findings never fail this check."""

from pathlib import Path

from host_identity import run


if __name__ == '__main__':
    raise SystemExit(run(Path(__file__).resolve().parents[1]))
