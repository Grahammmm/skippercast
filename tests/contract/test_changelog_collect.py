"""One changelog note per PR: open PRs merge in any order, and a release cut loses no note."""
import subprocess
import sys

import pytest

from tests._support import ROOT

BASE = '# Changelog\n\n## Unreleased\n\n- Old line.\n\n### Internal\n\n- Old internal.\n\n## 1.0.0\n\n- Released.\n'


def collect(root, *args):
    return subprocess.run([sys.executable, str(ROOT / 'scripts/changelog_collect.py'), '--root', str(root), *args],
                          capture_output=True, text=True)


def repo(tmp_path, notes, base=BASE):
    folder = tmp_path / 'docs/changelog.d'
    folder.mkdir(parents=True)
    (tmp_path / 'CHANGELOG.md').write_text(base, encoding='utf-8')
    for name, body in notes.items():
        (folder / name).write_text(body, encoding='utf-8')
    return folder


def test_notes_land_in_their_sections_and_are_consumed(tmp_path):
    folder = repo(tmp_path, {'b.md': '- B “quoted”.\n', 'a.md': '- A,\n  wrapped.\n', 'c.internal.md': '- C.\n'})
    result = collect(tmp_path)
    assert result.returncode == 0, result.stderr
    assert (tmp_path / 'CHANGELOG.md').read_text(encoding='utf-8') == (
        '# Changelog\n\n## Unreleased\n\n- A,\n  wrapped.\n\n- B “quoted”.\n\n- Old line.\n\n'
        '### Internal\n\n- C.\n\n- Old internal.\n\n## 1.0.0\n\n- Released.\n')
    assert not list(folder.iterdir())


def test_internal_section_is_created_when_the_last_release_took_it(tmp_path):
    repo(tmp_path, {'c.internal.md': '- C.\n'}, '# Changelog\n\n## Unreleased\n\n## 1.0.0\n\n- Released.\n')
    assert collect(tmp_path).returncode == 0
    assert (tmp_path / 'CHANGELOG.md').read_text() == (
        '# Changelog\n\n## Unreleased\n\n### Internal\n\n- C.\n\n## 1.0.0\n\n- Released.\n')


@pytest.mark.parametrize('name, body', [
    ('Bad Name.md', '- x\n'), ('x.txt', '- x\n'), ('x.md', ''), ('x.md', 'no bullet\n'),
    ('x.md', '- x\n\n## 9.9.9\n'), ('x.md', '- x\n```\n')])
def test_a_bad_note_stops_the_cut_before_any_write(tmp_path, name, body):
    folder = repo(tmp_path, {'good.md': '- Good.\n', name: body})
    result = collect(tmp_path)
    assert result.returncode == 1 and name in result.stderr
    assert (tmp_path / 'CHANGELOG.md').read_text() == BASE
    assert (folder / 'good.md').exists()


def test_repository_notes_are_valid():
    result = collect(ROOT, '--check')
    assert result.returncode == 0, result.stderr
