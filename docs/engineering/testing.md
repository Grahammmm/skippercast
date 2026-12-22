# Testing

How SkipperCast is tested, how to run each layer, how to add a test or fixture, and where the layout is going. The rules for PRs are in [AGENTS.md](../../AGENTS.md); what CI runs is `.github/workflows/ci.yml` (**Offline checks**).

## Rules that apply to every test

- **Offline.** No test may reach the network. Use synthetic fixtures, fake clients (`unittest.mock.patch`, injected `fetcher`/`client_factory` arguments) or in-memory stores. A test that genuinely needs the network is marked `network` and is skipped unless `SKIPPERCAST_NETWORK=1` (none exists today). Scheduled workflows that touch the network are not tests.
- **Skip cleanly when a private local file is absent.** Some checks read gitignored data under `var/` (private survey caches, local reference grids). They use `unittest.skipUnless(path.exists(), ...)` and have a twin that checks the committed output, so CI still covers the claim. The full CI run fails on any skip whose exact reason is not in `ALLOWED_SKIPS` in `scripts/pytest_report.py`; a missing package is never an allowed reason.
- **Never lower the bar.** No deleted tests, no `continue-on-error` on a test step, no expected-fail markers to get green (guide §0). `ci.yml` has no `continue-on-error`: the public-tree metadata scan (`tools/check_public_tree.py`, check 3.11) fails on any committed build-box name or home path. Fix a finding by rewording the line, never by disabling the scan. `xfail_strict` is on.
- **Host archives are opt-in.** The Four128 checks that read maintainer-local archives use `@pytest.mark.host_archive`: run them with `SC_ARCHIVE_TESTS=1 python -m pytest -m host_archive` only on an authorized host. Default pytest refuses Python file opens and directory scans under the historical Four128 data roots; synthetic checks run without the originals. Prepush and hosted CI do not opt in.
- **Generated files are checked by rebuilding.** Change the source and rebuild; CI fails when the committed output differs (see the table in [AGENTS.md](../../AGENTS.md)).
- **No path tricks.** Tests never edit `sys.path` and never compute the repository from `__file__`: import `ROOT` and `FIXTURES` from `tests/_support.py` (research tests: `research.lib.paths.ROOT`). `tests/contract/test_test_layout.py` enforces this.
- **Fast and clock-free.** The suite runs in seconds; keep new tests free of sleeps and real clocks. Code that needs the time takes it as a parameter (`now=` in most pipeline functions, `validateTrip(input, now)` in `server/trips.ts`; `clock=`/`wall_clock=` on `skippercast.http.Session` and `runs.RunManifest`; `now=` on `seafloor.publish.publish_bundle`/`build` and `platform.build.build`; `clock=` on `pipeline.intelligence.run`). Tests pass `tests._support.NOW` (a fixed aware instant) or a `FakeClock` (`clock()`, `clock.timestamp()`, `clock.advance(minutes=5)`); `test_test_layout.py` fails if a product test calls `datetime.now()`, `date.today()` or `time.time()`. CI prints the 15 slowest tests (`--durations=15`).
- **Date-only values are UTC.** A bare `YYYY-MM-DD` (report dates, survey dates) is a calendar date, not an instant: parse it at UTC noon and format it with `timeZone: 'UTC'` (see `day()` in `web/app/views/Reports.tsx`), so a test's expected text does not change with the runner's time zone. Full timestamps use the region's `timezone`.

## Running the Python tests

Tests are `unittest.TestCase` classes run by [pytest](https://docs.pytest.org/) (pinned in the `test` extra and `requirements-test.txt`). Configuration is in `pyproject.toml` under `[tool.pytest.ini_options]`: `testpaths = ["tests", "research/tests"]`, `--strict-markers -ra`, and `pythonpath = ["."]`, which puts the repository root on `sys.path` so `tests`, `research` and product `scripts` import as packages. The `skippercast` package itself comes from `pip install -e .`.

```bash
python -m pip install -e ".[test]"                  # pytest, jsonschema, moto
python -m pytest -m "not gis"                       # local non-GIS run; see Parallel runs for CI flags
python -m pip install -e ".[survey,ocean,publish,test]"
SKIPPERCAST_REQUIRE_GIS=1 python -m pytest          # local suite including GIS; host archives remain opt-in
python -m pytest tests/unit                         # one layer
python -m pytest -m claims                          # every claims pin
python scripts/run_core_tests.py --scope live       # the live-conditions gate
```

The root `conftest.py` turns bytecode writing off (`sys.dont_write_bytecode`, and `PYTHONDONTWRITEBYTECODE=1` for subprocesses) so a test run leaves no `src/skippercast/**/__pycache__`, which the coastal source guard (`src/skippercast/coastal/_source_bootstrap.py`) refuses; outside pytest, use `python -B` in a worktree a coastal runner will use, and remove any `__pycache__` the guard names.

The classes still run under `unittest` (the research workflows use `python -m unittest research.tests.gis.test_<name>`).

The Four128 synthetic receipt tests call the real path guard. If the runner's default temporary directory is in the checkout or has a `scratch` or `mission*` ancestor, export `SKIPPERCAST_TEST_RECEIPT_ROOT` at runner entry (including prepush) to an existing, writable, absolute directory in approved test evidence storage outside those trees. Both pytest and unittest create and clean up unique children there. This setting does not move other tests' temporary files or change the production guard.

### Parallel runs

CI runs pytest in 4 parallel workers ([pytest-xdist](https://pytest-xdist.readthedocs.io/), pinned in the `test` extra and `requirements-test.txt`) with `-n 4 --dist load` in the `check` job and in every `survey-tests` part (the `coast` and `rest` parts run on every event). Run the suite the way CI does with:

```bash
python -m pytest -m "not gis" -n 4 --dist load
```

Every test must be parallel-safe, because any two tests can run at the same time in different processes, in any order:

- Write only under `tmp_path` / `tmp_path_factory` (in a `unittest.TestCase`, `tempfile.TemporaryDirectory()`); no fixed ports and no fixed temp paths.
- No writes into the repository tree, including `dist/`; build into a temporary directory and compare.
- No reliance on test order or on state another test left. A module-scoped fixture must hand each test its own copy.

## Layers

`tests/conftest.py` and `research/tests/conftest.py` apply layer markers by directory, so tests do not declare their own layer markers. Tests can still use other registered markers, such as `host_archive`; `--strict-markers` rejects unregistered markers.

| Layer | Where | Markers | Contents | In CI |
| --- | --- | --- | --- | --- |
| Unit | `tests/unit/` | | Pure functions, parsers, HTTP policy, alert lifecycle, forecast/verification logic on inline or `tests/fixtures/` data; no committed repository data | `check` (3.11) and `survey-science` (3.13) |
| Contract | `tests/contract/` | | Checks over committed files: schemas, regions, catalogs, jurisdictions, commercial-source register, workflow action pins, receipt manifest, package extras, versions, the research boundary, this layout | `check` and `survey-science` |
| Integration | `tests/integration/` | | Pipelines run end to end on fixtures in a temporary directory: live loop, region refresh and run manifests, branch/R2 publishers, habitat publication | `check` and `survey-science` |
| GIS | `tests/gis/` | `gis` | Product code needing the pinned scientific/GIS stack (numpy, rasterio, shapely, pyproj, …): seafloor, forecast tiles, NOAA gridded feeds, region previews | `survey-science` only |
| Claims | `research/tests/` | `claims` | Pins of statements to committed research receipts and outputs, and tests of research scripts ([research/tests/README.md](../../research/tests/README.md)) | `check` and `survey-science` |
| Claims (GIS) | `research/tests/gis/` | `claims`, `gis` | The same, for research needing the survey stack | `survey-science` only |

**GIS collection rule.** Without the survey packages the modules under a `gis/` directory cannot be imported, so the conftests leave those directories out of collection (the pytest header says so). `-m "not gis"` therefore selects the same tests whether or not the packages are installed. The survey-science job sets `SKIPPERCAST_REQUIRE_GIS=1`, which turns that off: a missing package is then an import error, not a quiet omission. A module outside `gis/` must not import a survey package at module level (`test_test_layout.py` checks direct imports; the no-GIS `check` job catches indirect ones at collection).

**Live scope.** `scripts/run_core_tests.py --scope live` runs the product test modules (under `tests/`, never the claims pins) whose source matches `LIVE_CODE` (`skippercast.pipeline`, `refresh_regions`, `check_saved_trips`, `prune_habitat_tiles`, `live_loop`, `report_conditions`, `publish_branch_snapshot`) locally. The live cycle in `live-conditions.yml` no longer runs it; the gate is the CI `check` and `survey-science` jobs on `main`, so an unrelated test can never stop the feed.

**Hosted full suite (CI policy R12).** Every PR runs the same two full Python parts as `main`: `coast` (the close-safety, segment-close and sign-off-graph modules together, about half of the suite's test seconds) and `rest` (everything else). The required `survey-science` check passes only when both parts, the selector and both non-GIS `check` legs succeed. The four browser shards remain separately required and run on every PR. On a PR that changes only the new app (`new_app` in `scripts/ci_affected.json`) they leave out the specs that open only the old map app (`e2e/old-app.json`); `main` and the nightly run never do. Test the changed area locally; use the hosted checks for full-suite results before merge.

**CI reporting.** The Python test jobs write JUnit XML (`pytest-core-<python>` and `pytest-survey-<part>` artifacts) and append a per-layer table and the slowest tests to the job summary with `scripts/pytest_report.py`. Each `survey-tests` part uses `--strict-skips`; the `check` job runs without GIS packages and uses `--strict-skips --no-gis`, which tolerates only the by-design `importorskip` skips for the survey packages and the skip of the advisor image tests (`survey-tests` installs the advisor extra and must run them). Coverage is not collected yet.

## Other checks

| Check | What | Where | Run locally | In CI |
| --- | --- | --- | --- | --- |
| Node | Worker routes and auth, feeds, forecast service, browser modules (planning, export, regulations, regions) | `tests/test_*.mjs` | `node --test tests/test_*.mjs`; `pnpm typecheck` | `check` job |
| Contract drift | Regional contracts and species search plans rebuilt from source must equal the commit | `src/skippercast/platform/build.py`, `scripts/build_search_plans.py` | `PYTHONPATH=src python3 -m skippercast.platform.build && git diff --exit-code`; `python scripts/build_search_plans.py && git diff --exit-code` (needs `requirements-survey.txt`) | `check` and `survey-science` jobs |
| Copy lint | User-facing copy in `dist/*.html`, `dist/*.js` and `web/` (guide §5.8): fails on two consecutive sentences containing "not", and on GFS, ECMWF, MLLW or "datum" outside a disclosure (a `<details>` body, a confidence badge's why, `web/disclaimers.ts` and `web/confidence.ts`, or the sources and research pages; legal pages are skipped). Caveats are exempt: a sentence that states a limitation (unverified, unavailable, not, verify, estimated…) may name a method, so the lint never pushes a datum or model caveat out of sight; `dist/region-default.js` (generated region notes, `research_only_note`, coverage reasons) is data wording and is not linted. Existing copy is listed in `scripts/copy-lint-baseline.json`, which only shrinks: a new finding fails; a fixed one must be removed (`--update`, which never adds); editing a baselined sentence counts as a replacement in the same file and rule, recorded by `--update`; and CI fails if any file/rule count in the baseline grew compared with the commit the change started from (the PR's base commit, or the previous push). Every `.tsx` under `web/app` (views included), `web/brief` and `web/landing` must be in `COVERED` (its words come from the string catalogue) or in `NOT_COVERED` with a one-line reason, both in `scripts/check_copy.mjs`; a file in neither fails with its path (`Copy coverage`), in every mode, and `--update` never edits the lists. `COPY_LINT_ROOT` points the lint at another tree, as the tests do | `scripts/check_copy.mjs`, `tests/test_copy_lint.mjs` | `node scripts/check_copy.mjs` | `check` job |
| Repository checks | Local Markdown links resolve; no private paths, credentials or private keys; binary files match `scripts/web-vendor-sha256.json` | `scripts/check_repository.py` | `python3 scripts/check_repository.py` | `check` job |
| Web checks | Page entry points, asset references, vendor hashes, GPX validity, canonical data copies | `scripts/check_web.py` | `python3 scripts/check_web.py` | `check` job |
| Build | Worker bundle and Vite-built site; the Vite manifest, page references, boot-chain preloads, `sw.js` and `precache.json` agree, and the v2 pages stay within their gzipped JavaScript and CSS budgets (`scripts/startup-budget.json` `bundles`; see **v2 pages** below) (`tests/test_client_build.mjs` builds fixtures and the real site) | `scripts/build-worker.mjs`, `scripts/check_client.mjs` | `pnpm install --frozen-lockfile && pnpm build && node scripts/check_client.mjs` | `check` job |
| Browser (E2E) | The built site on Wrangler's local dev server, one Worker process (`e2e/worker.mjs`; real Worker, local D1, admin specs seed it through that process) at 390×844 and 1280×800: map, species, forecast and meteogram with `?hour=`, regulations summary, GPX export, same-region port change without reload, offline save and reopen (service worker), passkey account (virtual authenticator), the on-map legend, deferred data loading when its screen opens, and the Morro Bay startup JSON budget (committed static files only, with live feeds stubbed so upstream data cannot move it; `scripts/startup-budget.json`: measured bytes + 10%; `node scripts/measure_startup.mjs [--stub | --stub-mpa]` prints the per-file table with live feeds reported separately); axe on each screen fails on serious or critical violations and prints the rest. Other origins are blocked; forecast responses are synthetic and intercepted before the Worker, including a separate outage test. Other public feeds still come through the Worker from the repository's raw GitHub branches | `e2e/`, `playwright.config.ts`, `e2e/serve.mjs` | `pnpm build && pnpm e2e` (needs `npx playwright install chromium`, or `PW_CHROMIUM=/path/to/chrome`) | `e2e` job |

### v2 pages (the front-end rebuild)

The rebuild ([docs/plans/front-end/](../plans/front-end/README.md)) adds the landing (`/`) and the app (`/map`). Its layers, from [design § 13](../plans/front-end/design.md#13-accessibility-performance-and-testing):

| Layer | What | Run locally |
| --- | --- | --- |
| Node | Every ported module in `web/*.ts` (`state`, `profile`, icons, the layer registry, charts and the brief as they land) and `scripts/check_tokens.mjs` / `check_contrast.mjs` | `node --test tests/test_*.mjs`; `node scripts/check_tokens.mjs`; `node scripts/check_contrast.mjs` |
| Bundle budgets | After the Vite build, `check_client.mjs` gzips each v2 page's initial JavaScript (the entry and its static imports; dynamic imports load after first paint) and its stylesheets and fails when either exceeds `scripts/startup-budget.json` → `bundles` (JavaScript: landing 180 KB, app 350 KB, from the design; CSS: 24 KB and 48 KB). Raise a number only with the design, in the same PR | `pnpm build && node scripts/check_client.mjs` (prints the measured sizes) |
| Browser (E2E) | `e2e/v2-*.spec.ts` use the `v2` fixture from `e2e/fixtures.ts`: `v2.open('app' \| 'landing', params, viewport?)` builds the address (the app at `/map`, the landing at `/`), `VIEWPORTS` holds the presets `narrow` 320×568, `phone` 390×844, `laptop` 1024×768 (the desktop breakpoint) and `desktop` 1440×900, `v2.feed(glob, body)` stubs a feed or API path (every `/feeds/` request on a v2 page answers 404 unless stubbed, so the local Worker never fetches upstream), `v2.a11y(name)` runs axe (serious and critical fail; the rest go to the summary) and `v2.lcp(page, params)` loads the page fresh on the throttled mobile profile (4× CPU, 1.6 Mb/s, 150 ms RTT) and returns Largest Contentful Paint, budget `LCP_BUDGET_MS` (2.5 s). `e2e/serve.mjs` runs the Worker as deployed | `pnpm build && npx playwright test e2e/v2-shell.spec.ts` (both projects; the LCP test runs on `phone`) |

Before a PR, run the full list in [AGENTS.md → Before opening a PR](../../AGENTS.md#before-opening-a-pr).

Other `scripts/check_*.py` files are not tests: `check_feed_freshness.py` and `check_saved_trips.py` run in scheduled workflows against production, and `check_estero_review_change.py`, `check_nbs_modeling_scheme.py` and `check_point_buchon_rov_access_change.py` watch external sources for research.

`npm test` and CI collect the same top-level `tests/test_*.mjs` glob, including
`test_species_fit.mjs`. The test-layout contract rejects any `.mjs` module under
`tests/` that uses `node:test` but falls outside that glob; name new Node tests
accordingly rather than relying on a separate manual command.

## Claims pins

The modules in `research/tests/` read committed research receipts (`research/receipts/`, through `research.lib.receipts.RECEIPTS`) and research outputs under `dist/data/`, and assert what they say, for example that a dated screen of Point Conception components keeps `fishing_target` and `exportable` false (`research/tests/gis/test_point_conception_4m_access.py`). These are **claims pins**: they fix a statement the app or docs make ("no Morro–Avila target passes the full chart-depth gate", "this layer is research-only") to the receipt that supports it, so a later edit cannot quietly strengthen the claim without changing the evidence and the test together.

When you change a pinned receipt, change the pin in the same PR and say in the PR's **Claims and data** section why the claim changed. A pin that fails after an unrelated change usually means a generated file was edited by hand or rebuilt from different inputs.

## Adding a test

**Python.** Add `test_<topic>.py` with `unittest.TestCase` classes to the layer it belongs to (table above); import `ROOT`/`FIXTURES` from `tests._support`. If it imports a survey package, it goes in a `gis/` directory. A test of a research script or receipt goes in `research/tests/`, named by the claim it pins. Plain `def test_*` functions are collected by pytest but not by `unittest`, so keep to `TestCase` classes. For product tests covering live-cycle code, see **Live scope** for the local test command. CI gates these changes; the scheduled live cycle does not run the tests.

**Node.** Add `tests/test_<topic>.mjs` using `node:test` and `node:assert/strict`. To exercise Worker routes, set the build-time globals before importing the Worker, as `tests/test_private_api.mjs` does:

```js
globalThis.REGIONS = {'morro-bay': read('../regions/morro-bay/region.json')};
globalThis.DEPLOYMENT = read('../deployments/production.json');
const {default: worker} = await import('../server/index.ts');
```

The Worker is TypeScript (`server/*.ts`). Node 22.18 and later run it directly by stripping the types, so tests import the `.ts` files with no build step; `tsconfig.json` sets `erasableSyntaxOnly` so every file stays strippable (no `enum`, `namespace` or parameter properties). `pnpm typecheck` (`tsc --noEmit`, run in CI) checks the types. `server/model-api.js` stays plain JavaScript with a `.d.ts`, because the Python pipeline runs it through `scripts/model_api.mjs`.

Then call `worker.fetch(new Request(...), env)` with `env = {DB, FEEDS, IDENTITY_PROVIDER, ...}`. For D1, load `drizzle/0000_*.sql` into `node:sqlite`'s `DatabaseSync(':memory:')` behind a small `prepare/bind/first/all/run/batch` adapter (copy the one in `test_private_api.mjs`). For R2, pass an object with `async get(key)` (see `fakeBucket` in `tests/test_feeds.mjs`). For outbound HTTP, pass a `fetcher` where the module accepts one (`lookupBoat`, `verifyJobToken`) or stub `globalThis.fetch` for the test and restore it after.

## Deterministic tests (lint)

`scripts/check_test_determinism.py` runs in the `check` job (SC-CI-5). A Python test line **added** by a pull request (under `tests/` or `research/tests/`) fails it when it:

- **reads the wall clock** (`datetime.now()`, `utcnow()`, `today()`, `date.today()`, `time.time()`) in a file that has no frozen clock (`freezegun`, `time_machine`, or a patched or monkeypatched `time`, `datetime`, `clock` or `now`). Pass a fixed instant in instead. `time.monotonic()` for a duration is fine.
- **listens on a fixed port** (`bind((host, 8080))`, `HTTPServer((host, 8080), ...)`, `port=8080`, `--port 8080`). Bind port 0 and read the port back; parallel workers and a busy runner make a fixed port flaky.
- **asserts the Python version** (a line that asserts on a Python 3.x number) in a file that never mentions `sys.version_info`. Guard it, or compare against `sys.version_info`.

A line that is meant as written ends with `# determinism-ok: <reason>` (or has that comment on the line above). Hits on lines a change did not add are warnings, counted in the step log (`determinism lint: new=0 existing=N`); push, nightly and dispatch runs only count. Run it locally with `python scripts/check_test_determinism.py --base origin/main` (new lines fail) or without arguments (the whole-tree count). It is a heuristic, not a proof: a file-level freeze marker (a real freezer name or a patch whose target is a clock; a comment or string does not count) excuses every clock read in that file, a statement wrapped over several lines is judged as one statement (an edit to any line it matches on makes it new), and Node tests (`tests/*.mjs`) are not covered.

## Adding a fixture

Browser map tests use `e2e/boundary-fixture.ts` for simulated current checks of the committed regional MPA polygons and additional-closure source hashes. The ArcGIS query must match that region's configured envelope. This keeps the marker tests independent of snapshot age and upstream feed availability; production freshness, exclusions and timeouts are unchanged. A per-test route can override the fixture. `e2e/boundaries.spec.ts` verifies both successful loading without the upstream feed and continued withholding when a stale snapshot has no current check.

- **Small and synthetic first.** Most tests build their input inline (for example the 3×3 forecast tile in `tests/test_model_api.mjs`). Prefer that: it documents exactly which values matter.
- **Recorded provider responses** go in `tests/fixtures/<provider>-<what>.json` (today: `gefs-wave-probability.json`, read by `tests/unit/test_pipeline_intelligence.py` as `ROOT / 'tests/fixtures/gefs-wave-probability.json'`). Keep them small (trim to the fields and cells the test needs), strip anything personal or credential-like, and note the source URL and retrieval date in the test or a neighbouring comment. `check_repository.py` scans fixtures like every other file.
- **Binary fixtures** (a tiny GeoTIFF, BAG or PMTiles) must be added to `scripts/web-vendor-sha256.json` with their SHA-256, or `check_repository.py` fails with "unexpected or changed binary file requires review". Keep them to a few kilobytes; never commit downloaded surveys (see `.gitignore` and [CONTRIBUTING.md](../../CONTRIBUTING.md)).
- **HTTP in Python** is faked by patching the opener used by the module (`patch('skippercast.pipeline.collect.build_opener', ...)` in `tests/unit/test_pipeline.py`, `patch('skippercast.seafloor.fetch.urlopen', ...)` in `tests/gis/test_seafloor_adapters.py`), or by passing a fake `client_factory` to `collect.source`.

## Planned layout (guide §9)

The Python layers above follow the guide's plan inside today's tree; when the monorepo move (P1-04) lands they become `packages/pipeline/tests/{unit,contract,integration,gis}`. The rest of the plan:

| Layer | Location | Runs | Contents |
| --- | --- | --- | --- |
| Worker | `apps/worker/test`, `apps/worker/test/integration` | every PR | middleware and routes; `wrangler dev` smoke for `/api/health`, `/feeds/*`, auth and a billing webhook with recorded fixtures |
| Web unit | `apps/web` (Vitest) | every PR, < 30 s | components and browser modules |
| E2E | `apps/web/e2e` (Playwright + axe) | every PR at 390×844; nightly full matrix | the [mobile review](../archive/mobile-review.md) flows (six today; the guide plans eight), dark mode, offline pack, paywall |
| Load | `oha` against staging | before each production deploy | `/api/om`, `/feeds/*`, cache hit ratio, p95 latency |
| Visual | Storybook screenshots | every PR | < 0.5 % diff |

Still planned for Python: coverage in the CI summary, and a clock parameter for the research scripts whose freshness checks read the real clock (their tests pair it with real-clock inputs today: `test_usgs_context_pipeline`, `test_habitat_shortlist_closures`, `test_regular_bag_hard`).

### Offline browser forecast

`e2e/forecast-fixture.ts` creates explicitly synthetic, unit-checked wind and wave
responses at the coordinates requested by the client, with a finite nine-day
hourly axis relative to test start. It is test-only and never publishes a feed.
The browser fixtures return 503 for the shared forecast endpoint and intercept
the model endpoints, so worker-side upstream requests cannot rate-limit the
meteogram assertions. Unknown fields remain null. The outage test overrides
these responses with 503 and requires the graph to say it is unavailable.

A local run starts its own server and fails if `E2E_PORT` (8787) is taken. Set
`E2E_PORT` to a free port, or `E2E_REUSE=1` to reuse a server you started from this checkout.
