# Size budget (quick pull request check)

`scripts/check_perf_budget.py` runs in the `check` job of the Offline checks workflow (after `pnpm build`). It stops a
pull request that makes the app's first-load files or the brief's data files much bigger. It adds up file sizes in
bytes: no network, no timing, so it gives the same answer every run. Origin: PERF-BASELINE-1 found a 15.4 MB file that
no test flagged (proposal P34).

Run it yourself: `pnpm build && python3 scripts/check_perf_budget.py`. It prints a table of each group, its size now,
its budget and the share used, then PASS or FAIL. A failing group also lists its largest files.

## What is measured, and the budgets (bytes, main at 771d317133)

| Group | Size when set | Budget | Headroom |
|---|---|---|---|
| Landing page scripts (entry + scripts it imports at once) | 421,933 | 304,000 (lowered by SC1407-09 from 460,000; see history in `scripts/perf-budget.json`) | 5.5% at first |
| Landing page styles | 24,339 | 29,000 (raised from 26,000 by SC1922-05; see history in `scripts/perf-budget.json`) | 6.8% at first |
| App page (brief, map) scripts, first load | 1,104,511 | 1,059,000 (lowered by SC1407-09 from 1,180,000 and by SC1407-10 to 1,059,000; see history in `scripts/perf-budget.json`) | 5.0% at first |
| App page styles | 67,003 | 74,000 (raised from 71,000 to 72,000 by SC1722-06, to 73,000 by RF1935-4, to 74,000 by MAIN-RED-SKIPPERCAST; see history in `scripts/perf-budget.json`) | 6.0% at first |
| Largest single built script, style or font (any page, loaded now or later) | 1,094,203 | 1,150,000 | 5.1% |
| Brief data files in the repo (`protected-areas.geojson`, `land-water-lines.json`, `seafloor-ledger.json`) | 951,224 | 1,050,000 | 10.4% |
| Per-region startup data, biggest single file (`atlas-marks.json`, `search-plan-index.json`, `regulations-startup.json` in every region) | 222,047 | 240,000 | 8.1% |
| Biggest file of any kind in the served site outside `assets/` (data, tiles, pages; catches a file no list names) | 6,444,161 | 6,800,000 | 5.5% |

The last row is a safety net: the largest file today is `survey-habitat.geojson` for Southern California, loaded on
demand. A 15 MB file anywhere in the site fails it. If a glob in the budget file matches nothing, the check fails
rather than passing silently.

Scripts loaded on demand are not first-load; the largest-file budget still covers every built file. Sizes are
uncompressed bytes of the built output, so they differ from the compressed network sizes in PERF-BASELINE-1.
Not measured: live data answers (`/api/...`) and the reef export, which are published outside this repository.

### The slim reef file (SC-PERF-REEFDIET-1)

The brief reads the slim file (`habitat-slim-<sha16>.geojson.gz`, named by its own hash; each reef's attributes and its publish-time protected-area verdict, no
outlines) instead of the 15.4 MB `habitat-export.geojson.gz`, which stays for the planner, the map and GPX export. It
is published, not in the repo, so this check cannot measure it; the publisher enforces its budget instead
(`SLIM_MAX_BYTES` in `src/skippercast/seafloor/slim.py`: 450,000 gzip bytes; tested in
`tests/gis/test_seafloor_slim.py`). Reason: the real morro-bay export (3,064 reefs) gives 363,453 bytes, so the budget
leaves 23.8% headroom for more reefs or longer credit text, and stops the file growing back toward the full export
unnoticed. Raise it in a pull request with a reason, as above.

### English first loads without the Spanish table (SC1407-09, #1762 M5)

`web/i18n.ts` and the landing's `web/landing/i18n.ts` no longer import the bilingual `catalog/app/strings.json`: they read
English tables generated from it (`scripts/build_landing_strings.mjs`, run before every client build), and the Spanish
table (`web/strings.es.generated.json`) is a separate chunk that `web/i18n-catalogue.ts` loads only for a Spanish page or
a switch to Spanish. Vite manifest static closures on main a5005eb05 against this change: landing.html 447,318 to 289,476
bytes, app.html 1,169,280 to 1,011,409. The two ceilings were lowered to the new size plus 5%, rounded up to 1,000 bytes
(304,000 and 1,064,000). The install precache and the landing's app warm-up leave the Spanish chunk out; a saved offline
trip pack keeps it, so Spanish still opens offline.

### The trip planner and offline pack load on first use (SC1407-10, #1762 M5)

`/map`'s first screen imports `web/trip.ts` for the trip signals, the `#export` dialog, the draft's ids and the shared
protected-area screen. The planner, the offline pack, the basemap ranges and the coastal snapshots are
`web/trip-runtime.ts`, which `web/trip.ts` loads with one dynamic import when the dialog opens, a pack or coastal call is
made, or the planner's ranked set arrives; a call made earlier waits for it. `tests/test_client_build.mjs` checks the real
build's manifest: nothing of it is in `app.html`'s static imports, and the offline pack still lists it. Measured with this branch merged with main 1deba4ec (SC1407-09 included): the app's first load is 1,007,939 bytes. The
old 58 KB trip chunk mostly held map and tide modules the first screen still loads, so the saving is the trip code itself.
The app budget is lowered from 1,064,000 to 1,059,000 (measured + 5%, rounded up to 1,000 bytes).

### Protected-area verdicts reused across hour steps (SC1407-02)

Not a size budget, but a runtime cost the brief no longer repeats: `web/place-verdict-cache.ts` keeps the protected-area
verdict (`screenPlace`) of each atlas pick (`web/ranking.ts`) and of the Boat run line (`web/brief/run.ts`), so moving the
time dock does not screen the same place against the same boundaries again. It holds at most 256 checked verdicts in
memory (least recently used dropped first), keyed by the region, the screen, the screen's `verdictRevision()` and every
coordinate of the place. The revision changes whenever the boundaries, their names or order, the covered envelope, the
region binding, the readiness or the check times change; a change drops that screen's verdicts, and a region change drops
them all. A screen without a revision, and any unchecked (`screened: false`) answer, is never cached. Nothing is stored on
the device or fetched. This is not the publisher's stored reef verdict (the slim file above), which has its own fingerprint.

### The hourly horizon is built once per hour (SC1407-03)

Not a byte budget, and no budget here changes. The time dock's 169-hour horizon (`horizonDays` in `web/hour.ts`) is
read by the dock, the map, the brief and the share link; issue #1762 (R2) counted it rebuilt about 64 times at one load.
It now keeps one entry, its last successful build, keyed by the whole UTC start hour and the region zone: a read in the
same hour and zone returns that same array without formatting a single hour; another hour (forward or back) or another
zone builds a new one, and an invalid date or zone still throws and leaves the entry in place. The shared result is
frozen (the array, each day and its hours) so no caller can change it; a caller's own horizon passed to `dockTime` is
neither frozen nor kept. `tests/test_frames.mjs` checks this by counting formatter calls, not by timing; no new timing
was measured.

### The dock moves at once; the evidence settles once (SC1407-05)

Not a byte budget, and no budget here changes. Issue #1762 (R3) measured one 200-405 ms main-thread task per time-dock
hour step. A dock input (slider, keyboard, day chip, play or reduced-motion step, on desktop or the phone's sheet edge)
now sets only a preview (`web/dock-selection.ts`): the thumb, readout, pressed day and aria-valuetext read it at once.
The canonical `?day=`/`?hour=`, and so the brief, map overlays, tide and URL, follow once, 100 ms after the last input,
in one batch and one history replacement. While a preview is pending the verdict and the desktop first answer show
"Updating…" (aria-live off, aria-busy) and hide the previous answer; share links, exports, planner and alert defaults
and print keep the settled hour. Any URL sync, region, zone or clock-hour change, a hidden page or the dock unmounting
drops the preview without committing it. `tests/test_dock_selection.mjs` counts the update waves; no timing was measured.

### Protected-area distance work (SC1407-01, #1762)

Not a size budget: a note on the run-time closure screen. `distanceM` in `dist/geo-screen.js` (called by `screenPlace` for
every place shape and every nearby closure: the brief's ranking, the run line, saved spots, GPX checks) used to project
each point again for every segment it was compared with, and spread whole point and segment arrays into `Math.min` (which
also throws `RangeError` past about 10^5 positions). It now projects each position and edge end once per pair, scans with
plain loops, and skips a segment whose projected box is already farther than the best distance so far. That box gap is
shrunk by a small allowance before the comparison, so it is an exact lower bound: the minimum, every `PlaceVerdict`, the
0.1 m rounding, the 70 m margin and the 20 km far cut-off are unchanged. `withinMargin`, `geometryIntersects` and the
publish-time screen are not touched. `tests/test_distance_m.mjs` keeps the old function as an oracle and checks strict
equality on the committed Morro Bay data, run-shaped lines, seeded random cases, holes and multipart shapes.

Work for screening all 132 committed Morro Bay atlas targets (point plus reef areas) against the 8 committed closures,
counted offline in instrumented copies of the old and new module (same verdicts):

| | Projections | Point-to-segment distances |
|---|---|---|
| Before | 111,787,745 | 108,796,327 |
| After | 2,997,408 | 444,194 |

One local Node run took 1,742 ms before and 363 ms after (counters included; a sample, not a gate, and not a re-measure of
the phone load in #1762). Not profiled further: `geometryIntersects`, unchanged, still runs first on every measured pair.

### One live protected-area read per load (SC1407-06, #1762)

Not a size budget: a note on the run-time boundary check. The map's mark screen (`web/map/marks.ts`) and the planner's
screen (`dist/protected-areas.js` `refresh`) both ask the live CDFW ds582 query for the region's envelope on a `/map`
load. `dist/live-mpa.js` lets them share a read only while it is in flight: two callers of the exact same query URL get
one request and one parsed answer; any other URL (bounds, fields, output, parameter order) is its own read. A settled
read is forgotten at once (answer, HTTP or transport error, 20 s timeout, broken JSON), so a later `refresh()` always
asks again and no finished answer is kept or replayed. Each screen still runs its own checks (`validMpas` with the
region's minimum, `validMPAs` and the provider-error refusal) and its own daily-feed fallback. The checked time both
screens record is when the response arrived (before its body is parsed), never when a screen consumed it. Committed
static files keep their own share (`web/shared-fetch.ts`), unchanged. No timing was measured for this change.

## Raising a budget (in a pull request, with a reason)

Open `scripts/perf-budget.json`. For the group that is over, add an entry at the END of its `history` list with the new
`max_bytes` and a `reason` a reviewer can judge (what grew and why it is worth it), then set the group's `max_bytes` to
the same number. The check fails if `max_bytes` differs from the last history entry or a reason is empty, so a number
cannot change quietly. Prefer shrinking the file first.

### Budgets with headroom (SC-CI-2)

Why: in the 14 days to 2026-11-13, 5 of main's 24 red-main fix pull requests were a size budget a few bytes too tight
(#1895 app styles 52 B over, #1907 and #1943 and #2170 pack shell 63 B, 198 B and 4 B over, #2119 landing scripts 12 B over).
Each passed CI on its own head, went red once merged with its neighbours, and held every merge in the repository until a
fix pull request was reviewed. On 2026-11-13 five of the eight groups below sat between 97.7% and 99.9% of their number,
and the pack shell at 99.8%.

What a budget does now (all the byte budgets CI checks: the eight groups in `scripts/perf-budget.json`, and the precache
and gzipped page bundle numbers in `scripts/startup-budget.json`):

* It fails only **above** its number (unchanged).
* From **97%** of its number it passes with a `WARN` row (`check_perf_budget.py`) or a `WARN:` line
  (`check_client.mjs`), and a GitHub annotation in Actions. Nothing fails.
* Every six hours at :17 UTC (or when an operator runs it manually), `.github/workflows/budget-drift.yml` builds main
  and runs `scripts/budget_drift.py`. Every budget at or above 97% (or over) gets the ceiling **measured x 1.05, rounded
  up to 1,000 bytes** (the rule this file's history already used). One signed-off bot pull request (`bot/budget-drift`)
  carries the new numbers, with the measured size, old ceiling, and main commit measured as the reason. Each create or
  update dispatches Offline checks and the required DCO `sign-off` check. DCO checks the PR commits against the exact
  refreshed head and fails if the branch moved. The bot never pushes to main or merges the PR.
* The reasons go in `history` for `perf-budget.json` (as before) and in the new `drift_history` list for
  `startup-budget.json` (which has no per-number history). `python3 scripts/budget_drift.py --check` (run in the Size
  budget step) fails if a budget with a `drift_history` entry was hand-edited without a new entry.
* Budgets are only ever **raised** by the bot. Lowering after a real saving stays a deliberate edit in the pull request that
  made the saving (SC1407-09 and SC1407-10 above), with its history entry.

So a feature pull request does not raise a budget while main has headroom: a ceiling sits 5% above main, and the next bump
comes about 2% of growth later. A pull request that on its own takes a group past its number still raises it by hand, with
a reason, as above; and a WARN on a pull request is information, not a request to edit the budget file.

Run it yourself: `pnpm build && BUDGET_MEASUREMENTS_OUT=var/client-budget.json node scripts/check_client.mjs &&
python3 scripts/budget_drift.py --client-measurements var/client-budget.json` prints what the bot would change; add
`--apply` to write it. **Roll back:** revert the bot's pull request (the budgets return to their earlier numbers), or
delete `.github/workflows/budget-drift.yml`; the warn-only checks keep working without it.

Not covered: `scripts/startup-budget.json` `morro-bay.max_bytes` (the e2e startup JSON budget, measured by
`scripts/measure_startup.mjs` in the e2e job, 91% today) keeps its own measured + 10% rule.

### Budgets with headroom (SC-CI-2)

Why: in the 14 days to 2026-11-13, 5 of main's 24 red-main fix pull requests were a size budget a few bytes too tight
(#1895 app styles 52 B over, #1907 and #1943 and #2170 pack shell 63 B, 198 B and 4 B over, #2119 landing scripts 12 B over).
Each passed CI on its own head, went red once merged with its neighbours, and held every merge in the repository until a
fix pull request was reviewed. On 2026-11-13 five of the eight groups below sat between 97.7% and 99.9% of their number,
and the pack shell at 99.8%.

What a budget does now (all the byte budgets CI checks: the eight groups in `scripts/perf-budget.json`, and the precache
and gzipped page bundle numbers in `scripts/startup-budget.json`):

* It fails only **above** its number (unchanged).
* From **97%** of its number it passes with a `WARN` row (`check_perf_budget.py`) or a `WARN:` line
  (`check_client.mjs`), and a GitHub annotation in Actions. Nothing fails.
* Every six hours at :17 UTC (or when an operator runs it manually), `.github/workflows/budget-drift.yml` builds main
  and runs `scripts/budget_drift.py`. Every budget at or above 97% (or over) gets the ceiling **measured x 1.05, rounded
  up to 1,000 bytes** (the rule this file's history already used). One signed-off bot pull request (`bot/budget-drift`)
  carries the new numbers, with the measured size, old ceiling, and main commit measured as the reason. Each create or
  update dispatches Offline checks and the required DCO `sign-off` check. DCO checks the PR commits against the exact
  refreshed head and fails if the branch moved. The bot never pushes to main or merges the PR.
* The reasons go in `history` for `perf-budget.json` (as before) and in the new `drift_history` list for
  `startup-budget.json` (which has no per-number history). `python3 scripts/budget_drift.py --check` (run in the Size
  budget step) fails if a budget with a `drift_history` entry was hand-edited without a new entry.
* Budgets are only ever **raised** by the bot. Lowering after a real saving stays a deliberate edit in the pull request that
  made the saving (SC1407-09 and SC1407-10 above), with its history entry.

So a feature pull request does not raise a budget while main has headroom: a ceiling sits 5% above main, and the next bump
comes about 2% of growth later. A pull request that on its own takes a group past its number still raises it by hand, with
a reason, as above; and a WARN on a pull request is information, not a request to edit the budget file.

Run it yourself: `pnpm build && BUDGET_MEASUREMENTS_OUT=var/client-budget.json node scripts/check_client.mjs &&
python3 scripts/budget_drift.py --client-measurements var/client-budget.json` prints what the bot would change; add
`--apply` to write it. **Roll back:** revert the bot's pull request (the budgets return to their earlier numbers), or
delete `.github/workflows/budget-drift.yml`; the warn-only checks keep working without it.

Not covered: `scripts/startup-budget.json` `morro-bay.max_bytes` (the e2e startup JSON budget, measured by
`scripts/measure_startup.mjs` in the e2e job, 91% today) keeps its own measured + 10% rule.

### Aerial base tiles (SC1407-07, #1762 M1)

Not a size budget: a note on the Aerial base's network work. Morro Bay opens on Aerial, so its NAIP tiles are part of
first paint. `naipSource()` (`packages/coast/src/map-sources.ts`) asks the USGS ImageServer for 512 px tiles
(`size=512,512`, `tileSize` 512) instead of 256 px: about a quarter of the requests for the same area at the same ground
resolution (the exact ratio depends on the viewport). MapLibre picks a 512 px source zoom one lower than a 256 px one,
so the source zooms are 6..18 (was 7..19): the same map zooms draw, the first one and the overzoom past native resolution
included (`tests/test_naip_source.mjs`). The format is `jpgpng`: JPEG where a tile is fully opaque (land), PNG where it
holds transparency, so open water still shows the basemap below. If the first jpgpng draw fails, `web/map/aerial.ts`
swaps in the `png32` form once, under its own source id; a failed png32 draw stays unavailable, and turning the base
off and on, another region or another engine starts at jpgpng again. `dist/app.html` preconnects (anonymous, as MapLibre
fetches) to `https://imagery.nationalmap.gov`, which the CSP already allows. `scripts/measure_startup.mjs` records JSON
only, so it does not measure imagery; any imagery comparison needs its own response listener.

R4-SC-09: the map page's first view of the Aerial base is a preview. `web/map/aerial.ts` asks the same template at
`size=256,256` (each 512 px tile at a quarter of the pixels; Morro Bay's opening four tiles measured 280 KB instead of
1.14 MB, all PNG because each holds open water). Once the Chart has first settled and the seafloor's first view has
landed, or `SHARP_WAIT_MAX_MS` (10 s) after that settle, the full 512 px source is added above the preview, and the
preview is removed at the next map `idle`. The png32 fallback keeps the stage it failed in. A base turned off and on
after the first view, another region or another engine draws the full image at once. The seafloor layer
(`web/map/seafloor.ts`) asks at most `TILE_PARALLEL` (2) tile ranges at once, the latest view's and the centre's first,
so its large z12 tiles (one 609 KB tile in Morro Bay's opening view) share the link with the basemap tiles rather than
holding it. Its coarser zooms are not lighter (the published archive keeps full detail at z8-z11: 2.11 MB at z11 against
2.16 MB at z12), so the first view still reads z12. Timings: R4-SC-09 private report (kept on the ops host).
