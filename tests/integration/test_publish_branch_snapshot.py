"""scripts/publish_branch_snapshot.sh keeps feed branches to one commit, offline against a local bare repo."""
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest
from tests._support import ROOT


SCRIPT = ROOT / 'scripts' / 'publish_branch_snapshot.sh'
GIT_ENV = {'GIT_CONFIG_GLOBAL': os.devnull, 'GIT_CONFIG_NOSYSTEM': '1',
           'GIT_AUTHOR_NAME': 't', 'GIT_AUTHOR_EMAIL': 't@t', 'GIT_COMMITTER_NAME': 't', 'GIT_COMMITTER_EMAIL': 't@t'}


@unittest.skipUnless(shutil.which('git'), 'git not installed')
class SnapshotTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.base = Path(self.tmp.name)
        self.env = {**os.environ, **GIT_ENV}
        self.origin = self.base / 'origin.git'
        self.git('init', '-q', '--bare', '-b', 'main', str(self.origin))
        self.url = self.origin.as_uri()  # file:// so shallow fetches behave as they do against GitHub
        self.checkout = self.clone('checkout')

    def tearDown(self):
        self.tmp.cleanup()

    def git(self, *args, cwd=None):
        return subprocess.run(['git', *args], cwd=cwd or self.base, env=self.env, check=True,
                              capture_output=True, text=True).stdout.strip()

    def clone(self, name):
        path = self.base / name
        path.mkdir()
        self.git('init', '-q', '-b', 'main', cwd=path)
        self.git('remote', 'add', 'origin', self.url, cwd=path)
        return path

    def run_script(self, *args, cwd=None):
        return subprocess.run(['bash', str(SCRIPT), *args], cwd=cwd or self.checkout, env=self.env,
                              capture_output=True, text=True, timeout=60)

    def load(self, branch, directory, cwd=None):
        out = self.run_script('--load', branch, directory, cwd=cwd)
        self.assertEqual(out.returncode, 0, out.stderr)
        return (cwd or self.checkout) / directory

    def publish(self, branch, directory, message='snapshot', cwd=None):
        return self.run_script(branch, directory, message, cwd=cwd)

    def remote_commits(self, branch):
        return int(self.git('--git-dir', str(self.origin), 'rev-list', '--count', f'refs/heads/{branch}'))

    def remote_files(self, branch):
        listing = self.git('--git-dir', str(self.origin), 'ls-tree', '-r', f'refs/heads/{branch}')
        return {line.split('\t')[1]: self.git('--git-dir', str(self.origin), 'cat-file', 'blob', line.split()[2])
                for line in listing.splitlines()}

    def remote_head(self, branch):
        return self.git('--git-dir', str(self.origin), 'rev-parse', f'refs/heads/{branch}')

    def seed_history(self, branch, commits):
        """An existing feed branch with ordinary multi-commit history, like `conditions` today."""
        seed = self.clone('seed')
        self.git('checkout', '-q', '--orphan', branch, cwd=seed)
        for n in range(commits):
            (seed / 'latest.json').write_text(f'{{"n":{n}}}')
            self.git('add', '-A', cwd=seed)
            self.git('commit', '-q', '-m', f'cycle {n}', cwd=seed)
        self.git('push', '-q', 'origin', f'HEAD:refs/heads/{branch}', cwd=seed)

    def test_first_publish_creates_one_commit_matching_the_directory(self):
        pub = self.load('conditions', 'var/live-published')
        (pub / 'regions' / 'morro-bay').mkdir(parents=True)
        (pub / 'latest.json').write_text('{"v":1}')
        (pub / 'regions' / 'morro-bay' / 'latest.json').write_text('{"r":1}')
        out = self.publish('conditions', 'var/live-published')
        self.assertEqual(out.returncode, 0, out.stderr)
        self.assertEqual(self.remote_commits('conditions'), 1)
        self.assertEqual(self.remote_files('conditions'),
                         {'latest.json': '{"v":1}', 'regions/morro-bay/latest.json': '{"r":1}'})
        # HEAD is the published commit, which is what publish_branch_r2.sh archives.
        self.assertEqual(self.git('rev-parse', 'HEAD', cwd=pub), self.remote_head('conditions'))

    def test_second_publish_replaces_the_commit_and_drops_removed_files(self):
        pub = self.load('data', 'var/published')
        (pub / 'latest.json').write_text('{"v":1}')
        (pub / 'old.json').write_text('{}')
        self.assertEqual(self.publish('data', 'var/published').returncode, 0)
        first = self.remote_head('data')
        (pub / 'latest.json').write_text('{"v":2}')
        (pub / 'old.json').unlink()
        out = self.publish('data', 'var/published')
        self.assertEqual(out.returncode, 0, out.stderr)
        self.assertEqual(self.remote_commits('data'), 1)
        self.assertNotEqual(self.remote_head('data'), first)
        self.assertEqual(self.remote_files('data'), {'latest.json': '{"v":2}'})

    def test_existing_history_is_squashed_by_the_next_publish(self):
        self.seed_history('conditions', 5)
        self.assertEqual(self.remote_commits('conditions'), 5)
        pub = self.load('conditions', 'var/live-published')
        self.assertEqual((pub / 'latest.json').read_text(), '{"n":4}')  # previous generation is readable
        (pub / 'latest.json').write_text('{"n":5}')
        out = self.publish('conditions', 'var/live-published')
        self.assertEqual(out.returncode, 0, out.stderr)
        self.assertEqual(self.remote_commits('conditions'), 1)
        self.assertEqual(self.remote_files('conditions'), {'latest.json': '{"n":5}'})

    def test_unchanged_content_is_not_republished(self):
        pub = self.load('data', 'var/published')
        (pub / 'latest.json').write_text('{}')
        self.assertEqual(self.publish('data', 'var/published').returncode, 0)
        head = self.remote_head('data')
        out = self.publish('data', 'var/published')
        self.assertEqual(out.returncode, 0, out.stderr)
        self.assertIn('unchanged', out.stdout)
        self.assertEqual(self.remote_head('data'), head)

    def test_missing_registered_snapshot_reloads_without_pruning_other_worktrees(self):
        self.seed_history('data', 2)
        pub = self.load('data', 'var/published')
        stale = self.load('data', 'var/other-missing')
        neighbor = self.load('data', 'var/other-active')
        (neighbor / 'local-note.txt').write_text('preserve this work')
        neighbor_head = self.git('rev-parse', 'HEAD', cwd=neighbor)
        # Runner cleanup can remove directories while retaining .git/worktrees.
        shutil.rmtree(pub)
        shutil.rmtree(stale)
        other = self.clone('other')
        theirs = self.load('data', 'var/published', cwd=other)
        (theirs / 'latest.json').write_text('{"generation":3}')
        self.assertEqual(self.publish('data', 'var/published', cwd=other).returncode, 0)
        remote = self.remote_head('data')

        self.load('data', 'var/published')
        self.assertEqual(self.git('rev-parse', 'HEAD', cwd=pub), remote)
        self.assertEqual((pub / 'latest.json').read_text(), '{"generation":3}')
        self.assertEqual(self.remote_head('data'), remote)
        listing = self.git('worktree', 'list', '--porcelain', cwd=self.checkout)
        self.assertIn(str(stale.resolve()), listing)
        self.assertEqual(self.git('rev-parse', 'HEAD', cwd=neighbor), neighbor_head)
        self.assertEqual((neighbor / 'local-note.txt').read_text(), 'preserve this work')

    def test_missing_locked_snapshot_is_not_reclaimed(self):
        self.seed_history('data', 1)
        pub = self.load('data', 'var/published')
        self.git('worktree', 'lock', '--reason', 'temporarily unavailable', str(pub), cwd=self.checkout)
        shutil.rmtree(pub)
        remote = self.remote_head('data')
        out = self.run_script('--load', 'data', 'var/published')
        self.assertNotEqual(out.returncode, 0)
        self.assertIn('locked', out.stderr)
        self.assertFalse(pub.exists())
        self.assertIn('locked temporarily unavailable',
                      self.git('worktree', 'list', '--porcelain', cwd=self.checkout))
        self.assertEqual(self.remote_head('data'), remote)

    def test_lease_refuses_to_clobber_a_concurrent_publish_then_reload_recovers(self):
        self.seed_history('conditions', 2)
        ours = self.load('conditions', 'var/live-published')
        # Another job publishes after we loaded.
        other = self.clone('other')
        theirs = self.load('conditions', 'var/pub', cwd=other)
        (theirs / 'latest.json').write_text('{"by":"other"}')
        self.assertEqual(self.publish('conditions', 'var/pub', cwd=other).returncode, 0)
        concurrent = self.remote_head('conditions')

        (ours / 'latest.json').write_text('{"by":"us"}')
        out = self.publish('conditions', 'var/live-published')
        self.assertEqual(out.returncode, 1)
        self.assertIn('not overwritten', out.stderr)
        self.assertEqual(self.remote_head('conditions'), concurrent)
        self.assertEqual(self.remote_files('conditions'), {'latest.json': '{"by":"other"}'})

        # The next cycle reloads the newer generation and publishes on top of it.
        reload = self.run_script('--load', 'conditions', 'var/live-published')
        self.assertEqual(reload.returncode, 0, reload.stderr)
        self.assertIn('moved on origin', reload.stdout)
        self.assertEqual((ours / 'latest.json').read_text(), '{"by":"other"}')
        (ours / 'latest.json').write_text('{"by":"us"}')
        self.assertEqual(self.publish('conditions', 'var/live-published').returncode, 0)
        self.assertEqual(self.remote_commits('conditions'), 1)
        self.assertEqual(self.remote_files('conditions'), {'latest.json': '{"by":"us"}'})

    def test_lease_refuses_to_create_a_branch_someone_else_created(self):
        ours = self.load('forecasts', 'var/forecasts-published')  # branch absent: empty repository
        other = self.clone('other')
        theirs = self.load('forecasts', 'var/pub', cwd=other)
        (theirs / 'index.json').write_text('{"by":"other"}')
        self.assertEqual(self.publish('forecasts', 'var/pub', cwd=other).returncode, 0)
        (ours / 'index.json').write_text('{"by":"us"}')
        self.assertEqual(self.publish('forecasts', 'var/forecasts-published').returncode, 1)
        self.assertEqual(self.remote_files('forecasts'), {'index.json': '{"by":"other"}'})

    def test_a_plain_folder_inside_the_checkout_is_refused(self):
        (self.checkout / 'tracked.txt').write_text('main')
        self.git('add', 'tracked.txt', cwd=self.checkout)
        self.git('commit', '-q', '-m', 'main', cwd=self.checkout)
        folder = self.checkout / 'var' / 'published'
        folder.mkdir(parents=True)
        (folder / 'latest.json').write_text('{}')
        out = self.publish('data', 'var/published')
        self.assertEqual(out.returncode, 1)
        self.assertIn('not a published-feed repository', out.stderr)
        self.assertEqual(self.git('status', '--porcelain', '--untracked-files=no', cwd=self.checkout), '')
        self.assertEqual(self.git('ls-remote', 'origin', cwd=self.checkout), '')
        self.assertEqual(self.run_script('--load', 'data', 'var/published').returncode, 1)

    def forecast_cycle(self, run, now):
        """The real publish_forecasts.sh, as one cycle of the live job runs it. Only the two model builders are fakes:
        like the real ones they write a new index.json every time, and new tiles only for a new model run."""
        python = self.base / 'bin' / 'python'
        if not python.exists():
            python.parent.mkdir()
            python.write_text(f'''#!/bin/sh
case "$2" in
  skippercast.forecast.build)
    mkdir -p var/forecasts/gfs_global
    printf '%s' "$RUN" > var/forecasts/gfs_global/manifest.json
    printf '{{"generated_at": "%s", "models": {{}}}}' "$NOW" | tee var/forecasts/index.json
    touch -d "$NOW" var/forecasts/index.json var/forecasts/gfs_global/manifest.json ;;
  skippercast.forecast.ensemble) echo '{{}}' ;;
  *) exec '{sys.executable}' "$@" ;;
esac
''')
            python.chmod(0o755)
            for name in ('scripts/publish_forecasts.sh', 'scripts/publish_branch_snapshot.sh', 'scripts/publish_branch_r2.sh',
                         'docs/forecast-data.md'):
                (self.checkout / name).parent.mkdir(exist_ok=True)
                shutil.copy(ROOT / name, self.checkout / name)
        env = {key: value for key, value in self.env.items() if not key.startswith('CLOUDFLARE_') and key != 'FORCE'}
        return subprocess.run(['bash', 'scripts/publish_forecasts.sh'], cwd=self.checkout, capture_output=True, text=True, timeout=60,
                              env={**env, 'RUN': run, 'NOW': now, 'PATH': f'{python.parent}{os.pathsep}{env["PATH"]}'})

    def test_every_cycle_of_a_live_job_can_publish_a_new_forecast_run(self):
        # 2026-12-21: once a cycle had found nothing new, every later cycle of the job was refused as "dirty", so a new
        # run waited for the next job, up to six hours.
        for now, run, new in (('22:37', '12Z', True), ('23:07', '12Z', False), ('23:37', '12Z', False),
                              ('00:07', '18Z', True), ('00:37', '18Z', False)):
            with self.subTest(now=now):
                out = self.forecast_cycle(run, now)
                self.assertEqual(out.returncode, 0, out.stderr)
                self.assertIn('Published new forecast tiles' if new else 'Forecast tiles unchanged', out.stdout)
                self.assertEqual(self.remote_files('forecasts')['gfs_global/manifest.json'], run)
                self.assertEqual(self.remote_commits('forecasts'), 1)
        self.assertIn('00:07', self.remote_files('forecasts')['index.json'])  # a cycle with nothing new pushes nothing

    def test_a_forecast_push_that_fails_is_made_good_by_the_next_cycle(self):
        hook = self.origin / 'hooks' / 'pre-receive'
        hook.parent.mkdir(exist_ok=True)
        for now, retry, run in (('22:37', '23:07', '12Z'), ('00:07', '00:37', '18Z')):  # the first ever publish, and a later one
            hook.write_text('#!/bin/sh\nexit 1\n')
            hook.chmod(0o755)
            self.assertNotEqual(self.forecast_cycle(run, now).returncode, 0)
            hook.unlink()
            out = self.forecast_cycle(run, retry)
            self.assertEqual(out.returncode, 0, out.stderr)
            self.assertEqual(self.remote_files('forecasts')['gfs_global/manifest.json'], run)

    def unsaved_work(self, path):
        """A commit, then one tracked, one untracked and one ignored file that exist nowhere else."""
        (path / '.gitignore').write_text('*.secret\n')
        (path / 'tracked.txt').write_text(f'committed in {path.name}')
        self.git('add', '.gitignore', 'tracked.txt', cwd=path)
        self.git('commit', '-q', '-m', 'work', cwd=path)
        work = {'tracked.txt': 'work in progress', 'new.txt': 'not added', 'local.secret': 'ignored'}
        for name, text in work.items():
            (path / name).write_text(text)
        return lambda: ({name: (path / name).read_text() for name in work if (path / name).exists()} == work,
                        self.git('rev-parse', 'HEAD', cwd=path))

    def test_forecast_cleanup_refuses_every_folder_the_publisher_did_not_make(self):
        # The branch exists on origin and is not what these folders hold, so --load would check it out over them too.
        self.seed_history('forecasts', 1)
        remote = self.remote_head('forecasts')
        pub = self.checkout / 'var' / 'forecasts-published'
        pub.parent.mkdir()
        checkout_work = self.unsaved_work(self.checkout)
        clone = self.clone('colleague')
        clone_work = self.unsaved_work(clone)
        neighbor = self.load('forecasts', 'var/forecasts-published', cwd=clone)  # the staging folder of another checkout
        (neighbor / 'tiles.bin').write_text('not pushed yet')
        worktree = self.base / 'worktree'
        self.git('worktree', 'add', '-q', '-b', 'topic', str(worktree), cwd=self.checkout)
        worktree_work = self.unsaved_work(worktree)
        before = checkout_work(), clone_work(), worktree_work()
        self.assertEqual([kept for kept, _ in before], [True] * 3)
        def refused():
            out = self.forecast_cycle('12Z', '22:37')
            self.assertNotEqual(out.returncode, 0)
            self.assertIn('not a published-feed repository', out.stderr)

        for name, target in (('this checkout', self.checkout), ('another clone', clone), ("another checkout's staging folder", neighbor)):
            with self.subTest(link_to=name):
                pub.symlink_to(target)
                refused()
                pub.unlink()
        with self.subTest('a plain folder'):
            pub.mkdir()
            refused()
            pub.rmdir()
        with self.subTest('another clone in its place'):
            clone.rename(pub)
            refused()
            pub.rename(clone)
        with self.subTest('a worktree of this checkout in its place'):
            self.git('worktree', 'move', str(worktree), str(pub), cwd=self.checkout)
            refused()
            self.git('worktree', 'move', str(pub), str(worktree), cwd=self.checkout)
        self.assertEqual((checkout_work(), clone_work(), worktree_work()), before)
        self.assertEqual((neighbor / 'tiles.bin').read_text(), 'not pushed yet')
        self.assertEqual(self.remote_head('forecasts'), remote)
        # The control: with nothing in the way the same cycle publishes.
        self.assertEqual(self.forecast_cycle('12Z', '22:37').returncode, 0)
        self.assertEqual(self.remote_files('forecasts')['gfs_global/manifest.json'], '12Z')

    def test_discard_needs_the_branch_the_folder_was_loaded_for(self):
        pub = self.load('conditions', 'var/live-published')
        (pub / 'latest.json').write_text('not pushed yet')
        out = self.run_script('--discard', 'forecasts', 'var/live-published')
        self.assertEqual(out.returncode, 1)
        self.assertIn('not a published-feed repository', out.stderr)
        self.assertEqual((pub / 'latest.json').read_text(), 'not pushed yet')
        self.assertEqual(self.run_script('--discard', 'conditions', 'var/live-published').returncode, 0)
        self.assertFalse((pub / 'latest.json').exists())


class WiringTests(unittest.TestCase):
    """Every feed branch goes through the snapshot helper; none commits with history."""

    def test_publishers_use_the_snapshot_helper(self):
        cycle = (ROOT / 'scripts' / 'live_cycle.sh').read_text()
        daily = (ROOT / '.github' / 'workflows' / 'daily-data.yml').read_text()
        forecasts = (ROOT / 'scripts' / 'publish_forecasts.sh').read_text()
        self.assertIn('publish_branch_snapshot.sh conditions var/live-published', cycle)
        self.assertIn('publish_branch_snapshot.sh data var/published', daily)
        self.assertIn('publish_branch_snapshot.sh forecasts "$pub"', forecasts)
        for text in (cycle, daily, forecasts):
            self.assertNotIn('git -C var/live-published commit', text)
            self.assertNotIn('git -C var/published commit', text)
            self.assertNotIn('push -q --force origin', text)
            self.assertIn('publish_branch_snapshot.sh --load', text)


if __name__ == '__main__':
    unittest.main()
