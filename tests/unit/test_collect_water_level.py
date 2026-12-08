"""Fish Brain feed intake (AGE-2170): the daily feed collects observed water level (D0094) only at CO-OPS stations
that serve it, under its own kind, so a prediction-only station never adds a daily failure."""
from datetime import datetime, timezone

from skippercast.pipeline import collect

NOW = datetime(2026, 12, 8, 20, 0, tzinfo=timezone.utc)
STAMP = '2026-12-08T20:00:00Z'


def fake_source(ident, name, kind, url, max_age, loader, now, previous=None, client_factory=None):
    return {'id': ident, 'name': name, 'kind': kind, 'url': url, 'checked_at': STAMP, 'max_age_hours': max_age,
            'status': 'ok', 'data': {'sample_at': STAMP}, 'requests': [], 'last_success_at': STAMP,
            'data_retrieved_at': STAMP}


def build(monkeypatch, region):
    original = collect.settings
    with monkeypatch.context() as mp:
        mp.setattr(collect, 'settings', lambda region_id: {**original(region_id), 'report_ports': {}})
        mp.setattr(collect, 'grid_loader', lambda kind, bounds=None, config=None: None)
        mp.setattr(collect, 'source', fake_source)
        return collect.collect(NOW, region_id=region)


def test_water_level_collected_at_an_observing_station(monkeypatch):
    level = build(monkeypatch, 'morro-bay')['sources']['water-level']
    assert (level['kind'], level['max_age_hours']) == ('water-level', 6)
    assert 'product=water_level' in level['url'] and 'station=9412110' in level['url'] and 'datum=MLLW' in level['url']


def test_no_water_level_job_at_a_prediction_only_station(monkeypatch):
    feed = build(monkeypatch, 'cambria-san-simeon')
    assert 'water-level' not in feed['sources']
    assert 'water-level' not in feed['health']['issues']
