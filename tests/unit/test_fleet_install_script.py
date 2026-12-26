"""The AIS listener's deployment keeps the shape CF-42 requires (design.md section 10).

Static checks on scripts/fleet/install_listener.sh and the unit template, then
the script run end to end against a throwaway git repository and a fake HOME,
with `systemctl` and `journalctl` stubbed on PATH (no
systemd, no network, no pip download: the fake revision's `fleet` extra is empty).
"""
import os
from pathlib import Path
import re
import select
import shutil
import stat
import subprocess
import sys
import tempfile
import unittest

from tests._support import ROOT

SCRIPT = ROOT / 'scripts' / 'fleet' / 'install_listener.sh'
CONFIG_HELPER = SCRIPT.with_name('listener_install_config.py')
UNIT = ROOT / 'scripts' / 'fleet' / 'skippercast-fleet-ais@.service'
RUNBOOK = ROOT / 'docs' / 'operations' / 'runbooks' / 'fleet-ais-down.md'
KEY = 'synthetic0key0for0tests0only0f00d'
STORED_KEY = 'synthetic-stored-listener-key='
BASH = shutil.which('bash')
GIT = shutil.which('git')


def code_lines(text):
    """Shell lines without comments."""
    return [line for line in text.splitlines() if not line.lstrip().startswith('#')]


class InstallScriptStaticTests(unittest.TestCase):
    def setUp(self):
        self.text = SCRIPT.read_text(encoding='utf-8')

    @unittest.skipUnless(BASH, 'bash not installed')
    def test_bash_syntax(self):
        subprocess.run([BASH, '-n', str(SCRIPT)], check=True)

    def test_never_traces(self):
        code = '\n'.join(code_lines(self.text))
        self.assertNotRegex(code, r'set\s+-[a-wyz]*x|set\s+-o\s+xtrace|bash\s+-x')
        self.assertTrue(self.text.startswith('#!/usr/bin/env bash\n'))
        self.assertEqual(code_lines(self.text)[0], 'set +x', 'turn tracing off before anything reads the key')

    def test_secret_is_never_echoed(self):
        # Python handles the keys; the shell must never expand them, even in a test.
        self.assertNotRegex('\n'.join(code_lines(self.text)), r'\$\{?(AISSTREAM_API_KEY|OPENWATERS_TOKEN)')
        helper = CONFIG_HELPER.read_text(encoding='utf-8')
        self.assertIn('else os.environ', helper)
        self.assertIn('supplied.get("AISSTREAM_API_KEY")', helper)
        self.assertIn('0o600', helper)

    def test_never_pipes_into_an_early_exit(self):
        # Under pipefail, `cmd | grep -q` fails at random: grep exits on its first match and
        # cmd takes SIGPIPE (CI failure: "revision <sha> has no pyproject.toml").
        self.assertIn('set -euo pipefail', self.text)
        for line in code_lines(self.text):
            self.assertNotRegex(line, r'\|\s*grep\s+-[a-zA-Z]*[qm]', line)

    def test_unit_template(self):
        unit = UNIT.read_text(encoding='utf-8')
        for line in ('EnvironmentFile=%h/.config/skippercast/fleet-ais.env',
                     'WorkingDirectory=%h/.local/share/skippercast/app/current',
                     'ExecStart=%h/.local/share/skippercast/app/current/.venv/bin/python -m skippercast.fleet.ais listen --region %i',
                     'Environment=PYTHONPATH=%h/.local/share/skippercast/app/current/src',
                     'Restart=always', 'RestartSec=10', 'MemoryMax=512M', 'WantedBy=default.target'):
            self.assertIn(f'\n{line}\n', unit)
        self.assertNotIn('AISSTREAM_API_KEY=', unit, 'the key lives only in the 0600 env file')


class RunbookTests(unittest.TestCase):
    def test_covers_restart_logs_rollback_and_owner_steps(self):
        text = RUNBOOK.read_text(encoding='utf-8')
        for needle in ('systemctl --user restart skippercast-fleet-ais@CA', 'journalctl --user -u skippercast-fleet-ais@CA',
                       '--rollback', 'loginctl enable-linger', 'AISSTREAM_API_KEY', 'stream.aisstream.io',
                       'heartbeat.json'):
            self.assertIn(needle, text)
        self.assertNotRegex(text, r'gh workflow run[^\n`]*--ref', 'the workflow runs only from main')


STUB_SYSTEMCTL = r'''#!/usr/bin/env python3
from datetime import datetime, timezone
import json
import os
from pathlib import Path
import sys

args = sys.argv[1:]
with open(os.environ["STUB_LOG"], "a", encoding="utf-8") as log:
    log.write("systemctl " + " ".join(args) + "\n")
if args == ["--user", "show-environment"] and os.environ.get("STUB_NO_MANAGER") == "1":
    sys.exit(1)
if args[:2] == ["--user", "restart"]:
    region = args[2].removeprefix("skippercast-fleet-ais@").removesuffix(".service")
    env = Path.home() / ".config/skippercast/fleet-ais.env"
    values = dict(line.split("=", 1) for line in env.read_text(encoding="utf-8").splitlines())
    path = Path(values["SKIPPERCAST_FLEET_VAR"]) / region / "ais/heartbeat.json"
    path.parent.mkdir(parents=True, exist_ok=True)
    # Activation has just written this synthetic env file; use that time for the stub's first beat.
    now = datetime.fromtimestamp(env.stat().st_mtime, timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    messages = os.environ.get("STUB_MESSAGES", "1") == "1"
    path.write_text(json.dumps({"schema_version": 1, "git_sha": values["SKIPPERCAST_GIT_SHA"],
                                "started_at": now, "written_at": now, "connected": messages,
                                "last_message_at": now if messages else None,
                                "messages_per_min": 12.0 if messages else 0.0, "last_error": None}), encoding="utf-8")
'''

STUB_JOURNALCTL = '#!/usr/bin/env bash\necho "journalctl $*" >> "$STUB_LOG"\necho "stub journal line"\n'

FAKE_CONFIG = '''"""Stand-in for skippercast.fleet.config in the throwaway revision."""
from skippercast.paths import repo_root


def load_region(ident):
    import os
    if "AISSTREAM_API_KEY" in os.environ or "OPENWATERS_TOKEN" in os.environ:
        raise SystemExit("the build step saw a listener key")
    if not (repo_root() / "regions" / ident / "fleet.json").is_file():
        raise SystemExit(f"no fleet.json for {ident}")
'''

FAKE_PATHS = '''import os
import pathlib


def repo_root():
    return pathlib.Path(os.path.realpath(__file__)).parents[2]
'''


@unittest.skipUnless(BASH and GIT and os.name == 'posix', 'needs bash, git and a POSIX system')
class InstallScriptRunTests(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix='fleet-install-'))
        self.addCleanup(shutil.rmtree, self.tmp, ignore_errors=True)
        self.home = self.tmp / 'home'
        self.home.mkdir()
        self.repo = self.tmp / 'repo'
        self.bin = self.tmp / 'bin'
        self.bin.mkdir()
        self.log = self.tmp / 'stub.log'
        for name, body in (('systemctl', STUB_SYSTEMCTL), ('journalctl', STUB_JOURNALCTL)):
            path = self.bin / name
            path.write_text(body, encoding='utf-8')
            path.chmod(0o755)
        files = {
            'pyproject.toml': '[project]\nname = "skippercast"\ndependencies = []\n\n'
                              '[project.optional-dependencies]\nfleet = []\n',
            'src/skippercast/__init__.py': '',
            'src/skippercast/paths.py': FAKE_PATHS,
            'src/skippercast/fleet/__init__.py': '',
            'src/skippercast/fleet/config.py': FAKE_CONFIG,
            'regions/CA/fleet.json': '{}\n',
            'research/not-deployed.txt': 'left out of the revision copy\n',
        }
        for rel, body in files.items():
            (self.repo / rel).parent.mkdir(parents=True, exist_ok=True)
            (self.repo / rel).write_text(body, encoding='utf-8')
        (self.repo / 'scripts/fleet').mkdir(parents=True)
        shutil.copy2(SCRIPT, self.repo / 'scripts/fleet/install_listener.sh')
        shutil.copy2(CONFIG_HELPER, self.repo / 'scripts/fleet' / CONFIG_HELPER.name)
        shutil.copy2(SCRIPT.with_name('check_listener_heartbeat.py'), self.repo / 'scripts/fleet/check_listener_heartbeat.py')
        shutil.copy2(UNIT, self.repo / 'scripts/fleet' / UNIT.name)
        self.git('init', '-q')
        self.shas = [self.commit('first')]

    def git(self, *args):
        return subprocess.run([GIT, '-C', str(self.repo), '-c', 'user.name=t', '-c', 'user.email=t@example.invalid',
                               '-c', 'commit.gpgsign=false', *args],
                              check=True, capture_output=True, text=True).stdout.strip()

    def commit(self, message):
        (self.repo / 'src/skippercast/revision.txt').write_text(message, encoding='utf-8')
        self.git('add', '-A')
        self.git('commit', '-q', '-m', message)
        return self.git('rev-parse', 'HEAD')

    def invocation(self, *args, key: str | None = KEY, trace=False, script=None, **env):
        environ = {'PATH': f'{self.bin}{os.pathsep}{os.environ.get("PATH", "")}', 'HOME': str(self.home),
                   'STUB_LOG': str(self.log), 'XDG_RUNTIME_DIR': str(self.tmp), 'PYTHON': sys.executable,
                   'HEARTBEAT_TIMEOUT': '2', 'HEARTBEAT_POLL': '0.2', 'LANG': 'C.UTF-8', **env}
        if key is not None:
            environ['AISSTREAM_API_KEY'] = key
        script = script or self.repo / 'scripts/fleet/install_listener.sh'
        return [BASH, *(['-x'] if trace else []), str(script), *args], environ

    def run_script(self, *args, **options):
        command, environ = self.invocation(*args, **options)
        result = subprocess.run(command, env=environ, capture_output=True, text=True, timeout=120)
        output = result.stdout + result.stderr
        self.assertTrue(KEY not in output and STORED_KEY not in output, 'the aisstream key reached the output')
        return result

    @property
    def app(self):
        return self.home / '.local/share/skippercast/app'

    @property
    def env_file(self):
        return self.home / '.config/skippercast/fleet-ais.env'

    def env_values(self):
        return dict(line.split('=', 1) for line in self.env_file.read_text(encoding='utf-8').splitlines())

    def seed_env(self, body):
        self.env_file.parent.mkdir(parents=True)
        self.env_file.write_text(body, encoding='utf-8')
        self.env_file.chmod(0o600)

    def test_install_writes_a_private_env_file_and_starts_the_unit(self):
        self.seed_env(f'AISSTREAM_API_KEY={STORED_KEY}\n')
        result = self.run_script('--region', 'CA', trace=True)
        self.assertEqual(result.returncode, 0, result.stderr)
        sha = self.shas[0]
        self.assertEqual(stat.S_IMODE(self.env_file.stat().st_mode), 0o600)
        self.assertEqual(stat.S_IMODE(self.env_file.parent.stat().st_mode), 0o700)
        self.assertEqual(self.env_values(), {
            'AISSTREAM_API_KEY': KEY, 'SKIPPERCAST_GIT_SHA': sha,
            'SKIPPERCAST_FLEET_VAR': str(self.home / '.local/share/skippercast/fleet')})
        self.assertEqual(os.readlink(self.app / 'current'), sha)
        revision = self.app / sha
        self.assertTrue((revision / '.complete').is_file())
        self.assertTrue((revision / '.venv/bin/python').exists())
        self.assertFalse((revision / 'research').exists(), 'only the listener paths are copied')
        self.assertEqual((self.home / '.config/systemd/user' / UNIT.name).read_text(encoding='utf-8'),
                         UNIT.read_text(encoding='utf-8'))
        calls = self.log.read_text(encoding='utf-8').splitlines()
        self.assertEqual(calls, ['systemctl --user show-environment', 'systemctl --user daemon-reload',
                                 'systemctl --user enable skippercast-fleet-ais@CA.service',
                                 'systemctl --user restart skippercast-fleet-ais@CA.service'])
        self.assertIn('skippercast-fleet-ais@CA.service is running', result.stdout)

    def test_fails_when_the_heartbeat_shows_no_messages(self):
        result = self.run_script('--region', 'CA', STUB_MESSAGES='0')
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('shows no aisstream messages', result.stderr)
        self.assertIn('journalctl --user -u skippercast-fleet-ais@CA.service', self.log.read_text(encoding='utf-8'))
        self.assertIn('--rollback', result.stderr)

    def test_install_reuses_the_stored_key_when_env_is_empty(self):
        self.seed_env(f'AISSTREAM_API_KEY={STORED_KEY}\n')
        result = self.run_script('--region', 'CA', key='', trace=True)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.env_values()['AISSTREAM_API_KEY'], STORED_KEY)
        self.assertEqual(self.env_values()['SKIPPERCAST_GIT_SHA'], self.shas[0])
        self.assertEqual(stat.S_IMODE(self.env_file.stat().st_mode), 0o600)

    def test_refuses_without_a_key(self):
        result = self.run_script('--region', 'CA', key='', trace=True)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('no AISSTREAM_API_KEY in the environment or', result.stderr)
        self.assertEqual(list(self.app.iterdir()), [self.app / '.install.lock'])
        self.assertFalse(self.env_file.parent.exists())

        body = f'# Not a key assignment: {STORED_KEY}\nSKIPPERCAST_GIT_SHA={self.shas[0]}\n'
        self.seed_env(body)
        result = self.run_script('--region', 'CA', key='', trace=True)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('no AISSTREAM_API_KEY in the environment or', result.stderr)
        self.assertEqual(self.env_file.read_text(encoding='utf-8'), body)
        self.assertEqual(set(self.home.rglob('*')), {
            self.home / '.config', self.env_file.parent, self.env_file,
            self.app.parents[2], self.app.parents[1], self.app.parent, self.app, self.app / '.install.lock'})

    def test_refuses_without_a_user_manager(self):
        result = self.run_script('--region', 'CA', STUB_NO_MANAGER='1')
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('loginctl enable-linger', result.stderr)
        self.assertFalse(self.app.exists())

    def test_rejects_a_malformed_key_without_showing_it(self):
        body = f'AISSTREAM_API_KEY={STORED_KEY}\n'
        self.seed_env(body)
        result = self.run_script('--region', 'CA', key=f'{KEY} "x"', trace=True)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('value not shown', result.stderr)
        self.assertNotIn('"x"', result.stdout + result.stderr)
        self.assertEqual(self.env_file.read_text(encoding='utf-8'), body)
        self.assertEqual(list(self.app.iterdir()), [self.app / '.install.lock'])

    def test_rollback_to_the_previous_revision_keeps_the_key(self):
        self.assertEqual(self.run_script('--region', 'CA').returncode, 0)
        self.shas.append(self.commit('second'))
        self.assertEqual(self.run_script('--region', 'CA').returncode, 0)
        self.assertEqual(os.readlink(self.app / 'current'), self.shas[1])
        self.assertEqual(os.readlink(self.app / 'previous'), self.shas[0])

        result = self.run_script('--region', 'CA', '--rollback', key=None)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(os.readlink(self.app / 'current'), self.shas[0])
        self.assertEqual(os.readlink(self.app / 'previous'), self.shas[1])
        self.assertEqual(self.env_values()['SKIPPERCAST_GIT_SHA'], self.shas[0])
        self.assertEqual(self.env_values()['AISSTREAM_API_KEY'], KEY)
        self.assertEqual(stat.S_IMODE(self.env_file.stat().st_mode), 0o600)

        store = self.env_values()['SKIPPERCAST_FLEET_VAR']
        result = self.run_script('--region', 'CA', '--rollback', self.shas[1], key=None,
                                 SKIPPERCAST_FLEET_VAR=str(self.tmp / 'some-other-store'))
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(os.readlink(self.app / 'current'), self.shas[1])
        self.assertEqual(self.env_values()['SKIPPERCAST_FLEET_VAR'], store, 'a rollback keeps the running store')
        self.assertFalse((self.tmp / 'some-other-store').exists())
        missing = 'f' * 40
        result = self.run_script('--region', 'CA', '--rollback', missing, key=None)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('is not kept', result.stderr)

    def test_rollback_through_app_current_to_a_revision_without_the_heartbeat_helper(self):
        # The runbook rolls back with app/current/scripts/fleet/install_listener.sh. Activation
        # repoints app/current at the older revision, which predates check_listener_heartbeat.py.
        helper = self.repo / 'scripts/fleet/check_listener_heartbeat.py'
        launcher = self.tmp / 'launcher'
        launcher.mkdir()
        for path in (self.repo / 'scripts/fleet/install_listener.sh', self.repo / 'scripts/fleet' / CONFIG_HELPER.name, helper):
            shutil.copy2(path, launcher / path.name)
        helper.unlink()
        old = self.commit('before the helper')
        result = self.run_script('--region', 'CA', script=launcher / 'install_listener.sh', SKIPPERCAST_SOURCE=str(self.repo))
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertFalse((self.app / old / 'scripts/fleet/check_listener_heartbeat.py').exists())
        shutil.copy2(launcher / helper.name, helper)
        new = self.commit('with the helper')
        self.assertEqual(self.run_script('--region', 'CA').returncode, 0)
        self.assertEqual(os.readlink(self.app / 'current'), new)

        result = self.run_script('--region', 'CA', '--rollback', key=None,
                                 script=self.app / 'current/scripts/fleet/install_listener.sh')
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertEqual(os.readlink(self.app / 'current'), old)
        self.assertEqual(self.env_values()['SKIPPERCAST_GIT_SHA'], old)
        self.assertIn(f'is running {old}', result.stdout)

    def test_resume_switch_lives_in_the_env_file_across_installs_until_cleared(self):
        from skippercast.fleet.ais.listener import build_listener
        var = self.tmp / 'var'

        def resumed():
            return build_listener('CA', var=var, environ=self.env_values()).resume_live

        self.assertEqual(self.run_script('--region', 'CA').returncode, 0)
        self.assertNotIn('SKIPPERCAST_AIS_RESUME', self.env_values(), 'paused unless switched on')
        self.assertFalse(resumed())
        result = self.run_script('--region', 'CA', SKIPPERCAST_AIS_RESUME='1')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.env_values()['SKIPPERCAST_AIS_RESUME'], '1')
        self.assertTrue(resumed(), 'the unit reads fleet-ais.env, so the listener resumes')
        self.shas.append(self.commit('second'))
        self.assertEqual(self.run_script('--region', 'CA').returncode, 0)
        self.assertTrue(resumed(), 'a redeploy without the switch keeps it')
        self.assertEqual(self.run_script('--region', 'CA', '--rollback', key=None, SKIPPERCAST_AIS_RESUME='0').returncode, 0)
        self.assertTrue(resumed(), 'a rollback keeps it')
        self.assertEqual(self.env_values()['SKIPPERCAST_GIT_SHA'], self.shas[0])
        self.assertEqual(self.run_script('--region', 'CA', SKIPPERCAST_AIS_RESUME='0').returncode, 0)
        self.assertNotIn('SKIPPERCAST_AIS_RESUME', self.env_values())
        self.assertFalse(resumed(), 'clearing it returns to the automatic pause')
        self.assertEqual(stat.S_IMODE(self.env_file.stat().st_mode), 0o600)

        before = self.env_file.read_text(encoding='utf-8')
        result = self.run_script('--region', 'CA', SKIPPERCAST_AIS_RESUME='yes')
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('SKIPPERCAST_AIS_RESUME must be 1', result.stderr)
        self.assertEqual(self.env_file.read_text(encoding='utf-8'), before)

    def test_the_open_waters_token_survives_redeploys_and_rollbacks_without_showing(self):
        token = 'synthetic.open-waters:token_for+tests/only='
        env_token = {'OPENWATERS_TOKEN': token}
        result = self.run_script('--region', 'CA', trace=True, **env_token)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertNotIn(token, result.stdout + result.stderr)
        self.assertEqual(self.env_values()['OPENWATERS_TOKEN'], token)
        self.assertEqual(stat.S_IMODE(self.env_file.stat().st_mode), 0o600)

        # The listener workflow passes no secret: a later deploy must not drop the token.
        self.shas.append(self.commit('second'))
        result = self.run_script('--region', 'CA', trace=True)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertNotIn(token, result.stdout + result.stderr)
        self.assertEqual(self.env_values()['OPENWATERS_TOKEN'], token)

        result = self.run_script('--region', 'CA', '--rollback', key=None,
                                 OPENWATERS_TOKEN='synthetic-ignored-by-rollback')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.env_values()['OPENWATERS_TOKEN'], token)

        before = self.env_file.read_text(encoding='utf-8')
        for supplied in (f'{token} "x"', f' {token}', f'{token} ', f'{token}\n', ' ' * 12):
            result = self.run_script('--region', 'CA', trace=True, OPENWATERS_TOKEN=supplied)
            self.assertNotEqual(result.returncode, 0)
            self.assertIn('OPENWATERS_TOKEN has unexpected characters', result.stderr)
            self.assertNotIn(token, result.stdout + result.stderr)
            self.assertEqual(self.env_file.read_text(encoding='utf-8'), before)

    def test_redeploy_and_rollback_read_the_env_after_waiting_for_the_first_writer(self):
        import fcntl  # POSIX only, like this class

        self.assertEqual(self.run_script('--region', 'CA').returncode, 0)
        original = self.env_file.read_text(encoding='utf-8')
        store = self.env_values()['SKIPPERCAST_FLEET_VAR']
        new_store = str(self.tmp / 'store-changed-by-first-install')
        token = 'synthetic-open-waters-fixture'
        for args in ((), ('--rollback', self.shas[0])):
            with self.subTest(args=args):
                self.env_file.write_text(original, encoding='utf-8')
                command, environ = self.invocation('--region', 'CA', *args, key=None)
                with (self.app / '.install.lock').open('r+b') as lock:
                    fcntl.flock(lock, fcntl.LOCK_EX)
                    writer = subprocess.Popen(command, env=environ, stdout=subprocess.PIPE,
                                              stderr=subprocess.STDOUT, text=True)
                    pipe = writer.stdout
                    assert pipe is not None
                    self.addCleanup(pipe.close)
                    self.addCleanup(writer.kill)
                    self.assertTrue(select.select([pipe], [], [], 10)[0], 'writer never reached the lock')
                    self.assertIn('waiting for another install or rollback', pipe.readline())
                    # Stand in for the first install's write while it still holds the lock.
                    first = original.replace(store, new_store) if args else original
                    self.env_file.write_text(f'{first}OPENWATERS_TOKEN={token}\n', encoding='utf-8')
                output = writer.communicate(timeout=30)[0]
                self.assertEqual(writer.returncode, 0, output)
                self.assertNotIn(token, output)
                self.assertEqual(self.env_values()['OPENWATERS_TOKEN'], token)
                self.assertEqual(self.env_values()['SKIPPERCAST_FLEET_VAR'], new_store if args else store)

    def test_keeps_only_recent_revisions(self):
        for age, name in enumerate(('second', 'third', 'fourth')):
            self.assertEqual(self.run_script('--region', 'CA', KEEP_REVISIONS='3').returncode, 0)
            stamp = 1_000_000 + age   # builds in one second would tie; order them explicitly
            os.utime(self.app / self.git('rev-parse', 'HEAD'), (stamp, stamp))
            self.shas.append(self.commit(name))
        self.assertEqual(self.run_script('--region', 'CA', KEEP_REVISIONS='3').returncode, 0)
        kept = sorted(p.name for p in self.app.iterdir() if re.fullmatch(r'[0-9a-f]{40}', p.name))
        self.assertEqual(kept, sorted(self.shas[1:]))


if __name__ == '__main__':
    unittest.main()
