# Runbook: saved-trip alerts are late or missing

**Symptom:** people report no trip alert (push or in-app) after conditions changed; the *Live regional conditions and trip alerts* `notify` job is red; the Worker logs show `trip_check_dead_letter` or `Trip check enqueue failed`.
**Severity:** SEV3 when alerts are late for everyone; SEV2 when a final (evening-before) alert was missed for everyone. See [incident response](../incident-response.md).
**Owner:** repository owner. An agent may diagnose and open fix PRs; only the owner changes variables, secrets or queues.

## Which path is running

- **`ENABLE_QUEUES` unset or not `true`** (the default): the GitHub `notify` job runs `scripts/trip_check_loop.py`, which calls `POST /api/jobs/check` once per new publication. Its step summary shows the totals.
- **`ENABLE_QUEUES=true`**: the Worker cron (`server/trip-queue.ts`) reads the Coast Guard's bar report and queues the owners with due trips to `skippercast-trip-checks` every 15 minutes, a few to a message, whether or not a new forecast came; the consumer checks them. See [Cloudflare: trip-check queue](../../cloudflare.md#trip-check-queue).

## Detect (queue path)

1. **Workers & Pages → skippercast → Logs** (Workers Logs), filtered on:
   - `trip_check_schedule`: one line per cron run that did something. `"action":"enqueued"` with `owners` and `batches`; `"unchanged"` means that quarter hour was already queued; `"enqueue-failed"` means a send failed and the next cron run queues every owner again. Alerts that say "could not check" point to the forecast or NWS, not to the queue (see [feed stale](feed-stale.md)); when each NWS zone was last read is in `job_state` under `nws_alerts.<zone>`.
   - `trip_check_batch`: one line per consumer run with `owners`, `checked`, `changes`, `delivered`, `held`, `in_app`, `retried` (owners sent again alone).
   - `Bar report file unavailable`: the Coast Guard's file could not be read. Trips are still checked. After 24 hours without it, or without its Morro Bay entry, a trip from Morro Bay can't be called within its limits.
   - `trip_feed_fallback`: a run read a whole feed, because the small copy made for the checks could not be used. One line for each run and feed, with `feed` (the file's name) and `reason`. The trips are still checked, from the whole file. A line now and then, just after a publication, is normal. See [every check falls back](#every-check-falls-back).
   - `Exceeded CPU Limit` on queue runs: look for `trip_feed_fallback` in the same minutes first.
   - `Too many API requests by single Worker invocation` as a reason: a run passed the plan's D1 queries (see [Cloudflare](../../cloudflare.md#trip-check-queue)); the owners left are checked again alone.
   - `trip_check_dead_letter`: messages that failed 4 times.
2. **Workers & Pages → Queues → skippercast-trip-checks**: backlog, delivery rate and retries. A growing backlog means the consumer is failing or too slow.
3. With `ENABLE_ANALYTICS=true`: the latest **Operations report** run summary (tables *Trip-check queue batches* and *Cron runs*), or query `queue_batch` and `cron` points in the `skippercast_events` dataset ([Observability](../../cloudflare.md#observability)).
4. The last quarter hour queued (`trip_checks.slot`): `npx wrangler d1 execute skippercast --remote --command "SELECT * FROM job_state"`.

## Every check falls back

`trip_feed_fallback` in every quarter hour for the same `feed` means that every run parses that whole file. No answer is wrong, but a run then takes 50 to 250 ms of computing time where the Free plan allows 10, and Cloudflare may cut it off: those trips are checked late or not at all. Fix it the same day. By `reason`:

| `reason` | What it means | Where to look |
| --- | --- | --- |
| `missing` | The small file isn't there, or the store didn't give it | Open `/feeds/conditions/regions/<id>/intelligence-trips.json` or `/feeds/data/regions/<id>/latest-trips.json`. If it is gone, look for the warning `Small trip forecast` in the last live run, or in the last daily run for `data` |
| `other run` | It was made of another whole file than the one published now, or a point's hours are of another run | Something wrote the whole file after `scripts/trip_feeds.mjs`. That script must be the last step before the commit |
| `other content` | It is damaged, or not in the shape the checks need | The rules or the forecast of that region came out in a new shape, or the Worker is newer than the job. The next publication writes the files again |
| `no proof` | The whole file isn't there, or the store doesn't tell which one it holds | Treat it as [feed stale](feed-stale.md): the whole file may be gone |

## Respond

- **Dead letters or retries across all owners** usually mean D1 or a feed read is failing. Check D1 status and the [feed stale](feed-stale.md) runbook. Nothing needs replaying: every owner is queued again within 15 minutes, and events are idempotent.
- **`enqueue-failed` repeating**: check the Cloudflare status page for Queues, the free-plan operations allowance (10,000 a day; see the cost note in [Cloudflare](../../cloudflare.md#trip-check-queue)), and the deploy token. To fall back at once, set `ENABLE_QUEUES` to `false` and run **Deploy to Cloudflare**; the next live run's `notify` job takes over.
- **To check trips now**: run **Actions → Live regional conditions and trip alerts → Run workflow** with **check_trips** ticked. It pages through all due trips via `/api/jobs/check`. Otherwise the next cron run queues every owner within 15 minutes. Re-checks are safe: they send nothing new unless the assessment changed.
- **Held deliveries** (`held` > 0) are push sends that failed or had no answer. A later check opens the same event again half an hour after the last time, while its news is still true; never for the day-before message. Do not resend by creating a new event id; see [production operations](../../production-operations.md).
