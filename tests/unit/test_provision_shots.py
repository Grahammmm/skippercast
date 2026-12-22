"""scripts/relief/provision_shots.py: link a matching-lock donor's node_modules into a fresh producer worktree.

AGE-2585 d49451fd: the hand-typed provisioning command for a new producer was refused by the agent command guard,
so the fine lane could not use the new producer. The script is that step as one plain command; these tests pin
that it links only an exact-lock donor and never leaves a half tree or replaces an existing one.
"""
import errno
import os
import shlex
import subprocess

from scripts.relief import provision_shots as P
from scripts.relief import run_region as rr


def checkout(path, lock='lock: 1\n', packages=('@playwright/test', 'esbuild')):
    path.mkdir()
    (path / 'package.json').write_text('{"name": "x"}\n')
    (path / 'pnpm-lock.yaml').write_text(lock)
    (path / 'pnpm-workspace.yaml').write_text('packages: []\n')
    for name in packages:
        (path / 'node_modules' / name).mkdir(parents=True)
        (path / 'node_modules' / name / 'package.json').write_text('{}\n')
    return path


def test_fresh_worktree_gets_the_donor_packages_as_hard_links(tmp_path, capsys):
    donor, fresh = checkout(tmp_path / 'donor'), checkout(tmp_path / 'fresh', packages=())
    assert P.main(['--donor', str(donor), '--root', str(fresh)]) == 0
    linked, original = fresh / 'node_modules/esbuild/package.json', donor / 'node_modules/esbuild/package.json'
    assert os.stat(linked).st_ino == os.stat(original).st_ino
    assert 'provisioned' in capsys.readouterr().out
    assert not list(fresh.glob('.node_modules.provision-*'))
    assert P.main(['--donor', str(donor), '--root', str(fresh)]) == 0  # rerun is a no-op
    assert 'already provisioned' in capsys.readouterr().out


def test_donor_with_a_different_lock_refuses_and_writes_nothing(tmp_path, capsys):
    donor, fresh = checkout(tmp_path / 'donor', lock='lock: 2\n'), checkout(tmp_path / 'fresh', packages=())
    assert P.main(['--donor', str(donor), '--root', str(fresh)]) == 3
    assert 'pnpm-lock.yaml differs' in capsys.readouterr().err
    assert not (fresh / 'node_modules').exists() and not list(fresh.glob('.node_modules.provision-*'))


def test_partial_target_or_unusable_donor_refuses(tmp_path, capsys):
    donor = checkout(tmp_path / 'donor')
    partial = checkout(tmp_path / 'partial', packages=('esbuild',))
    assert P.main(['--donor', str(donor), '--root', str(partial)]) == 3
    assert 'not replaced' in capsys.readouterr().err
    assert not (partial / 'node_modules/@playwright').exists()
    empty_donor, fresh = checkout(tmp_path / 'empty', packages=('esbuild',)), checkout(tmp_path / 'fresh', packages=())
    assert P.main(['--donor', str(empty_donor), '--root', str(fresh)]) == 3
    assert 'donor cannot serve' in capsys.readouterr().err and not (fresh / 'node_modules').exists()


def test_an_installed_tree_older_than_package_json_is_refused(tmp_path, capsys):
    """A producer whose node_modules predated a web/map dependency passed the check and failed at shots."""
    declares = '{"dependencies": {"@scope/later": "1.0.0"}}\n'
    stale, fresh = checkout(tmp_path / 'stale'), checkout(tmp_path / 'fresh', packages=())
    for root in (stale, fresh):
        (root / 'package.json').write_text(declares)
    assert '@scope/later' in str(rr.shots_runtime_problem(rr.Config(node_modules=stale / 'node_modules')))
    assert P.main(['--donor', str(stale), '--root', str(fresh)]) == 3
    assert 'donor cannot serve' in capsys.readouterr().err and not (fresh / 'node_modules').exists()
    (stale / 'node_modules/@scope/later').mkdir(parents=True)
    (stale / 'node_modules/@scope/later/package.json').write_text('{}\n')
    assert P.main(['--donor', str(stale), '--root', str(fresh)]) == 0


def test_the_printed_recovery_command_runs_as_displayed(tmp_path):
    """#4319 RETURN 1: the refusal named a non-executable script; run the exact displayed argv."""
    donor, fresh = checkout(tmp_path / 'donor'), checkout(tmp_path / 'fresh', packages=())
    problem = rr.shots_runtime_problem(rr.Config(node_modules=fresh / 'node_modules'))
    shown = problem.split("link a matching-lock donor's with '", 1)[1].split("'", 1)[0]
    argv = [str(donor) if part == '<checkout>' else part for part in shlex.split(shown)]
    done = subprocess.run([*argv, '--root', str(fresh)], capture_output=True, text=True, timeout=60)
    assert done.returncode == 0, done.stderr
    assert 'provisioned' in done.stdout and (fresh / 'node_modules/esbuild/package.json').is_file()


def test_a_file_that_cannot_be_linked_refuses_and_leaves_no_staging(tmp_path, capsys, monkeypatch):
    """#4319 RETURN 2: copytree gathers per-file link errors (EXDEV) into shutil.Error; refuse cleanly."""
    donor, fresh = checkout(tmp_path / 'donor'), checkout(tmp_path / 'fresh', packages=())
    real_link = os.link

    def link(src, dst, *a, **k):
        if 'esbuild' in str(src):
            raise OSError(errno.EXDEV, 'Invalid cross-device link', src)
        return real_link(src, dst, *a, **k)

    monkeypatch.setattr(P.os, 'link', link)
    assert P.main(['--donor', str(donor), '--root', str(fresh)]) == 3
    err = capsys.readouterr().err
    assert 'provision_shots: refused: 1 file(s) could not be hard-linked' in err and 'Traceback' not in err
    assert not (fresh / 'node_modules').exists() and not list(fresh.glob('.node_modules.provision-*'))
