"""Installed skills still name the removed coast tools (AGE-7061). They get a sentence that helps, not a bare 'No module named'."""
import subprocess
import sys

import pytest

from tests._support import ROOT


@pytest.mark.parametrize('module', ['skippercast.coastal', 'skippercast.coastal.cli',
                                    'skippercast.coastal.coordinator.source_free', 'skippercast.coastal.render.terrain_only'])
def test_a_removed_coast_command_says_where_the_work_went(module):
    run = subprocess.run([sys.executable, '-m', module, '--help'], cwd=ROOT / 'src', capture_output=True, text=True)
    assert run.returncode != 0
    assert 'git worktree add ../coast-campaign' in run.stderr
    assert (ROOT / 'docs/region-pipeline.md').is_file() and 'docs/region-pipeline.md' in run.stderr
