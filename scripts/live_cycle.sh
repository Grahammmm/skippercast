#!/usr/bin/env bash
# One live-conditions cycle: collect, publish to the `conditions` branch, check
# saved trips. Run from the repository root inside GitHub Actions.
#   scripts/live_cycle.sh [--intelligence] [--skip-trips]
set -euo pipefail
export PYTHONPATH=src

intelligence=0
trips=1
for arg in "$@"; do
  case "$arg" in
    --intelligence) intelligence=1 ;;
    --skip-trips) trips=0 ;;
    *) echo "unknown argument: $arg" >&2; exit 2 ;;
  esac
done

mkdir -p var/live
# Load the last published generation. Later cycles reuse the worktree, which
# holds what this job last pushed; it is reloaded only if someone else published.
bash scripts/publish_branch_snapshot.sh --load conditions var/live-published
if [ -f var/live-published/latest.json ]; then
  cp var/live-published/latest.json var/live/previous.json
fi

# SkipperCast's own NOAA/ECMWF forecast tiles; a failure keeps the last published tiles.
if ! bash scripts/publish_forecasts.sh; then
  echo "::warning title=Forecast tiles::build or publish failed; models keep their last published tiles"
fi
if [ -f var/forecasts/index.json ]; then
  export SKIPPERCAST_FORECAST_ROOT=var/forecasts
fi

python scripts/refresh_regions.py live --output var/live --previous-root var/live-published
# CDIP nearshore model sites (FE-40): warns per site or region, never fails the cycle.
if ! python -m skippercast.pipeline.cdip_nearshore --output var/live --previous-root var/live-published; then
  echo "::warning title=Nearshore model::CDIP collector failed; regions keep their last published nearshore.json"
fi
python scripts/refresh_regions.py habitat --output var/live --previous-root var/live-published
# SLO County beach statuses beside each bound region's latest.json, about hourly (FE-41).
# A failed fetch publishes an error source with no rows; it never stops the cycle.
if ! python -m skippercast.pipeline.beach_health --root var/live; then
  echo "::warning title=Beach health::county beach status fetch failed; published as unavailable"
fi

# Copy this cycle's files into the published tree, push it and confirm that the site serves it.
publish() {
  cp var/live/latest.json var/live/habitat-health.json var/live-published/
  # Not there before the first good run of a job: the last published summary stays.
  if [ -f var/live/intelligence-health.json ]; then
    cp var/live/intelligence-health.json var/live-published/
  fi
  mkdir -p var/live-published/regions
  python scripts/prune_habitat_tiles.py var/live-published var/live
  cp -R var/live/regions/. var/live-published/regions/
  python - <<'PY'
from pathlib import Path
from skippercast.pipeline.verification_archive import prune_archive
for region in Path('var/live-published/regions').iterdir():
    if region.is_dir() and (region / 'verification-state.json').exists():
        prune_archive(region)
PY
  cp docs/live-conditions.md var/live-published/README.md
  # GOES longwave frame times (FE-44). A failure keeps the last index, which ages out of the client's 90-minute gate.
  python -m skippercast.pipeline.goes_frames --output var/live-published/goes-times.json || true
  # The coast report's ocean packet (FE-84) from the intelligence feed and the GOES index above. A failure
  # keeps the last packet, which the Worker stops serving three hours after its generatedAt.
  if ! python -m skippercast.pipeline.coast_snapshots --root var/live-published; then
    echo "::warning title=Coast ocean packet::assembly failed; the Worker falls back to the Fish bridge once it is 3 h old"
  fi
  # The coast report base (FE-87): NWS area forecasts and alerts, CO-OPS tides, this cycle's buoys, the daily feed's
  # spatial layers. With no usable forecast or buoy reading it keeps the last report (2 h limit at the Worker).
  if ! python -m skippercast.pipeline.coast_report --root var/live-published; then
    echo "::warning title=Coast report::nothing usable or assembly failed; the Worker falls back to the Fish bridge once the last report is 2 h old"
  fi
  # The trip checks' small copy of each regional forecast, in the same commit and release as the whole one. Nothing may
  # change an intelligence.json after this. Without it the checks read the whole file.
  if ! node scripts/trip_feeds.mjs var/live-published; then
    echo "::warning title=Small trip forecast::not written; trips are checked from the whole files"
  fi
  # One parentless commit, force-pushed with a lease: the branch never grows history.
  bash scripts/publish_branch_snapshot.sh conditions var/live-published 'Refresh regional ocean evidence and forecast archive'
  echo "published"
  bash scripts/publish_branch_r2.sh var/live-published conditions
  # The site serves R2 first: confirm it now serves this cycle, not an older one.
  if [ -n "${FEEDS_PUBLIC_BASE:-}" ]; then
    published_at=$(python -c 'import json; print(json.load(open("var/live-published/latest.json")).get("published_at", ""))')
    python scripts/verify_published_feed.py "${FEEDS_PUBLIC_BASE%/}/feeds/conditions/latest.json" \
      "${GITHUB_RUN_ID:-local}" --published-at "$published_at"
  fi
}

publish
# The intelligence layers take about half an hour, and the readings are out by now. They are collected in a folder of
# their own: a failed run leaves part of its files there, and the last published layers stay whole.
if [ "$intelligence" = 1 ] || [ ! -f var/live/intelligence-health.json ]; then
  rm -rf var/live-intelligence
  if python scripts/refresh_regions.py intelligence --output var/live-intelligence --previous-root var/live-published; then
    cp -R var/live-intelligence/. var/live/
    publish
  else
    echo "::warning title=Intelligence layers::refresh failed; regions keep their last published intelligence.json"
  fi
fi

if [ "$trips" = 1 ]; then
  python scripts/check_saved_trips.py
fi
