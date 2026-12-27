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

    def test_a_load_starts_no_git_maintenance(self):
        # Recent git prunes worktrees in the background after a fetch. The one --load was just making had no gitdir file
        # yet and was deleted: "could not open '.git/worktrees/pub/locked' for writing" (CI, git 2.56.1).
        self.seed_history('forecasts', 1)
        self.env['GIT_TRACE'] = '1'
        plain = subprocess.run(['git', 'fetch', '-q', 'origin', 'refs/heads/forecasts'], cwd=self.checkout, env=self.env,
                               check=True, capture_output=True, text=True)
        self.assertIn('maintenance run', plain.stderr)  # an ordinary fetch starts it, and the trace shows it
        first = self.run_script('--load', 'forecasts', 'var/forecasts')
        self.assertEqual(first.returncode, 0, first.stderr)
        self.publish_from_elsewhere('other', '{}')
        reload = self.run_script('--load', 'forecasts', 'var/forecasts')
        self.assertEqual(reload.returncode, 0, reload.stderr)
        self.assertIn('reloading', reload.stdout)
        for out in (first, reload):
            self.assertRegex(out.stderr, r'built-in: git fetch ')
            self.assertNotIn('maintenance run', out.stderr)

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

    def test_a_copy_that_stops_halfway_is_made_good_by_the_next_cycle(self):
        self.assertEqual(self.forecast_cycle('12Z', '22:37').returncode, 0)
        (self.checkout / 'var' / 'forecasts' / 'new.json').write_text('{}')
        readme = self.checkout / 'docs' / 'forecast-data.md'
        readme.rename(readme.with_suffix('.away'))  # the step after the copy fails, before anything is staged
        self.assertNotEqual(self.forecast_cycle('18Z', '23:07').returncode, 0)
        readme.with_suffix('.away').rename(readme)
        out = self.forecast_cycle('18Z', '23:37')
        self.assertEqual(out.returncode, 0, out.stderr)
        files = self.remote_files('forecasts')
        self.assertEqual((files['gfs_global/manifest.json'], files['new.json']), ('18Z', '{}'))

    def test_a_cycle_never_drops_work_it_did_not_write(self):
        # A folder with unpushed work that this checkout did not make, at the place where it keeps its own: the staging
        # folder of another checkout, moved or linked here, and a link to an ordinary clone. A plain staging repository
        # comes from a time when the branch was not on origin yet, a worktree from after that.
        pub = self.checkout / 'var' / 'forecasts-published'
        pub.parent.mkdir()
        work = {'latest.json': 'work in progress', 'tiles.bin': 'not pushed yet', 'local.cache': 'ignored by git'}
        for form in ('moved repository', 'moved worktree', 'linked worktree', 'linked clone'):
            for origin_moved in (False, True):
                with self.subTest(form, origin_moved=origin_moved):
                    name = f'{form} {origin_moved}'.replace(' ', '-')
                    self.git('--git-dir', str(self.origin), 'update-ref', '-d', 'refs/heads/forecasts')
                    if form != 'moved repository':
                        self.publish_from_elsewhere(f'first-{name}', 'published')
                    other = self.clone(f'other-{name}')
                    if form == 'linked clone':
                        staging = other
                        self.git('fetch', '-q', 'origin', 'forecasts', cwd=other)
                        self.git('checkout', '-q', '-b', 'mine', 'FETCH_HEAD', cwd=other)
                    else:
                        staging = self.load('forecasts', 'var/forecasts-published', cwd=other)
                    (staging / self.git('rev-parse', '--git-path', 'info/exclude', cwd=staging)).write_text('local.cache\n')
                    for file, content in work.items():
                        (staging / file).write_text(content)
                    self.assertNotIn('local.cache', self.git('status', '--porcelain', '-uall', cwd=staging))
                    if form == 'moved repository':
                        staging.rename(pub)
                    elif form == 'moved worktree':
                        self.git('worktree', 'move', str(staging), str(pub), cwd=other)
                    else:
                        pub.symlink_to(staging)
                    if origin_moved:
                        self.publish_from_elsewhere(f'second-{name}', 'newer')
                    before = self.git('ls-remote', 'origin', cwd=self.checkout)

                    out = self.forecast_cycle('12Z', '22:37')
                    left = {file: (pub / file).read_text() for file in work if (pub / file).exists()}
                    pub.rename(self.base / f'kept-{name}')  # out of the way of the next case, also when this one fails
                    self.assertEqual(left, work)
                    self.assertEqual(out.returncode, 1)
                    self.assertIn('was not made by this checkout' if origin_moved else 'is dirty', out.stderr)
                    self.assertEqual(self.git('ls-remote', 'origin', cwd=self.checkout), before)
        # The control: with nothing in the way the same cycle publishes.
        self.assertEqual(self.forecast_cycle('12Z', '22:37').returncode, 0)
        self.assertEqual(self.remote_files('forecasts')['gfs_global/manifest.json'], '12Z')

    def publish_from_elsewhere(self, name, content):
        """Another checkout publishes the forecasts branch."""
        writer = self.clone(name)
        (self.load('forecasts', 'var/pub', cwd=writer) / 'latest.json').write_text(content)
        out = self.publish('forecasts', 'var/pub', cwd=writer)
        self.assertEqual(out.returncode, 0, out.stderr)

    def test_a_reload_needs_the_folder_this_checkout_made_here_for_this_branch(self):
        var = self.checkout / 'var'

        def refused(case, folder):
            (folder / 'note.txt').write_text('mine')
            self.publish_from_elsewhere(f'writer of {case}', f'newer: {case}')
            with self.subTest(case):
                out = self.run_script('--load', 'forecasts', str(folder.relative_to(self.checkout)))
                self.assertTrue((folder / 'note.txt').exists(), 'the work in it is gone')
                self.assertEqual(out.returncode, 1)
                self.assertIn('was not made by this checkout for forecasts', out.stderr)

        # An older checkout stood at this very path, so its folder names the same place.
        self.load('forecasts', 'var/old')  # branch absent: a plain repository, which can be moved with mv
        self.checkout.rename(self.base / 'older')
        self.clone('checkout')
        var.mkdir()
        (self.base / 'older' / 'var' / 'old').rename(var / 'old')
        refused('older checkout', var / 'old')

        self.git('worktree', 'move', str(self.load('forecasts', 'var/made')), str(var / 'moved'), cwd=self.checkout)
        refused('another place', var / 'moved')

        (var / 'link').symlink_to(self.load('forecasts', 'var/linked'))
        refused('a link', var / 'link')

        self.seed_history('data', 1)
        refused('another branch', self.load('data', 'var/data'))

    def test_ignored_files_are_kept_in_a_folder_from_elsewhere_and_do_not_stop_our_own(self):
        self.publish_from_elsewhere('first', 'published')
        other = self.clone('other')
        pub = self.checkout / 'var' / 'forecasts-published'
        pub.parent.mkdir()
        for name, owner in (('elsewhere', other), ('ours', self.checkout)):
            with self.subTest(name):
                staging = self.load('forecasts', 'var/forecasts-published', cwd=owner)
                (staging / self.git('rev-parse', '--git-path', 'info/exclude', cwd=staging)).write_text('local.cache\n')
                (staging / 'local.cache').write_text('mine')
                if owner is other:
                    self.git('worktree', 'move', str(staging), str(pub), cwd=other)
                out = self.forecast_cycle('12Z', '22:37')
                if owner is other:
                    self.assertEqual((pub / 'local.cache').read_text(), 'mine')
                    self.assertIn('is dirty', out.stderr)
                    pub.rename(self.base / 'kept')
                else:
                    self.assertEqual(out.returncode, 0, out.stderr)
                    self.assertEqual(self.remote_files('forecasts')['gfs_global/manifest.json'], '12Z')

    def test_a_folder_made_before_the_branch_existed_still_reloads(self):
        ours = self.load('forecasts', 'var/forecasts-published')  # branch absent: a plain repository
        self.publish_from_elsewhere('other', 'theirs')
        (ours / 'latest.json').write_text('ours')
        self.assertEqual(self.publish('forecasts', 'var/forecasts-published').returncode, 1)  # refused by the lease
        self.load('forecasts', 'var/forecasts-published')
        self.assertEqual((ours / 'latest.json').read_text(), 'theirs')
        (ours / 'latest.json').write_text('ours')
        self.assertEqual(self.publish('forecasts', 'var/forecasts-published').returncode, 0)
        self.assertEqual(self.remote_files('forecasts'), {'latest.json': 'ours'})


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
