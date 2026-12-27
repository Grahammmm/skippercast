# Runbook: the fleet registry run

**Use when:** switching the charter fleet registry on (first run), a weekly *Fleet registry* run (`fleet-registry.yml`, in the private `Grahammmm/skippercast-ops`) failed or ended `partial`, a run must be repeated or resumed, or a region needs a staging (dry) run.
**Severity:** SEV4 for a failed or partial weekly run. Nothing user-facing changes in real time: the registry keeps last week's values, and the next Monday run catches up. Raise it to SEV3 if two weekly runs in a row fail.
**Owner:** repository owner (variables, secrets, the box). An agent with access to the private repository can dispatch the workflow, read its summary and, given a shell on the box, the run directory; it opens fix PRs.
**Setup reference:** [design.md § 9](../../plans/charter-fleet/design.md#9-ingest-and-refresh), [runners](../runners.md#the-fleet-registry-run), [fleet AIS listener down](fleet-ais-down.md) for the box itself and for [where each control lives](fleet-ais-down.md#where-the-controls-live).

## What runs where

`fleet-registry.yml` lives in the private repository `Grahammmm/skippercast-ops` (operators only). It runs every Monday at 09:47 UTC and on dispatch, on our own runners labelled `skippercast-ops`, only from `main`, and checks out this repository's `main`. Every `gh workflow run` and `gh run list` for it takes `--repo Grahammmm/skippercast-ops`; this public repository has no registry job. It installs the `fleet` extra and runs

```bash
python -m skippercast.fleet run --region CA --sink worker --run-id <id>
```

which chains `discover → resolve → enrich-code → ingest → refresh` in one run and stops at the first failed step. A discovery binding that fails is recorded and makes the run `partial`; the other steps still run. With `--sink worker` the operations go to `POST /api/fleet/jobs/registry` (D1) with a GitHub OIDC token; the Worker accepts it only from this private workflow on `main` (`server/routes/fleet.ts` `FLEET_JOB_SCOPE`, `deployments/production.json` `fleet_scheduler`). A last step prints `coverage-status` (counts per coastal region, no names) into the summary. It never runs `--apply`: region files change only through a PR (below).

| Dispatch input | Default (and the schedule's value) | What |
| --- | --- | --- |
| `region` | `CA` (the schedule uses `vars.FLEET_REGION`, else `CA`) | A region with `regions/<id>/fleet.json`. |
| `sink` | `worker` | `worker` writes the registry; `staging` writes a SQLite registry on the box and never calls the Worker. |
| `steps` | empty: all five | A comma-separated subset, run in pipeline order. |
| `run_id` | empty: a new run | Resume this run (same sink). |

The summary's first line names the run id; the CLI then prints `{"run_id", "dir", "status", "steps"}` with per-step counts. Neither prints registry rows, names or contacts: workflow logs are readable by anyone who can read the private repository.

Files on the box (`~` is the runner user's home):

| What | Where |
| --- | --- |
| Registry runs (`sink=worker`) | `~/.local/share/skippercast/fleet/<REGION>/runs/<run_id>/` |
| Staging runs (`sink=staging`) | `~/.local/share/skippercast/fleet-staging/<REGION>/runs/<run_id>/`, registry `~/.local/share/skippercast/fleet-staging/staging/<REGION>.sqlite` |
| In each run directory | `state.json` (each step's status, counts, error; the Worker batch counter), `report.json`, `discover.json` (each binding's status, and `complete`), `candidates.jsonl`, `resolved.jsonl`, `facts.jsonl`, `ingest-snapshot.json`, `ingest-ops.jsonl` |
| HTTP cache | `<var>/<REGION>/http-cache/` |

If the runner's environment sets `SKIPPERCAST_FLEET_VAR`, that path replaces `~/.local/share/skippercast/fleet` (and gets `-staging` appended for staging runs). Staging runs keep their own directory because `refresh` counts every complete discovery run under `<var>/<REGION>/runs/` towards `vanished`: a staging run there would count as a registry run that missed every boat.

**Never delete old run directories** under `fleet/<REGION>/runs/`: their `discover.json` files are the history `vanished` and `returned` are computed from. They hold registry data, so they stay on the box (never in git, an issue or a PR).

## First run (owner steps, once)

Order (design.md § 16): Worker flag, then the workflow switch, then the first run. The Worker flag is in this repository; the workflow switch and every dispatch are in the private one.

1. **Worker flag.** In [repository variables](https://github.com/Grahammmm/skippercast/settings/variables/actions) set `FLEET_ENABLED` to `true` (or `gh variable set FLEET_ENABLED --body true --repo Grahammmm/skippercast`). It reaches the Worker with the next deploy: dispatch *Deploy to Cloudflare* (`gh workflow run deploy-cloudflare.yml --repo Grahammmm/skippercast -f action=deploy`) or wait for the next merge to `main`. Until then every `/api/fleet/jobs/*` call answers 404.
2. **Places key (optional, not wired).** The private workflow passes no `GOOGLE_PLACES_API_KEY`, so the `google-places` adapter makes no request and reports `skipped`; the run is still `ok`. Wiring a key ([Q5](../../plans/charter-fleet/open-questions.md#q5-google-places-api-key): restricted to the Places API, with a daily quota cap) needs a reviewed change to the private workflow plus a secret in the private repository: an owner decision.
3. **Workflow switch.** Set `ENABLE_FLEET` to `true` in the private repository (`gh variable set ENABLE_FLEET --body true --repo Grahammmm/skippercast-ops`). The job is skipped while it is unset, and on any branch but `main`. This repository's `ENABLE_FLEET` switches only the hosted `fleet-health.yml` monitor.
4. **Dry run first (recommended).** `gh workflow run fleet-registry.yml --repo Grahammmm/skippercast-ops -f region=CA -f sink=staging`, then `gh run watch --repo Grahammmm/skippercast-ops`. Read the summary: every binding's counts, `status` `ok` (or `partial` with the failing bindings named in `discover.json` on the box), and the coverage statuses. Nothing reaches D1.
5. **First registry run.** `gh workflow run fleet-registry.yml --repo Grahammmm/skippercast-ops -f region=CA -f sink=worker`, then `gh run watch --repo Grahammmm/skippercast-ops`. From an empty registry `refresh` records `new` for every boat. The schedule takes over from the next Monday.
6. **Fill the gaps.** design.md § 9: `run`, then `fleet-osint` (CF-21, once it exists), then `run` again fills the registry; the review queue in the admin is the only human step.

## Scout CSV input

The CA binding `scout-candidates-2026-10-10` reads
`<SKIPPERCAST_FLEET_VAR>/CA/inputs/candidates-2026-10-10.csv` (the default
fleet var is `~/.local/share/skippercast/fleet`). Its column set is
`scout-candidates-v1`, with all seven headers required:
`port_id,boat,operator,class,landing,website,evidence_urls`.

Keep the CSV private on the runner; never commit it. Port ids must match the
region. Evidence URLs are pipe-separated public HTTPS pages; a safe HTTPS
website is a fallback when the evidence list is empty. Invalid, plain HTTP
and off-limits URLs are omitted. Rows without a name, known port or usable
provenance are skipped and counted. Personal operator names are omitted;
class labels remain unverified rather than asserting inspection or capacity.
No scout fact asserts CDFW licence provenance. The CPRA column set is unchanged.

Scout leads run during discovery, before resolve, so seed website facts can
reach operator-site enrichment in the same run. Established website sources
retain priority. `discover.json` and `enrich-code.json` record input and skip
counts; a missing file is a reported skip. An enabled binding alone does not
prove that a seed was imported: check those reports and the input hash.

For #521, the 2026-10-11 offline check reads 347 rows across 28 ports and emits
342 candidates, skipping five rows without usable provenance. This is a draft
adapter check, not a Worker run or gate (d) completion. Dispatch from `main`
only after the focused fix is reviewed, merged and its checks pass; the eight
unscouted ports remain separate backlog.

## Reading a run

- **`ok`**: every step ran and every discovery binding succeeded.
- **`partial`**: one or more discovery bindings failed (`steps.discover.counts.failed`). The others' boats were still ingested. A partial run never counts towards `vanished`. On the box: `jq '.bindings | map_values(.status)' <run dir>/discover.json`, then `jq '.bindings["<binding>"]' <run dir>/discover.json` for the error. A source that fails every week needs an adapter fix PR (a changed page layout) or an owner decision (a blocked or retired source).
  `refresh` retires a boat's offerings that this run's sources did not list only when discovery was `complete` ([#339](https://github.com/Grahammmm/skippercast/issues/339)), so a `partial` run records no `schedule` change for the failed source's trips.
  Facts from the `teck-reports` and `directories` bindings keep the binding id (`socalfishreports`, `ggfa`, ...) as `source_id`; the resolver ranks them as their adapter kind under `catalog/fleet/resolver.json` ([#340](https://github.com/Grahammmm/skippercast/issues/340)). Runs before that fix stored those facts without letting them set a column; the next run of a boat re-ranks them.
- **Paused sources**: the fishing-report sites (the `teck-reports` bindings) are not read until counsel clears them ([Blocker B7](../../legal/data-rights-register.md#b7--landing-report-facts-publisher-permission-required)). `discover.json` lists each as `unavailable` with the skip reason `paused`, and no request leaves the box. Discovery is then never `complete`, so a boat known only from those sites is not counted as gone; its stored facts stay.
- **Failed** (the job is red): the step that failed and its error are in the log and in `state.json`. Common causes, in order:
  - `fleet run: region ... is dry-run: only the staging sink is allowed`: a `dry-run` region dispatched with `sink=worker`. Use `sink=staging` until the region is promoted.
  - `HTTPError: HTTP Error 404` reading `/api/fleet/jobs/snapshot` (at `resolve`, the first Worker call): `FLEET_ENABLED` is off or not yet deployed (first run, step 1).
  - `HTTP Error 401` or `403` there: the OIDC token was refused. The workflow file name must be in `FLEET_JOB_SCOPE` and `deployments/production.json` `fleet_scheduler.workflows`, and the run must be the private workflow's, from `main`.
  - `fleet run: batch N: HTTP 400 invalid operations`: an operation failed the Worker's checks, which the sink runs first, so this means the Python and Worker checks differ (`tests/test_fleet_sink_parity.mjs`). Nothing of that batch was written. Open a fix PR; do not rerun until it merges.
  - `BatchTooLarge` (HTTP 413): the sink's batching is wrong; a code fix, not a rerun.
  - HTTP 429 or 5xx after five attempts, or a timeout: the Worker or D1 was unavailable. Resume the run (below).

## Reruns

Every step is idempotent: ids are deterministic, upserts change only what differs, a decided review is never reopened and a change id includes its after-value. Running the same input twice writes zero rows the second time.

- **Repeat the whole run** (a transient failure early on, or to pick up a fix): dispatch the private workflow again with no `run_id`. It is a new run with its own id and `fleet_runs` rows.
- **Resume a failed run**: dispatch the private workflow with `run_id=<the id from the failed run's summary>`, the **same sink**, and `steps` from the failed step on, for example `-f run_id=20261012T094712Z-a1b2c3 -f steps=ingest,refresh`. The run reuses its saved candidates and facts (no second fetch of every source), and the Worker batch counter continues from `state.json`, so batch numbers never repeat. Each rerun step updates its `fleet_runs` row (`<run_id>:<step>`) to the latest attempt's status and counts, keeping the first start time.
- **Ingest failed part way**: the batches before the failure are already in D1. Resuming at `ingest` takes a fresh snapshot that includes them, so `refresh` records no change for the boats in those batches (a `new` or `moved` written before the failure is applied but not logged). The registry values are right; only the change log misses them.
- **A step fixed by a code change**: merge the fix, then resume with `run_id` so the run uses the new code on its saved inputs.

Do not dispatch from another branch with `--ref`: the job is skipped off `main`, and the Worker refuses the token anyway.

## Staging runs

Use `sink=staging` for a new region (its `fleet.json` has `status: "dry-run"`, design.md § 21), to try an adapter change after it merges, or before the first registry run. A staging run never calls the Worker. It writes the box's `fleet-staging/staging/<REGION>.sqlite` (the committed migrations applied, the same operations and checks as the Worker) and its own run directories.

```bash
gh workflow run fleet-registry.yml --repo Grahammmm/skippercast-ops -f region=OR -f sink=staging
gh workflow run fleet-registry.yml --repo Grahammmm/skippercast-ops -f region=OR -f sink=staging -f steps=discover,resolve,enrich-code,ingest
```

The summary's per-step counts and coverage statuses are the dry-run report; `report.json` and the SQLite file on the box hold the rest (boats by port and class, sources per boat). Promote a region with `status: "active"` in its own PR after the owner has read that report. To start a staging registry over, delete `fleet-staging/staging/<REGION>.sqlite` and `fleet-staging/<REGION>/runs/` on the box; the next staging run rebuilds it.

## Applying charter-identity coverage

The summary's `charter-identity coverage` block is `coverage-status`'s output for the run's sink: per coastal region, `missing` or `partial` and a counts-only reason. To publish it, in a PR from a fresh `main`:

1. Save the JSON block from the summary of the latest `sink=worker` run as `var/coverage-status.json` (gitignored), then write it into the region files with the same code `--apply` uses:
   ```bash
   PYTHONPATH=src python -c 'import json, sys; from skippercast.fleet.coverage import apply; print(apply(json.load(open(sys.argv[1]))))' var/coverage-status.json
   PYTHONPATH=src python -m skippercast.platform.build
   ```
   `python -m skippercast.fleet coverage-status --region CA --apply` writes the files directly, but only from a staging registry on the same machine: `--sink worker` works only inside the workflow, because it needs the job's OIDC token. Publish the registry's (worker) statuses, never a staging run's.
2. **If `regions/fort-bragg-point-arena/region.json` changed**, regenerate `research/receipts/h11730-fort-bragg-regional-camera-support.json`, which pins that file's sha256 (`research/tests/test_mendocino_camera_relevance.py` fails otherwise). Fetch the two pinned USGS archives into the cache, re-run the audit and rebuild the receipt manifest:
   ```bash
   mkdir -p var/usgs-video-cache
   for cruise in c210nc f208nc; do
     curl -fsSL -o "var/usgs-video-cache/${cruise}_video_observations.zip" \
       "https://pubs.usgs.gov/ds/781/video_observations/data/${cruise}_video_observations.zip"
   done
   PYTHONPATH=src python -m research.scripts.audit_camera_region_support --region fort-bragg-point-arena --survey H11730 \
     --output research/receipts/h11730-fort-bragg-regional-camera-support.json
   PYTHONPATH=src python -m research.lib.receipts
   PYTHONPATH=src python -m pytest research/tests/test_mendocino_camera_relevance.py
   ```
   It needs `pyshp` (in `requirements-survey.txt`). The script checks each archive's sha256 against the reviewed pair file and stops if either changed. In the diff only `region_sha256` and `reviewed_at` may change; anything else means the audit's result changed and needs its own review.
3. Run the checks in [AGENTS.md](../../../AGENTS.md#before-opening-a-pr) and open the PR. `coverage-status` never writes `ready`: a registry MMSI is not an operator-confirmed identity, and how many operator confirmations make a region `ready` is an owner decision, not something the command or a reviewer sets.

## Recording an operator-confirmed identity (private)

`coverage-status` counts confirmed identities in its reason text (`C operator-confirmed identities; ready threshold is an owner decision.`) and still never writes `ready`. The confirmations live in a private ledger on the box, never in the Worker registry (no D1 migration), never published and never committed: `<FLEET_VAR>/<REGION>/confirmations/<sink>.json`, written `0600` in a `0700` directory. There is one ledger per sink, so a staging confirmation never counts against the Worker registry. Use the same `SKIPPERCAST_FLEET_VAR` the `coverage-status` run uses.

```bash
python -m skippercast.fleet confirm add --region CA --sink staging --vessel-id <ID> --mmsi <9 digits> \
  --method operator-statement --confirmed-on 2026-11-04 --evidence-ref <opaque-token>
python -m skippercast.fleet confirm withdraw --region CA --sink staging --vessel-id <ID> --mmsi <9 digits> --withdrawn-on 2026-11-05
python -m skippercast.fleet confirm list --region CA --sink staging
```

- `--method` is one of `operator-statement`, `uscg-documentation-matched-to-operator`, `cdfw-cpfv-licence-matched-to-operator`. Name similarity, AIS type or a home port are not methods.
- `--evidence-ref` is an opaque token (1-128 of letters, digits, `_`, `-`) that points at evidence you keep elsewhere. Never put a name, contact, path or URL in it; the ledger only records that you say you confirmed it, it does not check the evidence.
- `add` reads the sink's registry first (read-only) and refuses an MMSI the registry does not hold for that vessel; `withdraw` does not read it (it needs only the exact ledger pair). `--sink worker` reads the Worker's snapshot, so like `coverage-status --sink worker` it works only where the job's OIDC token exists.
- Dates are `YYYY-MM-DD` and not in the future. An identical `add` or a repeated `withdraw` changes nothing; a different `add` for a standing confirmation is refused (withdraw it first). A withdrawn pair is re-confirmed with a later `add`, which replaces its entry: the ledger holds the current state, not a history.
- If the registry's MMSI for a vessel changes, the entry is `stale`: it counts for nothing and the evidence is never silently reassigned to the new MMSI. Confirm the new pair separately. `withdraw` still accepts the exact stale pair, so old evidence can be revoked and stays withdrawn if the registry's MMSI later returns.
- `list` prints vessel id, MMSI, method, dates and `active`/`withdrawn`/`stale` only; evidence references are never printed. A corrupt or unreadable ledger stops `coverage-status` before anything is written; it is never read as zero.

## NAIS transmit check

`scripts/fleet/nais_presence.py` counts, for up to five private targets, the days each was heard in a window of at most 7 days (NOAA MarineCadastre day files, about 300 MB per UTC day). It reads through `MarineCadastreSource.history` and stores nothing: no Worker call, no registry, `watch.json` or backfill store. It stops with exit 3 below 50 GB free.

```sh
python scripts/fleet/nais_presence.py --region CA --from 2026-0X-DD --to <+6 days> --targets <private file {"A": mmsi, ...}> --private-out <private path>
```

Stdout is labels and counts only (days heard at the Morro Bay / Port San Luis geofences, days heard anywhere in the region, days checked, missing and failed days). Keep the label-to-boat map in the private targets file. "Not heard" proves neither that a boat has no transponder nor that it made no trip.

## Known gaps

- design.md § 9 "Known gaps, CF-17 scope": the staging sink writes no `<run_id>:registry.<batch>` row, so a staging run's `fleet_runs` has the step rows only.
