"""Exercise the local custody CLI with fabricated CSV bytes."""

import hashlib
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

from scripts import fishbrain_custody
from tests._support import ROOT


class FishBrainCustodyTests(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory())).resolve()
        self.store = self.root / "private"
        self.store.mkdir(mode=0o700)
        manifests = self.store / "manifests"
        manifests.mkdir(mode=0o700)
        self.source = self.store / "example.csv"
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

    def write_manifest(self):
        self.path.write_text(json.dumps(self.record), encoding="utf-8")
        self.path.chmod(0o600)

    def run_gate(self, code):
        self.write_manifest()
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

    def outside_copy(self):
        neighbor = self.root / "private-neighbor"
        neighbor.mkdir(mode=0o700)
        copy = neighbor / self.source.name
        copy.write_bytes(self.source.read_bytes())
        copy.chmod(0o600)
        return copy

    def assert_refused_before_source_open(self, candidate):
        self.record["source"] = str(candidate)
        self.write_manifest()
        original_open = Path.open

        def manifest_only(path, *args, **kwargs):
            self.assertEqual(path, self.path, "source opened before exclusion was established")
            return original_open(path, *args, **kwargs)

        with patch.object(Path, "open", manifest_only), self.assertRaises(ValueError):
            fishbrain_custody.verify(self.path, self.store)

    def test_same_digest_and_mode_do_not_extend_store_exclusions(self):
        # A same-prefix sibling is not a descendant, even with identical bytes and mode.
        self.assert_refused_before_source_open(self.outside_copy())

    def test_escaping_symlink_and_its_canonical_destination_are_refused(self):
        # Neither an alias inside the store nor its resolved target may inherit store receipts.
        outside = self.outside_copy()
        link = self.store / "outside-link.csv"
        link.symlink_to(outside)
        with self.subTest(path="alias"):
            self.assert_refused_before_source_open(link)
        with self.subTest(path="canonical target"):
            self.assert_refused_before_source_open(link.resolve(strict=True))

    def test_distinct_source_scope_must_cover_the_source_and_have_all_receipts(self):
        outside = self.outside_copy()
        self.record["source"] = str(outside)
        self.record["source_scope"] = {
            "root": str(outside.parent),
            "exclusion_evidence": {
                key: "synthetic external-scope fixture" for key in self.record["exclusion_evidence"]
            },
        }
        self.run_gate(0)
        scope = self.record["source_scope"]
        mirror = scope["exclusion_evidence"].pop("mirror")
        self.assert_refused_before_source_open(outside)
        scope["exclusion_evidence"]["mirror"] = mirror
        scope["root"] = str(self.store)
        self.assert_refused_before_source_open(outside)
        alias = self.root / "alias-root"
        alias.symlink_to(outside.parent, target_is_directory=True)
        scope["root"] = str(alias)
        self.assert_refused_before_source_open(outside)
