# Research tooling (not product)

Everything under `research/` is dated audit and research tooling: source audits,
screens, triage queues, discovery crawls, reviews and one-off dataset builders.
It records *how* evidence was checked. It is not part of the app, the Worker or
the scheduled product feeds.

- **Not product, with one exception.** The region build (`src/skippercast/relief/mosaic.py`)
  runs `scripts/coast_mvp/coast_mosaic.py`. Its path and content are part of a stage
  digest: moving or editing it rebuilds every region. Nothing else in `src/`, `server/`,
  `dist/` or `scripts/` imports or runs anything here. `tests/contract/test_research_boundary.py`
  enforces that, and also fails if a new `audit_*`/`screen_*`/`triage_*`/… script is added
  to `scripts/`.
- **Dated.** Each script pins the sources, hashes and review dates it was written
  against. A script that no longer matches today's sources is a finding to review,
  not a product outage.
- **Kept runnable.** History was preserved with `git mv`. Scripts run from the
  repository root exactly as before, with the new path:

  ```bash
  PYTHONPATH=src:. python research/scripts/audit_nbs_modeling_tile.py --help
  PYTHONPATH=src:. python -m research.scripts.audit_point_conception_4m_access
  ```

  Most need the survey packages (`pip install -r requirements-survey.txt`).

- **Old scripts are in Git.** In December 2026 the three `research-*.yml` workflows, the
  scripts that nothing else used and their tests were removed. Dated documents still name
  them, and ten receipts hold the SHA-256 of one (`audit_native_terrain_support.py`).
  To run one: `git worktree add ../old-research c95eada7b2b`.
- **Published files without their script.** Fifteen published files were last built by
  scripts removed then, all in September 2026. Rebuild them from that commit:

  | File | Script in `research/scripts/` |
  | --- | --- |
  | `dist/data/usgs-ds781-character-semantics.json` | `audit_usgs_character_semantics.py` |
  | `dist/data/noaa-induration-camera-review.json` | `audit_noaa_induration_camera.py` |
  | `dist/data/noaa-regular-native-depth-review.json` | `screen_regular_native_depth.py` |
  | `dist/data/nbs-hard-footprint-original-class-overlap.json` | `review_nbs_hard_footprint_overlap.py` |
  | `dist/data/central-nbs-usgs-hard-research-context.geojson` | `build_nbs_hard_research_context.py`, `merge_nbs_hard_research_context.py` |
  | `dist/data/northern-nbs-usgs-hard-research-context.geojson`, `dist/data/san-francisco-nbs-usgs-hard-research-context.geojson` | `build_nbs_hard_research_context.py` |
  | `dist/data/point-conception-native-hard-review-summary.json`, `dist/data/gaviota-native-hard-review-summary.json` | `summarize_native_hard_reviews.py` |
  | `dist/data/point-conception-original-4m-patch-robustness.json` | `audit_point_conception_4m_patch_robustness.py` |
  | `dist/data/point-conception-processing-control-review.json` | `audit_point_conception_control_reports.py` |
  | `dist/regions/bodega-point-reyes/survey-habitat.geojson` | `build_bodega_survey_habitat.py` |
  | `dist/regions/humboldt-bay-cape-mendocino/survey-habitat.geojson` | `build_native_context_survey_habitat.py` |
  | `dist/regions/point-arena-bodega/survey-habitat.geojson` | `build_regional_native_hard_preview.py` |
  | `dist/regions/point-arguello-conception/survey-habitat.geojson` | `build_point_arguello_preview.py` |

## Layout

| Path | What it holds |
| --- | --- |
| `scripts/` | Audit, screen, triage, review, discovery, inspect, summarize, queue, compile, reconcile and measure scripts, plus one-off builders for research datasets and manually refreshed app data (for example `build_habitat_regions.py`). Maintained by Codex. |
| `lib/` | Helpers shared by several research scripts, so they need not import an unrelated audit for them (`lib/paths.py`: repository `ROOT`; `lib/receipts.py`: `RECEIPTS`, `locate()`). |
| `catalog/` | Dated research pins and review bindings (source screens, triage profiles, sample tiles, hazard scopes) that only research scripts and tests read. Product catalogs stay in the top-level `catalog/`; `platform.build` never reads this folder. |
| `receipts/` | Audit receipts (JSON/GeoJSON) that used to ship in `dist/data/`. `receipts/manifest.json` pins each file's sha256; regenerate it with `python -m research.lib.receipts` after a reviewed change. |
| `tests/` | Claims pins and research-script tests, run by pytest in CI with the product suite (marker `claims`; `tests/gis/` also `gis`). See [tests/README.md](tests/README.md). |

Research scripts may import product code (`skippercast.*`, and product tools in
`scripts/` such as `scripts.discover_noaa_surveys`); the reverse is not allowed.
Cross-imports between research scripts use `research.scripts.<name>`; when a
helper is shared by several of them, move it into `research/lib/`.

## Private native bedrock window proposals

`research/scripts/plan_bedrock_windows.py` creates an offline, private planning
JSON from a locally qualified reach and classified-bedrock policy. It uses the
reviewed source-context checks, cached normalized depth, and already-extracted
ArcGrid terrain support only (`fetch=False`),
then reports one-pixel-inset native windows, valid nominal 25–300 ft depth
counts, resource use, and held-window reasons. It uses same-region prior
classified and held geometry in whole-window overlap exclusions, with source
path and hash receipts in the result. Each neighboring reach is marked verified,
incomplete, or unprocessed. Missing outputs, missing receipts, or absent private
bedrock-quarantine audits make the foreign-occupancy assessment incomplete;
those states never mean empty occupancy. A nonempty quarantine is not imported
without its native geometry and authentication context. Resolve these flags
before any separate activation.

The command requires an explicit output path and will not overwrite an existing
file:

```bash
PYTHONPATH=src:. python research/scripts/plan_bedrock_windows.py \
  --root /local/qualified/workroot --reach REACH_ID \
  --policy-id REVIEWED_POLICY_ID --output /private/proposal.json
```

One pinned, authenticated legacy San Simeon physical/native identity has no
per-component quarantine branch. The proposer recognizes that reviewed case
only when its implementation, source identity, current receipt and all four
current outputs match. A screen-only refresh can retain this physical identity;
the assessment explicitly does not certify current legality. Missing or changed
physical identity, native geometry, code, or audited/mixed profiles remain
incomplete. No empty quarantine audit is created.

The configured target-policy windows are recorded as read-only context, not
foreign occupancy, to prevent the policy from excluding itself. This does not
allow the proposal to replace or expand that policy. Before any separate
activation, compare prior output IDs and geometries and preserve them. The
result is a research proposal only: the script does not qualify a source, edit
policies, source catalogs, caches, reaches, screens or publication outputs,
and it makes no habitat, fish-presence, depth-datum, measurement or ranking
claim.

## Workflows

No workflow runs research; `tests/contract/test_research_boundary.py` fails if one names
`research/`. No CI runner or storage is approved for the licence-held CSUMB originals
(SCA-137): never cache, fetch or upload them in a workflow.

## Receipts and their historical paths

Receipts, catalog bindings (`catalog/surveys.json` evidence pointers, review
input lists) and ledgers name each other as `dist/data/<name>`. Those strings are
hashed evidence, so they were not rewritten when the files moved. Code that
follows such a reference resolves it with `research.lib.receipts.locate(path)`,
which returns `research/receipts/<name>` for a moved receipt and the path itself
otherwise. Tests read receipts through the single `RECEIPTS` constant. New
receipts are written to `research/receipts/` directly.

`dist/data/` keeps only what the product uses: files the app or Worker loads,
files named as provenance by a file the app loads (so published links resolve),
and the few platform-build and seafloor inputs/outputs read by `src/`.

## Where things stay in `scripts/`

`scripts/` keeps only tools that a product workflow, the build, the deploy or a
product module runs or imports: the Worker build and fingerprinting, deploy and
smoke tests, feed publishers, the live and daily collectors whose outputs the app
loads, and the repository checks CI runs.
