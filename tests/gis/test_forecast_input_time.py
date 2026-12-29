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
    assert completed(NOW) == (None, {model: {'status': 'ok', 'input_at': stamp(NOW)} for model in MODELS}), 'new input: the build has its own time'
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
    assert rows == {'gfs_global': {'status': 'ok', 'input_at': stamp(NOW)}, 'ecmwf_ifs025': {'status': 'ok', 'input_at': stamp(now)}}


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


def test_tiles_that_were_confirmed_within_the_hour_say_when(builds):
    """At 59 minutes the build may use them as new, but three hours count from the answer and not from the build."""
    builds(NOW, MODELS)
    at, rows = completed(NOW + timedelta(minutes=59))
    assert at is None
    assert {row['input_at'] for row in rows.values()} == {stamp(NOW)}


def test_the_time_is_the_one_before_the_provider_was_asked(builds, monkeypatch):
    """The answer and the tiles take minutes, and none of them may make the input look newer."""
    one, clock = forecast_build.build_one, {'now': NOW}

    def slow(*args):
        clock['now'] += timedelta(minutes=7)
        return one(*args)
    monkeypatch.setattr(forecast_build, 'build_one', slow)
    set_clock = forecast_build.stamp
    monkeypatch.setattr(forecast_build, 'stamp', lambda moment=None: set_clock(moment) if moment else stamp(clock['now']))
    assert [row['input_at'] for row in builds(NOW, MODELS).values()] == [stamp(NOW), stamp(NOW + timedelta(minutes=7))]


def test_an_index_from_before_this_rule_counts_from_the_start_of_the_run(builds, tmp_path):
    builds(NOW, MODELS)
    index = json.loads((tmp_path / '1/index.json').read_text())
    for row in index['models'].values():
        del row['input_at']
    (tmp_path / '1/index.json').write_text(json.dumps(index))
    assert {row['input_at'] for row in builds(NOW + timedelta(hours=1), ()).values()} == {stamp(NOW - timedelta(hours=6))}


def test_old_tiles_that_no_build_has_touched_since_count_from_the_start_of_their_run(builds, tmp_path):
    """The release could not be loaded, so the builder did not run: the index is the one from before the rule."""
    builds(NOW, MODELS)
    index = json.loads((tmp_path / '1/index.json').read_text())
    del index['models']['gfs_global']['input_at'], index['models']['ecmwf_ifs025']
    (tmp_path / '1/index.json').write_text(json.dumps(index))
    at, rows = completed(NOW + timedelta(hours=4))
    assert at == stamp(NOW - timedelta(hours=6))
    assert {row['input_at'] for row in rows.values()} == {at}


def test_a_row_kept_from_the_last_forecast_keeps_its_mark(builds):
    builds(NOW, MODELS)
    rows = completed(NOW, status='retained', previous={'gfs_global': {'input_at': stamp(NOW - timedelta(hours=2))}, 'ecmwf_ifs025': None})[1]
    assert rows == {'gfs_global': {'status': 'retained', 'input_at': stamp(NOW - timedelta(hours=2))}, 'ecmwf_ifs025': {'status': 'retained'}}


def test_tiles_read_from_the_site_say_when_too(monkeypatch):
    monkeypatch.delenv('SKIPPERCAST_FORECAST_ROOT', raising=False)
    asked, run = stamp(NOW - timedelta(hours=4)), stamp(NOW - timedelta(hours=9))
    manifest = {'meta': {'last_run_initialisation_time': 1}, 'provider': 'x', 'cycle_iso': run, 'built_at': stamp(NOW)}

    class Site:
        index = {'models': {'gfs_global': {'status': 'ok', 'input_at': asked, 'cycle': run,
                                         'built_at': manifest['built_at']}, 'ecmwf_ifs025': {'status': 'ok'}}}

        def get(self, url, _):
            if url.endswith('/index.json') and self.index is None:
                raise OSError('no answer')
            return self.index if url.endswith('/index.json') else manifest
    site = Site()

    def rows():
        return {model: {'status': 'ok', 'data': {'meta': local.meta(model, site)}} for model in MODELS}
    now = rows()
    assert mark_saved_input(now, {}, NOW) == asked, 'both are older than an hour, so the build is no newer than they are'
    assert {model: row['input_at'] for model, row in now.items()} == {'gfs_global': asked, 'ecmwf_ifs025': run}
    assert all('input_at' not in row['data']['meta'] for row in now.values()), 'the time stands in one place'
    site.index['models']['gfs_global']['built_at'] = stamp(NOW + timedelta(minutes=1))
    assert local.meta('gfs_global', site)['input_at'] == run
    site.index = None
    now = rows()
    assert mark_saved_input(now, {}, NOW) == run
    assert {row['input_at'] for row in now.values()} == {run}
    assert local.FEED == 'https://skippercast.com/feeds/forecasts'
