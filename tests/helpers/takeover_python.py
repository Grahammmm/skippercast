"""`python` for the shell scripts of a takeover in tests/gis/test_trips_first.py: the real programs on a set clock, with
made-up providers and a made-up store.

TAKEOVER names a JSON file: {now, store, models: {model: [run, metres per second or metres]}, refused: {prefix: why},
silent}. A model that is not named does not answer. The build of the tiles ends three minutes after `now`, the sampling is at five.
"""
import datetime
import json
import os
from pathlib import Path
import pickle
import runpy
import sys
import time

world = json.loads(Path(os.environ['TAKEOVER']).read_text())
argv = sys.argv[1:]
MINUTES = {'skippercast.forecast.build': 3, 'scripts/refresh_trips.py': 5}
moment = datetime.datetime.fromisoformat(world['now']) + datetime.timedelta(minutes=next((MINUTES[a] for a in argv if a in MINUTES), 0))


class Clock(datetime.datetime):
    @classmethod
    def now(cls, tz=None):
        return cls.fromtimestamp(moment.timestamp(), tz)


datetime.datetime = Clock  # before anything of ours takes it
time.time = moment.timestamp
time.sleep = lambda seconds: None
root = Path(__file__).resolve().parents[2]
sys.path[:0] = [str(root), str(root / 'src')]


def with_store(module):
    from scripts import publish_r2
    from skippercast import feed_host
    from tests.integration.test_feed_release import Site
    from tests.integration.test_r2_snapshots import FakeS3
    s3, path = FakeS3(), Path(world['store'])
    s3.objects = pickle.loads(path.read_bytes())
    module.client = publish_r2.client = lambda *_: s3

    def ask(where, body, environ):
        if world.get('silent'):
            raise OSError('no answer')
        return Site(s3, why=world.get('refused', {}).get(body['prefix']))(where, body, environ)
    feed_host.ask = ask
    try:
        code = module.main() if module is not publish_r2 else publish_r2.run()
    finally:
        path.write_bytes(pickle.dumps(s3.objects))
    return code


def build():
    import numpy as np
    from skippercast.forecast import build as tiles
    from skippercast.forecast.models import BOX

    def latest(model):
        run = world['models'].get(model.id)
        return run and datetime.datetime.fromisoformat(run[0])

    def fetch(model, cycle, log=None):
        value = world['models'][model.id][1]
        lats = np.arange(BOX['south'] - 1, BOX['north'] + 1, .25)
        lons = np.arange(BOX['west'] - 1, BOX['east'] + 1, .25)
        times = [int(cycle.timestamp()) + 3600 * hour for hour in range(60)]
        shape = (len(times), len(lats), len(lons))
        size = {'u10': value, 'gust': value * 1.2, 'wave_height': value, 'visibility': 20000}
        return times, lats, lons, {f.name: np.full(shape, float(size.get(f.name, 0 if f.name == 'v10' else 10))) for f in model.fields}, np.ones(shape[1:], bool)

    tiles.latest_cycle, tiles.fetch_model = latest, fetch
    return tiles.main(argv[2:])


if argv == ['-']:
    exec(compile(sys.stdin.read(), 'stdin', 'exec'), {'__name__': '__main__'})
elif argv[1] == 'skippercast.forecast.build':
    sys.exit(build())
elif argv[0] in ('scripts/load_release.py', 'scripts/publish_r2.py'):
    sys.argv = argv
    name = Path(argv[0]).stem
    sys.exit(with_store(getattr(__import__('scripts', fromlist=[name]), name)))
elif argv[0] == 'scripts/refresh_trips.py':
    sys.argv = argv
    os.environ['SKIPPERCAST_NOW'] = str(int(moment.timestamp()))
    runpy.run_path(str(root / argv[0]), run_name='__main__')
else:
    sys.exit(f'not expected before the trip forecast is out: {argv}')
