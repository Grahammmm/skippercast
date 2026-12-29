#!/usr/bin/env bash
# What a computer does first with a new lease: ask the providers for their newest model runs and publish the forecast that
# saved trips read, for every region. The whole build (scripts/live_cycle.sh) follows and takes most of an hour.
# Run from the repository root by src/skippercast/feed_host.py.
# Exit status 3: the site refused the release. 0 without a new var/trips-first.lease: no provider confirmed a forecast, the
# last one stays as it is, and the next build tries this again.
set -euo pipefail
export PYTHONPATH=src
since=$(date -u +%FT%TZ)

python scripts/load_release.py conditions var/live-published --stale var/live --stale var/live-intelligence
tiles=0
bash scripts/publish_forecasts.sh --tiles || tiles=$?
if [ "$tiles" = 3 ]; then exit 3; fi
if [ "$tiles" != 0 ]; then
  echo "::warning title=Forecast tiles::build or publish failed; models keep their last published tiles"
fi

rm -rf var/live-trips
if ! SKIPPERCAST_FORECAST_ROOT=var/forecasts python scripts/refresh_trips.py --since "$since" --output var/live-trips --previous-root var/live-published; then
  echo "::warning title=Trips first::no region has a newly confirmed forecast; the last published ones stay"
  exit 0
fi
# Working files of an earlier build hold older forecasts, and the whole build would copy them over these.
rm -rf var/live var/live-intelligence
cp -R var/live-trips/. var/live-published/
if ! node scripts/trip_feeds.mjs var/live-published; then
  echo "::warning title=Small trip forecast::not written; trips are checked from the whole files"
fi
python scripts/publish_r2.py var/live-published conditions
echo "${FEED_LEASE:-}" > var/trips-first.lease
