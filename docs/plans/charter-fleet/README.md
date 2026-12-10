# Charter fleet registry and AIS activity map

Status: **Built and dark** (2026-10-05). The registry pipeline, admin views,
AIS listener and processor, and map layers are merged; everything ships behind
`FLEET_ENABLED` and `FLEET_MAP_ENABLED`, both off in production, until the
owner turns them on. Oregon is configured as a `dry-run` region; the full
California run (CF-62) is next.

This folder is the engineering plan for a re-runnable system that finds every
for-hire fishing boat operating out of a region (California first, from
six-packs up to San Diego long range), builds a sourced public profile of each
boat from lawful public sources, matches each boat to AIS, and maps where
those boats go and fish. It serves two uses: sending anglers to operators
(directory, profiles, tracked booking links) while building the contact list
for recruiting captains to the Text Advisor, and learning season by season
where the charter fleet fishes. Regions are configuration: a new state needs a
`regions/<id>/fleet.json` and any state-specific source adapters, nothing else.
The plan is written for an implementing agent that has not seen the
conversation that produced it.

| Document | What it specifies |
| --- | --- |
| [user-stories.md](user-stories.md) | Who the feature serves (angler, captain, owner as admin and as sales, future booking), numbered stories with acceptance notes, MVP or Later, and the story-to-phase map |
| [design.md](design.md) | Decisions, research findings, architecture, data model, region config, source adapters, the OSINT contract and re-run design, the AIS pipeline, activity classification, map layers, retention, monthly cost estimate and risks |
| [dev-plan.md](dev-plan.md) | Phases P0–P6 and PR-sized tasks with ids, dependencies, files touched and acceptance criteria |
| [open-questions.md](open-questions.md) | Decisions waiting on the owner, with ranked options, the pick the plan assumes meanwhile, and the CPRA request text |
| [graph.md](graph.md) | The remaining run (CF-62, Prompts A and B) as nine nodes, each with one input, one output and one deterministic check, plus owner-only steps |

## How to use this plan

1. Work through [dev-plan.md](dev-plan.md) in phase order. Each task is one
   PR on its own branch, `claude/cf-<task-id>`, sized for one
   `charter-builder` subagent and reviewed by `charter-reviewer`, as
   [AGENTS.md](../../../AGENTS.md) requires.
2. Before each task, re-read the [design.md](design.md) section it cites; the
   dev plan is terse and the design holds the detail.
3. Everything ships behind `FLEET_ENABLED` (routes, admin views, profile
   data) and `FLEET_MAP_ENABLED` (map layers), runtime Worker variables set
   through `scripts/wrangler_config.mjs` and the deploy workflow, default off.
   Merging to `main` never changes the live site until the owner flips them.
4. When a document and the code disagree, fix the document in the same PR,
   so the plan stays true.
5. Steps marked **Owner** (credentials, paid services, terms requests, the
   CPRA request) need the owner. Do the engineering around them, stop at the
   owner step, and report exactly what is needed with the link. Open owner
   decisions are in [open-questions.md](open-questions.md); build on the
   recommended option until the owner says otherwise.
6. Registry data never enters the repository: no operator contacts, OSINT
   output, AIS positions or outreach notes. Fixtures are synthetic. See
   [CONTRIBUTING.md](../../../CONTRIBUTING.md).

Research provenance: three spikes dated 2026-10-04 (a California source
inventory with access, terms and cost; an AIS source evaluation with a
statewide MarineCadastre sample; and a 21-boat OSINT and AIS-matching pilot
across Morro Bay/Avila, San Diego, the East Bay and the Delta). Raw research
output stayed outside the repository; the findings are summarised in
[design.md](design.md) § 1. Overview and goals.

## Decisions already made (D1–D17)

Recorded from the owner-approved plan brief (2026-10-04). These are settled;
do not reopen them in a task PR. [design.md](design.md) and
[dev-plan.md](dev-plan.md) cite them by number.

- **D1.** Scope: for-hire fishing vessels on salt/tidal water, six-pack up.
  Field `vessel_class` ∈ {six-pack, inspected-party, long-range}; `waters` ∈
  {ocean, bay, delta, inland} with inland reserved for later.
- **D2.** Region-agnostic: new `regions/<id>/fleet.json` (validated by
  `schemas/fleet-region.schema.json`) holds ports, landings, harbor geofences
  (polygons), AIS bounding box, state agencies, source adapter bindings and
  thresholds. Nothing CA-specific in src/. Region `CA` is a *state-level* fleet
  region that spans the existing coastal regions; map fleet ports onto existing
  region ids where they exist (morro-bay etc.).
- **D3.** Storage. Registry (vessels, operators, offerings, facts with
  provenance, aliases, review queue, outreach, link clicks, AIS watch list,
  trips, labelled track segments, activity events, hot-spot aggregates) lives
  in D1 with a `fleet_` table prefix, schema in db/schema.ts, migration
  generated by drizzle-kit (next is 0013). Raw AIS positions never go to D1:
  they stay on Hermes in a local SQLite/Parquet store under var/ (gitignored)
  with a short retention (propose 30 days). Only derived
  trips/segments/events/aggregates are pushed to the Worker.
- **D4.** Provenance: every registry fact is a row in `fleet_vessel_facts`
  (vessel_id, field, value_json, source_url, retrieved_at, method, confidence,
  superseded_at) so change history is free; `fleet_vessels` holds the current
  resolved value per column for fast reads. Resolver rules (which source wins)
  live in config, not code.
- **D5.** Identity link to Text Advisor: `advisor_boats` gets a nullable
  `fleet_vessel_id`; a skipper-registered boat maps onto a registry vessel via
  the review queue. Public page `/boats/<slug>` is extended to render registry
  data; do not build a second boat page. Catch logs join through
  `advisor_reports.boat_id` → advisor_boats → fleet_vessel_id, and through the
  landing-reports pipeline by (boat name alias, port, date).
- **D6.** Pipeline shape (Python, src/skippercast/fleet/): `discover` (source
  adapters emit candidate vessels), `resolve` (entity resolution on stable keys
  then fuzzy name+port; low confidence → review queue), `enrich-code`
  (deterministic: FCC ship-licence file, PSIX, fish-report sites, landing
  pages, Google Places), `enrich-agent` (the OSINT subagent step: reads a batch
  manifest, writes JSON matching the pilot schema; run via a scheduled headless
  Claude Code job on Hermes using subscription auth — `claude -p` with the
  charter-osint definition; no API key), `ingest` (validates JSON against
  schemas/fleet-profile.schema.json and upserts facts via the Worker's job
  API), `refresh` (scheduled; diffs and flags new/renamed/sold/vanished boats
  and price/schedule changes). Every step is idempotent and re-runnable for a
  region id.
- **D7.** Off-limits sources (terms forbid automated access): FishingBooker,
  FareHarbor, Xola, FishDope, Fish City, Instagram, Facebook. Record
  handles/URLs only when found on the operator's own site, a landing page or a
  report site. TECK.net report sites: facts-only use, and an **Owner** step to
  ask the publisher before paid use. Google Places: via API only, store
  place_id + rating/count with the API's caching rules.
- **D8.** AIS: real-time via aisstream.io (free, bbox + MMSI filter) as the
  primary source, internal use only until written terms exist (**Owner** open
  question); adapter interface so Datalastic can be swapped in. Listener is a
  long-running Python service on Hermes (user systemd unit, installed/updated
  by a `workflow_dispatch` job on the self-hosted runner), writing raw
  positions to the local store. Processor is a scheduled GitHub Actions job
  (`fleet-ais.yml`, every 30 min on `vars.DATA_RUNNER`) that segments trips,
  classifies segments, emits events, updates aggregates and pushes derived rows
  to the Worker through the OIDC job route (extend server/job-auth.ts scopes).
  Health: heartbeat row in job_state; alert to owner via the existing
  ops-report path if stale > 3 h.
- **D9.** Backfill: NOAA MarineCadastre daily CSVs for 2026 (free, 80–150 day
  lag; Jul–Oct expected mid-Dec) through the same processor. NOAA's terms
  ("planning purposes only", no fee for usage) mean MarineCadastre-derived
  output is for verification and internal backfill; it must be tagged by source
  so it can be excluded from any paid surface. Paid history (Datalastic
  ~$215/month-of-data) is an **Owner** decision.
- **D10.** Classification: segments = in-port (inside harbor geofence),
  transit, fishing-drift/anchor (SOG ≤ 2 kn, ≥ 15 min, outside geofence),
  fishing-troll (SOG 4–9 kn, high heading variance / low straightness over a
  20-min window). Thresholds in fleet.json. Output labelled "inferred from
  movement", never "confirmed fishing". Validation: a hand-labelled sample of ≥
  30 trips with precision/recall reported.
- **D11.** Map (now): three layers behind `FLEET_MAP_ENABLED` (admin-only while
  off for the public): activity events (points sized by dwell, styled by type),
  trip tracks (lines coloured by segment type), heat map. Filters: boat, port,
  vessel class, trip type, activity type, date range, season. No aggregation
  thresholds yet; the aggregate step (H3 or 1-km cells) is a pluggable module
  with the privacy knobs (min distinct vessels, delay, resolution) present in
  config but set to "off" for admin views. Served from Worker API endpoints
  over D1, following the dist/commercial-ais.js layer pattern (toggle in
  index.html, card).
- **D12.** Flags: `FLEET_ENABLED` (routes, admin views, profile data),
  `FLEET_MAP_ENABLED` (layers), both runtime Worker vars through
  scripts/wrangler_config.mjs + deploy-cloudflare.yml, default off.
- **D13.** Privacy/repo: registry data (contacts, OSINT output, positions,
  outreach notes) never enters the repo; fixtures synthetic (555-01XX phones,
  handles from catalog/advisor/fixture-handles.json). Extend
  scripts/check_repository.py scope to tests/fixtures/fleet/ and
  docs/plans/charter-fleet/. Update CONTRIBUTING.md.
- **D14.** Outreach: admin-only; drafts never sent automatically; consent
  status recorded on fleet_operators.
- **D15.** Monetization: `/go/<vessel-slug>` redirect with UTM tags; clicks
  logged (no PII) to fleet_link_clicks and Analytics Engine when enabled.
- **D16.** Costs: target $0/month beyond existing Cloudflare/Hermes; list every
  paid option as Owner decisions with monthly cost.
- **D17.** Subagents: charter-osint / charter-builder / charter-reviewer in
  .claude/agents (merged in #285). Dev-plan tasks are sized for one
  charter-builder each (≤ ~400 changed lines excluding generated files), branch
  `claude/cf-<id>`, with dependencies and acceptance criteria that a reviewer
  can check from the diff.

## Status log

Append a dated line when a phase starts or finishes; keep the older lines.

- 2026-10-11: #521 candidate seed run, [#541](https://github.com/Grahammmm/skippercast/pull/541), [registry run 38110691956](https://github.com/Grahammmm/skippercast/actions/runs/38110691956). Owner-approved Worker run finished all steps; source coverage partial (USCG PSIX inspections empty). Official CA Worker report: **351 active boats** (136 inspected-party, 15 long-range, 81 six-pack, 119 unclassified; 17 with no port); [per-port counts and gaps](https://github.com/Grahammmm/skippercast/issues/521#issuecomment-6105552803). N3 gate (d) **open**: 351 < 378, short by 27 to the gate / 69 to the ~420 estimate. Gates (b)/(c): all 1,763 run enrichment facts have nonempty HTTPS source URLs, zero configured D7 hosts; gate (a) not certified (no classification validation report). Seed 347 rows across 28 ports -> 342 candidates, five evidence skips; 142 identity matches held for review. Eight unscouted ports remain separate backlog. Closing sources: CDFW CPFV CPRA list, reviewed Google Places access, operator/landing/report sites; held identities and USCG source need review.


- 2026-10-04: setup. Subagent definitions added in `.claude/agents/`
  (`charter-osint`, `charter-builder`, `charter-reviewer`). Research spikes
  next; the plan documents (`user-stories.md`, `design.md`, `dev-plan.md`,
  `open-questions.md`) land in a following PR.
- 2026-10-04: plan written (Claude Fable 5.1) after the source inventory,
  AIS evaluation and 21-boat pilot spikes; no code yet.
- 2026-10-04: merged CF-01, CF-02, CF-03, CF-04, CF-05, CF-06 (Phase 0:
  settings and flags, registry and activity schemas, region config and
  loader, profile schema, ADR and data rights), CF-11 (Worker job API),
  CF-34 (`/go/` redirect) and CF-40 (AIS raw store).
- 2026-10-05: merged CF-10, CF-12 to CF-18 (pipeline, registry, report-site,
  directory and landing-page adapters, resolution, enrich-code, ingest and
  refresh, registry workflow), CF-20 (OSINT manifests and profile ingest),
  CF-30 to CF-33 and CF-35 (admin API, review queue, operators and outreach,
  public profile, coverage page), CF-41 to CF-47 (AIS listener, deployment,
  segmentation, events and aggregates, processor, MMSI matching, backfill),
  CF-50 and CF-51 (map API and client layers). All dark behind the flags.
- 2026-10-05: merged CF-48 (labelling view and validation, #348), CF-60
  (`regions/OR/fleet.json` as `dry-run` plus its staging dry run, #350), CF-21
  (headless OSINT runner, #349: the first review failed on settings isolation;
  fixed with `--setting-sources ""` and a dedicated `CLAUDE_CONFIG_DIR` before
  the re-review passed) and CF-61 (fleet report tool, #351). Every planned task
  is now on `main`, dark behind the flags. Open: Q16 (MarineTraffic and
  VesselFinder stay not-cleared until their terms are reviewed). Pending CF-62,
  which starts with the owner steps in the registry, OSINT and listener
  runbooks (`FLEET_ENABLED`, `ENABLE_FLEET`, `AISSTREAM_API_KEY`, the
  subscription token on Hermes, linger), then the staging run, the first
  registry run, the listener install and the first OSINT run.
- 2026-10-10: Layer 0 baseline (read from public Actions run metadata and
  logs, counts only, no registry or AIS contents; `main` at `cb0b0ed`). Pending
  CF-62 is partly done: the first CA runs happened on 2026-10-05/06 on the
  data runner, although [#458](https://github.com/Grahammmm/skippercast/issues/458)
  still shows every owner box unticked (it was last edited 2026-10-08 and is
  out of date). Prompts A and B are
  [#468](https://github.com/Grahammmm/skippercast/issues/468) and
  [#469](https://github.com/Grahammmm/skippercast/issues/469) (both open);
  [#459](https://github.com/Grahammmm/skippercast/issues/459) is closed and
  superseded by them.
  - Has run: *Fleet registry* CA, `worker` sink, one successful run
    ([run](https://github.com/Grahammmm/skippercast/actions/runs/37367387546)),
    status `partial` (28 bindings, 1 failed; 267 vessels created, 64 reviews
    opened; `GOOGLE_PLACES_API_KEY` empty, so Places enrichment skipped).
    *Fleet OSINT* CA: two failed dispatches
    ([run](https://github.com/Grahammmm/skippercast/actions/runs/37368164296),
    [run](https://github.com/Grahammmm/skippercast/actions/runs/37371281783))
    then one success ([run](https://github.com/Grahammmm/skippercast/actions/runs/37414628981)):
    14 of 14 batches done, 267 profiles planned, ingest `partial` (257
    ingested, 10 refused, 198 reviews open). *Fleet AIS listener* installed
    once ([run](https://github.com/Grahammmm/skippercast/actions/runs/37367390065)):
    the heartbeat showed messages within 90 seconds, so the aisstream secret
    is set. *Fleet AIS processor* has run on schedule (21 runs since
    2026-10-05, 17 successful and 4 cancelled; latest [success](https://github.com/Grahammmm/skippercast/actions/runs/38061790792)).
    `regions/CA/fleet.json` exists with `status: active`; `regions/OR/fleet.json`
    is `dry-run`.
  - Not run: no first activity map or fishing classification (Prompt B,
    #469); no labelled trips; `FLEET_MAP_ENABLED` work; no CDFW CPRA request
    evidence; MMSI identification is 0 for every CA charter-identity region in
    the coverage report of the registry run.
  - Failing now: *Fleet AIS health* failed on 2026-10-10 at 06:21 and 13:01
    UTC (heartbeat and processor stale more than 3 hours, which is the alert
    working); issue [#508](https://github.com/Grahammmm/skippercast/issues/508)
    is open. The listener needs the owner-step restart in
    `docs/operations/runbooks/fleet-ais-down.md`.
  - Checks on `main`: `PYTHONPATH=src python -m pytest -q -x -m "not gis" -k fleet`
    exit 0, 453 passed, 939 deselected, 199 subtests passed;
    `node --test tests/test_fleet_*.mjs` exit 0, 130 pass, 0 fail, 0 skipped;
    `python scripts/check_repository.py` exit 0.
  - Fixed by [#515](https://github.com/Grahammmm/skippercast/pull/515)
    (2026-10-10): [#339](https://github.com/Grahammmm/skippercast/issues/339)
    (refresh retired offerings in a partial run) and
    [#340](https://github.com/Grahammmm/skippercast/issues/340)
    (teck-reports and directories facts never won a column).
  - Open defect: [#345](https://github.com/Grahammmm/skippercast/issues/345)
    (`fleet_trip_reports` never populated; 55% of the lead score).
  - Owner steps outstanding in
    [#458](https://github.com/Grahammmm/skippercast/issues/458): Google Places
    key, Hermes subscription token and linger, workflow review (CODEOWNERS),
    CDFW CPRA request, 30 labelled trips (or approve an agent-labelled set),
    Q16 terms review, paid AIS history decision. Tick the boxes already done.
- 2026-10-10: owner decision: the run is packaged as two skills
  (`skippercast-fleet-registry`, `skippercast-fleet-activity`), as #468 and
  #469 specify. Recorded in `open-questions.md`; N8 and N9 in `graph.md` updated.
- 2026-10-11: [Fleet seed #521](https://github.com/Grahammmm/skippercast/issues/521): 347 scout rows across 28 ports transferred to the ops host with matching SHA-256. The draft importer's offline check yields 342 candidates and five skips for missing usable provenance. Gate (d) remains pending; no Worker registry job has been dispatched. The eight unscouted ports remain separate backlog.
- 2026-10-11: N4 code half ([#570](https://github.com/Grahammmm/skippercast/issues/570)): `schedule-correlation` matching (5 matched at-sea and landing-report days over 14, no rival boat of the same port), the watched gate (strong method and confidence ≥ 0.85) in the Worker and the matcher, `python -m skippercast.fleet.ais watch-check` and `schedule-precision`. No precision figure yet: the January–June 2026 landing-report archive is not in the repository. The coverage run waits on N3.
- 2026-10-11: N5 activity classifier in review (#570, branch
  `claude/n5-classifier`). It adds the modes `drift-anchor`, `troll-slow`,
  `troll-pelagic` and `uncertain`, and keeps every threshold in `fleet.json`
  `thresholds.activity`. Offshore distance is measured to the nearest port
  geofence. Transit keeps statistics only, and `classifier_version` is now
  `c2-…`. Live rows are rewritten when the CF-45 processor and CF-47 backfill
  reprocess them after merge. The tests use synthetic tracks only.
- 2026-10-11: N6 heat-map aggregate in review (branch `claude/n6-heat-map`,
  #570). CA and OR bin troll-pelagic into 3 km cells (`resolution_by_kind`),
  other modes stay at 1 km; the new params change every cell id, so the next
  processor run replaces the old cells of the seasons it reprocesses.
  `GET /api/fleet/public/heat` returns whole-season cells only, with at
  least 3 vessels, at least 72 h old and allowlisted rights, behind `FLEET_PUBLIC_HEAT_ENABLED` (off); it is empty until Q1 moves
  aisstream to `api-terms`. The admin tracks layer now draws fishing segments
  only. Tests use synthetic cells only.
- 2026-10-11: N7 labelled validation set started (#570). N7a (branch
  `claude/n7-validate`) adds the per-mode precision and recall gate, the
  transit-lost minutes and coverage counts to `validate`, and `label export`
  and `label import` for agent-proposed labels, with the
  [labelling runbook](../../operations/runbooks/fleet-labelling.md). No labels
  yet; N7b and the labelling run follow.
- 2026-10-12: N8 skill packaging in review (branch `claude/n8-fleet-skills`,
  #570): `skills/skippercast-fleet-registry/` and
  `skills/skippercast-fleet-activity/`, each with modes, guardrails, stop
  conditions and a counts-only end-of-run report, and a contract test that
  every command and workflow input they name exists. They run on request over
  the existing GitHub schedules; Hermes scheduling, Telegram alerts, the host
  check and the status scripts are still gaps of #468 and #469.
- 2026-11-16: AISWATCH-1: registry read-back after
  [AISJOIN-1 #1185](https://github.com/Grahammmm/skippercast/pull/1185) and
  [AISFIX-1 #1207](https://github.com/Grahammmm/skippercast/pull/1207), corroborated routing
  and a 14-day local watch (counts only). All four post-merge registry runs
  ([41492038203](https://github.com/Grahammmm/skippercast/actions/runs/41492038203),
  [41513442560](https://github.com/Grahammmm/skippercast/actions/runs/41513442560),
  [42690228935](https://github.com/Grahammmm/skippercast/actions/runs/42690228935),
  [43943867308](https://github.com/Grahammmm/skippercast/actions/runs/43943867308))
  skipped `fcc-uls`: `data.fcc.gov` answers the fleet client's robots.txt with an
  Akamai 403, which `fleet/net.py` correctly reads as disallowed. No FCC candidate
  reached the resolver, so 0 MMSIs were written and the live guard was not exercised;
  `fcc-uls` is a standing known gap. Registry after the 2026-11-16 run: 352 rows, 0
  with an MMSI; 16 local rows (Morro Bay 11, Port San Luis 5), 0 with an MMSI. An
  offline dry run of 2026-11-03 `main` on the 2026-10-25 FCC ship file: 65 fuzzy matches at or
  above `auto_merge` go to review and 0 are written; 98 key hits on 35 vessels (every
  key from OSINT, 1 local) go to review as `uncorroborated-key`; 9 vessels, none local,
  would gain an MMSI on an exact licensee-city match. 3 local boats passed the identity
  rules on an exact licensee-city match and went to the owner's set-mmsi queue
  (private); 2 identified boats were held under the corroboration rule; 4 stay excluded
  by settled decisions. Watch 2026-11-02T18:19Z to 2026-11-16T18:19Z: no local event.
  0 local watch entries (watch.json 19 then 20 watched, none local), 0 local events, 0
  messages from the FCC-identified local MMSIs and 0 stored positions in the Morro Bay /
  Avila box, while the feed delivered statics every day of the window. Consistent with
  the known receiver-coverage gap at Morro Bay and Port San Luis.
