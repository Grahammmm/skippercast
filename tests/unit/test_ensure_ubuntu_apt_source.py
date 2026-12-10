"""scripts/ensure_ubuntu_apt_source.sh adds the Ubuntu archive only when apt cannot see it.

Some GitHub-hosted VMs start with no Ubuntu archive in apt's sources, so
`playwright install --with-deps chromium` fails with "Unable to locate package fonts-unifont"
(CI run 48548166825 e2e (4)). Here apt-get and apt-cache are stubs on PATH: the stub
apt-cache reports a candidate once a .sources file naming archive.ubuntu.com exists under ROOT.
"""
import os
import stat
import subprocess
import tempfile
import unittest
from pathlib import Path

from tests._support import ROOT

SCRIPT = ROOT / 'scripts/ensure_ubuntu_apt_source.sh'

APT_GET = """#!/bin/sh
echo "apt-get $*" >> "$APT_ROOT/calls.log"
"""
# Candidate when the image already has it (marker file) or after the script added the archive.
APT_CACHE = """#!/bin/sh
echo "apt-cache $*" >> "$APT_ROOT/calls.log"
if [ -f "$APT_ROOT/already" ] || grep -qs 'archive.ubuntu.com' "$APT_ROOT"/etc/apt/sources.list.d/*.sources; then
  [ -f "$APT_ROOT/never" ] || { printf 'fonts-unifont:\\n  Installed: (none)\\n  Candidate: 1:16.0.04-1build1\\n'; exit 0; }
fi
printf 'fonts-unifont:\\n  Installed: (none)\\n  Candidate: (none)\\n'
"""


class EnsureUbuntuAptSourceTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        (self.root / 'etc/apt/sources.list.d').mkdir(parents=True)
        (self.root / 'etc/os-release').write_text('ID=ubuntu\nVERSION_CODENAME=resolute\n')
        (self.root / 'usr/share/keyrings').mkdir(parents=True)
        (self.root / 'usr/share/keyrings/ubuntu-archive-keyring.gpg').write_bytes(b'key')
        bin_dir = self.root / 'bin'
        bin_dir.mkdir()
        for name, body in (('apt-get', APT_GET), ('apt-cache', APT_CACHE)):
            path = bin_dir / name
            path.write_text(body)
            path.chmod(path.stat().st_mode | stat.S_IXUSR)
        self.env = dict(os.environ, APT_ROOT=str(self.root), SUDO='', PATH=f'{bin_dir}{os.pathsep}{os.environ["PATH"]}')
        self.added = self.root / 'etc/apt/sources.list.d/ci-ubuntu-archive.sources'

    def run_script(self):
        return subprocess.run(['sh', str(SCRIPT)], env=self.env, capture_output=True, text=True, timeout=30)

    def calls(self):
        return (self.root / 'calls.log').read_text().splitlines()

    def test_archive_present_writes_nothing(self):
        (self.root / 'already').touch()
        result = self.run_script()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertFalse(self.added.exists())
        self.assertEqual(self.calls(), ['apt-get update -qq', 'apt-cache policy fonts-unifont'])

    def test_missing_archive_is_added_for_this_release(self):
        result = self.run_script()
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertIn('::warning::', result.stdout)
        self.assertEqual(self.added.read_text(), (
            'Types: deb\nURIs: http://archive.ubuntu.com/ubuntu\n'
            'Suites: resolute resolute-updates resolute-security\nComponents: main universe\n'
            'Signed-By: /usr/share/keyrings/ubuntu-archive-keyring.gpg\n'))
        self.assertEqual(self.calls(), ['apt-get update -qq', 'apt-cache policy fonts-unifont',
                                        'apt-get update -qq', 'apt-cache policy fonts-unifont'])

    def test_still_missing_after_adding_fails(self):
        (self.root / 'never').touch()
        result = self.run_script()
        self.assertEqual(result.returncode, 1)
        self.assertIn('::error::', result.stdout)
        self.assertIn('archive.ubuntu.com', result.stdout)

    def test_not_ubuntu_does_nothing(self):
        (self.root / 'etc/os-release').write_text('ID=debian\nVERSION_CODENAME=trixie\n')
        result = self.run_script()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertFalse((self.root / 'calls.log').exists())
        self.assertFalse(self.added.exists())


if __name__ == '__main__':
    unittest.main()
