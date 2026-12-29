#!/usr/bin/env bash
# Build SkipperCast forecast tiles when a newer NOAA/ECMWF cycle is out, and publish them.
# Safe to run every cycle: unchanged models are reused in seconds.
#   --tiles: without the wind ensemble, which takes as long as the tiles; its live files stay (scripts/trips_first.sh)
set -euo pipefail
export PYTHONPATH=src
out=var/forecasts
pub=var/forecasts-published
mkdir -p var

# "$pub" now holds the live tiles, whoever built them, and nothing else.
python scripts/load_release.py forecasts "$pub"

# FORCE=1 rebuilds every model even when its newest cycle is already published.
python -m skippercast.forecast.build --output "$out" --previous "$pub" ${FORCE:+--force} > var/forecast-build.json
python - <<'PY'
import json
index = json.load(open('var/forecast-build.json'))
for model, state in index['models'].items():
    if state['status'] != 'ok':
        print(f"::warning title=Forecast model {model}::{state.get('issue')} (kept previous: {state.get('kept_previous')})")
    else:
        print(f"{model}: {state['state']} {state['cycle']}")
PY

ensemble=()
if [ "${1:-}" = --tiles ]; then
  ensemble=(--exclude /ncep_gefs025/)
else
# GEFS wind-ensemble members at the regions' forecast points (no tiles). A failure
# keeps the previous build and must not stop the tiles from publishing.
if ! python -m skippercast.forecast.ensemble --output "$out" --previous "$pub" ${FORCE:+--force} > var/forecast-ensemble.json; then
  echo "::warning title=GEFS wind ensemble::build failed and no previous build exists"
fi
python - <<'PY'
import json
try:
    report = json.load(open('var/forecast-ensemble.json'))
except (OSError, ValueError):
    report = {'ncep_gefs025': {'status': 'failed', 'issue': 'no build report'}}
for model, state in report.items():
    if state['status'] != 'ok':
        print(f"::warning title=Forecast model {model}::{state.get('issue')} (kept previous: {state.get('kept_previous')})")
    else:
        print(f"{model}: {state['state']} {state['cycle']}")
PY
fi

rsync -a --delete "${ensemble[@]}" "$out"/ "$pub"/
cp docs/forecast-data.md "$pub"/README.md
# Every time, also without a new run: index.json says when each provider last answered, and the next build, here or on
# the other computer, goes on from that. Unchanged tiles are not uploaded again.
status=0
python scripts/publish_r2.py "$pub" forecasts || status=$?
if [ "$status" = 3 ]; then
  # Refused: the live tiles are newer than these, or this computer lost the lease. This build goes on with the live ones.
  python scripts/load_release.py forecasts "$pub"
  rsync -a --delete "$pub"/ "$out"/
fi
exit "$status"
