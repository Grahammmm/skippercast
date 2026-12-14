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
# The 403 of CI run 48824583367: update exits 100 while a source file apt reads lists packages.microsoft.com.
if [ -f "$APT_ROOT/microsoft-403" ] && grep -qsE '^[^#]*https?://packages[.]microsoft[.]com(/|[[:space:]]|$)' \\
    "$APT_ROOT"/etc/apt/sources.list.d/*.list "$APT_ROOT"/etc/apt/sources.list.d/*.sources; then
  echo 'E: Failed to fetch https://packages.microsoft.com/ubuntu/26.04/prod/dists/resolute/InRelease  403  Forbidden' >&2
  exit 100
fi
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
        self.env.pop('RUNNER_ENVIRONMENT', None)  # CI sets it; each test below names the kind of machine it means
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

    # Contract: on a GitHub-hosted runner a source file that lists only packages.microsoft.com is out of apt's way
    # before the first update, and no other file is touched. Bug this catches: the 403 from that host ends the job
    # again (CI run 48824583367 e2e (1)); or a file that also lists another address, or any file on a machine that
    # is not a hosted runner, is renamed.
    MICROSOFT = 'deb [arch=amd64 signed-by=/usr/share/keyrings/microsoft-prod.gpg] https://packages.microsoft.com/ubuntu/26.04/prod resolute main\n'
    ONLY_MICROSOFT = {
        'microsoft-prod.list': MICROSOFT,
        'azure.sources': '# the Ubuntu archive is at https://archive.ubuntu.com\nTypes: deb\nURIs: https://packages.microsoft.com/repos/azure-cli/\nSuites: resolute\n',
    }
    OTHERS = {
        'ubuntu.sources': 'Types: deb\nURIs: mirror+file:/etc/apt/apt-mirrors.txt\nSuites: resolute\n',
        'lookalike.list': 'deb https://packages.microsoft.com.example.test/ubuntu resolute main\n',
        'notes.list': '# deb https://packages.microsoft.com/ubuntu/26.04/prod resolute main\n',
    }
    MIXED = {'mixed.list': MICROSOFT + 'deb http://archive.ubuntu.com/ubuntu resolute main\n'}

    def run_with_sources(self, files, environment):
        """Run the script with ``files`` as apt's sources while packages.microsoft.com answers 403; (result, files after)."""
        folder = self.root / 'etc/apt/sources.list.d'
        for old in folder.iterdir():
            old.unlink()
        for name, text in files.items():
            (folder / name).write_text(text)
        (self.root / 'already').touch()
        (self.root / 'microsoft-403').touch()
        self.env.pop('RUNNER_ENVIRONMENT', None)
        if environment:
            self.env['RUNNER_ENVIRONMENT'] = environment
        result = self.run_script()
        return result, {path.name: path.read_text() for path in folder.iterdir()}

    def test_a_microsoft_only_source_is_set_aside_on_a_hosted_runner_before_the_first_update(self):
        result, after = self.run_with_sources({**self.ONLY_MICROSOFT, **self.OTHERS}, 'github-hosted')
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertEqual(after, {**{name + '.disabled': text for name, text in self.ONLY_MICROSOFT.items()}, **self.OTHERS})
        self.assertEqual(self.calls(), ['apt-get update -qq', 'apt-cache policy fonts-unifont'])

    def test_a_file_with_another_address_and_every_file_off_a_hosted_runner_stay(self):
        for files, environment in (({**self.MIXED, **self.OTHERS}, 'github-hosted'),
                                   ({**self.ONLY_MICROSOFT, **self.OTHERS}, 'self-hosted'),
                                   ({**self.ONLY_MICROSOFT, **self.OTHERS}, None)):
            with self.subTest(files=sorted(files), environment=environment):
                result, after = self.run_with_sources(files, environment)
                self.assertEqual(after, files)
                self.assertEqual(result.returncode, 100)  # unchanged: with the source still read, the 403 ends the script
                self.assertNotIn('set aside', result.stdout)


if __name__ == '__main__':
    unittest.main()
