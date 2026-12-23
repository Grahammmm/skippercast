"""The builder's side of a release: taking over the live one, naming its model runs, and asking the site to make it live."""
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys

import pytest

from scripts import load_release, publish_r2
from scripts.publish_r2 import CURRENT, REFUSED, ask_site, model_runs, noted, sync
from tests._support import ROOT
from tests.integration.test_r2_snapshots import FakeS3

KEY = 'made-up-for-tests-made-up-for-tests-0001'
ENV = {'FEED_HOST_NAME': 'alpha', 'FEED_HOST_KEY': KEY, 'FEED_LEASE': '4', 'CLOUDFLARE_API_TOKEN': 'made-up', 'CLOUDFLARE_ACCOUNT_ID': 'made-up'}


class Site:
    """Stands in for the Worker: moves the pointer when it says yes."""

    def __init__(self, s3, why=None, lost=0):
        self.s3, self.why, self.lost, self.asked = s3, why, lost, []

    def __call__(self, path, body, environ):
        self.asked.append(body)
        if self.why:
            return 409, {'ok': False, 'why': self.why, 'detail': 'gfs_global: x'}
        pointer = json.dumps({'schema_version': 1, 'generation': body['generation'], 'lease': body['lease']})
        self.s3.put_object('b', f"{body['prefix']}/{CURRENT}", pointer.encode())
        if self.lost:
            self.lost -= 1
            raise OSError('no answer')
        return 200, {'ok': True}


def tree(folder, files):
    for name, text in files.items():
        (folder / name).parent.mkdir(parents=True, exist_ok=True)
        (folder / name).write_text(text)
    return folder


def publish(s3, folder, prefix='conditions', **kwargs):
    site = Site(s3, **kwargs)
    return site, lambda: sync(s3, 'b', folder, prefix, commit=ask_site(prefix, folder, ENV, site, sleep=lambda _: None))


def content(folder):
    return {p.relative_to(folder).as_posix(): p.read_text() for p in sorted(folder.rglob('*')) if p.is_file()}


def test_the_other_computer_goes_on_from_the_live_release(tmp_path):
    s3, first, second = FakeS3(), tree(tmp_path / 'first', {'latest.json': '1', 'regions/a/x.json': 'a', 'regions/b/x.json': 'a'}), tmp_path / 'second'
    site, go = publish(s3, first)
    go()
    assert site.asked[0]['base'] == '' and site.asked[0]['lease'] == 4
    assert load_release.load(s3, 'b', 'conditions', second) is True
    assert content(second) == content(first)
    assert noted(second) == noted(first) == site.asked[0]['generation']
    assert load_release.load(s3, 'b', 'conditions', second) is False, 'nothing to change'
    # It publishes, and the first one comes back with files of its own that never went live.
    tree(second, {'latest.json': '2'})
    site, go = publish(s3, second)
    go()
    assert site.asked[0]['base'] == noted(first)
    tree(first, {'latest.json': 'old and unpublished', 'left/over.json': 'x'})
    assert load_release.load(s3, 'b', 'conditions', first) is True
    assert content(first) == content(second)


def test_old_working_files_go_when_somebody_else_published(tmp_path, monkeypatch):
    s3, folder, stale = FakeS3(), tree(tmp_path / 'tree', {'latest.json': '1'}), tree(tmp_path / 'live', {'regions/a/latest.json': 'three days old'})
    publish(s3, folder)[1]()
    monkeypatch.setattr(load_release, 'client', lambda *_: s3)
    for name, value in ENV.items():
        monkeypatch.setenv(name, value)
    args = ['conditions', str(folder), '--stale', str(stale), '--bucket', 'b']
    load_release.main(args)
    assert stale.exists(), 'its own last release: the working files are of today'
    (folder / 'latest.json').write_text('not what is live')
    load_release.main(args)
    assert not stale.exists() and (folder / 'latest.json').read_text() == '1'


def test_a_damaged_or_strange_release_is_never_taken(tmp_path):
    s3 = FakeS3()
    publish(s3, tree(tmp_path / 'tree', {'latest.json': '1'}))[1]()
    generation = noted(tmp_path / 'tree')
    release, blob = f'conditions/.r2-releases/{generation}.json', next(k for k in s3.objects if '.r2-objects/' in k)
    for key, match in ((blob, 'damaged in the store'), (release, 'damaged')):
        kept = s3.objects[key]
        s3.objects[key] = {**kept, 'Body': kept['Body'] + b' '}
        with pytest.raises(ValueError, match=match):
            load_release.load(s3, 'b', 'conditions', tmp_path / 'other')
        s3.objects[key] = kept
    for name in ('../up.json', '/etc/x', '.git/config', 'a/../../b', ''):
        assert not load_release.safe(name)
    assert load_release.safe('regions/a/tiles/1_2.json')


def test_only_the_site_moves_the_pointer(tmp_path):
    s3, folder = FakeS3(), tree(tmp_path / 'tree', {'latest.json': '1'})
    for prefix in ('conditions', 'forecasts'):
        with pytest.raises(ValueError, match='only the site moves the pointer'):
            sync(s3, 'b', folder, prefix)
    assert s3.objects == {}
    with pytest.raises(ValueError, match='only the site'):
        sync(s3, 'b', folder, 'data', commit=lambda _: None)
    # The store sees no write of a pointer from here, only the site's.
    site, go = publish(s3, folder, why='lease')
    with pytest.raises(publish_r2.Refused, match='lease'):
        go()
    assert f'conditions/{CURRENT}' not in s3.objects
    assert noted(folder) == ''


def test_a_lost_answer_is_asked_again(tmp_path):
    s3, folder = FakeS3(), tree(tmp_path / 'tree', {'latest.json': '1'})
    site, go = publish(s3, folder, lost=2)
    go()
    assert len(site.asked) == 3 and noted(folder) == site.asked[0]['generation']
    site, go = publish(s3, tree(folder, {'latest.json': '2'}), lost=3)
    with pytest.raises(OSError):
        go()
    assert noted(folder) != site.asked[0]['generation'], 'nobody said yes: the next build looks at what is live'


def test_no_lease_no_publication(tmp_path):
    for missing in ('FEED_HOST_NAME', 'FEED_HOST_KEY', 'FEED_LEASE'):
        assert ask_site('conditions', tmp_path, {k: v for k, v in ENV.items() if k != missing}) is None


def test_a_release_names_the_model_run_behind_each_forecast(tmp_path):
    def forecast(**runs):
        return json.dumps({'forecast': {'models': {m: {'meta': run and {'last_run_initialisation_time': run}} for m, run in runs.items()}}})
    tree(tmp_path / 'c', {'regions/a/intelligence.json': forecast(gfs_global=100, ecmwf_wam=None), 'regions/b/intelligence.json': forecast(gfs_global=90), 'regions/c/latest.json': '{}'})
    assert model_runs(tmp_path / 'c', 'conditions') == {'a/gfs_global': 100, 'b/gfs_global': 90}
    tree(tmp_path / 'f', {'gfs_global/manifest.json': '{"cycle": 100}', 'ncep_gefs025/manifest.json': '{"cycle": 80}', 'index.json': '{}'})
    assert model_runs(tmp_path / 'f', 'forecasts') == {'gfs_global': 100, 'ncep_gefs025': 80}


def test_the_command_writes_the_runs_and_tells_a_refusal_apart(tmp_path, monkeypatch, capsys):
    s3, folder = FakeS3(), tree(tmp_path / 'f', {'gfs_global/manifest.json': '{"cycle": 100}', 'index.json': '{}'})
    for name, value in ENV.items():
        monkeypatch.setenv(name, value)
    monkeypatch.setattr(publish_r2, 'client', lambda *_: s3)
    monkeypatch.setattr(sys, 'argv', ['publish_r2.py', str(folder), 'forecasts', '--bucket', 'b'])
    from skippercast import feed_host
    for site, code in ((Site(s3), 0), (Site(s3, why='older'), REFUSED)):
        monkeypatch.setattr(feed_host, 'ask', site)
        assert publish_r2.run() == code
    assert '::error title=R2 publish refused::forecasts release' in capsys.readouterr().out
    assert json.loads((folder / 'model-runs.json').read_text()) == {'schema_version': 1, 'runs': {'gfs_global': 100}}
    monkeypatch.delenv('FEED_LEASE')
    before = dict(s3.objects)
    assert publish_r2.run() == 0
    assert 'has no lease' in capsys.readouterr().out and s3.objects == before


@pytest.mark.parametrize('refused', [False, True])
def test_the_tiles_of_a_refused_build_make_way_for_the_live_ones(tmp_path, refused):
    """The real publish_forecasts.sh; only python is a stand-in."""
    (tmp_path / 'bin').mkdir()
    fake = tmp_path / 'bin/python'
    fake.write_text('''#!/bin/sh
case "$*" in
  "scripts/load_release.py forecasts "*) mkdir -p "$3/gfs_global"; echo live > "$3/gfs_global/manifest.json"; echo live > "$3/index.json" ;;
  *skippercast.forecast.build*) mkdir -p var/forecasts/gfs_global; echo my own > var/forecasts/gfs_global/manifest.json; echo '{"models": {}}' | tee var/forecasts/index.json ;;
  *skippercast.forecast.ensemble*) echo '{}' ;;
  "scripts/publish_r2.py "*) cat "$2/gfs_global/manifest.json" > sent; exit "$REFUSE" ;;
  *) cat > /dev/null ;;
esac
''')
    fake.chmod(0o755)
    for name in ('scripts/publish_forecasts.sh', 'docs/forecast-data.md'):
        (tmp_path / name).parent.mkdir(exist_ok=True)
        shutil.copy(ROOT / name, tmp_path / name)
    done = subprocess.run(['bash', 'scripts/publish_forecasts.sh'], cwd=tmp_path, capture_output=True, text=True, timeout=60,
                          env={**os.environ, 'PATH': f'{fake.parent}{os.pathsep}{os.environ["PATH"]}', 'REFUSE': str(REFUSED if refused else 0)})
    assert done.returncode == (REFUSED if refused else 0), done.stderr
    assert (tmp_path / 'sent').read_text() == 'my own\n'
    assert (tmp_path / 'var/forecasts/gfs_global/manifest.json').read_text() == ('live\n' if refused else 'my own\n')


# ---- the service files ---------------------------------------------------------------------------------------------

def test_install_and_undo_touch_only_the_account_that_runs_them(tmp_path):
    """The real install.sh in a copy of the checkout, with stand-ins for python3.13, systemctl and loginctl."""
    checkout, home, tools, log = tmp_path / 'checkout', tmp_path / 'home', tmp_path / 'bin', tmp_path / 'log'
    shutil.copytree(ROOT / 'deployments/feed-host', checkout / 'deployments/feed-host')
    home.mkdir()
    tools.mkdir()
    for name, body in {'systemctl': f'echo "systemctl $*" >> "{log}"', 'loginctl': 'echo no', 'node': 'true', 'rsync': 'true',
                       'python3.13': 'mkdir -p "$3/bin"; printf "#!/bin/sh\\n" > "$3/bin/python"; chmod 755 "$3/bin/python"'}.items():
        (tools / name).write_text(f'#!/bin/sh\n{body}\n')
        (tools / name).chmod(0o755)
    unit, settings = home / '.config/systemd/user/skippercast-feed-host.service', home / '.config/skippercast/feed-host.env'

    def run(*args):
        log.write_text('')
        done = subprocess.run(['bash', str(checkout / 'deployments/feed-host/install.sh'), *args], capture_output=True, text=True, timeout=60,
                              env={'HOME': str(home), 'PATH': f'{tools}{os.pathsep}/usr/bin{os.pathsep}/bin'})
        return done.returncode, done.stdout + done.stderr, log.read_text().splitlines()

    assert run('--undo') == (0, f'Not installed: there is no {unit}.\n', [])
    code, output, calls = run()
    assert (code, calls) == (1, []) and 'Fill in' in output
    assert settings.stat().st_mode & 0o777 == 0o600
    code, output, calls = run()
    assert (code, calls) == (1, []) and 'FEED_HOST_NAME' in output and not unit.exists()
    settings.write_text(settings.read_text().replace('FEED_HOST_NAME=', 'FEED_HOST_NAME=alpha'))
    settings.chmod(0o644)
    assert run()[0] == 1
    settings.chmod(0o600)
    code, output, calls = run()
    assert code == 0, output
    assert calls == ['systemctl --user daemon-reload', 'systemctl --user enable skippercast-feed-host.service', 'systemctl --user restart skippercast-feed-host.service']
    first = unit.read_text()
    assert '@' not in first and f'WorkingDirectory={checkout}\n' in first and f'EnvironmentFile={settings}\n' in first and str(tools) in first
    # An update, then back to the version from before, then gone.
    source = checkout / 'deployments/feed-host/skippercast-feed-host.service'
    source.write_text(source.read_text().replace('RestartSec=30', 'RestartSec=60'))
    assert run()[0] == 0
    assert 'RestartSec=60' in unit.read_text()
    code, output, calls = run('--undo')
    assert code == 0 and unit.read_text() == first and 'from before runs again' in output
    code, output, calls = run('--undo')
    assert code == 0 and not unit.exists() and calls == ['systemctl --user disable --now skippercast-feed-host.service', 'systemctl --user daemon-reload']
    assert settings.exists()
    assert sorted(p.name for p in unit.parent.iterdir()) == []


def test_no_key_or_name_of_a_computer_is_in_the_repository():
    example = (ROOT / 'deployments/feed-host/feed-host.env.example').read_text()
    assert [line for line in example.splitlines() if line and not line.startswith('#')] == [
        'FEED_HOST_NAME=', 'FEED_HOST_KEY=', 'CLOUDFLARE_ACCOUNT_ID=', 'CLOUDFLARE_API_TOKEN=', 'FEEDS_PUBLIC_BASE=https://skippercast.com']
    assert Path(ROOT / 'deployments/feed-host/install.sh').stat().st_mode & 0o111
