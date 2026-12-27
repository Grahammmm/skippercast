"""The root conftest refuses host-archive reads from a test without the host_archive marker."""
from pathlib import Path

import pytest


def test_an_unmarked_test_cannot_open_a_host_archive_path(tmp_path):
    probe = 'synthetic-denial-probe.json'
    archive = Path.home() / 'skippercast-data/2026-10-07-pge-south/outputs'
    alias = tmp_path / 'archive'
    alias.symlink_to(archive, target_is_directory=True)
    for path in (archive / probe, alias / probe, Path.home() / 'agent-work/t08a' / probe):
        for read in (open, Path.read_bytes):
            with pytest.raises(AssertionError, match='host archive access requires'):
                read(path)
