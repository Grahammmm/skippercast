# Runbook: live conditions feed is stale

**Symptom:** the app's Live and forecast cards show old times or "stale" labels; a GitHub issue labelled `feed-stale` titled "Published feed is stale: <feed>" is open (one issue per stale feed, opened once with the last successful publish and how late it is; a `still: N h` comment follows every 6 h, and it closes itself on recovery; `scripts/feed_stale_alert.py`, run by the hourly freshness workflow); the *Live feed freshness* workflow is red.
**Severity:** SEV2 when the feed is more than 3 hours old (the issue threshold); SEV3 before that. See [incident response](../incident-response.md) for levels.
**Owner:** repository owner. An agent may diagnose and open fix PRs; only the owner merges or changes secrets.

## How the feed is produced

- `.github/workflows/live-conditions.yml` runs `scripts/live_loop.py`, which runs `scripts/live_cycle.sh` every 30 minutes (at :07 and :37) for about 5.5 hours, then dispatches its own successor. A push to `main` that touches the live pipeline runs one cycle.
- Each cycle rebuilds forecast tiles (`scripts/publish_forecasts.sh`; a failure keeps the previous tiles), refreshes every region (`scripts/refresh_regions.py live|intelligence|habitat`), commits to the `conditions` branch, mirrors that commit to R2 (`scripts/publish_branch_r2.sh` → `scripts/publish_r2.py`), then checks saved trips (`scripts/check_saved_trips.py`).
- Two things restart a broken chain: the hourly *Live feed freshness* workflow (`.github/workflows/feed-freshness.yml`, at :52) dispatches `live-conditions.yml` when the feed is more than 75 minutes old and no run is queued or running; and, on the Cloudflare deployment only, the Worker cron (`server/watchdog.ts`, every 15 minutes) does the same at 45 minutes if the `GITHUB_TOKEN` Worker secret is set.
- The hourly *Live feed freshness* workflow is started by the Worker's cron on every full hour (`startHourlyCheck` in `server/watchdog.ts`, with the same `GITHUB_TOKEN`). GitHub's own schedule is the fallback; it runs hours late. If GitHub refuses the start, the cron run fails and the log says `hourly feed check refused`.
- One of our own two computers builds it at 7 and 37 minutes past every hour (`python -m skippercast.feed_host`, which runs `scripts/live_cycle.sh`). When it stops, the Worker lets the other one build. How that works, and what to do about it: [the computers that build the live feeds](forecast-computers.md).
- Each build makes the forecast tiles (`scripts/publish_forecasts.sh`; a failure keeps the previous tiles), refreshes every region (`scripts/refresh_regions.py live|intelligence|habitat`) and uploads a release to R2 (`scripts/publish_r2.py`), which the Worker then makes live. The `conditions` and `forecasts` branches on GitHub are no longer written.
- The hourly *Live feed freshness* workflow is started by the Worker's cron on every full hour (`startHourlyCheck` in `server/watchdog.ts`, with the Worker secret `GITHUB_TOKEN`). GitHub's own schedule is the fallback; it runs hours late. It reports and starts no build. If GitHub refuses the start, the cron run fails and the log says `hourly feed check refused`.
- The Worker serves `/feeds/conditions/...` from R2 only (the `FEEDS` bucket); it never falls back to the GitHub branch, so a stale R2 copy is what users see. See `server/feeds.ts`.

What "fresh" means: `scripts/check_feed_freshness.py` reads `published_at` (or `completed_at`, `generated_at`) from the public route (`$FEEDS_PUBLIC_BASE/feeds/conditions/latest.json`). For the daily feed it also reports the GitHub copy.

## Detect

Set these once per shell:

```bash
export SITE=https://skippercast.com     # or the Cloudflare site, the CLOUDFLARE_SITE_URL repository variable
```

1. The same check the workflow runs, from a checkout of `main`:
   ```bash
   python3 scripts/check_feed_freshness.py --max-age-hours 3
   ```
   Exit status 1 and a "stale" or "could not be fetched" line means the feed is not confirmed fresh.
2. What users get (the time, the build, and which store answered):
   ```bash
   curl -fsS "$SITE/feeds/conditions/latest.json" | python3 -c 'import json,sys; d=json.load(sys.stdin); print(d.get("published_at") or d.get("completed_at"), d.get("run_id"))'
   curl -sS -o /dev/null -D - "$SITE/feeds/conditions/latest.json" | grep -i '^x-feed-source'
   ```
   Use GET as shown: the Worker's `/feeds/` route answers GET only, so `curl -I` does not reach it.

## A forecast model stalled

An issue titled "Published feed is stale: forecast:<model>" means the site still serves that model, but its newest run is past the limit in `catalog/forecast-health.json`. For NOAA the limit is 14 hours, 4 hours before the app stops using the run and turns to the other model. One model alone does not fail the run; both models of a kind do.

- Find the reason in the log of the computer that builds: `journalctl --user -u skippercast-feed-host --since -2h | grep "Forecast model"`. A `kept previous` warning names the provider error.
- NOAA runs reach the site about 5 hours after 00, 06, 12 and 18 UTC. ECMWF runs arrive about 8 to 10 hours after 00 and 12 UTC, so an ECMWF run up to 22 hours old is normal.
- All four models late at once, while the live feed is current, points to our own publishing step and not to a provider. Look for `Forecast tiles` and `R2 publish` messages in the same log.
- If the provider has the run and the builds are healthy, rebuild every model ([how](forecast-computers.md#fix)).

## The app has no forecast or tides somewhere

An issue titled "Published feed is stale: app forecast and tides" means at least one region of the app lacks wind and seas for one of the next 72 hours, or tides for the next day. Its text names each region and what the app has instead, and a `changed:` comment follows when that changes. The check reads the packs the app itself loads, so visitors see the gap now, also when every feed is fresh. The run fails only when no region is complete.

- `no current forecast` in every region: both NOAA runs are too old for the app and the European runs do not cover them. Follow "A forecast model stalled" above.
- `no tides`: look at `sources.tides` in `$SITE/feeds/data/regions/<id>/latest.json`. When its status is not `ok`, restart the daily feed with `gh workflow run daily-data.yml --ref main`.
- "Feed freshness unknown: app forecast and tides": `$SITE/deploy.json` or the `edition` file in `catalog/forecast-health.json` could not be read. Nothing is known about the regions. If the app has moved, correct that entry.

## The intelligence layers stalled

An issue titled "Published feed is stale: intelligence" means the buoy readings are current, but the slower map layers for Morro Bay are more than 6 hours old (limit in `catalog/forecast-health.json`). The live cycle publishes the readings first, so a failing intelligence step does not hold them back and does not turn the run red. What a failed step has written stays in `var/live-intelligence` and is never published.

- Find the reason in the log of the computer that builds: look for the warning `Intelligence layers` and the lines above it.

## Diagnose (in order)

1. **Is one of the computers building?** Admin → Forecast computers. Both silent, or no handover although the feed is old: go to [the computers that build the live feeds](forecast-computers.md).
2. **Did the last build fail, and where?** Read its log on the computer named there.
   - A Python traceback from `refresh_regions.py`: one region or source raised, and `live_cycle.sh` stopped. Go to Fix 2.
   - `R2 publish refused`: the reason stands behind it ([table](forecast-computers.md#detect)).
   - `R2 publish failed` or `could not verify CLOUDFLARE_API_TOKEN`: go to the [R2 outage runbook](r2-outage.md) and, for a bad token, [secrets rotation](secrets-rotation.md).
3. **Builds succeed and the feed is still old?** R2 or an edge cache. Follow the [R2 outage runbook](r2-outage.md). Edge-cache TTLs are 60 seconds for `latest.json`, so a gap longer than a few minutes is not caching.
4. **The feed is new but its sources are old?** A provider outage shows as `stale`/`failed` sources in a published feed; that is expected fail-closed behaviour, not a stale feed.

## Degraded sources

The same check reads every source's status in the live feed, the daily feed and each published region's live feed (`conditions/regions/<id>/latest.json`; ids from `dist/regions/index.json`, the default region being the top-level feed) and lists each one that is not `ok` (`stale`, `retained` = last good data after a failed check, `failed`, `missing`) with the age of its data when the feed was built. Buoys (including their `-spectrum` sources), alerts, tides and forecast models are critical, grouped by kind within one feed (one region):

- **Whole kind out** (`FAIL` lines): every source of a critical kind is degraded past 12 hours (live feeds) or 48 hours (daily feed). The run goes red (exit bit 2).
- **Partial outage** (`over` lines): some critical sources are past the limit while others of their kind are not, such as one NDBC buoy of two. The run stays green (exit 0) but the outage is reported.
- Either way the `feed-source-degraded` issue is opened or refreshed; its body tracks the current report, and it closes once nothing critical is past its limit and no feed is stale. Other kinds only warn.

The daily feed is stale past its own `schedule.max_delay_hours` (36 hours today), falling back to 36 hours. A region feed that is stale or unreadable fails the run only for an `active` region; for a preview region it counts as a partial outage, and so does a preview region whose sources of a whole critical kind are degraded (the issue is refreshed, the run stays green). Limits live in `catalog/feed-health.json`, shared with the Worker watchdog, which logs the same critical sources for the top-level live feed and names any kind that is wholly out. A degraded source is usually the provider (an NDBC buoy outage, an NWS API error): check the source's `issue` field in `latest.json` and the provider's status before changing the adapter.

## Fix

1. **Restart the build** on one of the computers, or move the lease to the other one: [the computers that build the live feeds](forecast-computers.md#fix). The readings are out after a few minutes; the whole build takes longer when the intelligence step runs, and the first build with a new lease always runs it.
2. **Fix forward on `main`.** Open a PR that fixes the failing test or source adapter (or, for a single broken provider, makes the adapter record the source as `failed` instead of raising, the existing fail-closed pattern of `source()` in `src/skippercast/pipeline/collect.py`). Never skip or weaken a live test to get the feed out. After merge, update the checkout on both computers and restart them (Fix 1).
3. **Credentials or R2:** follow [R2 outage](r2-outage.md) or [secrets rotation](secrets-rotation.md), then Fix 1.
4. **Other feeds.** The same pattern applies to the daily `data` feed (`.github/workflows/daily-data.yml`, 4:17 a.m. Pacific, and whenever the hourly check finds the feed over 4.5 hours old, at most every 3 hours; `scripts/request_daily_refresh.py`; restart with `gh workflow run daily-data.yml --ref main`). Check its age, and that of the forecast tiles, with:
   ```bash
   curl -fsS "$SITE/feeds/data/latest.json" | python3 -c 'import json,sys; print(json.load(sys.stdin).get("completed_at"))'
   curl -fsS "$SITE/feeds/forecasts/gfs_global/manifest.json" | python3 -c 'import json,sys; print(json.load(sys.stdin).get("cycle_iso"))'
   ```

## Verify

- `python3 scripts/check_feed_freshness.py` exits 0 (exit bit 1: a feed is stale or unreadable; bit 2: every source of a critical kind in a feed is degraded past its limit; a partial outage exits 0 and is listed with `over` lines).
- `latest.json` from Detect step 2 shows a recent time.
- The `feed-stale` issue closes on the next hourly freshness run; to close it sooner, run `gh workflow run feed-freshness.yml --ref main`.
- The app's Live card shows a reading from the last hour.

## Rollback

Nothing to roll back for a restart. If a fix PR made things worse, revert it through a PR and update both computers; the next good build replaces a bad release.

## Coast report source

**SCB-06 cutover (operator only, after review and merge):** In the `COAST_FEEDS`
repository variable, keep the current names and add `report,nearshore,water-quality`.
For example, `ocean,history` becomes `ocean,history,report,nearshore,water-quality`.
Deploy from `main` through the normal release path. This does not retire Fish.

Check `/deploy.json` for the deployed commit and switch value. Run
`node scripts/check_coast_report_source.mjs` (one read-only GET; `--from-file
<saved headers>` checks a saved block). For this cutover, require **all three**
in `X-Coast-Upstream`: `report=skippercast`, `nearshore=skippercast`, and
`water-quality=skippercast`. The script's `PASS` alone only proves the report
base. A Fish entry is a fallback, not proof of a complete cutover. Check that
the readable `/report` shows linked Scripps/CDIP credit next to the nearshore
section. Rerun the ITEM-18 Morro Bay cold/warm phone benchmark at 390 × 844,
4× CPU slowdown and slow 4G; record first verdict, report arrival, report bytes
and upstream header. Do not attribute other changes since the original baseline
to this switch.

**Rollback:** Remove just `report`, `nearshore` and `water-quality` from
`COAST_FEEDS`, redeploy, and check that the coast report returns to Fish.

## Escalate

- The owner, if a fix needs a secret, a workflow permission or a merge.
- The provider's status page when one source is down; the app already labels it, so this does not block closing the incident.

## Postmortem

Required for SEV2 (more than 3 hours stale). Use the template in [incident response](../incident-response.md#postmortem-template) and link it from the `feed-stale` issue before closing it.
