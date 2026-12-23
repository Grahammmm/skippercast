"""Saved input keeps its time: what a build only copied never looks newer than the last answer of its provider."""
from datetime import datetime, timedelta, timezone
import json

import pytest

from skippercast.forecast import build as forecast_build
from skippercast.forecast import local
from skippercast.pipeline.intelligence import mark_saved_input

NOW = datetime(2027, 1, 12, 18, 0, tzinfo=timezone.utc)
MODELS = ('gfs_global', 'ecmwf_ifs025')


def stamp(moment):
    return moment.strftime('%Y-%m-%dT%H:%M:%SZ')


@pytest.fixture
def builds(tmp_path, monkeypatch):
    """Run builds on a set clock; `up` names the providers that answer. Each build goes on from the one before."""
    state = {'now': NOW, 'up': set(MODELS), 'n': 0}
    cycle = NOW - timedelta(hours=6)
    monkeypatch.setattr(forecast_build, 'stamp', lambda moment=None: stamp(moment or state['now']))

    def build_one(model, output, previous, force, log):
        if model.id not in state['up']:
            raise RuntimeError('no answer')
        (output / model.id).mkdir(parents=True, exist_ok=True)
        manifest = {'cycle_iso': stamp(cycle), 'cycle': int(cycle.timestamp()), 'built_at': stamp(state['now']), 'tiles': ['x']}
        (output / model.id / 'manifest.json').write_text(json.dumps(manifest))
        return manifest, 'built'
    monkeypatch.setattr(forecast_build, 'build_one', build_one)
    monkeypatch.setattr(forecast_build, '_verified_previous', lambda source, _: json.loads((source / 'manifest.json').read_text()) if (source / 'manifest.json').is_file() else None)

    def run(now, up):
        previous, state['n'] = tmp_path / str(state['n']), state['n'] + 1
        state.update(now=now, up=set(up))
        output = tmp_path / str(state['n'])
        index = forecast_build.build(output, previous, MODELS, log=lambda _: None)
        monkeypatch.setenv('SKIPPERCAST_FORECAST_ROOT', str(output))
        return index['models']
    return run


def completed(now, status='ok', previous=None):
    rows = {model: {'status': status} for model in MODELS}
    return mark_saved_input(rows, previous or {}, now), rows


def test_a_provider_that_stops_answering_leaves_its_time_however_often_we_build(builds):
    assert {row['input_at'] for row in builds(NOW, MODELS).values()} == {stamp(NOW)}
    assert completed(NOW) == (None, {model: {'status': 'ok'} for model in MODELS}), 'new input: the build has its own time'
    for half_hours in range(1, 8):
        now = NOW + timedelta(minutes=30 * half_hours)
        models = builds(now, ())
        assert {row['input_at'] for row in models.values()} == {stamp(NOW)}, now
        assert completed(now)[0] == stamp(NOW)
    # One provider is back: the build is new again, and only the other model keeps the old time.
    now = NOW + timedelta(hours=4)
    builds(now, ('ecmwf_ifs025',))
    at, rows = completed(now)
    assert at is None
    assert rows == {'gfs_global': {'status': 'ok', 'input_at': stamp(NOW)}, 'ecmwf_ifs025': {'status': 'ok'}}


def test_the_newest_of_the_saved_times_counts_for_the_build(builds):
    builds(NOW, MODELS)
    builds(NOW + timedelta(minutes=30), ('gfs_global',))
    builds(NOW + timedelta(minutes=60), ())
    at, rows = completed(NOW + timedelta(minutes=61))
    assert at == stamp(NOW + timedelta(minutes=30))
    assert rows['ecmwf_ifs025']['input_at'] == stamp(NOW)


def test_tiles_of_a_build_that_did_not_run_are_saved_input_too(builds):
    builds(NOW, MODELS)
    assert completed(NOW + timedelta(minutes=60))[0] is None
    assert completed(NOW + timedelta(minutes=61))[0] == stamp(NOW)


def test_an_index_from_before_this_rule_counts_from_the_build_of_the_tiles(builds, tmp_path):
    builds(NOW, MODELS)
    index = json.loads((tmp_path / '1/index.json').read_text())
    for row in index['models'].values():
        del row['input_at']
    (tmp_path / '1/index.json').write_text(json.dumps(index))
    assert {row['input_at'] for row in builds(NOW + timedelta(hours=1), ()).values()} == {stamp(NOW)}


def test_a_row_kept_from_the_last_forecast_keeps_its_mark(builds):
    builds(NOW, MODELS)
    rows = completed(NOW, status='retained', previous={'gfs_global': {'input_at': stamp(NOW - timedelta(hours=2))}, 'ecmwf_ifs025': None})[1]
    assert rows == {'gfs_global': {'status': 'retained', 'input_at': stamp(NOW - timedelta(hours=2))}, 'ecmwf_ifs025': {'status': 'retained'}}


def test_tiles_read_from_the_site_say_nothing(monkeypatch):
    monkeypatch.delenv('SKIPPERCAST_FORECAST_ROOT', raising=False)
    assert local.saved_since('gfs_global', NOW) is None
    assert local.FEED == 'https://skippercast.com/feeds/forecasts'
