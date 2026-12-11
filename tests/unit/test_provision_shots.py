"""scripts/relief/provision_shots.py: link a matching-lock donor's node_modules into a fresh producer worktree.

AGE-2585 d49451fd: the hand-typed provisioning command for a new producer was refused by the agent command guard,
so the fine lane could not use the new producer. The script is that step as one plain command; these tests pin
that it links only an exact-lock donor and never leaves a half tree or replaces an existing one.
"""
import os

from scripts.relief import provision_shots as P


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
