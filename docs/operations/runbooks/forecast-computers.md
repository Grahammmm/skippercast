# Runbook: the computers that build the live feeds

**Symptom:** the admin page *Forecast computers* shows one that has been silent, or the live forecast is old; the `feed-stale` issue is open.
**Severity:** SEV3 while the other computer builds; SEV2 when the feed is more than 3 hours old. See [incident response](../incident-response.md).
**Owner:** repository owner. An agent may diagnose and open fix PRs; only the owner touches the computers and the keys.

## How it works

- Two computers run the same program, `python -m skippercast.feed_host`. They differ in their name and key only. Neither needs the other: each takes the last state from the live release and asks NOAA and ECMWF itself.
- Each reports to the Worker every five minutes with a signed call (`server/feed-host-auth.ts`). One holds the lease, a row in D1 with a number that rises with every handover (`server/feed-lease.ts`). Only that one builds: at once with a new lease, then at 7 and 37 minutes past every hour (`scripts/live_cycle.sh`).
- A build uploads its files to R2 and then asks the Worker to make them live. The Worker checks the lease, the file list and the model runs, and only then moves the release pointer. Nothing else moves the pointers of `conditions` and `forecasts`.
- An older model run never replaces a newer one. Such a release is refused (`feed_release_refused` in the Worker's log, `R2 publish refused` in the computer's), and the next build starts from what is live.
- Every quarter hour the Worker looks at the holder. The other computer gets the lease, if it reported in the last 10 minutes, when the holder
  - has been silent for 15 minutes and a build is 8 minutes late, or
  - reports, but two builds are missing and nothing was published for an hour, or
  - has left the live feed older than 90 minutes.
- The lease does not go back by itself. It stays until its new holder fails or an admin moves it.
- Without a key in the Worker (`FEED_HOST_KEY_<NAME>`) all of this is off: the routes answer 404 and nothing can be published.

## Detect

1. **Admin → Forecast computers** shows both computers, which one builds and since when, and the age of the live forecast.
2. Worker log: `feed_lease` (a handover, with `why`), `feed_release`, `feed_release_refused` (with `why`), `Feed lease not ready yet` (R2 did not answer during a handover; tried again with the next report).
3. On the computer: `systemctl --user status skippercast-feed-host` and `journalctl --user -u skippercast-feed-host --since -2h`.

| `why` of a refusal | Meaning | What to do |
| --- | --- | --- |
| `lease` | This computer doesn't hold the lease any more | Nothing. The other one builds |
| `moved` | Something else went live during the build | Nothing once. If it repeats, look for a second program with the same key |
| `list` | The file list is missing, damaged or without `model-runs.json` | Look for upload errors above it |
| `older` | A model run is older than the live one, or missing | Look for `Forecast model` warnings: the provider did not answer this computer |

## Fix

- **One computer is silent:** the other one builds by now. Repair the first at leisure; when it is back it waits.
- **Move the lease by hand:** Admin → Forecast computers → *Let … build*. A build that is running on the other one can't go live after that.
- **Both are silent:** nothing builds. The last forecast stays, and after three hours every saved trip says "could not check". Start one: `systemctl --user restart skippercast-feed-host`.
- **Every call answers 401:** the clock is more than two minutes off, or the key differs from the Worker's.
- **Rebuild every model:** stop the service, set `FORCE=1` in the settings file, start it, and take the line out again after one build.

## Install, update, remove

`deployments/feed-host/install.sh` runs as an ordinary account, never as root. It needs Linux x86-64, `python3.13`, `node` 22, `rsync` and a user systemd. The first run writes the settings file and stops; fill it in and run it again. After an update of the checkout run it once more. `install.sh --undo` puts back the version from before, or removes the service when there was none. It never removes the settings.

## First start

The live feeds stand still from the moment GitHub's loop is gone until the first computer builds, so have both installed and their settings filled in before the change is deployed.

1. Set `FEED_HOST_KEY_<NAME>` in the Worker for each computer, then deploy.
2. Cancel a run of `live-conditions.yml` that is still going. It has the old program and moves the pointers itself until it ends.
3. Start one computer. It takes the lease with its first report and builds at once. Look at the admin page.
4. Start the other one. It reports and waits.

## Take turns on purpose (rehearsal)

1. Both computers report, and the feed is fresh.
2. Stop the holder: `systemctl --user stop skippercast-feed-host`. Note the time.
3. Within the hour the admin page names the other computer and the live forecast is new. The log says `feed_lease` with `why: silent`.
4. Start the first one again. It reports and waits.
5. Move the lease back by hand, if you want it there.

## Rollback

To serve an earlier release: stop both computers, or the next build replaces it. Then the owner writes that release's name into the pointer `<conditions|forecasts>/.r2-current.json` in the bucket, as `{"schema_version":1,"generation":"<name>"}`. Earlier releases stay under `.r2-releases/` ([R2 snapshots](r2-snapshots.md)). Publishing it again from a computer does not work: its model runs are older than the live ones, so it is refused.
