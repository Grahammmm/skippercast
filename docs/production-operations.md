# Operating SkipperCast

The public map uses shared browser components and reviewed regional packages. A small Cloudflare Worker serves cached environmental data and private, sign-in-only trip alerts and comfort feedback in D1. The existing personal Telegram monitor stays separate: its credentials, delivery records and route remain outside this site and repository.

| Process | Owner and cadence | Failure behavior |
|---|---|---|
| Legal/source checks, habitat context and dated landing facts | Existing GitHub daily-data workflow | Preserve source times; changed or stale legal sources withhold the open badge |
| Buoys, weather models, ensembles, radar, WCOFS and verification | [Our own computers](operations/runbooks/forecast-computers.md), twice hourly | One release for all regions; distinguish coverage gaps from failed access |
| Personal trip assessments | The Worker, every quarter hour ([trip-check queue](cloudflare.md#trip-check-queue)) | Private outbox and per-device receipts; delivery failures fail the job |
| Browser refresh | Forecast 30 minutes; live observations/advisories 5 minutes while open | Shared cache first, direct-source recovery; optional failures do not stop the map |
| Source review and survey rebuild | Onboarding or material source change | Candidate data remain outside qualified fishing layers |

Schedules can be delayed. Freshness uses actual source/run times, not the scheduled time. Jobs discover active and preview region manifests. Public feeds live under `regions/<id>/` in the `data` and `conditions` feeds; legacy root feeds are Morro Bay aliases. One writer per workflow and atomic commits prevent mixed snapshots. The 30-day prospective verification state contains public environmental samples, never personal trips.

## Deploy and configure

SkipperCast runs only on its own Cloudflare account: the Worker, static site, D1, R2 feeds and cron watchdog. The workers.dev address is staging; skippercast.com and www.skippercast.com attach as Worker custom domains once the zone is on Cloudflare (www redirects to the apex). See [Cloudflare](cloudflare.md).

1. Edit reviewed region/source/jurisdiction/ecology configuration. Run the region compiler and offline tests.
2. `pnpm install --frozen-lockfile`, then `pnpm build`. Authored web files remain in `dist/`; generated `dist/client` and `dist/server` are ignored.
3. Merge to `main`. After Offline checks pass, `.github/workflows/deploy-cloudflare.yml` backs up D1, applies the committed `drizzle/` migrations (`migrations_dir` in `wrangler.jsonc`), deploys and smoke-tests. Never create tables in request handlers. Add migrations rather than rewriting a deployed one.
4. Keep `VAPID_PRIVATE_KEY` as a Worker secret and its matching `VAPID_PUBLIC_KEY` as a runtime value. Preserve the pair across releases so existing subscriptions remain valid. Neither belongs in public feeds or logs.
5. `deployments/production.json` defines the public and allowed origins, plus the scheduler's immutable GitHub repository/owner IDs, branch and workflow. A new deployment must change these reviewed settings. No long-lived scheduler password is needed. The `EXTRA_ORIGINS` secret adds the workers.dev staging origin.
6. Preserve public audience. Anonymous readers use maps and weather. Private features need a SkipperCast account; no request header is ever trusted as identity, and `IDENTITY_PROVIDER` in `wrangler.jsonc` must name the sign-in method explicitly (absent or `none` closes every private route).

The scheduler obtains a short-lived OIDC token for the exact `/api/jobs/check` audience. The Worker accepts RS256 signatures from GitHub's fixed JWKS endpoint and verifies issuer, audience, subject, repository ID, owner ID, branch, workflow, event and validity period. Pull-request identities cannot run production alerts. Tokens are not logged or saved. See [GitHub's claims documentation](https://docs.github.com/en/actions/reference/security/oidc).

## Private records and alerts

Every private query is owner-scoped. Mutations require an allowed Origin, bounded JSON and a rate budget. Trip dates, area, species and numerical preferences are validated. Limits are 20 active trips and five notification devices. Push endpoints are restricted to known browser push services; arbitrary URLs and redirects are rejected.

Saving a trip does not grant notification permission. Permission is requested only after a button press. On iPad/iPhone the site may need to be added to the Home Screen. In-app assessments remain available without push. Stable event IDs and per-subscription claims prevent duplicate sends. Only an accepted adapter response marks push delivery; a timeout remains uncertain and is not automatically retried. Provider acceptance does not prove display on the device.

Checks compare the entire saved hour window, rougher wind/seas, hazards, advisories and reviewed trip-date rules. Source loss retracts prior threshold fit. The final previous-evening assessment is required even when unchanged; a missed final is labeled honestly once. These preference alerts do not certify a route, entrance, bite or whole trip. They do not replace the separate 9/10 personal morning-monitor rubric.

Trips and assessments are retained for 90 days; comfort feedback for one year. Pruning (and removal of expired rate-limit rows) runs on the Cloudflare 15-minute cron and after each `/api/jobs/check` page, so it does not depend on the GitHub scheduler alone. Private catch-log entries and saved spots have no age-based pruning and remain until the person deletes an entry or spot, or deletes all account records. Both are included in the account export and account-record deletion. Users can export records or delete records and subscriptions. Feedback is private and descriptive; it does not silently train public catch or vessel-motion models. Account IDs and notification endpoints never enter public Git branches.

## Health, recovery and scale

Inspect `/api/health`, the GitHub workflows and regional source health. The hourly *Live feed freshness* workflow (`scripts/check_feed_freshness.py`) opens a `feed-stale` issue when the `conditions` feed (top level, or an active region's feed) has not published for three hours or the `data` branch within its declared `schedule.max_delay_hours` (36 hours), and keeps a `feed-source-degraded` issue current while a critical source (buoys, alerts, tides, forecast models) has served degraded data past its limit (`catalog/feed-health.json`) in the top-level or any region's live feed; each closes after recovery. The run fails only for a stale feed or when every source of a critical kind in one feed is out; a single buoy outage is reported without failing it. The live job installs only the feed decoders and the publisher (`requirements-ocean.txt`, `requirements-publish.txt`) and runs no tests before publishing; the live-scope tests run in CI on `main` (`check` and `survey-science`, required by branch protection), so an unrelated test cannot stop the feed. GitHub throttles frequent scheduled workflows (the old 30-minute cron started only every 3–5 hours), so the live job (`scripts/live_loop.py`) refreshes every 30 minutes inside one run for about 5.5 hours, then a separate `next` job dispatches its successor; the freshness workflow restarts the chain when the feed is more than 75 minutes old. Saved-trip checks run in their own `notify` job, the only one holding the OIDC identity, once per new publication; a failed delivery cannot fail a conditions cycle (see [Cloudflare](cloudflare.md#scoped-tokens-for-the-data-jobs)). Degraded individual sources are warnings in the live job; a failed run means nothing was published. An empty 1 km radar footprint differs from a failed download; available 6 km observations remain a separate layer. A successful fetch cannot approve a legal change or establish a catch.

Held/uncertain deliveries require receipt reconciliation before a resend. Preserve event identity; do not create a new ID to retry the same send. Users can acknowledge the assessment in the private UI. The scheduler processes 25-trip pages to avoid starving records beyond a single fixed batch. With `ENABLE_QUEUES=true` the Worker queues one message per owner instead, with no page ceiling ([trip-check queue](cloudflare.md#trip-check-queue)).

Retain the previous site version. Feed branches keep only the current snapshot as one commit; a bad feed generation is replaced by the next good run, not reverted. Roll back a coherent site/package version; keep private data intact with forward-compatible migrations. Back up/export D1 before a destructive future migration. Recheck anonymous/private routing and source freshness after publishing. Site publication and feed publication are distinct outcomes.

The Worker caches reviewed regional feeds, not arbitrary URLs. Before coast-wide growth, measure provider budgets, Git feed size, Worker limits and database load. Deduplicate shared station/model requests across regions and move growing archives to immutable object storage when measured size requires it. Open-Meteo free service is for noncommercial access with limits; upstream terms remain separate from the personal-use source license.

Release checks include Python contracts/parsers; JS forecast, GPX, private API and outbox tests; signed-job rejection tests; regional compilation; asset/secret checks; Worker build with migrations; cloud receipts; and a mobile browser pass when authorized tooling is available. An unavailable browser or device check is a limitation, never a pass.

## Logs and run manifests

Python jobs log through `skippercast.log`: one JSON object per line on stderr with `run_id` (the GitHub run id, as in the feeds' `run_id`), `job`, and when known `region`, `source_id`, `duration_ms`, `http_status` and `error_class`. A terminal gets readable lines instead; set `SKIPPERCAST_LOG=text` or `json` to choose. Stdout stays reserved for a command's machine-readable result.

A job records what it read, wrote and concluded in a run manifest (`skippercast.runs.RunManifest`: job, run id and attempt, commit, start/finish, duration, exit code, per-source status, and sha256 of inputs and outputs). `python -m skippercast.report <manifest.json> --append-summary` turns it into the GitHub step summary. The forecast tile builder (`--run-manifest PATH`) and `scripts/refresh_regions.py` (`--run-manifest [DIR]`, default `var/runs`, written to `DIR/refresh-<kind>/<run_id>.json` with a per-region table) are wired in. `python scripts/publish_r2.py var/runs runs` uploads manifests to R2 `runs/<job>/<run_id>.json` (checked, read back, never deleted; expiry belongs to an R2 lifecycle rule). Calling it from the workflows and replacing their heredoc reporters follow.
