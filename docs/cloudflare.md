# Running SkipperCast on its own Cloudflare account

SkipperCast runs only on a Cloudflare account the owner controls: the Worker, the static site, the private-trip database (D1), published feeds (R2) and a cron watchdog. The workers.dev address (`https://skippercast.g4651.workers.dev`) is the staging URL and always stays on. skippercast.com and www.skippercast.com attach to the same Worker as custom domains once the zone is on Cloudflare; see [Custom domain](#custom-domain). Until the Cloudflare secrets exist, deploys do nothing and feeds keep publishing to GitHub branches.

## Deployment tools

The deploy controller, rules importer and rollback job use the Wrangler version in
`scripts/deploy-tools/package-lock.json`. CI installs it before the first step
that uses Cloudflare credentials. For local setup, run
`npm ci --prefix scripts/deploy-tools --ignore-scripts --no-audit --no-fund`
from the project root. The deploy scripts use the resulting executable directly.
To upgrade it, commit the exact dependency and its lockfile together. Older
checked commits can use the controller's installed version offline.

## What is in place

- **`wrangler.jsonc`**: the Worker (`dist/server/index.js`), the fingerprinted site (`dist/client`), D1 as `DB`, the R2 bucket `skippercast-feeds` as `FEEDS`, and a cron trigger every 15 minutes.
- **`/feeds/<branch>/<path>`**: the site's single route for published feeds (`conditions`, `data`, `forecasts`). It serves only from R2 (map tiles R2 does not hold come from the shipped assets); it never reads a feed from GitHub. With no bucket bound it answers `503`, and a key absent from the bucket answers `404`. It supports Range and ETag. The browser uses this route for every feed, so moving storage needs no front-end change. Each response names its source in the `X-Feed-Source` header (`r2`, `github` or `assets`). `/api/health` reports only the service, version and build.
- **Publishing:**
  - After each GitHub push, `scripts/publish_branch_r2.sh` publishes that branch's committed files as one R2 snapshot. Ordinary feed URLs and the GitHub branch layout stay unchanged.
  - `scripts/publish_r2.py` uploads immutable SHA-256 objects, verifies changed objects and the complete snapshot by read-back, then conditionally commits one release pointer. A conflicting publisher fails rather than replacing a release committed during its upload. Forecast API requests pin the same snapshot for manifest and tile reads. See [R2 snapshot publication](operations/runbooks/r2-snapshots.md) for migration, rollback and retained-object storage.
  - It runs in the live loop (conditions and forecasts) and the daily job (data), and does nothing without credentials.
  - With credentials, an upload error fails the job: the site serves R2 first, so a failed upload would otherwise leave users on stale data. Every `latest.json` carries `published_at` and `run_id` (the GitHub run, or `local`).
  - When the repository variable `FEEDS_PUBLIC_BASE` is set (production uses `https://skippercast.com`), the live cycle and daily job then fetch `/feeds/<branch>/latest.json` from that site with `scripts/verify_published_feed.py` and fail unless it serves this run.
  - `scripts/check_feed_freshness.py` (hourly, `feed-freshness.yml`) checks the public route first — `FEEDS_PUBLIC_BASE`, defaulting to `https://skippercast.com` — and reports the GitHub branch age second. A stale public route opens the `feed-stale` issue.
- **Watchdog (`server/watchdog.ts`)**: every 15 minutes, if the live feed is more than 45 minutes old and no refresh is running, it dispatches the live-conditions workflow. This replaces reliance on GitHub's throttled schedules. It needs `WATCHDOG_GITHUB_TOKEN`. The same cron prunes expired trips, alert events, feedback and rate-limit rows in D1 (see [production operations](production-operations.md)).
- **Trip-check queue (optional, `server/trip-queue.ts`)**: with the repository variable `ENABLE_QUEUES=true`, the same cron queues saved-trip checks itself every 15 minutes, and the GitHub `notify` job stands aside. Off by default; see [Trip-check queue](#trip-check-queue).
- **Observability (`server/analytics.ts`)**: Workers Logs are on for every invocation. With the repository variable `ENABLE_ANALYTICS=true`, the Worker also writes one Analytics Engine data point per request, LLM call, queue batch and cron run, and a daily workflow summarises them. See [Observability](#observability).
- **Edge cache and rate limits (`server/edge-cache.ts`)**:
  - `/api/om/*`, `/api/forecast`, `/api/intelligence`, `/api/habitat`, `/api/daily` and R2-served `/feeds/*` use the Workers Cache API (`caches.default`). Responses carry `X-SC-Cache: hit|miss`.
  - API keys are the path plus sorted query parameters (region only, for the region endpoints) plus the build id.
  - An R2 feed of up to 32 MB is cached as one whole object, and the Cache API answers Range and `If-None-Match` requests from it (206/304). A PMTiles client therefore never mixes byte ranges from two object versions. Seafloor archives are never cached.
  - Per-IP limits use the Workers Rate Limiting bindings in `wrangler.jsonc`: `PUBLIC_LIMITER`, 60 a minute each for `/api/om` and edge-cache misses on `/api/daily` (cache hits are not counted) (and, separately counted, for `/api/telemetry`), and `FEED_LIMITER`, 300 a minute for `/feeds/`. Over the limit returns 429 with `Retry-After: 60`.
  - Without the shared cache or the bindings (unit tests), both are skipped.
- **Security headers (`server/security-headers.ts`)**: the Worker adds HSTS, a Content-Security-Policy with an enumerated host list, `frame-ancestors 'none'`, `X-Content-Type-Options`, `Referrer-Policy`, `Permissions-Policy` and `Cross-Origin-Opener-Policy` to every response it returns, including page shells and the www→apex redirect. The build writes the same headers to `dist/client/_headers` for assets that Cloudflare serves without running the Worker. Pages have no meta CSP. To call a new external host from the browser, add it to `CONNECT_ORIGINS` or `IMAGE_ORIGINS` (a test fails otherwise). Vendored scripts and stylesheets carry SRI `integrity` hashes, which `check_web.py` verifies against the files and `scripts/web-vendor-sha256.json`.
- **Accounts (`server/auth.ts`)**: `IDENTITY_PROVIDER` is `skippercast` in `wrangler.jsonc`: people sign in with a passkey (WebAuthn), with no password or third-party sign-in. Sign-in by email link (`server/email-sign-in.ts`) is built and off: no sender is configured (`server/email.ts`), so no address is stored; a sender may only be added together with the privacy notice that covers it. D1 stores `users`, each passkey's public key and counter (`passkeys`), sha256 of each session token (`sessions`) and single-use sign-in challenges that expire after five minutes (`auth_challenges`, migration 0002). The session cookie is `__Host-sc_session` (HttpOnly, Secure, SameSite=Lax, 30 days, renewed once fewer than 15 remain). The passkey RP ID is the request's host, and only origins in `deployments/production.json` or `EXTRA_ORIGINS` may use accounts, so a passkey made on the workers.dev copy does not sign in on skippercast.com. Auth routes are rate-limited to 20 a minute per IP and every mutation needs an allowed `Origin`. The cron prunes expired sessions and challenges. Any other `IDENTITY_PROVIDER` value closes every private route.
- **Deploy (`.github/workflows/deploy-cloudflare.yml`)**: after **Offline checks** pass on `main`, deploys the newest eligible `main` commit. The controller holds if production cannot be traced or already serves a newer commit. It backs up D1 privately before migrations, uploads a Worker version with its secrets, then uses a **10% candidate smoke window** for matching client builds (0% public traffic with targeted smoke when the fingerprinted builds differ). Only a successful candidate smoke allows promotion to 100%; a failed rollout restores the previous Worker version. See the [release readback and rollback runbook](operations/runbooks/rollback-release.md).
- **Chat storage (`release/chat/`)**: a second Worker, `skippercast-chat-store`, that holds SkipperCast Chat's limits and records. It has no public address. Chat is off, so nothing is stored yet. The site points at it only once Chat has a setting (`scripts/wrangler_config.mjs`), and until then a failed release of this Worker does not stop the site's own.
  - It is separate because Cloudflare refuses a new storage class in `wrangler versions upload`, and a Worker cannot roll back past the version that added one. This way the site keeps its gradual releases and rollback.
  - `scripts/chat_store_deploy.mjs` releases it before the site, only when its files changed, and checks that Cloudflare reports the new version live. `release/chat/source.json` lists the reviewed files with their digests; an edited file is refused.
  - Never edit a shipped entry under `migrations` in `store.json`. Add a new tag.
- **Chat in the site (`scripts/guest-chat.mjs`)**: the guest build (`addGuest` in `scripts/guest-build-id.mjs`) adds Chat's browser files in the guest's `chat/` folder, each named by the hash of its bytes, and puts its handlers in front of the site's Worker (`dist/server/chat.mjs`, the Worker's `main`). It changes no ordinary guest file.
  - Chat is off. Without its settings, `/rebuild-a/chat/status` answers an empty 200 and every other Chat address answers 404. The guest page asks the status address once after it has loaded, and again on a return 15 minutes or more later (`scripts/guest/240-chat-ask.patch`). Only a 204 that names Chat's starting file opens Chat in a page.
  - Its plain settings are repository variables, listed in `CHAT_VARS` in `scripts/wrangler_config.mjs`; the value for "on" is `1`. A change reaches the site with the next deploy. Its keys are Worker secrets that the owner sets. The owner can also pause a running Chat at once, without a deploy.
  - The danger reader (`release/chat/worker/chat-reader.mjs`) sends a message to Cloudflare's AI to look for danger the word rule missed. It can only add the line to call 911, never remove it. It is off: the deploy adds the `AI` binding only while `CHAT_READER_ENABLED` is `1`, and the privacy page has to describe it first.
  - The copied sources are listed under `site` in `release/chat/source.json`. An edited copy fails the build. A change there does not restart the storage Worker.
- **What is live (`/deploy.json`)**: each deploy writes `dist/client/deploy.json` (the deployed commit and an allow-listed set of non-secret production switches: `COAST_FEEDS`, the `ENABLE_*` and advisor/fleet feature switches, `CUSTOM_DOMAINS`, `WORKERS_INVOCATION_LOGS`) into the asset bundle and, after the smoke test passes, prints the same table in the job summary and keeps the same file as the run artifact `deploy-json-<selected commit sha>` (90 days; only `deploy.json`, never the deploy config or environment). Held, failed-smoke and rolled-back runs upload nothing, so an artifact means that commit was deployed and smoke-tested. An empty value means "unset", not necessarily "off". The list is `DEPLOY_PUBLIC_VARS` in `scripts/wrangler_config.mjs`: names, never a prefix, and loading the script fails if a name matches `secret|token|key|password`. Add a switch there (and to the test's expected list) only when its value is safe to publish. The repository does not commit this file: `main` is protected, so the snapshot lives with the deploy (the asset and the run artifact), not in git.

Verified locally with `wrangler dev` (Cloudflare's runtime, local D1 and R2):
- pages, the forecast API, `/feeds/` from R2, and path-traversal refusal;
- the cron handler;
- the full app in Chromium, with every feed through `/feeds/`, no direct GitHub requests and no errors.

## One-time setup (owner)

1. **Create a Cloudflare account** at [dash.cloudflare.com](https://dash.cloudflare.com/sign-up).
   - Open **Workers & Pages** once and choose your `workers.dev` subdomain.
   - Open **R2** and enable it. R2 has a free tier, but Cloudflare asks for a payment method to activate it.
2. **Create an API token.** Go to **My Profile → API Tokens → Create Token** and use the **Edit Cloudflare Workers** template. Add **Account · D1 · Edit** and **Account · Workers R2 Storage · Edit**, and limit it to your account. For the custom domain it also needs **Zone · Workers Routes · Edit** and **Zone · Zone · Read** on skippercast.com (see [Custom domain](#custom-domain)); you can add those once the zone exists. Copy the token. Your **Account ID** is on the Workers & Pages overview page.
3. **Add GitHub secrets** under repository **Settings → Secrets and variables → Actions**:
   - `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`: required.
   - `ANTHROPIC_API_KEY`: optional, for the AI boat lookup.
   - `WATCHDOG_GITHUB_TOKEN`: optional, for the watchdog. Create a fine-grained GitHub token for this repository only, with **Actions: Read and write**.
   - `R2_PUBLISH_TOKEN`: recommended for the data jobs and required for relief STAGE when the selected commit contains a relief pointer. See [scoped tokens](#scoped-tokens-for-the-data-jobs).
4. **Add repository variables** on the same page, under the Variables tab:
   - `CLOUDFLARE_SITE_URL`, e.g. `https://skippercast.<subdomain>.workers.dev`: required. The post-deploy smoke test checks it, and a deploy fails before writing anything while it is unset;
   - `EXTRA_ORIGINS` set to the same URL, so the staging copy accepts its own form posts.
5. **Run it.** Go to **Actions → Deploy to Cloudflare → Run workflow**, or merge to `main` (deploys once Offline checks pass). The staging site appears at the workers.dev URL. Feeds start mirroring to R2 on the next live cycle (within 30 minutes) and the next daily run (4:17 a.m. Pacific). After that, `curl -sI <staging>/feeds/conditions/latest.json` shows `X-Feed-Source: r2`.

## Feed branches and retention

**Git branches hold one commit.** `scripts/publish_branch_snapshot.sh` publishes the `conditions` (live loop), `data` (daily job) and `forecasts` branches:

- `--load <branch> <dir>` puts the currently published commit in `<dir>`, so collectors read the previous `latest.json`, history and verification archive as files. It reloads only if another job published since, and only a folder that it made there itself; any other folder is refused and left as it is.
- `<branch> <dir> <message>` commits the whole directory as one commit **with no parent** and force-pushes it with a lease on the commit it was loaded from. If another job published in between, the push is refused and the cycle fails; nothing is overwritten, and the next cycle reloads and publishes on top. Unchanged content is not re-published.
- Each job pushes only its own branch: the live loop `conditions` and `forecasts`, the daily job `data`, the manual Forecast tiles workflow `forecasts`. The lease is what keeps the last two from clobbering each other; they are in different concurrency groups.

One branch keeps its history on purpose: `public-record`, the [public record](public-record.md) of evening calls. Its job never forces a push there, and stops when a saved call is missing or changed. `public-record-seen` marks the last commit that job read back. `data/public-record/` is a copy for the site.

Nothing else reads branch history: the app, the watchdog's branch check and the collectors read files. History the pipeline needs is kept as files inside the snapshot: `data` keeps `history/` and `regions/<id>/history/` for 90 days, and `conditions` keeps each region's `verification-archive/` for 30 days.

**Existing history is squashed automatically.** The first publish after this change replaces each branch with a single commit; `git rev-list --count origin/conditions` then stays at 1. The owner does not need to rewrite anything by hand. The repository's size on GitHub shrinks only after GitHub garbage-collects the unreachable commits, which it does on its own schedule; GitHub Support can run it on request. Existing clones keep the old objects until their reflogs expire and `git gc` runs.

**R2 lifecycle rules** (`scripts/r2_lifecycle.py`) are applied on every deploy by `scripts/cloudflare_deploy.sh`. They use `wrangler r2 bucket lifecycle set`, which replaces the whole rule set, so re-running is a no-op and a new region gets its rules on the next deploy:

| Prefix | Expires after | Why |
| --- | --- | --- |
| `runs/` | 7 days | Run manifests; nothing else deletes them. |
| `data/history/`, `data/regions/<id>/history/` | 100 days | Backstop. The daily job keeps 90 days and current snapshots stop exposing files that leave the branch; legacy stable objects retain this expiry backstop. |
| `conditions/regions/<id>/verification-archive/` | 45 days | Backstop. The live job keeps 30 days of rows. |
| all (multipart uploads) | 7 days | R2's default rule, restated because `set` replaces it. |

R2 counts age from upload, so each backstop expires files some days *after* the pipeline stops referencing them, never before; a file still listed in a feed must not disappear from R2. The backstops cover legacy stable objects. Immutable snapshot objects and release records are retained during migration and have no automatic expiry or garbage collection; they must never be given a blanket age expiry while current snapshots may reference them. `latest.json`, tiles and other current files have no expiry. To inspect the rules without applying them, run `python3 scripts/r2_lifecycle.py --print`; `npx wrangler r2 bucket lifecycle list skippercast-feeds` shows what is live. If the deploy logs an `R2 lifecycle` warning (most likely the deploy token lacks **Workers R2 Storage · Edit**), the rules were not changed; feeds are unaffected.

## Cost

These are the free-tier allowances as published by Cloudflare; check current pricing.
- **Workers free plan:** 100,000 requests a day.
- **R2:** 10 GB storage and 1 million writes a month free, with no egress charge. SkipperCast's feeds total about 185 MB. Incremental uploads keep writes to changed files only.
- **Workers paid plan:** $5 a month, once traffic or cron needs exceed the free plan.

## Scoped tokens for the data jobs

Data workflows that mirror feeds to R2 can fall back from `R2_PUBLISH_TOKEN` to `CLOUDFLARE_API_TOKEN`. Within **Deploy to Cloudflare**, the `deploy` and `rollback` jobs use the broad token (Workers, D1 and R2). Only the final controller step of `stage_relief` reads `R2_PUBLISH_TOKEN`; STAGE has no broad-token fallback. To create the R2-only token:

1. In the Cloudflare dashboard, open **R2 object storage → Overview**. Under **Account Details**, select **Manage** next to **API Tokens**.
2. Select **Create Account API token**. A user token also works, but it stops working if your user leaves the account.
3. Under **Permissions**, choose **Object Read & Write**. Scope it to the **`skippercast-feeds`** bucket only. Do not choose Admin, and do not include `skippercast-backups`, which holds D1 exports.
4. Create it, then copy the **token value**. The Access Key ID and Secret Access Key shown on the same page are not needed: `scripts/publish_r2.py` derives them from the token value as Cloudflare documents (key ID = token id, secret = SHA-256 of the value).
5. Save it as the repository secret `R2_PUBLISH_TOKEN`. To check it, run **Actions → Forecast tiles → Run workflow**. The log line `R2 skippercast-feeds/forecasts: … uploaded` means it works. If verification fails, correct the scoped token before attempting relief STAGE; without it, relief STAGE holds deployment.

R2 lifecycle rules are bucket configuration, which an Object Read & Write token cannot change. They are therefore applied by the deploy, with the deploy token.

### Relief activation

Stage checked assets in GitHub, then merge the reviewed regional pointer PR.
The hosted `stage_relief` job copies the selected commit's approved objects to
R2 and reads them all back in full. Only after it succeeds may deployment serve
that same commit. If deploy was skipped, check the `stage_relief` job for its
own result. The first real release stays **HELD** for attended authorization;
see the [relief runbook](../catalog/relief/README.md).

**The live workflow is split into three jobs, so each holds only what it needs:**

| Job | Permissions | Does |
| --- | --- | --- |
| `refresh` | `contents: write` | Collects and publishes the `conditions` and `forecasts` branches and R2 every 30 minutes (`live_loop.py --skip-trips`). |
| `notify` | `id-token: write`, `contents: read`, `actions: read` | Runs beside `refresh`. It watches the `conditions` head and runs `check_saved_trips.py` once per new publication, after a 90-second wait for R2 (`scripts/trip_check_loop.py`). A failed delivery turns only this job red, and the next publication is still checked. It stops when `refresh` finishes. |
| `next` | `actions: write` | After `refresh`, dispatches the next loop, unless `refresh` ended within an hour. It holds no secrets. |

With `ENABLE_QUEUES=true`, `notify` runs only when the workflow is dispatched by hand with **check_trips**; the Worker queues trip checks itself ([Trip-check queue](#trip-check-queue)).

All three jobs stay in `live-conditions.yml` because `server/job-auth.ts` accepts the OIDC token only when its `workflow_ref` is `deployments/production.json`'s `scheduler.workflow`, which is this file. Moving trip checks to another workflow file, or to a `workflow_run` trigger (a different `event_name`), would need a reviewed change to that policy. The `refresh` job keeps `contents: write` for as long as the git branches are published.

## Trip-check queue

Saved-trip checks can run inside Cloudflare instead of from GitHub Actions. This removes the 2,500-trip ceiling of the paged job (`scripts/check_saved_trips.py` pages 25 trips at a time, at most 100 pages) and the dependency on the GitHub loop for alerts.

**How it works.** Every 15 minutes the cron records the quarter hour in the D1 table `job_state` (migration 0004), so a cron that fires twice queues once. It reads the Coast Guard's bar report once (`server/bar-report-read.ts`) and then sends the owners with due trips to the queue `skippercast-trip-checks`, four owners to a message and up to 100 messages per send. A failed read of the report stops nothing. It does not wait for a new forecast: when the forecast stops, "could not check" and new NWS warnings still go out. A trip is checked from 72 hours before launch until it ends. Its NWS zones (`server/trip-zones.ts`) are the marine zone and, for kayak, shore and dive trips, the beach and coastal land zones; the last full reading of each is kept in `job_state` as `nws_alerts.<zone>`, and a zone not read for an hour makes the trip "could not check". A consumer run takes one message, at most 5 runs at once, and runs the same per-trip assessment and delivery as the manual job (`checkTrip` in `server/trips.ts`). An owner whose check fails is sent again alone, so the others are not checked twice: after 30 seconds and more, up to 3 times. After that the message goes to `skippercast-trip-checks-dlq`, whose consumer logs `trip_check_dead_letter` (a count, never an owner) and drops it. That owner's trips are queued again within 15 minutes. Re-delivered messages, and the manual job running at the same time, never send a second notification: alert events and deliveries are claimed with stable ids.

**Computing time per run.** The Free plan gives a run 10 ms. A region's two whole feeds take 40 to 160 ms to parse, so the checks, the trip page and the forecast of a later trip read small copies (`server/trip-feed.ts`): `conditions/regions/<id>/intelligence-trips.json` with one `intelligence-trips-<point>.json` for each forecast point, and `data/regions/<id>/latest-trips.json`. The jobs that publish the feeds write them as the last step before the commit (`scripts/trip_feeds.mjs`), so both are in one release. `server/trip-feed-read.ts` uses a small file only when three things hold. The whole file it was made of is the one published now: `of` lists that file's digests, and the store tells the current one without reading the file, as the SHA-256 in the release table or, without releases, as the file's ETag. Its content has the SHA-256 it names (`sum`). And it has the shape the checks need. Otherwise the whole file is read and the log has one `trip_feed_fallback` line for each run and feed ([runbook](operations/runbooks/trip-checks.md)). The ETag of the daily feed is that of the answer `serveFeed` builds. When a deploy changes `withoutCatch`, a copy that reads the site over https falls back until the next daily run. When a check starts to read another field, `tests/test_trip_feed.mjs` fails until the small file has it.

**D1 queries per run.** Cloudflare allows a Worker run 50 D1 queries on the Free plan and 1,000 on Paid; a `batch()` counts as one ([D1 limits](https://developers.cloudflare.com/d1/platform/limits/)). A full message of four owners in one region, with one trip and one phone each, makes 15 when nothing is new, and 39 when there is news for all four (`tests/test_trip_clock_bar.mjs` counts them). When their day-before message was missed, three fit (34) and the fourth goes on in a second run. A run counts its queries. When the next trip may not fit (10, and 4 for each phone; 8 when its day-before message may still be open), that owner's trips from there on, and the owners behind him, go on in a new message, so someone with 20 trips has all of them checked in the same quarter hour. A trip that fails doesn't stop the ones behind it. Before raising `OWNERS_PER_MESSAGE` (`server/trip-queue.ts`) or `max_batch_size` (`scripts/wrangler_config.mjs`), count again.

**Turn it on (owner).**
1. Check the plan. Queues is on the Workers Free plan with 10,000 operations a day; a delivered message typically costs 3 (write, read, delete). With 96 checks a day, the free allowance covers 34 messages a check: about 136 owners with a trip in the next 72 hours, less what failed checks add. Beyond that, use the Workers Paid plan ($5 a month, 1 million operations a month included, then $0.40 a million: about 11 million a month, roughly $4, for 5,000 such owners). These are Cloudflare's published prices; check current pricing.
2. The deploy token needs **Account · Queues · Edit** to create the queues and attach the consumer. Edit the `CLOUDFLARE_API_TOKEN` token and add it if it is not listed.
3. Set the repository variable `ENABLE_QUEUES` to `true` and run **Deploy to Cloudflare**. The deploy creates both queues if they are missing (`wrangler queues info`, then `queues create`), then deploys the Worker with the producer and consumer bindings (`scripts/wrangler_config.mjs` adds them only when the variable is `true`).
4. Within 15 minutes, the Worker logs show `trip_check_schedule` with `"action":"enqueued"` and then `trip_check_batch` lines. **Workers & Pages → Queues** shows both queues and their backlog.

**Turn it off.** Set `ENABLE_QUEUES` to anything but `true` and redeploy. The `notify` job resumes on the next live run. If the dashboard still lists the Worker as the queue's consumer, remove it: `npx wrangler queues consumer remove skippercast-trip-checks skippercast`.

**Manual trigger and fallback.** `POST /api/jobs/check` (GitHub OIDC, `server/job-auth.ts`) still checks trips 25 at a time, with or without the queue. While the queue is on, run it with **Actions → Live regional conditions and trip alerts → Run workflow** with **check_trips** ticked; this also runs a conditions cycle. Without the queue binding (a local `wrangler dev`, the variable unset) the cron queues nothing and the `notify` job runs as before.

**Local check.** `ENABLE_QUEUES=true node scripts/wrangler_config.mjs 00000000-0000-0000-0000-000000000000 skippercast-feeds wrangler.dev.jsonc`, then `npx --yes wrangler@4.142.0 dev -c wrangler.dev.jsonc --test-scheduled` and `curl "http://localhost:8787/__scheduled?cron=*/15+*+*+*+*"`. Wrangler runs the queues locally.

See also the [trip-check runbook](operations/runbooks/trip-checks.md).

## Daily truth check

At 5 am Pacific the same cron asks the real trip check about a fixed set of made-up trips (`server/truth-check.ts`): the four inshore points of the Morro Bay region, seven days, every species in season by the reviewed rules. A trip is answered when it has a result, or a reason that isn't ours to fix: an NWS warning, a Coast Guard restriction or a hazardous entrance. "Could not check", one missing hour and a season that isn't confirmed are not answers. The made-up trips are never saved, queued, sent or counted.

**What it keeps.** One row a day in `truth_checks` (migration 0050): when it finished, the share answered, each miss with its point, day, species and reason, the message for the owner, and how old the forecast, the rules check, the trip queue, the oldest waiting message and the newest accepted delivery were.

**The sales stop.** `maySell(env)` answers yes only while every morning since the owner's last tap was green (95% or better, and an answer for every species) and there by 5:30. Until 5:30 yesterday's result still counts. It is worked out from the rows each time it is asked, so a cron that never fires stops sales too, and so does a table that can't be read. A stop ends with a later green morning and then the owner's tap in the admin, under **Sales** (`#sales`, open while the fleet or the advisor is on). The first start needs that tap as well.

**When it fails.** The result is one write at the end. A run that stops halfway leaves none, and the cron tries again every 15 minutes until the day has one; a result after 5:30 still needs the tap. A day has one result: a second run can't turn a red morning green. Look for `truth_check` in Workers Logs, or `Cron truth check failed`.

**What it costs.** Five D1 queries (six after 5:30), for ten in the whole 5 am cron with no trips due; the Free plan allows 50 a run. It runs after the cron's other parts, so if the plan's computing time cuts it off, no trip has lost its check. On our computer the run takes 110 to 430 ms of computing, about 40 of them to read the two feed files. The Free plan allows 10 ms a run, which no check that reads the forecast can meet, a saved trip's included; splitting the set over several runs would only read the files again each time. Look at the real figure in the Cloudflare dashboard.

## Observability

**Workers Logs** (`"observability"` in `wrangler.jsonc`) keep each invocation's console output and outcome: 3 days and 200,000 log events a day on the Free plan, 7 days and 20 million a month on Paid. `head_sampling_rate` is the share of invocations logged, from 0 to 1; it is set to 1 (all). Lower it, for example to 0.1, if daily log volume approaches the allowance: map tiles make many `/feeds/` requests per visit. Every JSON error carries `request_id`, and every response has `X-Request-Id`, so a report can be matched to its log line.

**Analytics Engine** (dataset `skippercast_events`, binding `ANALYTICS`). Cloudflare creates the dataset on the first write. Workers Free includes 100,000 data points written and 10,000 read queries a day; check current pricing. `scripts/wrangler_config.mjs` binds it only when `ENABLE_ANALYTICS=true`; without the binding nothing is written. One data point is written per:

| Kind (`index1`, `blob1`) | Text columns | Number columns |
| --- | --- | --- |
| `request` | `blob2` route pattern (e.g. `/api/trips`, `/feeds/*`, `/*`), `blob3` method, `blob4` cache `hit`/`miss`/`none`, `blob5` Cloudflare colo, `blob6` first 16 hex of sha256(request id) | `double1` status, `double2` ms, `double3` weight |
| `llm` | `blob2` feature (`boat_lookup`), `blob3` outcome, `blob4` model | `double1` input tokens, `double2` output tokens, `double3` web searches, `double4` turns |
| `queue_batch` | `blob2` queue, `blob3` `ok`/`retried`/`dead` | `double1` messages, `double2` owners, `double3` retried, `double4` invalid, `double5` trips checked, `double6` new events, `double7` delivered, `double8` held, `double9` in-app, `double10` ms (advisor queues: `double5` messages done, `double7` texts sent, `double8` held) |
| `cron` | `blob2` schedule, `blob3` watchdog action, `blob4` trip-check action, `blob5` prune outcome, `blob6` Text Advisor outcome (`ok`/`disabled`/`no-db`/`partial`/`error`) | `double1` ms, `double2` owners queued, `double3` live feed age in minutes (-1 unknown) |
| `advisor_turn` | `blob2` intent, `blob3` outcome (`done`/`held`/`dropped`/`retried`/`timeout`/`failed`) | `double1` ms, `double2` actions, `double3` texts sent, `double4` retries |
| `publish` | `blob2` social post kind, `blob3` outcome | `double1` ms |
| `client_event` | `blob2` funnel event, `blob3` region id, `blob4` page build | `double1` 1 |
| `client_error` | `blob2` kind, `blob3` scrubbed message, `blob4` script file name, `blob5` page build, `blob6` first 16 hex of sha256(request id) | `double1` line, `double2` column |

Successful `/feeds/` requests are written 1 in 10 with `double3` = 10; every other request, and every failed feed request, is written with `double3` = 1. Count requests as `SUM(_sample_interval * double3)`. Nothing personal is written: no owner or user ids, IP addresses, emails, raw paths, query strings, boat names or lookup queries. Private routes that refuse an anonymous request are recorded under `/api/*`. LLM cost is tokens and searches times the provider's current price; the points hold the counts, not a price. `client_event` and `client_error` come from the browser through `POST /api/telemetry`; what they hold and when nothing is sent (Do Not Track, Global Privacy Control) is in [client telemetry](engineering/telemetry.md).

**Daily report.** `.github/workflows/ops-report.yml` runs `scripts/ops_report.py` every morning. It queries the [Analytics Engine SQL API](https://developers.cloudflare.com/analytics/analytics-engine/sql-api/) for the last 24 hours and writes Markdown tables to the run summary: requests by route and status class with p95 latency and the overall 5xx rate, LLM calls and tokens, queue batches, cron outcomes, the client funnel and the top client errors. Without the token it prints "skipped" and passes. To run it by hand: `CF_ANALYTICS_TOKEN=… CLOUDFLARE_ACCOUNT_ID=… python3 scripts/ops_report.py`.

**Turn it on (owner).**
1. Set the repository variable `ENABLE_ANALYTICS` to `true` and run **Deploy to Cloudflare**.
2. Create an API token with **Account · Account Analytics · Read** only, limited to the SkipperCast account, and save it as the repository secret `CF_ANALYTICS_TOKEN`. The report uses the existing `CLOUDFLARE_ACCOUNT_ID` secret.
3. Run **Actions → Operations report → Run workflow** the next day and read the summary.
4. The Text Advisor admin's Funnel view (TA-W4, [08 · Admin](plans/text-advisor/08-website.md)) reads the same dataset from the Worker: **Deploy to Cloudflare** uploads `CF_ANALYTICS_TOKEN` as a Worker secret, with `CLOUDFLARE_ACCOUNT_ID`, whenever the token secret is set. The Worker only reads; without the token the view shows its D1 counts alone.

**Logpush (owner option, not enabled).** Workers Trace Events Logpush sends every invocation's logs to storage you control, for example a private R2 bucket with a 30-day lifecycle rule. It needs the **Workers Paid** plan and a token with **Logs · Edit**. To turn it on: create the job under **Analytics & Logs → Logpush** (dataset *Workers trace events*, destination R2), then add `"logpush": true` to `wrangler.jsonc` in a reviewed PR. Workers Logs above are enough until the site has real traffic.

**Alerts (owner steps, not automated).** Set these up in the dashboard once the site takes traffic:
- **Error rate.** Cloudflare's account alerting lists a *Workers Observability* alert type. Where the dashboard offers alerts for Workers Observability queries, create one on the `skippercast` Worker for invocations with outcome other than `ok` above 1 % of requests over 15 minutes, delivered by email.
- **Cron failures.** A cron run whose watchdog or trip-check step throws now fails the invocation (outcome `exception`, and a `cron` point with `error`). Alert on scheduled invocations with a non-`ok` outcome, at least one in an hour.
- If those alert types are not available on the account's plan, use the daily operations report (its first line gives the 5xx rate) and the existing `feed-stale` issue, which opens when the live feed stops refreshing.
- In **Notifications**, add an email destination and subscribe to **Cloudflare Status** incidents for Workers, D1, R2 and Queues.

## Custom domain

The deploy attaches every host in the `CUSTOM_DOMAINS` repository variable as a [Worker custom domain](https://developers.cloudflare.com/workers/configuration/routing/custom-domains/): `scripts/wrangler_config.mjs` turns `skippercast.com,www.skippercast.com` into `"routes": [{"pattern": "skippercast.com", "custom_domain": true}, {"pattern": "www.skippercast.com", "custom_domain": true}]` and keeps `workers_dev` on. Without the variable nothing changes (workers.dev only). Cloudflare then creates the DNS records and certificates itself. The Worker answers any `www.` host with a 301 to the apex, keeping path and query, so there is one canonical origin for cookies, passkeys and caches (hashed static files under www may still be served directly; they are identical and harmless). `deployments/production.json` allows `https://skippercast.com` and `https://www.skippercast.com` as Origins; the `EXTRA_ORIGINS` secret keeps the workers.dev origin allowed.

Cloudflare's rules that shape the checklist: a custom domain needs an **active** zone on the same account, and cannot be created on a hostname that already has a CNAME record (Wrangler also sends `override_existing_dns_record: false`, so an existing A record for the apex blocks it too). Cloudflare's API schema lists **Workers Scripts · Edit** for the Workers domains endpoints (already in the Edit Cloudflare Workers template). In Wrangler 4.142.0's source, a deploy with `workers_dev` on and only custom domains calls just the Worker's domains changeset endpoint; older and newer versions have also listed the zone's Worker routes, which needs **Zone · Workers Routes** ([workers-sdk#15903](https://github.com/cloudflare/workers-sdk/pull/15903)). Grant **Zone · Workers Routes · Edit** and **Zone · Zone · Read** on skippercast.com so either path works. Cloudflare's docs do not list **DNS · Edit** for custom domains (Cloudflare writes the DNS records itself); add it only if a deploy fails with an authorization error on the domains step.

Verified offline: `npx --yes wrangler@4.142.0 deploy --dry-run --config <generated>` with a dummy database id and no Cloudflare credentials accepts the generated config (and rejects a path or wildcard in a custom-domain pattern). A dry run does not contact Cloudflare, so it cannot check the zone or the token.

### Owner checklist: move skippercast.com to Cloudflare

Today the domain is registered at Namecheap with Namecheap nameservers (`*.registrar-servers.com`); the apex A records point at the old ChatGPT Sites IPs and `www` is a CNAME to `custom-domains.chatgpt.site`. SkipperCast no longer uses Sites; these steps retire it.

1. **Add the site to Cloudflare.** In the dashboard, **Add a domain** → `skippercast.com` → **Free** plan. Let Cloudflare scan the existing DNS records. Before continuing, note any records you must keep (for example **MX** and **TXT** records for email or domain verification) and make sure they were imported.
2. **Change the nameservers at Namecheap.** In Namecheap, **Domain List → skippercast.com → Manage → Nameservers → Custom DNS**, and enter the two nameservers Cloudflare shows (`<name>.ns.cloudflare.com`). Remove any DNSSEC DS record at Namecheap first if DNSSEC is on (re-enable it from Cloudflare later). Wait until Cloudflare shows the zone as **Active** (minutes to a day); Cloudflare emails you.
3. **Delete the Sites records in Cloudflare DNS.** Under **DNS → Records**, delete the apex (`skippercast.com`) **A** records that point at the Sites IPs and the **`www` CNAME** to `custom-domains.chatgpt.site`. Keep MX/TXT records. (The site is briefly unreachable from here until step 6 finishes; do steps 3–6 together.)
4. **Extend the API token.** Edit the `CLOUDFLARE_API_TOKEN` token: add **Zone · Workers Routes · Edit** and **Zone · Zone · Read**, with **Zone Resources → Include → Specific zone → skippercast.com**. Keep the account permissions from [one-time setup](#one-time-setup-owner). No new token value is needed unless you create a new token (then update the GitHub secret).
5. **Set the repository variables** (GitHub → Settings → Secrets and variables → Actions → Variables):
   - `CUSTOM_DOMAINS` = `skippercast.com,www.skippercast.com`
   - `CLOUDFLARE_SITE_URL` = `https://skippercast.com` (the post-deploy smoke test and rollback check this host)
   - `FEEDS_PUBLIC_BASE` = `https://skippercast.com` (the feed freshness check and publish verification read this host)
   - `EXTRA_ORIGINS` stays `https://skippercast.g4651.workers.dev`, so the staging copy keeps accepting its own posts.
6. **Re-run the deploy.** **Actions → Deploy to Cloudflare → Run workflow** (action **deploy**). The log shows the two custom domains attached. Then check:
   - `curl -sI https://skippercast.com/` → `200`, with `strict-transport-security`;
   - `curl -sI "https://www.skippercast.com/sources.html?x=1"` → `301`, `location: https://skippercast.com/sources.html?x=1`;
   - `curl -s https://skippercast.com/api/health` names the build the workflow deployed;
   - **Workers & Pages → skippercast → Settings → Domains & Routes** lists both custom domains and the workers.dev route.
7. **Retire Sites.** Delete the SkipperCast project in ChatGPT Sites. Its D1 database is abandoned: nothing is migrated from it.

If step 6 fails with "hostname already has a DNS record", a record from step 3 remains. If it fails with an authorization error, recheck step 4. The workers.dev deploy and the previous Worker version are unaffected either way; re-run after fixing.
