"""Sample SkipperCast forecast tiles from Python, exactly as the Worker does.

The pipeline runs the shared JavaScript sampler (`scripts/model_api.mjs`) with
Node, so pipeline samples and app responses can never disagree. Tiles come from
a local directory (`SKIPPERCAST_FORECAST_ROOT`, set by the live job after it
builds them) or from the public forecast feed the Worker serves.
"""
from datetime import datetime
import json
import math
import os
from pathlib import Path
import subprocess
import tempfile
from urllib.parse import urlencode

from ..paths import repo_root

REPO = repo_root()
FEED = 'https://skippercast.com/feeds/forecasts'
API = 'https://skippercast.com/api/om'
MARINE = {'ncep_gfswave016', 'ecmwf_wam'}


def kind_of(model):
    return 'marine' if model in MARINE else 'forecast'


def public_url(model, params):
    """The equivalent public query, recorded as each source's provenance URL."""
    return f"{API}/v1/{kind_of(model)}?{urlencode({**params, 'models': model})}"


def meta_url(model):
    return f'{API}/data/{model}/static/meta.json'


def local_root():
    root = os.environ.get('SKIPPERCAST_FORECAST_ROOT')
    return Path(root) if root and Path(root, 'index.json').is_file() else None


def last_answer(model, now, published=None):
    """(ISO time, saved): when the provider of these tiles last answered, and whether the build could only keep them, so that
    they are neither new nor confirmed in the last hour. `published`: that time for tiles read from the site (see `meta`).
    A local index from before it held the time counts from the start of the model run."""
    root = local_root()
    row = json.loads((root / 'index.json').read_text()).get('models', {}).get(model) if root else {'status': 'ok', 'input_at': published}
    row = row if isinstance(row, dict) else {}
    asked = row.get('input_at')
    if root and not isinstance(asked, str):
        asked = json.loads((root / model / 'manifest.json').read_text())['cycle_iso']
    age = now.timestamp() - datetime.fromisoformat(asked.replace('Z', '+00:00')).timestamp()
    return asked, row.get('status') != 'ok' or age > 3600


def _published_answer(client, model, manifest):
    """Use the index clock only when it describes the manifest that was read."""
    try:
        row = client.get(f'{FEED}/index.json', True)['models'][model]
        if row['cycle'] == manifest['cycle_iso'] and row['built_at'] == manifest['built_at']:
            asked = row['input_at']
            if datetime.fromisoformat(asked.replace('Z', '+00:00')).tzinfo is not None:
                return asked
    except (OSError, ValueError, KeyError, TypeError, AttributeError):
        pass
    return manifest['cycle_iso']


def confirmed_since(since):
    """{model: input_at} of the local tiles whose provider gave or confirmed the newest run at or after `since`."""
    root = local_root()
    models = json.loads((root / 'index.json').read_text())['models'] if root else {}
    return {model: row['input_at'] for model, row in models.items()
            if row.get('status') == 'ok' and datetime.fromisoformat(row['input_at']) >= since}


def _stage(client, models, points, root, *, expected_cycle=None):
    """Download the manifests and tiles these points need into `root`."""
    for model in models:
        manifest = client.get(f'{FEED}/{model}/manifest.json', True)
        cycle = manifest.get('cycle')
        if type(cycle) is not int or (expected_cycle is not None and cycle != expected_cycle):
            raise ValueError(f'{model}: published forecast changed during collection or has no model cycle')
        (root / model / 'tiles').mkdir(parents=True, exist_ok=True)
        (root / model / 'manifest.json').write_text(json.dumps(manifest))
        for key in sorted({f'{math.floor(lat)}_{math.floor(lon)}' for lat, lon in points}):
            if key in manifest.get('tiles', []):
                tile = client.get(f'{FEED}/{model}/tiles/{key}.json', True)
                if type(tile.get('cycle')) is not int or tile['cycle'] != cycle:
                    raise ValueError(f'{model}: published forecast tile {key} does not match model cycle {cycle}')
                (root / model / 'tiles' / f'{key}.json').write_text(json.dumps(tile))


def run_sampler(root, kind, query, now=None):
    env = {**os.environ, **({'SKIPPERCAST_NOW': str(int(now))} if now is not None else {})}
    result = subprocess.run(['node', str(REPO / 'scripts/model_api.mjs'), str(root), kind, query],
                            capture_output=True, text=True, timeout=120, env=env)
    try:
        data = json.loads(result.stdout or '{}')
    except ValueError:
        # Not JSON: take the same reason ladder, so a node banner on stdout never hides the crash reason.
        data = None
        unreadable = True
    else:
        unreadable = False
    if unreadable or result.returncode != 0 or (isinstance(data, dict) and data.get('error')):
        reason = data.get('reason') if isinstance(data, dict) else None
        if not (isinstance(reason, str) and reason.strip()):
            reason = (result.stderr or '').strip()[-300:] if isinstance(result.stderr, str) else ''
        if not reason:
            reason = (f'process exited with status {result.returncode}' if result.returncode != 0
                      else 'sampler output was not JSON' if unreadable else 'sampler reported an error')
        raise ValueError('Forecast sampler: ' + reason)
    return data


def _coordinates(label, value):
    """Parse one comma-separated coordinate list; every entry must be a finite number."""
    numbers = []
    for part in str(value).split(','):
        try:
            number = float(part)
        except ValueError:
            number = math.nan
        if not math.isfinite(number):
            raise ValueError(f'Forecast sampler: {label} entry {part.strip()!r} is not a number')
        numbers.append(number)
    return numbers


def sample(model, params, client=None, *, expected_cycle=None):
    """Open-Meteo-shaped response for one model from SkipperCast tiles."""
    lats, lons = _coordinates('latitude', params['latitude']), _coordinates('longitude', params['longitude'])
    if len(lats) != len(lons):
        raise ValueError(f'Forecast sampler: latitude and longitude lists differ in length ({len(lats)} vs {len(lons)})')
    points = list(zip(lats, lons))
    query = urlencode({**params, 'models': model})
    root = local_root()
    if root:
        return run_sampler(root, kind_of(model), query)
    if client is None:
        raise ValueError('No local forecast tiles and no client to fetch published ones')
    with tempfile.TemporaryDirectory() as staging:
        _stage(client, [model], points, Path(staging), expected_cycle=expected_cycle)
        return run_sampler(Path(staging), kind_of(model), query)


def meta(model, client=None):
    """Open-Meteo-shaped meta.json for one model; for tiles of the site with `input_at`, when their provider last answered."""
    root, published = local_root(), {}
    if root:
        manifest = json.loads((root / model / 'manifest.json').read_text())
    elif client is not None:
        manifest = client.get(f'{FEED}/{model}/manifest.json', True)
        published = {'input_at': _published_answer(client, model, manifest)}
    else:
        raise ValueError('No local forecast tiles and no client to fetch published ones')
    return {**manifest['meta'], 'provider': manifest['provider'], 'cycle_iso': manifest['cycle_iso'], **published}
