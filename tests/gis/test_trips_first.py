"""A computer that takes over publishes a newly confirmed trip forecast before the slow layers start, or leaves the last one.

The real scripts from the build command of the host to the answer of a trip, on a set clock; made-up providers and store.
"""
from datetime import datetime, timedelta, timezone
import json
import os
import pickle
import shutil
import subprocess
import sys

import pytest

from scripts import load_release
from scripts.refresh_trips import main as refresh_trips
from skippercast.forecast.local import confirmed_since
from skippercast.pipeline import intelligence
from skippercast.platform.contracts import load_region
from tests._support import FIXTURES, ROOT
from tests.integration.test_feed_release import ENV, content, publish, tree
from tests.integration.test_r2_snapshots import FakeS3

NOW = datetime(2027, 1, 12, 18, 0, tzinfo=timezone.utc)
BEFORE = NOW - timedelta(hours=2)
WINDS, SEAS = ('gfs_global', 'ecmwf_ifs025'), ('ncep_gfswave016', 'ecmwf_wam')
REGIONS = [region for path in sorted((ROOT / 'regions').glob('*/region.json')) if (region := json.loads(path.read_text()))['status'] != 'draft']
CALM, WINDY = [5, 6, 3], [23, 28, 10]  # knots, knots, feet
PYTHON = f'#!/bin/sh\nexec "{sys.executable}" "{ROOT}/tests/helpers/takeover_python.py" "$@"\n'
SLOW = '''cp store store-at-slow
echo slow >> steps
mkdir -p var/live/regions
echo '{"completed_at": "now", "sources": {}, "health": {"issues": []}}' > var/live/latest.json
for name in habitat-health intelligence-health regions/index; do echo '{"regions": []}' > var/live/$name.json; done
'''


def stamp(moment):
    return moment.strftime('%Y-%m-%dT%H:%M:%SZ')


def runs(cycle, wind, sea, models=WINDS + SEAS):
    return {model: [cycle.isoformat(), wind if model in WINDS else sea] for model in models}


OLD_RUN, NEW_RUN = runs(NOW - timedelta(hours=18), 2.5, 1), runs(NOW - timedelta(hours=6), 12, 3)


class Host:
    """A computer with nothing but the program, and the store both computers share."""

    def __init__(self, folder, store):
        self.root, self.store = folder, store
        for name in ('bin', 'scripts', 'docs'):
            (folder / name).mkdir(parents=True)
        for name in ('scripts/trips_first.sh', 'scripts/publish_forecasts.sh', 'scripts/trip_feeds.mjs', 'scripts/report_conditions.py', 'docs/forecast-data.md'):
            shutil.copy(ROOT / name, folder / name)
        (folder / 'server').symlink_to(ROOT / 'server')
        (folder / 'scripts/live_cycle.sh').write_text(SLOW)
        (folder / 'bin/python').write_text(PYTHON)
        (folder / 'bin/python').chmod(0o755)
        (folder / 'bin/date').write_text('#!/bin/sh\necho "$TAKEOVER_NOW"\n')
        (folder / 'bin/date').chmod(0o755)

    def build(self, now, lease, models, **world):
        """One build as the service starts it. Returns its exit status, whether the slow part ran, and what it printed."""
        shutil.copy(self.store, self.root / 'store')
        (self.root / 'steps').write_text('')
        (self.root / 'world.json').write_text(json.dumps({'now': now.isoformat(), 'store': str(self.root / 'store'), 'models': models, **world}))
        env = {**os.environ, **ENV, 'FEED_LEASE': str(lease), 'TAKEOVER': str(self.root / 'world.json'), 'TAKEOVER_NOW': stamp(now),
               'PATH': f'{self.root / "bin"}{os.pathsep}{os.environ["PATH"]}', 'PYTHONPATH': str(ROOT / 'src')}
        env.pop('GITHUB_STEP_SUMMARY', None)
        done = subprocess.run([sys.executable, '-m', 'skippercast.feed_host', '--cycle'], cwd=self.root, env=env, capture_output=True, text=True, timeout=110)
        shutil.copy(self.root / 'store', self.store)
        return done.returncode, (self.root / 'steps').read_text() == 'slow\n', done.stdout + done.stderr


def live(store, folder, prefix='conditions'):
    """The live release in the store, as a folder."""
    s3 = FakeS3()
    s3.objects = pickle.loads(store.read_bytes())
    load_release.load(s3, 'b', prefix, folder)
    return folder


def changed(before, folder):
    """The names of the files that are not as they were."""
    now = content(folder)
    return sorted(name for name in before.keys() | now.keys() if before.get(name) != now.get(name))


def answers(folder, at=NOW + timedelta(minutes=10)):
    """What a trip from 11 to 13 today reads at every point."""
    done = subprocess.run(['node', str(ROOT / 'tests/helpers/trip-answers.mjs'), str(folder), at.isoformat(), '2027-01-12', '11', '13'], capture_output=True, text=True, timeout=60)
    assert done.returncode == 0, done.stderr
    return json.loads(done.stdout)


def every(answer):
    return {f"{region['id']}/{point['id']}": answer for region in REGIONS for point in region['forecast_points']}


def bare(region):
    """A forecast without any model yet."""
    feed = json.loads((FIXTURES / 'feeds/intelligence.json').read_text())
    points = [[p['id'], p['latitude'], p['longitude']] for p in region['forecast_points']]
    return {**feed, 'region_id': region['id'], 'sources': {k: v for k, v in feed['sources'].items() if not k.startswith('model-')},
            'forecast': {'region_id': region['id'], 'requested_points': points, 'models': {}, 'currents': {'points': []}, 'retrieved': 0}}


@pytest.fixture(scope='module')
def accepted(tmp_path_factory):
    """A store in which the first computer published calm weather for every region two hours ago, and a wind ensemble."""
    folder = tmp_path_factory.mktemp('first')
    s3, store = FakeS3(), folder / 'shared'
    files = {f"regions/{region['id']}/intelligence.json": json.dumps(bare(region)) for region in REGIONS}
    publish(s3, tree(folder / 'conditions', {**files, 'latest.json': '"readings"', 'regions/morro-bay/habitat-dynamics.json': '"habitat"'}))[1]()
    publish(s3, tree(folder / 'forecasts', {'index.json': '{"models": {}}', 'ncep_gefs025/manifest.json': '{"cycle": 1800000000}'}), 'forecasts')[1]()
    store.write_bytes(pickle.dumps(s3.objects))
    code, slow, said = Host(folder / 'host', store).build(BEFORE, 1, OLD_RUN)
    assert (code, slow) == (0, True), said
    assert f'Trip forecasts: {len(REGIONS)} regions new, 0 kept' in said, said
    assert answers(live(store, folder / 'live')) == every(CALM)
    return store


@pytest.fixture
def second(accepted, tmp_path):
    """The second computer, empty, and what was live before it took over."""
    store = shutil.copy(accepted, tmp_path / 'shared')
    host = Host(tmp_path / 'host', store)
    host.before = content(live(store, tmp_path / 'before'))
    return host


def test_the_answer_of_every_trip_changes_before_the_slow_layers_start(second, tmp_path):
    code, slow, said = second.build(NOW, 2, NEW_RUN)
    assert (code, slow) == (0, True), said
    first = live(second.root / 'store-at-slow', tmp_path / 'first')
    assert answers(first) == every(WINDY)
    for region in REGIONS:
        name = f"regions/{region['id']}/intelligence.json"
        new, old = json.loads((first / name).read_text()), json.loads(second.before[name])
        assert new['completed_at'] == stamp(NOW + timedelta(minutes=3)), 'when the providers answered, not when it was sampled'
        assert {new['sources']['model-' + model]['input_at'] for model in WINDS + SEAS} == {new['completed_at']}
        assert new['health']['forecast_coverage'] == new['forecast']['coverage']['summary']
        for same in ('generated_at', 'ocean_collected_at', 'verification'):
            assert new[same] == old[same], same
    assert (first / 'latest.json').read_text() == '"readings"' and (first / 'regions/morro-bay/habitat-dynamics.json').is_file()
    ensemble = live(second.root / 'store-at-slow', tmp_path / 'tiles', 'forecasts') / 'ncep_gefs025/manifest.json'
    assert ensemble.read_text() == '{"cycle": 1800000000}', 'the wind ensemble waits, and its live files stay'
    # The next build of the same lease is an ordinary one.
    code, slow, said = second.build(NOW + timedelta(minutes=30), 2, {})
    assert (code, slow, 'Confirmed since' in said) == (0, True, False), said
    # The lease was away and came back, and nobody published in between: it starts with the trips again.
    tree(second.root / 'var/live', {'regions/san-diego/intelligence.json': '"older"'})
    code, slow, said = second.build(NOW + timedelta(minutes=60), 4, NEW_RUN)
    assert (code, slow, 'Trip forecasts: 22 regions new' in said) == (0, True, True), said
    assert not (second.root / 'var/live/regions/san-diego').exists(), 'the whole build would copy its older forecast over the new one'


@pytest.mark.parametrize('models', [runs(NOW - timedelta(hours=30), 12, 3), runs(NOW - timedelta(hours=6), 12, 3, WINDS), {}],
                         ids=['the providers list an older run', 'no wave model', 'nobody answers'])
def test_without_a_new_answer_the_last_forecast_and_its_times_stay(second, tmp_path, models):
    code, slow, said = second.build(NOW, 2, models)
    assert (code, slow) == (0, True), said
    assert changed(second.before, live(second.store, tmp_path / 'after')) == []
    assert answers(tmp_path / 'after') == every(CALM)
    assert answers(tmp_path / 'after', NOW + timedelta(hours=1, minutes=4)) == every([None] * 3), 'three hours after the last answer'


@pytest.mark.parametrize(('world', 'status'), [({'refused': {'conditions': 'lease'}}, 3), ({'refused': {'forecasts': 'older'}}, 3), ({'silent': True}, 1)],
                         ids=['refused', 'refused tiles', 'no answer'])
def test_a_refused_or_unanswered_release_stops_the_build(second, tmp_path, world, status):
    code, slow, said = second.build(NOW, 2, NEW_RUN, **world)
    assert (code, slow) == (status, False), said
    assert changed(second.before, live(second.store, tmp_path / 'after')) == []
    assert not (second.root / 'var/trips-first.lease').exists(), 'the next build starts with the trips again'


def test_what_a_stopped_build_left_behind_is_not_published(second, tmp_path):
    second.build(NOW, 2, {})  # it holds the live release now, and nobody answered, so the next build of this lease tries again
    whole = second.root / 'var/live-published/regions/morro-bay/intelligence.json'
    whole.write_text(whole.read_text()[:500])
    tree(second.root / 'var', {'live-trips/regions/morro-bay/strange.json': '{}', 'live-intelligence/x.json': '{}',
                               'live/regions/san-diego/intelligence.json': '"older"', 'live/regions/san-diego/strange.json': '{}'})
    code, slow, said = second.build(NOW, 2, NEW_RUN)
    assert (code, slow) == (0, True), said
    after = live(second.store, tmp_path / 'after')
    assert answers(after) == every(WINDY)
    assert not list(after.rglob('strange.json'))


# ---- one region ----------------------------------------------------------------------------------------------------

@pytest.fixture
def sampled(monkeypatch):
    """Sampling without tiles: each model has the run and the status given here."""
    rows = {model: {'run': 200, 'status': 'ok'} for model in WINDS + SEAS}

    def source(model, region, now, previous):
        assert previous is None, 'a failed sample must not come back as saved data with a new time'
        row = rows[model]
        data = {'meta': {'last_run_initialisation_time': row['run']}, 'points': [{'new': model}] * 40}
        return {'status': row['status'], 'data': data if row['status'] == 'ok' else None}
    monkeypatch.setattr(intelligence, 'model_source', source)
    monkeypatch.setattr(intelligence, 'forecast_health', lambda *_: {'status': 'ok'})
    return rows


def prior(region, run=100, **mark):
    feed = bare(region)
    feed['completed_at'] = stamp(BEFORE)
    for model in WINDS + SEAS:
        feed['sources']['model-' + model] = {'status': 'ok', **mark}
        feed['forecast']['models'][model] = {'data': ['old'], 'meta': {'last_run_initialisation_time': run}, 'error': None}
    return feed


def test_a_model_that_was_not_confirmed_keeps_its_hours_and_the_time_it_had(sampled):
    region, now, later = load_region('morro-bay'), stamp(NOW), stamp(NOW + timedelta(minutes=1))
    # Without a mark nobody knows when its provider answered: only the start of its run is certain, so no later time may stand there.
    run = int((BEFORE - timedelta(hours=5)).timestamp())
    sampled['ecmwf_ifs025']['run'] = sampled['ecmwf_wam']['run'] = run
    old, unmarked = prior(region, run), stamp(BEFORE - timedelta(hours=5))
    new = intelligence.with_confirmed_models(region, old, {'ecmwf_ifs025': now, 'ecmwf_wam': later}, NOW)
    assert new['completed_at'] == later
    assert {model: new['sources']['model-' + model]['input_at'] for model in WINDS + SEAS} == {
        'gfs_global': unmarked, 'ncep_gfswave016': unmarked, 'ecmwf_ifs025': now, 'ecmwf_wam': later}
    assert new['forecast']['models']['gfs_global'] == old['forecast']['models']['gfs_global']
    assert new['forecast']['models']['ecmwf_wam']['data'] == [{'new': 'ecmwf_wam'}] * len(region['forecast_points'])
    marked = intelligence.with_confirmed_models(region, prior(region, input_at='earlier'), {'ecmwf_ifs025': now, 'ecmwf_wam': later}, NOW)
    assert marked['sources']['model-gfs_global']['input_at'] == 'earlier'


def test_an_older_or_failed_sample_never_replaces_the_last_forecast(sampled):
    region, confirmed = load_region('morro-bay'), dict.fromkeys(WINDS + SEAS, stamp(NOW))
    sampled['gfs_global']['run'] = 99
    sampled['ecmwf_wam']['status'] = 'failed'
    new = intelligence.with_confirmed_models(region, prior(region, input_at=stamp(BEFORE)), confirmed, NOW)
    for model in ('gfs_global', 'ecmwf_wam'):
        assert (new['forecast']['models'][model]['data'], new['sources']['model-' + model]['input_at']) == (['old'], stamp(BEFORE))
    sampled['ncep_gfswave016']['status'] = 'stale'
    with pytest.raises(ValueError, match='wind and seas are both needed'):
        intelligence.with_confirmed_models(region, prior(region), confirmed, NOW)
    with pytest.raises(ValueError, match='other points'):
        intelligence.with_confirmed_models(load_region('san-diego'), prior(region), confirmed, NOW)


def test_one_region_without_a_forecast_does_not_hold_back_the_others(sampled, tmp_path, monkeypatch, capsys):
    monkeypatch.setattr('scripts.refresh_trips.confirmed_since', lambda _: dict.fromkeys(WINDS + SEAS, stamp(NOW)))
    monkeypatch.setattr('scripts.refresh_trips.atomic_json', lambda path, data, kind: tree(path.parent, {path.name: '{}'}))
    args = ['--since', stamp(NOW), '--output', str(tmp_path / 'new'), '--previous-root', str(tmp_path / 'old')]
    assert refresh_trips(args) == 1, 'the first start ever: there is no forecast to go on from'
    for region in REGIONS[1:]:
        tree(tmp_path / 'old', {f"regions/{region['id']}/intelligence.json": json.dumps(prior(region))})
    assert refresh_trips(args) == 0
    assert {path.parent.name for path in (tmp_path / 'new').rglob('*.json')} == {region['id'] for region in REGIONS[1:]}
    assert f"Region {REGIONS[0]['id']} keeps its last forecast" in capsys.readouterr().out


def test_only_an_answer_since_the_takeover_counts(tmp_path, monkeypatch):
    rows = {'gfs_global': ('ok', NOW), 'ecmwf_ifs025': ('ok', NOW - timedelta(seconds=1)), 'ecmwf_wam': ('failed', NOW)}
    tree(tmp_path, {'index.json': json.dumps({'models': {model: {'status': status, 'input_at': stamp(at)} for model, (status, at) in rows.items()} | {'x': {'status': 'failed'}}})})
    monkeypatch.setenv('SKIPPERCAST_FORECAST_ROOT', str(tmp_path))
    assert confirmed_since(NOW) == {'gfs_global': stamp(NOW)}
