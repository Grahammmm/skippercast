"""Exercise the local custody CLI with fabricated CSV bytes."""

import hashlib
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

from tests._support import ROOT


class FishBrainCustodyTests(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory())).resolve()
        self.store = self.root / "private"
        self.store.mkdir(mode=0o700)
        manifests = self.store / "manifests"
        manifests.mkdir(mode=0o700)
        self.source = self.root / "example.csv"
        self.source.write_bytes(b"species,count\nSynthetic Fish,2\n")
        self.source.chmod(0o600)
        self.path = manifests / "local.json"
        self.record = {
            "schema_version": 1,
            "rights": "internal-only",
            "surface_allowed": False,
            "store": str(self.store),
            "exclusion_evidence": {key: "synthetic fixture" for key in ("backup", "indexing", "mirror", "sync")},
            "source": str(self.source),
            "sha256": hashlib.sha256(self.source.read_bytes()).hexdigest(),
        }

    def run_gate(self, code):
        self.path.write_text(json.dumps(self.record), encoding="utf-8")
        self.path.chmod(0o600)
        run = subprocess.run(
            [sys.executable, str(ROOT / "scripts/fishbrain_custody.py"), str(self.path), str(self.store)],
            capture_output=True, text=True, check=False,
        )
        self.assertEqual(run.returncode, code, run.stderr + run.stdout)
        self.assertNotIn(str(self.source), run.stderr + run.stdout)
        self.assertNotIn("Synthetic Fish", run.stderr + run.stdout)

    def test_pinned_source_passes_then_replacement_is_refused(self):
        # A different file at the same path cannot inherit the original admission.
        self.run_gate(0)
        self.source.write_bytes(b"species,count\nSynthetic Fish,3\n")
        self.run_gate(1)

    def test_missing_exclusion_and_surface_permission_are_refused(self):
        # Owner-only permissions do not, by themselves, keep an artifact off a mirror.
        mirror = self.record["exclusion_evidence"].pop("mirror")
        self.run_gate(1)
        self.record["exclusion_evidence"]["mirror"] = mirror
        self.record["surface_allowed"] = True
        self.run_gate(1)

    def test_permissive_store_and_checkout_store_are_refused(self):
        # A valid receipt cannot clear a world-readable or Git-controlled destination.
        self.store.chmod(0o755)
        self.run_gate(1)
        self.store.chmod(0o700)
        (self.root / ".git").write_text("gitdir: /fictional", encoding="utf-8")
        self.run_gate(1)

    def test_source_symlink_is_refused(self):
        # Do not follow a redirect even when the destination still matches the reported hash.
        link = self.root / "alias.csv"
        link.symlink_to(self.source)
        self.record["source"] = str(link)
        self.run_gate(1)
