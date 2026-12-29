# Region rollout and data flow

SkipperCast is one shared application with regional configuration and evidence packages. Adding a coast does **not** require a copy of the UI or a new scheduler. A published map feature is a reviewed claim with a geographic footprint, source, date, uncertainty, rights and a permitted use. Missing coverage remains visible.

The [statewide buildout ledger](archive/statewide-buildout.md) partitions California into 19 discovery sectors and records the first NOAA survey-catalog scan. It is a work queue for packages, not a statewide fishing-ground map.

```mermaid
flowchart LR
  N[Data needs catalog] --> D[Discover local sources]
  D --> C[Candidate with footprint, variables, clocks and rights]
  C --> R{Source and legal review}
  R -->|approved| B[Region, jurisdiction and species bindings]
  R -->|missing or unsuitable| G[Coverage gap]
  B --> S[Survey compiler: depth, substrate and MPA screen]
  B --> J[Daily and 30-minute provider jobs]
  S --> Q[Qualified geometry and measured bottom views]
  J --> P[Normalized snapshots, health and source receipts]
  Q --> V[Regional validator and hashed assets]
  P --> F[Data and conditions branches]
  V --> W[One shared mobile app and Worker]
  F --> W
  W --> E[Map, conditions, rules and selected GPX plan]
  W --> T[Optional private trip assessment and confirmed alert outbox]
  G --> D
```

## What is already standardized

For shared 2D/3D map development and visual refinement, use
[`$skippercast-render-coast-3d`](../skills/skippercast-render-coast-3d/SKILL.md).
It coordinates these focused data stages with bounded subagents, actual visual
acceptance and live-release verification. Routine refreshes retain their existing jobs.

| Stage | Contract or implementation | Cadence / gate |
| --- | --- | --- |
| Define the need | `catalog/data-needs.json` and `catalog/targets.json` | Reused for every region; no provider selected yet. |
| Discover | `$skippercast-discover-data`, `catalog/source-candidate.schema.json`, `catalog/sources.json` | Candidate records may name a reviewed discovery sector before a detailed region exists. They stay unpublished until footprint, access and rights review. |
| Bind a region | `regions/<id>/region.json`, `jurisdictions/`, `catalog/ecology/`, `catalog/primary-strategies.json` | Stable ID, bounds, harbor, stations, forecast points, species, sources and coverage. Each offered target needs rules and a starter strategy. |
| Ingest and qualify | `$skippercast-ingest-data`, `src/skippercast/pipeline/`, `src/skippercast/platform/`, survey compilers | Raw receipt; original clocks, units, datum, native masks, geometry, provenance and failure state. Fishing targets require full-footprint depth and closure checks. |
| Build | `python -m skippercast.platform.build`, `research/scripts/build_primary_strategies.py`, `scripts/check_web.py`, `pnpm build` | Compiles region assets and shared Worker; validation fails on missing contracts. |
| Refresh | `.github/workflows/daily-data.yml` and `skippercast.feed_host` (our own computers) through `scripts/refresh_regions.py` | Daily rules/source/report checks and roughly 30-minute live conditions. Both discover every non-draft region; no new region-specific cron job. |
| Rehearse a draft | `scripts/refresh_regions.py --only-region <id> --include-drafts` or `.github/workflows/draft-region-rehearsal.yml` | Runs the normal daily collector for each reviewed draft in an unpublished `var/` receipt. Source failures and unchanged legal fingerprints are inspectable before a status change; it cannot publish a site feed. |
| Publish and use | Versioned static region assets, `data` and `conditions` Git branches, cached Worker API, shared mobile UI | Site deployment and feed publication are separate. The app shows source age, missing cells and confidence; exports remain subject to MPA screens. |
| Operate | `docs/production-operations.md`, workflow summaries, `/api/health` | Inspect first successful regional receipts, stale feeds and recovery; roll back a coherent release if necessary. |
| Region contours (process) | [`$skippercast-region-process`](../skills/skippercast-region-process/SKILL.md): intake → build → review → publish, ledger | Agent first review; human source, draft and rights gates; merge under standing approval |
| Correct stage (EC) | [`$skippercast-region-correct`](../skills/skippercast-region-correct/SKILL.md) and the [EC contract](seafloor-ec.md): detect, fill, second-survey verify per grid, receipts | Model runs it; `--check` before build and publish; a refused file, missing second survey or datum question goes to the custodian |

The half-hourly job collects the distinct **ECMWF IFS and NOAA GFS** wind forecasts, **ECMWF WAM and NOAA GFS Wave** sea forecasts, NOAA GEFS wind members and wave exceedance products, available buoy/weather observations, NOAA/IOOS surface radar currents, and NOAA WCOFS surface-current forecasts. Open-Meteo is an access service for several products, not another independent forecast model. The daily job checks official rules and notices, source access, dated public reports and recent discussion *leads*. Changed legal text requires hash-bound review; a discussion lead cannot automatically become a hotspot. Dynamic surface-water tiles use dated NOAA Geo-Polar Blended SST, NOAA merged VIIRS chlorophyll where populated, and WCOFS forecast frames. Actual variables, stations, grid positions and horizons are region-specific and retained in receipts. See [regional intelligence](regional-intelligence.md), [dynamic species method](dynamic-species-method.md) and [regulations](regulations.md).

**Forecast models and AI models are different things.** The scheduled collectors, normalizers, scoring rules, validation, MPA screens, manifests and alerts run as code with **no LLM calls**. A small/fast assistant can run the discovery and rollout skills to find candidates, summarize source metadata, prepare regional bindings and write review notes. It must not invent coverage or approve legal changes. Novel provider formats, ambiguous rights, conflicting regulations, scientific method changes and release blockers go to deliberate expert review; a stronger model is optional for that bounded review, not a dependency of the normal refresh. No existing GitHub Action silently invokes Astra or any other LLM.

## Mapping chain: one command per stage

The seafloor map of a region (relief, survey confidence, depth key) is built by one chain of
stages. Run it with the guarded runner, which starts each stage as one command, in the order of
the table below, with the host guards, per-stage timing and a run log:

```
python scripts/relief/run_region.py <id> --out <OUT> --norm <NORM> --survey detail-and-gap --basemap <PMTILES> --through envelope --dry-run
```

`--dry-run` prints every stage's exact command line with these values filled in, the rebuild
plan and the guard state, and runs and writes nothing. Drop `--dry-run` to run the chain;
`--through <stage>` stops earlier (a chain that reaches shots, qa or envelope needs `--basemap`).
`<OUT>` is an existing output directory, `<NORM>` the normalised source cache and `<PMTILES>` a
local basemap; `--survey none` (the default) skips survey_detail and survey_gap.
For transient services, verify Node 22 or newer with the executable's `--version`
before launch. Pass its absolute path as `--node` on both the dry run and the
real run if the service would otherwise find an older system Node. The same
executable handles version validation and screenshot capture, without changing
the service's PATH.

One stage alone is `python scripts/relief/region.py <stage> --region <id> --out <OUT> <stage options>`.
It runs module `skippercast.relief.<stage>` under a receipt in `OUT/<id>/stages/<stage>.json` (a
stage whose receipt is done is a no-op). The options column is what the runner passes for the
command above; a test runs that dry run and compares every row, and parses every row with the
stage's own command line.

Values that come from earlier stages are filled in by the runner during a real run; `--dry-run`
shows them as placeholders. After package it reads `region.py status --region <id> --out <OUT> --json`:
`<generation>` is the package generation and `<release-sha256>` the SHA-256 of
`OUT/<id>/release/<generation>/release.json`; after shots, `<shots-generation>` likewise. Zone's
`<coarse output>`, `<water output>` and `<coarse family>` come from the done coarse and water
stages, or from `--coarse`, `--water` and `--coarse-source` given to the runner.
When the chain reaches zone, the runner checks any required producer receipts before
starting select, and checks them again when binding zone inputs. Dry runs with `--out`
report the same refusal for a missing, held or changed producer output; a dry-run exit
of zero means the plan printed, so read the final readiness line before starting work.

<!-- mapping-chain-stages:begin -->
| Stage | What it does | Stage options | Details |
| --- | --- | --- | --- |
| `select` | Picks the public, rights-cleared local inputs for the region | `--cache <NORM>` | [`select.py`](../src/skippercast/relief/select.py) |
| `mosaic` | Builds the selected public mosaic | `--scope public` | [`mosaic.py`](../src/skippercast/relief/mosaic.py) |
| `tiles` | Builds the relief tile archive and its coverage sidecar | `--scope public` | [`tiles.py`](../src/skippercast/relief/tiles.py) |
| `zone` | Builds the mapping zone and contributor detail labels | `--scope public --coarse <coarse output> --water <water output> --coarse-source <coarse family>` | [`zone.py`](../src/skippercast/relief/zone.py) |
| `survey_detail` | Survey-confidence detail in the form the Chart loads (with `--survey`) | `--scope public` | [`survey_detail.py`](../src/skippercast/relief/survey_detail.py) |
| `survey_gap` | The no-survey gap companion of the detail (with `--survey detail-and-gap`) | `--scope public` | [`survey_gap.py`](../src/skippercast/relief/survey_gap.py) |
| `digests` | Indexes the tile bytes the app's reader returns | none | [`digests.py`](../src/skippercast/relief/digests.py) |
| `inventory` | Lists the release layers from the current producer receipts | `--survey detail-and-gap` | [relief README, R6](../catalog/relief/README.md) |
| `contours` | Traces the unpublished contour pair used as QA evidence | none | [`contours.py`](../src/skippercast/relief/contours.py) |
| `nearshore_vectors` | Nearshore relief-basis vectors for QA only | `--scope public` | [`nearshore_vectors.py`](../src/skippercast/relief/nearshore_vectors.py) |
| `package` | Writes the immutable release manifest; terrain-only regions omit `--upstream contours` (no contour style), `--survey none` omits the two survey upstreams | `--manifest <OUT>/<id>/inventory/manifest.json --upstream tiles:public --upstream digests --upstream zone:public --upstream inventory --upstream contours --upstream survey_detail:public --upstream survey_gap:public` | [relief README, R6](../catalog/relief/README.md) |
| `shots` | Captures the fixed Chart screenshots of that package | `--basemap <PMTILES>` | [`shots.py`](../src/skippercast/relief/shots.py) |
| `qa` | Measures the packaged bytes and the shots against the release hash | `--generation <generation> --release-sha256 <release-sha256> --elevation <OUT>/<id>/mosaic/public/elevation.tif --contributor <OUT>/<id>/mosaic/public/contributor.tif --upstream mosaic:public --upstream nearshore_vectors:public --shots <OUT>/<id>/shots/<shots-generation>/shots.json` | [relief README, R7](../catalog/relief/README.md) |
| `envelope` | Binds release and QA for review; the runner then prints the R8 packet | `--generation <generation>` | [relief README, R7-R9](../catalog/relief/README.md) |
<!-- mapping-chain-stages:end -->

A region with a pinned census first runs `census-bind` (`--census`). After the chain:

| Step | One command or place |
| --- | --- |
| Stage status of every region | `python scripts/coast_diagnostics/relief_rollout_status.py --out <OUT> --regions <ids> --stages`; one region: `region.py status --region <id> --out <OUT>` |
| What a rerun would rebuild | `python scripts/relief/rebuild_plan.py --out <OUT> <id>` |
| Review evidence (R8) | `python scripts/relief/r8_packet.py --out <OUT> <id>`; approval and pointer rules in the [relief README](../catalog/relief/README.md) |
| Staging site | [`stage-preview.yml`](../.github/workflows/stage-preview.yml) (Morro Bay), [`central-stage-preview.yml`](../.github/workflows/central-stage-preview.yml) (Central Coast) |
| Production | merge of the data-pointer PR, then [`deploy-cloudflare.yml`](../.github/workflows/deploy-cloudflare.yml) and the public readback |
| Rollback | [relief rollback runbook](operations/runbooks/relief-rollback.md) |

Repository depth contours for a new region still go through
[`$skippercast-region-process`](../skills/skippercast-region-process/SKILL.md) (table above); this chain
does not replace it.

## Exact rollout sequence

1. Choose a bounded coastline and management jurisdictions. Define target species, fishing methods, depth and harbor assumptions in the region contract. A coast directory entry is only navigation; a detailed package requires its own evidence.
2. Run `PYTHONPATH=src python -m skippercast.platform needs --region <id>`. Use `$skippercast-discover-data` to find primary sources for each gap, then validate candidate records and rights. Bind only reviewed sources whose actual footprint covers the requested area.
3. Follow `$skippercast-ingest-data`. Preserve source and retrieval clocks separately, verify native units and masks, and keep unavailable fields null. Surveyed bottom targets need qualified depth, substrate, uncertainty where required, and current full-geometry MPA exclusions. Pelagic layers remain dated physical context, not a fish-location prediction.
4. Review species ecology and each local regulation card. Add every offered target to `catalog/primary-strategies.json`, run `python research/scripts/build_primary_strategies.py`, and inspect the resulting `dist/regions/<id>/strategies.json`. A shared target may have regional differences only when its evidence supports them.
5. Run region validation, scientific fixtures, JavaScript tests, web checks and Worker build. Inspect the map and a selected target on a phone. Test absent, stale and failed feeds as well as a populated one. Keep unsupported capabilities in preview.
6. Publish the code/package, then observe a real daily and half-hourly receipt for the new region. Confirm region identity, source age, legal gate, current MPA screen, app selector, forecast, rules, bottom views and GPX export before calling the rollout ready.

Before step 5, rehearse a draft with `PYTHONPATH=src python scripts/refresh_regions.py daily --output var/draft-rehearsal/<id> --only-region <id> --include-drafts`. A local source outage is recorded as such, not reclassified as a legal change. The **Draft region evidence rehearsal** GitHub Action runs the same collector for the currently bound San Francisco and Mendocino drafts after relevant source changes or on manual dispatch. It uploads short-lived per-region artifacts without updating the public `data` branch. The **Draft region legal and source health** ops workflow (`.github/workflows/draft-region-health.yml`, manual) reruns the collector and reports legal and source health: a missing critical feed, changed rule or provider fetch failure fails that job visibly in its summary and artifacts for review, without turning `main` red, because it reflects outside data rather than code. Once a region is published, the daily data job reports its sources and rules. An honest no-coverage cell result remains a gap in the artifact, not a fabricated zero-current observation. Add another draft or preview to the workflow matrix once its exact footprint and species have a hash-bound legal review. A passing source fetch alone does not approve unreviewed rules.

The installed `$skippercast-add-region` skill is the operational checklist. The [data contracts](data-contracts.md) define the reusable types; [regional setup](regions.md) has commands; [quality gates](data-quality-rollout.md) explain where a partial package must stop. A source registered in the catalog is not proof that it covers a new coast, and a forecast or habitat score is not a measured catch probability.

A new region's depth contours are a run of the [`$skippercast-region-process`](../skills/skippercast-region-process/SKILL.md) skill, not new code. A change the run needs that the shared tools lack is logged as a spec-gap and gets its own unit.

**Correct stage.** Between intake and build, [`region_correct.py`](../skills/skippercast-region-correct/scripts/region_correct.py) error-corrects each GeoTIFF grid of the run under the shared [EC contract](seafloor-ec.md): it fills small holes and pits from the shallowest neighbour, compares the grid with an independent second survey where one overlaps and writes per-source receipts, `EC.json` and `INTAKE-EC.csv` in the private run folder. The chart never shows water deeper than the evidence supports; a receipt with a deepened cell is refused. The build reads `INTAKE-EC.csv` and copies `ec_sha256` into `BUILD.json`, review gains EC checks, and publish holds the run (`ec-receipt-invalid`, `ec-deepened:<id>`) unless `region_correct.py --check` passes and the identities match. A local model or Terra runs the stage; a refused file, a missing second survey or a datum question is an operator ask for the custodian, never a model decision. Machine-valid receipts are review-required, not acceptance.

For statewide seabed expansion, the NOAA footprint collector identifies intersecting survey IDs, while the separate original-product audit identifies linked BAG and descriptive-report files. Neither qualifies bottom. The reusable USGS classified-raster adapter accepts a hash-pinned local map block and publishes generalized, non-exportable context geometry. A regional target still needs native depth, substrate, rights, current closures and reviewed species rules for its full footprint; see [California buildout ledger](archive/statewide-buildout.md).

Where a region has an original-cell habitat layer, a matching per-outline native-depth receipt and a complete bounded 18-layer ENC screen, `research/scripts/triage_original_habitat_outlines.py` can build a **site-review queue**. Add a region-specific entry to `research/catalog/original-habitat-triage-profiles.json` with expected survey and receipt identity, counts, danger buffer and physical thresholds; refresh the ENC receipt before each run. This narrows human chart, route and legal review without making a catch prediction or publishing a fishing mark. The Cape Mendocino profile is the first binding; another region must provide its own three matching inputs and review thresholds.

Then refresh the complete statewide CDFW MPA geometry (`PYTHONPATH=src python -m skippercast.pipeline.coastal_watch --output var/review/cape-current`) and NOAA West Coast federal-area layers (`python scripts/collect_noaa_groundfish_areas.py --output var/review/cape-current/noaa-federal-areas.json`), and run `research/scripts/audit_habitat_shortlist_closures.py`: it measures every shortlisted outline's distance to both mapped boundaries. It fails closed on a stale or incomplete source and writes an unpublished, source-hashed review receipt. The [dated September 25, 2026 receipt](../research/receipts/cape-mendocino-fresh-closure-audit.json) found that all 32 Cape Mendocino research outlines cleared the 100 m *mapped closure* buffer; the closest was 1,886.8 m from a CDFW MPA. This is one source screen, not a legal interpretation, route clearance or fishing target. NOAA's GIS polygons are approximate and the current regulation text controls. A new region can use the same audit after binding its own original-cell context and review queue; the projection and source-scope parameters must be reviewed for its geography.

For original **regular** BAGs, `research/scripts/triage_regular_habitat_outlines.py` uses the same research-only queue contract. Bind a source-identity and physical-size profile in `research/catalog/regular-habitat-triage-profiles.json`, a pinned native NOAA/USGS review summary, its matching displayed outlines and a fresh complete bounded ENC screen. The first two bindings cover Point Conception and Gaviota. The same closure auditor then checks the resulting shortlist; a zero-result queue is retained as an honest finding. None of these stages turns historical structure into a fishing mark, and every new geography needs a locally suitable meter-based projection.

For a closure-screened regular-grid shortlist, `research/scripts/fetch_shortlist_original_bags.py` retrieves only the exact SHA-256-pinned NOAA BAG files used by its outlines. `research/scripts/audit_regular_shortlist_terrain.py` reopens their original 1–2 m MLLW depth and product-uncertainty cells, requires qualified cells beneath every displayed patch, and measures relief and plane-detrended complexity. The physical grade is uncalibrated to catches and remains research-only. No job repeats this source check; another region needs its own reviewed BAG datum, resolution, source identity and footprint before reusing the stage.

The 2026 USGS Cal DIG I v2 audit adds an explicit **source-level depth triage** before polygon promotion: it scans every valid native depth cell and reports how many could even fall within 200 or 300 ft. Its 373,920 habitat polygons have no qualifying shallow-depth cells, so their research value does not create shallow fishing targets. Apply the same native-depth test to future large habitat releases before spending review time on species scores or map exports.
