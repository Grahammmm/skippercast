// AGE-7726: the charter and vessel layers left the map, the rail and Reports, with two swatch rules in app.css.
// The Reports catch text, backgrounds, roles and thresholds are untouched, so this test applies unchanged.
// AGE-5688: Masthead uses an empty-alt Cast Eye image at the compass size.
// Only the .app-brand image radius replaces its old icon color. The Reports
// catch text, backgrounds, roles and contrast thresholds still apply unchanged.
// check_contrast.mjs only rebinds app.css. Its math is unchanged.
// RF1935-4: appended focus-only layout; contrast paint, roles and thresholds unchanged.
// BODY09 rendered acceptance candidate. NOT RUN by its author. Execute only
// after exact-source review, final-source binding and a separate surviving run grant.
// Actual Reports -> CatchCards -> CoastMarkup -> catchSheet; no replacement count DOM.
import {test, expect, type Locator, type Page, type TestInfo} from '@playwright/test';
import {build, type Plugin} from 'esbuild';
import {readFileSync} from 'node:fs';
import {resolve, relative} from 'node:path';
import {createHash} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {coastReportFixture} from './coast-report-fixture.ts';
import {backingContrast, pngPixels} from './p04-paint-evidence.ts';

const ROOT = resolve(import.meta.dirname, '..');
const ORIGIN = 'http://p04-body09.test';
const NOW = new Date('2026-10-08T19:00:00Z');
const hash = (b: string | Buffer) => createHash('sha256').update(b).digest('hex');
const read = (p: string) => readFileSync(resolve(ROOT, p));
// SC-E2E-GREEN: Reports now bundles five more production style imports (PlanView plan.css, SeasonStrip season.css,
// HourlyTable hourly-table.css, Guard guard.css as plain imports; Conditions model-disagreement.css?url). Vite links
// plain imports in the document head, so HEAD_STYLES are the shell's three sheets plus those four, linked in order; the
// ?url sheets stay URL assets. All are qualified, hash-pinned below and, where the page requests them, served exact;
// model-disagreement.css is only a URL string in the bundle (Reports never mounts Conditions) and must not be requested.
const HEAD_STYLES = ['web/tokens.css', 'web/ui/ui.css', 'web/app/app.css', 'web/app/plan.css', 'web/app/season.css', 'web/app/views/hourly-table.css', 'web/ui/guard.css', 'web/brief/brief-print.css'];
// SCB-16: the port chooser's lazy picker links its URL sheet only when mounted;
// Reports never opens it. Keep the exact sheet qualified and forbid its request.
const URL_STYLES = ['packages/coast/panel.css', 'packages/coast/tokens-bridge.css', 'web/app/views/model-disagreement.css', 'web/region-picker.css'];
const UNREQUESTED_STYLES = ['web/app/views/model-disagreement.css', 'web/region-picker.css'];
const STYLES = [...HEAD_STYLES, ...URL_STYLES];
const FONTS = ['web/fonts/dm-sans-latin.woff2', 'web/fonts/jetbrains-mono-latin.woff2'];
const INPUTS = [...STYLES, ...FONTS, 'web/species.ts', 'web/app/App.tsx', 'web/app/Masthead.tsx', 'web/app/LayerRail.tsx', 'web/app/MapStage.tsx', 'web/app/views/Reports.tsx', 'web/app/CoastMarkup.tsx',
  'packages/coast/src/ui/catches.ts', 'packages/coast/src/counties.ts', 'web/coast-data.ts',
  'scripts/check_contrast.mjs', 'package.json', 'pnpm-lock.yaml', 'e2e/coast-report-fixture.ts',
  'e2e/p04-catch-contrast.spec.ts', 'e2e/p04-paint-evidence.ts', 'e2e/p04-catch.config.ts'];
// Immutable named-source bindings from the reviewed base. Fixture/self hashes
// are recorded below and additionally bound by task85's sealed execution packet.
// Applicability review, #696 (ranked trip spots legend row): app.css adds only a
// `.app-swatch[data-layer="trip-ranked"]` rule, which the Reports catch flow never
// renders; check_contrast.mjs changes only SURFACE_SOURCE_SHA256 and its line
// citations, not `contrast()`, the one export this spec reads. Both rebound.
// #697 (legend survey summary): check_contrast.mjs changes only the Legend.tsx hash; rebound.
// FE-61 part 3 group 2: panel.css drops only the v1 literal fallbacks of bridged --coast-* roles (the host always
// applies tokens-bridge.css, so they never render); check_contrast.mjs rebinds that hash and its catch contract's
// fallback-free forms, with catch and surface results unchanged and contrast() untouched. Both rebound.
// FE-61 Accept 2: check_contrast.mjs drops only the retired v1 dist/tokens.css spec, its pairs and the v1 defaults
// (now web/tokens.css); contrast(), the one export this spec reads, is unchanged. Rebound.
// #711 (legend ramp tokens): web/tokens.css adds only theme-invariant cartography ramps (--bathy-*, --current-*, --reef-*,
// --reef-fit-*, --shore-*, --wave-*) after --mpa-line, tokens-bridge.css maps --coast-<ramp>-N onto them after
// --coast-sst-5 (cited lines unchanged), panel.css drops those 26 ramp fallbacks in place; none is a Reports catch
// colour. check_contrast.mjs rebinds only those three hashes, with catch and surface results unchanged and
// contrast() untouched. All four rebound.
// #711 part B (chart series): tokens-bridge.css adds only --coast-series-gust and --coast-series-violet before
// --coast-sans (cited lines unchanged); no Reports catch colour. check_contrast.mjs rebinds only that hash, with catch
// and surface results unchanged and contrast() untouched. Both rebound.
// #730 (npm-minor-and-patch group): package.json and pnpm-lock.yaml change only dependency version pins
// (maplibre-gl 6.12.0->6.14.0, drizzle-orm, @axe-core/playwright, @cloudflare/workers-types, @playwright/test,
// preact-render-to-string, vite). No CSS/TSX source in INPUTS, and not check_contrast.mjs's contrast(), is touched;
// the Reports catch flow and its contrast results are unchanged. package.json and pnpm-lock.yaml rebound.
// CI6-09 (swell partition selector): Legend.tsx gains an existing Segmented control; no paint chain changes.
// check_contrast.mjs changes only the Legend.tsx hash and line citations, not contrast(). Rebound.
// CI6-08 chlorophyll: MapStage adds only the createChlorophyll layer; check_contrast.mjs changes only the
// legendTsx source hash and citations, leaving contrast() untouched. Both rebound.
// CI6-13 (shelf depth contours): app.css adds only the two depth-contour legend swatch rules and joins the
// contour row to the wrapping legend rows; MapStage.tsx only adds createDepthContours to the Chart's layers. The
// Reports catch flow renders neither, and check_contrast.mjs rebinds only the surface-proof hashes and cited lines
// (moved, byte-identical), with contrast() untouched. All three rebound.
// CI6-17 (tide station selection): App.tsx only configures the tide selector
// from region metadata; the Reports catch flow and its contrast results are unaffected.
// CI6-03 (Temp contrast layer): web/tokens.css adds only theme-invariant --contrast-0/1/2 after --swell-3; app.css
// adds only `.app-legend-sst-contrast` to an existing flex-wrap rule and an `.app-swatch[data-layer="sst-contrast"]`
// rule; MapStage.tsx adds only the createContrast chart layer. The Reports catch flow mounts none of them.
// check_contrast.mjs rebinds only the tokens/app/Legend surface hashes and their shifted line citations, with
// surface results unchanged and contrast() untouched. All four rebound.
// CI6-13 merge-forward onto CI6-03: the union of both entries above and nothing else. app.css carries both sides'
// rules unchanged; MapStage.tsx adds both chart layers; check_contrast.mjs rebinds the union's surface hashes and
// shifted line citations, with contrast() untouched. All four rebound.
// CI6-10 wind adds a chart-only createWind factory to MapStage; Reports does not mount it. The reviewed contrast()
// implementation and this test's rendered catch path are unchanged; MapStage and check_contrast source hashes rebound.
// Wind/contour merge-forward retains all three factories and both legend rows; only union hashes/line citations rebound.
// Chlorophyll merge-forward preserves Temp contrast, wind and depth contours; only union hashes and line citations change.
// CI6-18: MapStage.tsx adds the Stations chart renderer; BODY09 mounts Reports/CatchCards only, never MapStage.
// Legend.tsx adds station legend markup/basis/list and app.css adds layout rules scoped to that row; neither
// changes Reports catch count paint or its backdrop. check_contrast.mjs only rebinds the Legend source hash.
// Verified applicability: BODY09's rendered flow, sampled elements, paint, thresholds and surface checks are unchanged.
// CI6-18 merge-forward: union of the entries above, contrast() untouched.
// CI6-14: MapStage.tsx imports waypoint placement state and adds a Chart-only placement note/cancel button.
// BODY09 mounts Reports/CatchCards, not PresentationToggle; catch count paint and its backdrop are unchanged.
// Only the MapStage source hash is rebound; rendered checks, thresholds and contrast() are unchanged.
// CI6-08 x CI6-18 merge-forward: MapStage keeps createChlorophyll and createStations; Legend keeps both rows;
// only union hashes and line citations rebound, contrast() untouched.
// CI6-08 x CI6-14 merge-forward keeps createChlorophyll and the placement note; only the union hash is rebound.
// CI6-09 merge-forward retains the partition selector alongside wind, shelf contours, chlorophyll and Stations.
// Legend.tsx changes only the selector import/control from main; existing text/muted glass roles and the Reports
// catch path are unchanged. check_contrast.mjs rebinds only the Legend hash and line citations; contrast() is untouched.
// CI6-02 (#769, species honesty in the target picker): web/species.ts adds a TargetState per menu option
// (targetState, regionMenu, optionText) and two region signals (regionUnavailable, regionAtlas) reset by its
// existing region effect; web/app/App.tsx adds an optional RegionInfo.unavailableTargets that loadRegion fills
// and publishes; web/app/LayerRail.tsx changes only Look for's option text and disables the region's unavailable
// targets. Reports reads only regionInfo's id and charters (unchanged) and never imports species.ts, the target
// menu or the rail; no CSS, class, token or catch markup is touched, and contrast() is untouched. All three rebound.
// SAS0411-01: species.ts extracts the existing picker-label fallback unchanged for rules target naming.
// BODY09 hashes every INPUT even when Reports does not import it, so the species.ts pin must track that edit.
// Reports catch rendering, CSS, contrast math, thresholds and all assertions remain unchanged; rebind species.ts only.
// CI6-02 merge-forward onto main: union of the entries above; only the species/App/LayerRail hashes rebound.
// CI6-02 review fix: species.ts marks the region's unavailable targets on every menu option and LayerRail's Look for
// disables by that mark. Reports never imports either; no CSS, token or catch markup changes. Both rebound.
// #940 (Reports charter-source identity): only request coalescing, stale-result protection and matching-data
// admission change. With no charter source, reportsKey preserves this fixture's `morro-bay:lingcod` preload,
// so mounting Reports still starts no section fetches. CatchCards, ReportsBody, the catch renderer, CSS and
// every paint/contrast/overlap/control assertion below are unchanged. Rebind only Reports.tsx's exact hash.
// #1006 (npm-minor-and-patch group): only maplibre-gl 6.14.0->6.15.0,
// @cloudflare/workers-types 5.20261016.1->5.20261024.1 and vite 8.3.4->8.3.5
// pins and lockfile resolutions change. BODY09 bundles with esbuild and defers
// MapLibre; neither Worker types nor Vite participates in its rendered catch
// path. All CSS/TSX inputs, contrast(), assertions and thresholds are unchanged.
// Rebind only the two dependency manifests for independent applicability review.
// Combined #769 + #940 + #1006: union of the three entries above and nothing else; each rebinds only its own
// files' hashes (species/App/LayerRail, Reports.tsx, package.json/pnpm-lock.yaml), which are disjoint.
// #1007: preact 10.29.8->11.0.2 and its peer resolutions change the runtime
// used by productionBundle(). The accompanying type migrations touch only admin
// inputs, TripAlerts and Button, not the Reports catch paint chain. All CSS/TSX
// inputs above, contrast(), assertions and thresholds remain unchanged. Rebind
// the manifests; the phone/laptop rendered checks exercise the upgraded runtime.
// #1043 (W10B coastal startup): App.tsx moves loadRegion's region.json read into a
// shared createRegionReader (bounded by region-warm.ts startupAdmission/startupDeadline)
// and adds startupFreshness/bindStartupFreshness for the masthead age. RegionInfo's
// shape and the id/charters fields Reports reads are unchanged; the new imports add no
// top-level side effects, and no CSS, token, class or catch markup changes. contrast(),
// assertions and thresholds are untouched. Rebind only App.tsx's exact hash.
// SC-N3 (phone sheet/top card): app.css adds overflow/min-width rules so the sheet Day row
// and Target select fit the phone width, and hides .app-top-card .app-location-coords; Masthead.tsx wraps the coordinates in that span.
// No colour, backing, token or catch markup changes; check_contrast.mjs rebinds only appCss.
// Rebind those three exact hashes.
// RF0935-2 (one web default zone): App.tsx imports DEFAULT_ZONE from web/zone.ts and re-exports it; Reports.tsx's
// non-date day() branch reads that same 'America/Los_Angeles' constant. Same value, no CSS/markup change. Rebind those two.
// RF0850-2 (#1103): App.tsx's region effect marks the new region's chart_files list pending instead of
// null, and loadRegion clears that mark with no list when region.json fails. Only publishedChartFiles
// (web/chart-files.ts) changes; RegionInfo, the id/charters fields Reports reads, CSS, tokens, classes
// and catch markup do not. contrast(), assertions and thresholds are untouched. Rebind only App.tsx.
// Merge of RF0935-2 with RF0850-2: App.tsx carries both changes; rebind its merged hash.
// NB-SC-03 (#519): LayerRail.tsx's Terrain options add the renderer's habitat status line, ranked-reef buttons and
// "Explore a ranked reef" (existing rail/ui-button classes; no CSS, token or catch markup change). Rebind only LayerRail.tsx.
// SC-LAUNCH-3: App.tsx's region reader adds an optional RegionInfo `rules` (region.json's jurisdiction, species,
// authority hosts and assets, read by web/regs.ts for the brief's legality line) when region.json names a
// jurisdiction. The id/charters fields Reports reads, CSS, tokens, classes and catch markup are unchanged;
// contrast(), assertions and thresholds are untouched. Rebind only App.tsx.
// SCJ-7: App.tsx's region reader answers 'missing' for a 404 region.json and loadRegion records it (regionLoad now
// lives in web/ranking.ts, re-exported); Masthead.tsx's Location says the region does not exist with a link to "/".
// No CSS, token, class or catch markup change; contrast(), assertions and thresholds are untouched. Rebind those two.
// SCJ-9 (#1225, phone bottom bar): Masthead.tsx's TAB_VIEWS becomes the explicit list coast/conditions/history/reports
// (Reports in, Fleet out; still four tabs). Same tab markup, classes and count; MASTHEAD_VIEWS, CSS, tokens and catch
// markup are unchanged; contrast(), assertions and thresholds are untouched. Rebind only Masthead.tsx.
// Merge of SCJ-7 with SCJ-9: Masthead.tsx carries both changes (disjoint hunks); rebind its merged hash.
// BF-landing-live (#1252): App.tsx's RegionInfo, regionInfo signal, currentRegionInfo, zone and createRegionReader
// move unchanged to web/app/region-info.ts, which App.tsx imports and re-exports (one signal instance), so the
// landing's verdict reaches them without the app shell. Reports' id/charters reads, CSS, tokens, classes and catch
// markup are unchanged; contrast(), assertions and thresholds are untouched. Rebind only App.tsx.
// SC2222-06 (#1245, rail Chart-only entries): ui.css gives `.ui-button[aria-disabled="true"]` the existing
// `:disabled` look and adds `:not([aria-disabled="true"])` to the three variant hover rules. Only Rail.tsx's RailItem
// sets aria-disabled; BODY09 mounts Reports/CatchCards, which import no Rail or Button and carry no aria-disabled, so
// every rule matches the catch flow exactly as before. No token or colour value changes; contrast(), assertions and
// thresholds are untouched. Rebind only ui.css.
// SC2222-04 (#1238, mark card focus return): MapStage.tsx adds only tabIndex={-1} to the stage section and the
// terrain host so MarkCard can return focus to the shown map. No class, colour, token or paint change; BODY09
// mounts Reports/CatchCards, never MapStage. contrast(), assertions and thresholds are untouched. Rebind only MapStage.tsx.
// SC2222-07 (#1247, desktop mark card): app.css adds only rules scoped to `.app-chrome-left > .app-mark` (scroll padding,
// and a sticky .app-mark-actions row on the existing opaque --panel with the existing --line border), which the Reports
// catch flow never renders; check_contrast.mjs changes only the appCss surface hash and its comment, with contrast(),
// assertions and thresholds untouched. Rebind those two exact hashes.
// SC1722-14 changes field typography/layout only; no colour, alpha, backing or contrast threshold changes.
// SC1922-04: shared preview disclosure and appended layout; catch/legend paint and contrast math unchanged.
// DATA-LIVE-9 (#2753, public bottom relief): MapStage.tsx swaps the admin depth-shading chip for a Chart-only
// relief gate (layers.ts reliefWanted) and a status note on the existing `.app-stage-note` class. No CSS, token or
// colour change; BODY09 mounts Reports/CatchCards, never MapStage. contrast(), assertions and thresholds are
// untouched. Rebind only MapStage.tsx.
// AGE-2481 (phone Look for face): LayerRail.tsx's LookFor wraps its unchanged select (same options, words, value and
// onChange) in a `.app-rail-pick` box with an aria-hidden two-line face, and app.css adds only rules scoped to
// `.app-rail-look`/`.app-rail-pick`/`.app-rail-face` (existing --text/--muted on --panel-2 tokens, as the select already
// uses). The Look for row shows only in the phone's Layers sheet; BODY09 mounts Reports/CatchCards, which never render
// the rail. contrast(), assertions and thresholds are untouched. Rebind only LayerRail.tsx and app.css.
// AGE-3459: loadRegion passes optional contour pins to the chart_files signal. BODY09 mounts
// Reports and CatchCards. The chart offer has no effect on their markup, paint or measurements.
// LayerRail.tsx displays the active chart's existing basis in its info popover. BODY09 never
// mounts this popover. Rebind only App.tsx and LayerRail.tsx with the contrast assertions intact.
const REVIEWED_SOURCE_INPUTS: Record<string, string> = {
  // SC2207-01 (#1501): species.ts changes only Plan.source_links' type member from href to url.
  // The interface is erased at runtime; Reports/CatchCards markup, styles, paint and source data
  // are unchanged. contrast(), assertions and thresholds are untouched. Rebind only species.ts.
  "web/species.ts": "e215a5080a6d466ab1cfd41837510c5d992f6bc2839a943e9c486cc5abdd41b3",
  // BF-one-answer (#1456): App.tsx adds FirstAnswerLine and a desktop shell row. BODY09 mounts
  // Reports/CatchCards directly, never App or FirstAnswerLine; the new hook runs only when
  // FirstAnswerLine mounts. RegionInfo and Reports' id/charters reads are unchanged, with no
  // CSS, token or catch markup changes. The answer action uses the existing Button component
  // for its touch target and focus ring; BODY09 never renders that action. contrast(), assertions
  // and thresholds are untouched.
  // BF-spanish-app: App.tsx moves FirstAnswerLine (unchanged markup apart from its words coming from the string
  // catalogue) into web/app/FirstAnswerLine.tsx and re-exports it, and drops the imports that move with it. BODY09
  // mounts Reports/CatchCards, never App or FirstAnswerLine; no CSS, token or catch markup changes; contrast(),
  // assertions and thresholds are untouched. Rebind only App.tsx.
  // SC0452-05: App resolves the shared hour clock and passes it to the layouts;
  // BODY09 mounts Reports/CatchCards, not App. No catch markup, paint, styles,
  // source data, contrast(), assertions or thresholds change. Rebind App.tsx.
  // RF0753-2 (first-run keyboard): App.tsx changes only <FirstRun /> to <FirstRun focusOnOpen /> on the desktop shell, which
  // moves focus to the card's heading (FirstRun.tsx). BODY09 mounts Reports/CatchCards, never App or FirstRun; no CSS, token,
  // class or catch markup change; contrast(), assertions and thresholds are untouched. Rebind only App.tsx.
  // SC1722-03: startupFreshness keeps the source age when offline (it returned none), before its offline override; BODY09 mounts
  // Reports/CatchCards, never App, and online results are unchanged. No CSS, token or catch markup change; contrast(), assertions
  // and thresholds are untouched. Rebind only App.tsx.
  // SC1722-20: App mounts the two skip-link anchors before the masthead on the desktop shell; BODY09 mounts Reports/CatchCards, never App. No CSS, token or catch markup change; contrast(), assertions and thresholds are untouched. Rebind only App.tsx.
  "web/app/App.tsx": "11b25ea002f90428248f8fd2c7d4b275a4f37214caae4323a2cf05a324204e72",
  // SC-LAUNCH-4 (#1267, cost ceiling): Masthead.tsx imports web/degraded.ts (a signal and pure helpers, no top-level
  // side effect) and adds DegradedNotice after FreshnessDot. It renders nothing unless a response carries
  // X-SC-Degraded: cost-ceiling, which no BODY09 fixture does; when shown it reuses the existing .app-limits-note
  // paint. No CSS, token or catch markup change; contrast(), assertions and thresholds are untouched. Rebind only
  // Masthead.tsx. (Kept beside its pin, not in the notes above, so it does not collide with other PRs' notes.)
  // Merged with BF-species-plans-page #1276 (Plan label and icon, see the check_contrast.mjs note below): rebound to
  // the merged file, which carries both changes and nothing else.
  // SC1322-06 (#1438, landing degraded notice): Masthead.tsx moves DegradedNotice verbatim into web/degraded-notice.tsx
  // (same degraded.ts import, same <p class="app-limits-note app-degraded"> markup) and re-exports it, so /map's
  // masthead renders the identical element. No CSS, token or catch markup change; contrast(), assertions and
  // thresholds are untouched. Rebind only Masthead.tsx.
  // SC0452-02 (#1554): ChatEntry replaces its HEAD /chat.html probe and private signal with
  // ensureSession/session from web/account.ts. BODY09 mounts Reports/CatchCards directly, never
  // ChatEntry or Masthead, so the session-read effect does not run here. The account module has
  // no top-level fetch; CSS, tokens, catch markup, contrast(), assertions and thresholds are
  // unchanged. Rebind only Masthead.tsx to its exact final bytes.
  // SC0707-07: Masthead.tsx reads its words from the string catalogue (web/i18n.ts, English unchanged); no CSS,
  // token or catch markup change. Rebind only Masthead.tsx.
  // SC1722-09: ViewNav's click pushes one history entry when the view changes (navigate) instead of replacing it (setParams).
  // Only navigation event behaviour changed; BODY09 mounts Reports/CatchCards, never ViewNav, and no CSS, token, catch markup
  // or Reports paint changed. contrast(), assertions and thresholds are untouched. Rebind only Masthead.tsx.
  // SC1722-03: FreshnessDot adds the existing translated Offline word (unstyled inline span) only in the offline state, beside its
  // unchanged age span. BODY09 mounts Reports/CatchCards, never Masthead, and no network state markup changes; no CSS, token or
  // catch markup change; contrast(), assertions and thresholds are untouched. Rebind only Masthead.tsx.
  // MAIN-RED pack shell: Location shares one identical app-location span between preview and ordinary branches;
  // same classes, markup and text. BODY09 mounts Reports/CatchCards, never Masthead. CSS, tokens and catch markup
  // are unchanged; contrast(), assertions and thresholds are untouched. Rebind only Masthead.tsx.
  // SC1922-03: Masthead.tsx renders Location's Retry through the shared Button (ui-button--quiet ui-button--sm); BODY09 mounts Reports/CatchCards, never Masthead. No catch markup, token or paint change. Rebind only Masthead.tsx.
  // SC1922-08: Masthead.tsx's FreshnessDot gains a Refresh Button and a status line inside the chip, beside the unchanged age span; BODY09 mounts Reports/CatchCards, never Masthead. No token, catch markup or catch paint change (the CSS is the app.css chip rule and appended block, bound below). Rebind only Masthead.tsx.
  // SC-NEXT-01: inject the unchanged app reader into the shared notice; BODY09 never mounts Masthead.
  // No markup, CSS, token, paint, contrast assertion or threshold changes; refresh only this source hash.
  "web/app/Masthead.tsx": "777c7622bfacbfedff0c7b494206e49eeeee03cf97e7ec5503c7fe82c5fde41f",
  // BF-helm-mode (layer presets, Helm view): LayerRail.tsx imports Presets.tsx and renders it in the rail header after
  // LookFor. BODY09 mounts Reports, not the rail; Presets.tsx imports no CSS (helm.css is linked from dist/app.html,
  // every rule under html.helm). contrast(), assertions and thresholds are untouched. Rebind only LayerRail.tsx.
  // SC0707-09: LayerRail.tsx reads its words from the string catalogue and renders each runtime status note behind the
  // catalogue English-source disclosure (a plain span lang=en in Spanish only; English unchanged). No CSS, token or catch
  // markup change; BODY09 mounts Reports, not the rail. contrast(), assertions and thresholds are untouched. Rebind only LayerRail.tsx.
  // SC1352-03: the Currents note resolves the chosen frame note or reason in the page's language (same note element and text role). No CSS, token or catch markup change.
  // MAPLIVE-1: LayerRail.tsx only appends <PreviewRailItems />, which renders nothing without an owner/admin session and adds no catch markup; BODY09 mounts Reports, not the rail. contrast(), assertions and thresholds are untouched.
  // SC1922-07: LayerRail.tsx sets disabled and a catalogue note on its existing rail buttons while the Chart cannot start (a state the contrast pages never reach). No CSS, token or catch markup change. Rebind only LayerRail.tsx.
  // MB-13 regroups rail rows, adds a theme row and 24px checkbox targets; MSK-7 changes terrain fixed-ramp and readout states.
  // BODY09 mounts Reports/CatchCards, not the rail or terrain options; catch markup, CSS, tokens and contrast thresholds are unchanged.
  // Gap 3 (terrain-only regions): LayerRail.tsx shows Depth lines / Seafloor type off with a catalogue note where the region publishes no contour file or seafloor (existing disabled state). No CSS, token or catch markup change. Rebind only the hash.
  // Gap 3 follow-up (held seafloor): LayerRail.tsx also shows Seafloor type off with a catalogue note while the region's seafloor publication is held (existing disabled state). No CSS, token or catch markup change. Rebind only the hash.
  // SC2137-04: the Currents source select localizes option text only. BODY09 mounts Reports, not the rail; no CSS, token or catch markup change.
  "web/app/LayerRail.tsx": "2a9f6d3d28cca9253137f77fe31eb8690b1dce5180a7aaf28186d8e90727f29b",
  // SC-MAIN-FLAKE (#1400, contours drawn signal): MapStage.tsx only passes host: chartHost.current! to
  // createDepthContours, which sets data-contours-drawn on that host only with the exact ?diagnostics=1 parameter.
  // No class, colour, token or paint change; BODY09 mounts Reports/CatchCards, never MapStage. contrast(),
  // assertions and thresholds are untouched. Rebind only MapStage.tsx.
  // BF-sst-fronts: MapStage.tsx only imports createFronts and adds it to the Chart layers array (an opt-in, off-by-default
  // overlay; no class, colour, token or paint change); BODY09 mounts Reports/CatchCards, never MapStage. Rebind only MapStage.tsx.
  // SC1952-06 (#1497): MapStage.tsx changes only Chart waypoint placement-status text,
  // importing placementRefused/verdictLine to show the refusal while placement stays armed.
  // BODY09 mounts Reports/CatchCards, never PresentationToggle; no CSS, token, class,
  // Reports contrast/paint, backdrop, assertion or threshold changes. Rebind only MapStage.tsx.
  // SC0452-05: MapStage accepts the shared clock and keys its stage effect on
  // that clock's identity. BODY09 never mounts MapStage; the Reports catch path,
  // paint, backdrop, assertions and thresholds remain unchanged. Rebind MapStage.tsx.
  // MAPLIVE-1: MapStage.tsx only adds one more Chart layer (createPreviewLayers, passing the Chart unavailable list); no class, colour or paint change, and BODY09 never mounts MapStage.
  // RF1925-2: MapStage.tsx changes only its failed-Chart state (a translated notice with a reload button replaces the bare span,
  // and the presentation toggle, terrain controls and poster are not rendered while the Chart is failed). BODY09 renders
  // Reports/CatchCards and does not mount MapStage; no CSS, token, catch markup, paint, assertion or threshold changes. Rebind only MapStage.tsx.
  // SC1922-03: MapStage.tsx renders Cancel waypoint through the shared Button and adds the app-presentation--placing modifier class to the stack while a waypoint placement is armed; BODY09 mounts Reports/CatchCards, never MapStage. No catch markup, token or paint change. Rebind only MapStage.tsx.
  // SC1722-20: MapStage's stage section gains only an id (the Skip to map target); BODY09 never mounts MapStage. No paint, catch markup, contrast(), assertion or threshold changes. Rebind only MapStage.tsx.
  // RF2115-5: MapStage.tsx adds a startup loading status paragraph (existing app-stage-note class) and aria-busy on the Chart host; BODY09 renders Reports/CatchCards, never MapStage. No paint, token, assertion or threshold change. Rebind only MapStage.tsx.
  // SCB-12: MapStage stages Chart imagery behind the first brief settlement and delays its first-idle mark.
  // BODY09 mounts Reports/CatchCards directly, never MapStage; its catch markup, styles, paint, contrast(),
  // assertions and thresholds are unchanged. Rebind only MapStage.tsx; this does not grant a BODY09 run.
  // R4-SC-09: MapStage.tsx only imports createSharpStart and seafloorState and passes a `sharp` signal to the Chart's
  // createAerial (aerial preview first, full image later). BODY09 mounts Reports/CatchCards directly, never MapStage;
  // no class, token, catch markup, paint, contrast(), assertion or threshold change. Rebind only MapStage.tsx.
  // R4-SC-09 review fix: the Chart host's aria-busy also covers the aerial preview (aerialSoft) after the first idle;
  // an attribute on the Chart host only, which BODY09 never mounts. Rebind only MapStage.tsx.
  // R4-SC-09-F1c: MapStage.tsx imports seafloorRough and PresentationToggle adds a Chart-only "Rough seafloor" status
  // paragraph on the existing app-stage-note class while the rough seafloor is drawn. BODY09 mounts Reports/CatchCards,
  // never MapStage or PresentationToggle; no CSS, token, class, catch markup, paint, contrast(), assertion or threshold
  // change. Rebind only MapStage.tsx.
  // MB-08: Reports/CatchCards mounts neither the Chart-only depth shading control nor its layer. Rebind only MapStage.tsx.
  // MB-14: MapStage.tsx passes the 3D sky tokens to the stage and adds a 3D-fallback status line and a zoom hint on the existing app-stage-note class; BODY09 mounts Reports/CatchCards, never MapStage. No paint, token, assertion or threshold change. Rebind only MapStage.tsx.
  // MB-14 phone query: MapStage.tsx only reads the phone width query from stage.ts (PHONE_QUERY, below 900 px) for the 3D zoom offer; BODY09 never mounts MapStage. Rebind only MapStage.tsx.
  // MB-11: the Chart legend gains depth-ramp/survey-detail chips; BODY09 mounts Reports/CatchCards, never MapStage. No catch
  // markup, paint, contrast(), assertion or threshold change. Rebind only MapStage.tsx.
  // MSK-2: MapStage only passes the relief look and nearshore flags to the legend; Reports never mounts it. Rebind only MapStage.tsx.
  // Gap 3 (terrain-only regions): MapStage.tsx stops dimming the depth colours when the region has no seafloor publication (a condition, Chart only). BODY09 mounts Reports, never MapStage; no CSS, token or catch markup change. Rebind only the hash.
  // Gap 3 follow-up (held seafloor): MapStage.tsx also stops dimming the depth colours while the region's seafloor publication is held (a condition, Chart only). BODY09 never mounts MapStage; no CSS, token or catch markup change. Rebind only the hash.
  "web/app/MapStage.tsx": "3d68368dd77ec9a85e7b378957812d31bf49d5a2930dc4454f56d13f29771f8a",
  // MGL-15: web/tokens.css adds only map-only roles (--map-*, --hab-*, --mark-ring) with the four habitat classes' own colours; no chrome token, Reports catch colour or backdrop changed.
  // MB-05: light map-only colours and habitat opacity change; Reports catch text and backing do not use these roles.
  // MB-20: only light-theme overlay roles (--flow*, --mpa-fill/line, --swell-0..3, --contrast-1/2) change; Reports catch text and backing do not use them.
  // MB-22 adds Chart-only survey ink, halo and tints; Reports catch paint is unchanged.
  // MB-14 adds the 3D view's --map-sky/--map-horizon/--map-fog in both themes (MAP-DESIGN-LOCK 10.2); Reports catch text and backing do not use them.
  // MB-11: Chart legend colours/layout only (ramp-B chips, survey-detail chips, dim note); Reports catch text and backing do not use them. Rebind only tokens.css.
  // MSK-1 adds only unused --skn-* variables. Reports catch markup, paint and thresholds are unchanged; rebind tokens.css only.
  // MSKL-1 adds only --skl-* declarations unused by Reports; all prior CSS bytes and catch paint are unchanged.
  "web/tokens.css": "ea900e4864cf82b5dcac7876ec9c0d8a31dd3ede3f24eae8ab5718b75045cbd0",
  // SC1407-15: Chart-only planning route factory; Reports/CatchCards never mount MapStage. Paint and assertions unchanged.
  // UXFIX-05: tokens.css only turns the eight --text-* font sizes from px into the same sizes in rem (identical at a 16 px root); no colour, paint, gradient, catch markup, assertion or threshold changes, so BODY09 stays applicable. Rebind web/tokens.css and the check_contrast.mjs surface-source pin only.
  // SC1722-08: ui.css gains one shared a:focus-visible ring and inset map-canvas rings; app.css and plan.css drop duplicate link outlines. Focus paint intentionally
  // changes (panel.css: History scroller 2 px ring and one summary ring; app.css: fleet checkbox ring); unfocused catch text and contrast are unchanged. check_contrast.mjs changes only the appCss surface hash, its comment and moved citations. Rebound from final bytes.
  // UXFIX-04: ui.css folds the shared focus ring onto form controls and tabindex headings and adds a zero-specificity input/select/textarea --line-strong border; the catch sheet has no text field, and focus paint only appears on :focus-visible, so unfocused catch text and contrast are unchanged.
  // UXFIX-03: ui.css also adds the `.ui-scroll-cue[data-more="true"]` bottom-fade mask rule (dialogs and the port list; no catch element carries the class). No paint, token, contrast(), assertion or threshold change. Rebind only ui.css.
  // CI-1: ui.css drops only the tab-bar term from .ui-sheet-body's end padding (layout, no paint); the catch sheet has no sheet. Rebound from the final bytes.
  // M36: ui.css adds only scroll-padding-bottom on .ui-sheet-body, equal to its existing end padding (scroll snap/focus inset, no layout box or paint change); the catch sheet has no sheet. Rebound from the final bytes.
  "web/ui/ui.css": "629c2e3f32f196d0fa11f4e5e22d818699def99237b4cd41217b314267a7392d",  // SC1722-07: ui.css only adds the sheet's --sheet-hidden-offset property, a settled-detent bottom padding and overscroll containment on .ui-sheet-body; the catch sheet has no sheet and no paint changed. #600: only .ui-icon-button min sizes changed; the catch sheet has no icon button. SC2222-06: aria-disabled ui-button rules; no catch button
  // BF-wcag: app.css and panel.css add only 24 px min-height target floors (no paint); app.css merged with SC2222-07.
  // SC-E2E-GREEN: the legend shrinks and scrolls beside a mark-card min height, the phone .app-area row wraps, and the
  // brief's .app-verdict-rules line gets margins, size and the existing .app-mark-regs a link rule; Reports' catch sheet
  // renders none of them. check_contrast.mjs changes only the appCss surface hash and its comment. Both rebound.
  // SC-POPOVER: the desktop legend's basis popovers are placed by anchor positioning so the scrolling legend cannot clip them; no paint changes and
  // Reports' catch sheet renders no legend. check_contrast.mjs changes only the appCss surface hash and its comment. Both rebound.
  // SC2207-11 (first answer styles): app.css appends only a scoped .app-first-answer* block (opaque --panel, token text roles) that the
  // Reports catch sheet never mounts (FirstAnswerLine renders only in the desktop App shell); check_contrast.mjs changes only the appCss
  // surface hash and its comment, with contrast(), pairs, thresholds and line citations untouched. Both rebound from the final bytes.
  // MAPLIVE-1: app.css appends only a scoped .app-preview-head / .app-legend-preview / .app-preview-* block for the owner-only previews; the Reports catch sheet never mounts it. Rebound from the final bytes.
  // SC-PERF-INSTANT-1: app.css appends only a scoped .app-saved 'Last updated' line rule; the Reports catch sheet never mounts it. Rebound from the final bytes.
  // SC-PERF-LAZY-1: app.css only adds the .app-reef-text selector to the existing muted 13px .app-empty/.app-caveat rule for the deferred-reef note; the Reports catch sheet never mounts it, and contrast() is untouched. Rebound from the final bytes.
  // SC-PERF-LAZY-1: check_contrast.mjs changes only its appCss source hash; contrast() is untouched. Rebound.
  // SC-PERF-JUMP-1: app.css appends only layout rules (masthead, target menu width, desktop legend minimum height); no paint; the Reports catch sheet mounts none of them. Rebound from the final bytes.
  // SC1722-07: app.css only adds the phone sheet's --sheet-hidden-offset property to the .app-sheet rules (layout, no paint); the Reports catch sheet never mounts it. Rebound from the final bytes.
  // SC1722-07: check_contrast.mjs changes only its appCss source hash and comment; contrast() is untouched. Rebound.
  // SC1722-06: Limits-only geometry/sticky actions; Reports paint and contrast proof unchanged.
  // RF1925-1: masthead minimum-width only; Reports paint and contrast proof unchanged.
  // SC1722-01: app.css appends only a scoped .app-forecast-failed* block (token text roles) that the Reports catch sheet never mounts; check_contrast.mjs changes only the appCss surface hash and its comment. Rebound from the final bytes.
  // SC1722-19: app.css adds only desktop layout rules (the app scrolls inside itself, the stage clips, a sticky time dock); the Reports catch sheet mounts neither; check_contrast.mjs changes only the appCss hash and its comment. Rebound from the final bytes.
  // RF1935-2: app.css adds only a desktop-only layer-rail preset wrap block and the rail's vertical scroll track (layout, no paint); the Reports catch sheet mounts no rail. Rebound from the final bytes.
  // SC1922-03: app.css adds only a Conditions-header model-family wrap/min-height rule and a pointer-events rule scoped to .app-presentation--placing (the armed placing stack, which Reports never mounts); no paint, backing or catch text changed. check_contrast.mjs changes only the appCss surface hash and its comment. Both rebound.
  // SC1922-08: app.css lets the .app-fresh chip wrap (flex-wrap, max-width) and appends only a [data-refresh-line] wrap rule (no colour change); the Reports catch sheet mounts neither. check_contrast.mjs changes only the appCss surface hash and its comment. Rebound from the final bytes.
  // SC1722-20: app.css appends only a scoped .app-skip-link block (a clipped 1 px anchor at rest, a ringed 44 px panel when focused); the Reports catch sheet mounts no skip link, so no catch paint or backing changes. Rebound from the final bytes.
  // UXFIX-09: app.css adds one tile-basis margin rule scoped to .app-tiles (the brief's tiles; the Reports catch sheet mounts none) and raises the phone .app-top z-index by one (the top strip, not mounted by the catch sheet); no colour, backing or catch paint changed. Rebound from the final bytes.
  // MGL-15: app.css repoints only the two depth-contour legend swatch colours to map tokens; no catch paint or layout changed.
  // SCB-11: app.css changes only the wide-desktop (min-width: 1280px) masthead and command bar layout (fixed two-line place name, flex order, auto margins, a time window minimum width); the Reports catch sheet mounts neither, and no colour, backing or catch paint changed. Rebound from the final bytes.
  // MAIN-RED-5: Chart loading-status hit-testing only; Reports paint/backing and thresholds unchanged.
  // MAIN-RED-7: app.css adds one landscape-phone sheet-footer link spacing rule (the Reports catch sheet mounts no sheet footer); no colour, backing or catch paint changed. Rebound from the final bytes.
  // MB-11: adds only .legend-* / chip rules for the Chart legend; no Reports catch class, colour or backdrop changes. Rebind only app.css.
  // SC2052-02: only the mobile profile chip width rules; no Reports catch paint, backing or threshold changes (layout only). Rebound from the final bytes.
  // R8 t_febd442e (phone status column): only the phone .app-presentation top offset (layout only; the Reports catch sheet mounts no map stage); no catch paint, backing or threshold changes. Rebound from the final bytes.
  // AGE-3645 app.css adds only .map-entry and its descendants. The static entry in dist/app.html
  // is removed before mount in main.tsx and is absent from Reports and CatchCards.
  // K-23: app.css appends one .app-beach-notice rule (coral text over the verdict) and gives the phone sheet a 220 px peek while that notice shows; the Reports catch sheet mounts no verdict, and no catch paint, backing or threshold changes. Rebound from the final bytes.
  // #4899 removes fleet link layout and charter/AIS swatches. Neither paints Reports catch counts or their backing.
  // AGE-9026: app.css only lets the phone profile row (.app-profile) wrap, and keeps it one row in landscape; the Reports
  // catch sheet mounts no profile row, and no catch paint, backing or threshold changes (layout only).
  // AGE-11343: app.css appends, at its end, a minimum height and the panel background for the Updating line above the
  // desktop map (muted on --panel, a pair already held) and a desktop offset for the failed-map notice; no cited line
  // moves and the Reports catch sheet mounts neither. check_contrast.mjs changes only the app.css hash and its comment.
  "web/app/app.css": "935d200a35ce48fd75fbaeff6e40244545740c3d367e92cf940c81df57709833",
  // SCA-479: app.css deletes only the earlier of two byte-identical phone account-trigger blocks (the .app-account[data-top] rules); the surviving copy is unchanged, the Reports catch sheet mounts no account menu, and no catch paint or backing changes. Rebound from the final bytes.
  // SC1407-15: decorative route swatch only; no Reports count paint/backing or threshold change.
  // UXFIX-10: app.css appends only a scoped .app-account[data-top] block (the phone top-card account button: icon size, visually hidden label, open-state colour, z-index while its panel is open); the Reports catch sheet mounts no account menu, so no catch paint or backing changes. Rebound from the final bytes.
  // UXFIX-11: app.css adds only the phone sheet day-chip row pin (.app-sheet-hour); the Reports catch sheet mounts no hour sheet, so no catch paint or backing changes. Rebound from the final bytes.
  // SC-E2E-GREEN: the production style imports Reports now bundles (see HEAD_STYLES/URL_STYLES), pinned as found on main.
  "web/app/plan.css": "ba9af1737062b2a60607521f1a66fa4ea141f8ef09f58d06e357ce8d2bb5f492",
  // AGE-9362: the new rules target only reviewed months and notices in Conditions' SeasonStrip.
  // Reports/CatchCards does not mount that strip; catch markup, paint and contrast assertions are unchanged.
  "web/app/season.css": "e41b9eba5488370376df00a7fbf980f6269c7eaad6c7e88f83092c961aaf094e",
  // SC2037-02: hourly-table.css appends only a scoped .app-hourly-over rule (amber token colour, semibold) for own-limit cell marks; Reports never mounts the hourly table, so no counted paint changes. Rebound from the final bytes.
  "web/app/views/hourly-table.css": "14d186090a621aac5e9b031b0e302b6b4bd61df3a858651dd40dd6316903cde0",
  "web/ui/guard.css": "8e53f065f8f7af23121f7eb346ebeefe571baa21eebf1b6179e27a8b86b74d11",
  // SC2037-04: Brief.tsx imports brief-print.css (only a hidden .app-print-only class and an @media print block; no screen paint); Reports bundles Brief.
  // SC1407-05: brief-print.css adds only .app-hour-guard/.app-hour-settled (display: contents) and .app-hour-updating (muted margin-less line) screen rules plus print-hide rules for the pending dock hour; the Reports catch sheet mounts none of those classes (they wrap the desktop/phone brief verdict), so no counted catch paint changes. Rebound from the final bytes.
  // SCB2222-13: brief-print.css appends only rules inside its existing @media print block (the desktop Plan/Reports overlay prints in normal flow, and its first answer is hidden in print); no screen paint, so no counted Reports catch paint, overlap or backing changes. Rebound from the final bytes.
  "web/brief/brief-print.css": "a1840c3bf5e145c049a55133150c4284325ab9afb068a17d357e5bcfddffd1aa",
  "web/app/views/model-disagreement.css": "c6edfd6e81395b8d5e9fe67e982e399989172765490456f6a28ec036c115b72c",
  // SCB-16: scoped picker rules only; never mounted or requested by Reports.
  "web/region-picker.css": "ebc4fcaed679f3017e83921334f5c9ef5a10e70b7aed04eef6a995a0da75e6af",
  // UXFIX-12: panel.css moves the existing .chart-overflow:focus-visible outline out of its max-width:760px media block so it applies at every width; it paints only on keyboard focus of the history/forecast chart wrappers, never in the Reports catch sheet, so no counted catch paint or contrast changes. Rebound from the final bytes.
  // SCA-317: only the History disclosure target height changes; Reports catch paint is unchanged.
  "packages/coast/panel.css": "8eaf2e7f806030b9c760c2c04cd9e3e232f9e4c56d196fdae005ee6607382e9a",
  "packages/coast/tokens-bridge.css": "8ea4a379a3e516817d4472ad434da797482c4b96e07697aa29269464f433e6d5",
  "web/fonts/dm-sans-latin.woff2": "9fea608a947e67020c33cad9a6fe3d60c54119dfb8cff87768a8117a15ed7543",
  "web/fonts/jetbrains-mono-latin.woff2": "83c005d49d8a6a50474c73a5a36ac0468076e9c4a29da7bdb14995d80560a5be",
  // SC1737-06: Reports adds reopen-only age/failure reloads and loadedAt metadata;
  // CatchCards, ReportsBody, catch markup, styles and paint thresholds are unchanged.
  // SC0922-13: Reports.tsx and catches.ts read the page language (English text, markup, classes and paint are unchanged; catchSheet takes an
  // optional host copy that English never passes). Only these two hashes are rebound.
  // The legacy failed preload now triggers a reload. Serve only its three exact
  // section URLs as 503 below, retaining unavailable sections and the strict
  // unexpected-request guard; catch markup, paint and controls stay unchanged.
  // RF2115-7: Reports.tsx only passes the matching region's zone to its timestamp labels (date-only dates stay UTC); catch markup, paint and contrast are unchanged. Rebound.
  // SC-FEED-DEGRADE-1: EvidenceSection adds a stale-source unavailable message; CatchCards,
  // catch markup, styles, paint, contrast thresholds and fail-closed controls remain unchanged.
  // Region coverage (#3821): EvidenceSection picks a 'no local charter reports for this area' line for an uncovered region (text in the
  // same <p>); CatchCards, catch markup, styles, paint and contrast thresholds are unchanged. Rebind only the hash.
  // AGE-6673: Reports.tsx imports regionInfo from region-info.ts, where it is defined, not through App.tsx. No markup, style, paint or
  // threshold change. Rebind only the hash.
  "web/app/views/Reports.tsx": "2a7ce15f4b56dc0a5974b20f1ff8981941da3b646dd8acd20f82a8792bb4aaa3",
  "web/app/CoastMarkup.tsx": "3d318379ff1194b26f68adadb523db08c21829ff71cf5e7cfe2ac903821f0efc",
  "packages/coast/src/ui/catches.ts": "a25442909c360171a11e5087f629de8cec94a358fc7bff877adce9dffbc0999f",
  "packages/coast/src/counties.ts": "975f2de9b300bf290841cabb061478080b2b61cf44154c83484a2ea9c1851ba2",
  // SC1722-04: explicit load/online retries stay unchanged; untracked commands prevent transport-state feedback in readers. No Reports/CatchCards paint change.
  // SCA-240: coast-data.ts now classifies a malformed or future X-SC-Offline header as invalid (no saved allowance,
  // no live label). Transport/cache-age logic only; no Reports/CatchCards markup, paint or contrast change.
  // SCA-294: coast-data.ts adds an optional onResponse observer called with each bridge response before its body is
  // read (the landing verdict keeps the response provenance). Transport hook only; admission, statuses and cache are
  // unchanged, and no Reports/CatchCards markup, paint or contrast change. Rebound from the final bytes.
  // History freshness now shares its existing 36-hour constant with Data status. Reports admission,
  // CatchCards paint and the contrast assertions are unchanged.
  "web/coast-data.ts": "1616fff7d09feb475116e8c851e63ac97b683dc9a47eabeb336194f54b00d86e",
  // SC2007-02 (Protected areas Try again): check_contrast.mjs changes only the legendTsx surface hash and its
  // comment; Legend.tsx is not a BODY09 input and Reports never mounts the legend. contrast(), the one export this
  // spec reads, assertions and thresholds are untouched. Rebind only check_contrast.mjs. (Kept beside its pin, not in
  // the notes above, so it does not collide with SCJ-7 #1224's notes there.)
  // BF-species-plans-page #1276 (target plan page): Legend.tsx adds only a PlanLink to the density row, so
  // check_contrast.mjs changes only the legendTsx surface hash; Reports never mounts the legend. species.ts adds only
  // optional Plan fields and the plans' reviewedAt date; Masthead.tsx adds a Plan label and icon but lists the same
  // five masthead views, so the Reports masthead is unchanged. contrast(), assertions and thresholds are untouched.
  // All three rebound. Merged with main's SC2222-07 appCss surface hash: rebound to the merged file.
  // BF-wcag: check_contrast.mjs changes only the panelCss/appCss surface hashes and their comments; rebound.
  // BF-sst-fronts: check_contrast.mjs changes only the legendTsx surface hash and its comment (Legend.tsx adds a Temp fronts row
  // in the existing app-legend-note text role); Reports never mounts the legend. Rebind only check_contrast.mjs.
  // SC2207-11: check_contrast.mjs changes only the appCss surface hash and its comment (see the app.css pin above); rebound.
  // SC0922-04: check_contrast.mjs only rebinds the Legend.tsx surface hash and its comment
  // for the private saved-spots row in existing text roles. BODY09 mounts Reports/CatchCards,
  // not the legend; paint, contrast(), assertions and thresholds are unchanged.
  // CI checkbox target-size fix: only the Legend source hash and applicability comment changed; no contrast math or Reports paint changed.
  // SC0452-04 (#1574): check_contrast.mjs changes only the Legend.tsx surface hash,
  // its applicability comment and moved line citations for the coarse-drape notes.
  // BODY09 mounts Reports/CatchCards, never Legend; contrast(), catch paint,
  // backing, assertions and thresholds are unchanged. Rebind only this source.
  // Main-merge reconciliation: both additions retain existing text roles and paint; rebind the combined source only.
  // SC1952-08: check_contrast.mjs changes only the Legend.tsx surface hash (Legend adds the not-yet-reviewed shore note
  // in the existing app-legend-note text role). BODY09 mounts Reports/CatchCards, never Legend; contrast(), catch paint,
  // backing, assertions and thresholds are unchanged. Rebind only this source.
  // SC0707-09: LayerRail.tsx reads its words through the catalogue (labels, Chart-only reasons, Terrain options chrome, grade and base choices)
  // and check_contrast.mjs rebinds only the Legend.tsx surface hash, two line citations and a scope comment. BODY09 mounts Reports/CatchCards, never the
  // rail or Legend; contrast(), catch paint, backing, assertions and thresholds are unchanged. Rebind only these two sources.
  // SC1352-02: LayerRail.tsx shows a note in the page's language when its layer attached catalogue parts (a status string through the same
  // note element and text role); check_contrast.mjs rebinds only the Legend.tsx surface hash, two line citations and a scope comment. BODY09 mounts
  // Reports/CatchCards, never the rail or Legend; contrast(), catch paint, backing, assertions and thresholds are unchanged. Rebind only these two sources.
  // SC1352-03: Currents, Wind and Swell status in the page's language; check_contrast.mjs rebinds only the Legend.tsx surface hash, one line citation and a comment. Rebind only these two sources.
  // SC1352-04: the Protected areas row shows its state in the page's language (copy only); check_contrast.mjs rebinds only the Legend.tsx surface hash and a comment. Rebind only this source.
  // SC1352-05: the Stations note and nearshore-ring words show in the page's language (copy only); check_contrast.mjs rebinds only the Legend.tsx surface hash and a comment. Rebind only this source.
  // SC1352-06: MapStage shows its labels and reasons in the page’s language and the legend’s saved-spots note does too (copy only); BODY09 never mounts MapStage. check_contrast.mjs rebinds only the Legend.tsx surface hash and a comment. Rebind only MapStage.tsx and this source.
  // SC1352-07: the evidence layers' status lines and the fronts basis show in the page's language (copy only); check_contrast.mjs rebinds only the Legend.tsx surface hash, line citations and a comment. Rebind only this source.
  // SCFEAT-FRESH-1: the Legend adds an "Updates: cadence" line per drawn layer (existing app-legend-note text role, copy only); check_contrast.mjs rebinds only the Legend.tsx surface hash and a comment. BODY09 mounts Reports, not the Legend. Rebind only this source.
  // Rebound from the final bytes of scripts/check_contrast.mjs (SCFEAT-FRESH-1 Legend.tsx surface-hash rebind only).
  // SC-TIDAL-1: app.css only appends a scoped .app-entrance* block (token text roles in the Boat brief's run line); check_contrast.mjs rebinds only the
  // appCss surface hash and its comment. BODY09 mounts Reports/CatchCards, never the run line or the legend; contrast(), catch paint, backing,
  // assertions and thresholds are unchanged. Rebind only these two sources.
  // SC1722-06: Limits-only geometry/sticky actions; Reports paint and contrast proof unchanged.
  // RF1925-1: only appCss pin and applicability comment change.
  // SC1722-19: only the appCss pin and applicability comment change.
  // RF1935-2: check_contrast.mjs changes only the appCss surface hash and its comment; contrast() is untouched. Rebound from the final bytes.
  // SC1922-03: only the appCss pin and applicability comment change.
  // SC1922-08: only the appCss pin and applicability comment change.
  // RF2135-5: app.css appends only a landscape-phone top-chrome layout block (flex direction and bases, --app-strip); Reports never mounts the app shell header. check_contrast.mjs changes only the appCss surface hash and its comment; every contrast role and threshold is unchanged. Rebound from the final bytes.
  // RF2135-5 (fix round): app.css also folds duplicate declaration-identical rules (six focus rings, five 44px link targets, two link colours) into their first selector lists to fit the 75000-byte first-load budget; same declarations and selectors, no paint, contrast() or threshold change, and Reports mounts none of them. check_contrast.mjs changes only the appCss hash, shifted line citations and a comment. Both rebound from the final bytes.
  // SC1722-20: check_contrast.mjs changes only the appCss surface hash and its comment; contrast() is untouched. Rebound from the final bytes.
  // UXFIX-09: check_contrast.mjs changes only the appCss surface hash; contrast() is untouched. Rebound from the final bytes.
  // MGL-15: check_contrast.mjs gains the additive habitat CVD gate (new exports and mode) and rebinds the tokens/app surface hashes; contrast() and every legacy check are unchanged.
  // UXFIX-12: check_contrast.mjs changes only the panelCss surface hash and its comment (the .chart-overflow:focus-visible ring leaves its media block); contrast() is untouched. Rebound from the final bytes.
  // SCB-11: check_contrast.mjs changes only the appCss surface hash and its comment; contrast() is untouched. Rebound from the final bytes.
  // MAIN-RED-5: only the appCss surface binding/comment changed; contrast calculations and gates unchanged.
  // MAIN-RED-7: only the appCss surface binding/comment changed; contrast calculations and gates unchanged.
  // MB-05 adds contour checks and rebinds map-only tokens; RF2000-8 corrects selector-to-brace whitespace matching. Contrast calculations and Reports catch assertions are unchanged.
  // MB-20 adds the additive overlay-line gate (checkOverlayLines, 3:1 on --map-water) and rebinds the tokensCss surface hash; contrast() and every existing check are unchanged.
  // SCA-317: checker only rebinds the History target-size stylesheet hash; contrast math is unchanged.
  // MB-22 rebinds only the tokensCss surface hash. BODY09 paint, contrast logic and assertions are unchanged.
  // MAP-SOURCES-PAGE-1: only the legendTsx surface hash and its comment change; contrast math and gates unchanged.
  // MB-11: contrast check gains the legend chip/panel pairs only; no existing pair, assertion or threshold changes. Rebind only check_contrast.mjs.
  // MSK-1: only tokensCss source digest/comment changed in the checker; no contrast logic changed.
  // MSK-2: only the legendTsx surface hash and its comment changed; contrast() untouched. Rebound from the final bytes.
  // MSKL-1: only the tokensCss surface hash and applicability comment changed; contrast() and all gates are unchanged.
  // SC2052-02: check_contrast.mjs changes only the appCss surface hash and its comment; contrast() is untouched. Rebound from the final bytes.
  // M41: check_contrast.mjs changes only the legendTsx surface hash and its comment (Legend.tsx names a failed depth-shading overlay in its unavailable line by rail name, copy only); contrast(), every gate and every threshold are unchanged, the Reports catch flow never mounts the Legend, and the unmodified-backing negative control is untouched. Rebound from the final bytes.
  // Gap 3 (terrain-only regions): check_contrast.mjs changes only the legendTsx surface hash and its comment (Legend.tsx hides the dimmed-depth note when the region has no seafloor publication; condition only, no paint); contrast() and every gate are unchanged. Rebound from the final bytes.
  // Gap 1 (survey key): check_contrast.mjs changes only the legendTsx surface hash and its comment (Legend.tsx lists only the survey classes the loaded file carries; existing chip markup, no paint); contrast() and every gate are unchanged. Rebound from the final bytes.
  // Gap 3 follow-up (held seafloor): check_contrast.mjs changes only the legendTsx surface hash and its comment (Legend.tsx also hides the dimmed-depth note while the region's seafloor publication is held; condition only, no paint); contrast() and every gate are unchanged. Rebound from the final bytes.
  // R8 t_961a3328 (legend warning first): check_contrast.mjs changes only the legendTsx surface hash and its comment (Legend.tsx moves the existing not-for-navigation line from the legend's foot to under its title; same text, classes and backing); the Reports catch flow never mounts the Legend, and contrast() and every gate are unchanged. Rebound from the final bytes.
  // R8 t_febd442e (phone status column): check_contrast.mjs changes only the appCss surface hash and its comment (app.css moves only the phone .app-presentation top offset); contrast() and every gate are unchanged. Rebound from the final bytes.
  // AGE-2481 (phone Look for face): check_contrast.mjs changes only the appCss surface hash and its comment (app.css adds only the scoped .app-rail-look/.app-rail-pick/.app-rail-face rules on existing text roles); contrast() and every gate are unchanged. Rebound from the final bytes.
  // AGE-3645 changes only the appCss binding and its applicability note. The contrast
  // calculation, rendered catch input, assertions and thresholds remain unchanged.
  // K-23: check_contrast.mjs changes only the appCss surface hash and its comment; contrast() and every gate are unchanged. Rebound from the final bytes.
  // #4899 only rebinds app.css and Legend.tsx in the surface proof; contrast() and thresholds are unchanged.
  "scripts/check_contrast.mjs": "31fbbf70ba8b427ce7e74788f5bd39ac13e4257cfc53a4c78485f2f9697af6c8",
  // SC1407-15: only appCss/Legend surface hashes, shifted citations and applicability comments change; contrast() and all gates unchanged.
  // SCA-479: check_contrast.mjs changes only the appCss surface hash and its comment; contrast() is untouched. Rebound from the final bytes.
  // UXFIX-10: check_contrast.mjs changes only the appCss surface hash and its comment; contrast() is untouched. Rebound from the final bytes.
  // UXFIX-05: check_contrast.mjs also pins the new tokensCss hash; contrast() is untouched. Rebound from the final bytes.
  // UXFIX-11 (merged on top of UXFIX-05): the appCss surface hash changes as well; contrast() is untouched. Rebound from the merged bytes.
  // Dependabot #1879 (npm-minor-and-patch, 7 updates; supersedes the #1420 note): package.json and pnpm-lock.yaml change only dependency pins
  // (@simplewebauthn/server 14.1.0, hono 4.13.17, preact 11.2.0, suncalc 2.1.2, @cloudflare/workers-types 5.20261107.1,
  // @playwright/test 1.65.0, vite 8.3.6, plus transitive lockfile entries). The BODY09 bundle still
  // renders Reports with preact from these pins, but no CSS, token, font or catch markup source changes; the
  // measured colours come from the pinned styles above. Reports never mounts MapStage, so maplibre-gl and three
  // are not loaded. contrast(), assertions and thresholds are untouched. Rebind only these two.
  // #2490: dependency versions and lockfile resolutions changed; BODY09 still
  // bundles and measures the real Reports paint with unchanged inputs and gates.
  // Rebind both manifests and rerun the rendered contrast and fail-closed controls.
  // SCA-026: The dev-only esbuild advisory override changes no contrast or catch-sheet inputs.
  // Dependabot #3710 (npm-minor-and-patch, 3 updates: hono 4.13.19, maplibre-gl 6.19.0, @cloudflare/workers-types 5.20261121.1,
  // plus transitive maplibre entries): only dependency pins change. BODY09 renders Reports with preact; hono is server-only,
  // workers-types is type-only and Reports never mounts MapStage, so maplibre-gl is not loaded. No CSS, token, font or catch
  // markup input changes; contrast(), assertions and thresholds are untouched. Rebind only these two.
  // #3824 (fast local check): package.json gains only the "check:fast" script line; no dependency, CSS, token, font or
  // catch markup input changes and pnpm-lock.yaml is untouched; contrast(), assertions and thresholds unchanged. Rebind package.json only.
  // #3948 (class probes): package.json gains only the "check:probes" script line and check:fast runs it first; no
  // dependency, CSS, token, font or catch markup input changes and pnpm-lock.yaml is untouched. Rebind package.json only.
  // AGE-728: Dry-park clipping adds map-only dependencies, lazy-loaded by the basemap tile protocol.
  // BODY09 never mounts MapStage; its reports renderer, CSS, tokens, fonts and contrast assertions are unchanged.
  // #4581: Rebind the dependency refresh and regenerated pnpm lock; catch markup source, styles and contrast assertions are untouched.
  // AGE-5035 (#4584 lost the override): package.json only drops its "pnpm" overrides block, moved verbatim to
  // pnpm-workspace.yaml; no dependency pin changes and pnpm-lock.yaml is untouched. Rebind package.json only.
  // AGE-9387 (#4809): update the build, type and browser tools only. The catch markup, reviewed
  // CSS, thresholds and negative controls are unchanged; apply the same check to the rebuilt output.
  "package.json": "b3e7c66bac40820d318d10b92246fe30d32bdc38c79a94ff78ed9fc70f87aa56",
  "pnpm-lock.yaml": "cf4d35c10f5691f584fb474dce99ddd6871be747ef48cb84abba7c33314fb7e1",
  "e2e/coast-report-fixture.ts": "2746e2ac1ff9fbce2a96925a7088180e682060e79dfb1330efea4ac0e2ca65c1"
};
function qualifiedInputs() {
  const actual = Object.fromEntries(INPUTS.map(p => [p, hash(read(p))]));
  expect(Object.fromEntries(Object.keys(REVIEWED_SOURCE_INPUTS).map(p => [p,actual[p]])),
    'reviewed source bindings; changed final source requires applicability review').toEqual(REVIEWED_SOURCE_INPUTS);
  const path = process.env.P04_BODY09_INPUT_MANIFEST;
  if (path) {
    const expected = JSON.parse(readFileSync(path, 'utf8')) as Record<string,string>;
    expect(Object.keys(expected).sort()).toEqual([...INPUTS].sort());
    expect(actual, 'operator sealed exact final fixture/resource inputs').toEqual(expected);
  }
  return {manifestPath: path ?? null, manifestSha256: path ? hash(readFileSync(path)) : null, inputs: actual};
}
const urlImports: Plugin = {name: 'p04-production-url-assets', setup(b) {
  b.onResolve({filter: /\?url$/}, args => ({path: resolve(args.resolveDir, args.path.replace(/\?url$/, '')), namespace: 'p04-url'}));
  b.onLoad({filter: /.*/, namespace: 'p04-url'}, args => {
    const p = relative(ROOT, args.path).replaceAll('\\', '/');
    if (!STYLES.includes(p)) throw Error('Unqualified production URL asset ' + p);
    return {contents: `export default ${JSON.stringify('/' + p)};`, loader: 'js'};
  });
  // A plain production style import (Vite links it in the head): only qualified HEAD_STYLES, which the host page links.
  b.onLoad({filter: /\.css$/}, args => {
    const p = relative(ROOT, args.path).replaceAll('\\', '/');
    if (!HEAD_STYLES.includes(p)) throw Error('Unqualified production style import ' + p);
    return {contents: '', loader: 'js'};
  });
  // Same deferred renderer seam as existing Reports/coast-markup fixtures.
  // Reports never mounts either GPU factory. Fail if either is actually requested.
  b.onResolve({filter: /^\.\/(?:map\/)?(?:terrain|maplibre)\.js$/}, args => ({path: args.path, external: true}));
}};
async function productionBundle() {
  const result = await build({stdin: {resolveDir: ROOT, loader: 'tsx', contents: `
    import {h, render} from 'preact';
    import {Reports, reportsData} from './web/app/views/Reports.tsx';
    import {coastData, coastReport} from './web/coast-data.ts';
    import {region, profile, species, configureStore, startURLSync} from './web/state.ts';
    window.mountP04Reports = async () => {
      configureStore({v2:true,storage:null});startURLSync();
      const now = new Date(${JSON.stringify(NOW.toISOString())});
      if(region.value !== 'morro-bay' || profile.value !== 'boat' || species.value !== 'lingcod') throw Error('Wrong Reports URL state');
      reportsData.value = {key: 'morro-bay:lingcod', data: {evidence:null,
        discussions:{status:'unavailable', candidates:[], checkedQueries:0, totalQueries:0}, watch:null, charters:null}};
      coastData.setPlace({regionId:'morro-bay', point:{latitude:35.34,longitude:-120.97},
        localAreas:[{id:'estero-bay',bounds:[-122,34,-120,36]}], profile:'boat',target:'lingcod',at:now});
      await coastData.load('report');
      if(!coastReport.value) throw Error('Synthetic report was not admitted by the real coast client');
      render(h(Reports,{now}), document.getElementById('mount'));
      window.p04ReportGeneratedAt = coastReport.value.data.generatedAt;
    };`},
    bundle: true, write: false, metafile: true, format: 'iife', platform: 'browser',
    logLevel: 'silent', jsx: 'automatic', jsxImportSource: 'preact', plugins: [urlImports],
  });
  const moduleInputs = Object.fromEntries(Object.keys(result.metafile!.inputs)
    .filter(p => p !== '<stdin>' && !p.startsWith('p04-url:'))
    .map(p => [p, hash(readFileSync(resolve(ROOT, p)))]));
  return {script: result.outputFiles[0]!.text, moduleInputs};
}

// Entire DOM/ancestor and hit-test audit is re-used for controls. Unsupported
// paint/occlusion fails closed; it is never discarded as a sample to make green.
async function audit(row: Locator) {
  return row.evaluate(element => {
    const dd = element.querySelector('dd')!, bar = element.querySelector<HTMLElement>('.catch-bar')!;
    const shadow = element.getRootNode() as ShadowRoot, host = shadow.host as HTMLElement;
    const rect = (e: Element) => {const b = e.getBoundingClientRect(); return {x:b.x,y:b.y,width:b.width,height:b.height,right:b.right,bottom:b.bottom};};
    const rgba = (colour: string) => {const canvas = document.createElement('canvas');canvas.width=canvas.height=1;
      const c=canvas.getContext('2d')!;c.fillStyle=colour;c.fillRect(0,0,1,1);return [...c.getImageData(0,0,1,1).data];};
    const token = (name: string) => rgba(getComputedStyle(host).getPropertyValue(name).trim());
    const composedParent = (e: Element): Element | null => e.parentElement ?? ((e.getRootNode() as ShadowRoot).host ?? null);
    const describe = (e: Element) => e.tagName.toLowerCase() + (e.className ? '.' + String(e.className).trim().replaceAll(' ', '.') : '');
    const issues: string[] = [], chain: Record<string, string>[] = [];
    const ancestors = new Set<Element>();
    for (let node: Element | null = dd; node; node = composedParent(node)) {
      ancestors.add(node);
      const s = getComputedStyle(node);
      const p = {element:describe(node), color:s.color, background:s.backgroundColor, image:s.backgroundImage,
        opacity:s.opacity, filter:s.filter, backdropFilter:s.backdropFilter, mixBlendMode:s.mixBlendMode,
        transform:s.transform, visibility:s.visibility, display:s.display, textShadow:s.textShadow,
        clipPath:s.clipPath, maskImage:s.maskImage, overflow:s.overflow, zIndex:s.zIndex};
      chain.push(p);
      if (s.opacity !== '1' || s.filter !== 'none' || s.backdropFilter !== 'none' || s.mixBlendMode !== 'normal' || s.transform !== 'none'
        || s.visibility !== 'visible' || s.display === 'none' || s.clipPath !== 'none' || s.maskImage !== 'none') issues.push('unsupported_ancestor:' + describe(node));
      if (s.textShadow !== 'none') issues.push('text_shadow:' + describe(node));
      if (s.backgroundImage !== 'none') issues.push('unexpected_ancestor_background:' + describe(node));
      for (const pseudo of ['::before','::after']) {
        const ps = getComputedStyle(node, pseudo);
        if (ps.content !== 'none' && ps.content !== 'normal' && ps.display !== 'none') issues.push('unqualified_pseudo:' + describe(node) + pseudo);
      }
    }
    const sheets = [...shadow.querySelectorAll<HTMLLinkElement>('link[rel="stylesheet"]')].map(l => ({href:l.href, loaded:!!l.sheet,disabled:l.disabled}));
    if (sheets.length !== 2 || sheets.some(l => !l.loaded || l.disabled) || !sheets.some(l => l.href.endsWith('/packages/coast/panel.css'))
      || !sheets.some(l => l.href.endsWith('/packages/coast/tokens-bridge.css'))) issues.push('bridge_or_panel_not_loaded');
    if (host.dataset.coastTheme !== 'tokens') issues.push('missing_token_optin');
    const ds=getComputedStyle(dd), rs=getComputedStyle(element), bs=getComputedStyle(bar);
    const foreground=rgba(ds.color), panel=token('--panel'), mint=token('--mint');
    if (foreground.join() !== mint.join()) issues.push('count_foreground_not_mint');
    if (rgba(rs.backgroundColor).join() !== panel.join() || panel[3] !== 255) issues.push('row_background_not_opaque_panel');
    if (ds.backgroundImage !== 'none' || rgba(ds.backgroundColor)[3] !== 0) issues.push('unqualified_dd_background');
    // Browser resolves the declared production gradient against the actual host tokens.
    const probe=document.createElement('i');probe.style.cssText='position:absolute;left:-10000px;';
    probe.style.backgroundImage='linear-gradient(90deg in srgb, var(--coast-mint-wash), var(--coast-panel))';
    shadow.append(probe);const expectedGradient=getComputedStyle(probe).backgroundImage;probe.remove();
    if (expectedGradient === 'none' || bs.backgroundImage !== expectedGradient) issues.push('gradient_cascade_mismatch');
    if (bs.opacity !== '1' || bs.filter !== 'none' || bs.mixBlendMode !== 'normal' || bs.transform !== 'none' || bs.backdropFilter !== 'none') issues.push('unsupported_bar_paint');
    if (bs.display === 'none' || bs.visibility !== 'visible') issues.push('bar_hidden');
    if (bs.position !== 'absolute' || bs.zIndex !== 'auto' || ds.position !== 'relative' || ds.zIndex !== 'auto'
      || !(bar.compareDocumentPosition(dd) & Node.DOCUMENT_POSITION_FOLLOWING) || rs.overflow !== 'hidden') issues.push('unqualified_paint_order');
    if (!document.fonts.check('12px "JetBrains Mono"') || !ds.fontFamily.includes('JetBrains Mono')) issues.push('count_font_unloaded');
    const range=document.createRange();range.selectNodeContents(dd);const text=range.getBoundingClientRect();
    const boxes={row:rect(element),dd:rect(dd),bar:rect(bar),text:{x:text.x,y:text.y,width:text.width,height:text.height,right:text.right,bottom:text.bottom}};
    const deep = (x:number,y:number) => {let e=document.elementFromPoint(x,y);while(e?.shadowRoot){const next=e.shadowRoot.elementFromPoint(x,y);if(!next||next===e)break;e=next;}return e;};
    const hits=[];
    for (const fx of [.1,.5,.9]) for (const fy of [.2,.5,.8]) {
      const x=text.x+text.width*fx,y=text.y+text.height*fy,top=deep(x,y);
      const ok=!!top&&(top===dd||dd.contains(top));hits.push({x,y,top:top?describe(top):null,ok});if(!ok)issues.push('count_occluded');
    }
    if (text.width <= 0 || text.height <= 0 || text.x < 0 || text.y < 0 || text.right > innerWidth || text.bottom > innerHeight) issues.push('count_outside_viewport');
    // Geometry also catches pointer-events:none overlays that hit-testing alone cannot see.
    const overlaps: Record<string,unknown>[]=[];
    const visit=(root:Document|ShadowRoot) => {
      for(const e of root.querySelectorAll('*')) {
        if(e.shadowRoot)visit(e.shadowRoot);
        if(ancestors.has(e)||dd.contains(e)||e===bar)continue;
        const b=e.getBoundingClientRect(),s=getComputedStyle(e);
        if(s.display==='none'||s.visibility!=='visible'||Number(s.opacity)===0)continue;
        if(Math.min(b.right,text.right)<=Math.max(b.left,text.left)||Math.min(b.bottom,text.bottom)<=Math.max(b.top,text.top))continue;
        const painted=rgba(s.backgroundColor)[3]!==0||s.backgroundImage!=='none'||!!e.textContent?.trim()||e instanceof SVGElement||['IMG','CANVAS','VIDEO'].includes(e.tagName);
        if(painted){overlaps.push({element:describe(e),box:rect(e),background:s.backgroundColor,image:s.backgroundImage,opacity:s.opacity,pointerEvents:s.pointerEvents,zIndex:s.zIndex});issues.push('unexpected_overlap');}
      }
    };
    visit(document);
    const overlap=Math.max(0,Math.min(boxes.bar.right,text.right)-Math.max(boxes.bar.x,text.x));
    return {issues:[...new Set(issues)],text:dd.textContent,theme:document.documentElement.dataset.theme,
      foreground,panel,mint,gradient:bs.backgroundImage,expectedGradient,barComputed:{position:bs.position,zIndex:bs.zIndex,opacity:bs.opacity,filter:bs.filter},
      rowComputed:{overflow:rs.overflow,borderRadius:rs.borderRadius},countComputed:{font:ds.font,color:ds.color,position:ds.position,zIndex:ds.zIndex},
      boxes,textBarOverlapFraction:overlap/text.width,ancestors:chain,hitTests:hits,overlaps,sheets};
  });
}
async function evidence(page: Page, row: Locator, info: TestInfo, name: string) {
  await row.scrollIntoViewIfNeeded();
  await expect(row.locator('dd')).toBeVisible();
  const before=await audit(row);
  expect(before.issues, name + ' paint and visibility contract').toEqual([]);
  // Viewport screenshots and getBoundingClientRect share CSS-pixel coordinates.
  const viewport=page.viewportSize();
  expect(viewport, name+' configured viewport is required').not.toBeNull();
  const layout=await page.evaluate(()=>({width:innerWidth,height:innerHeight,scale:visualViewport?.scale??null}));
  expect({width:layout.width,height:layout.height}, name+' layout coordinates equal capture viewport').toEqual(viewport);
  expect(layout.scale, name+' no mobile shrink-to-fit or pinch zoom').toBe(1);
  const visible=await page.screenshot({scale:'css',animations:'disabled'});
  const visiblePixels=pngPixels(visible);
  expect({width:visiblePixels.width,height:visiblePixels.height}, name+' visible PNG uses viewport CSS pixels').toEqual(viewport);
  await info.attach(name+'-visible',{body:visible,contentType:'image/png'});
  // Observe the actual backing behind the glyph bounds. Only glyph colour is
  // temporarily transparent; no backing, gradient, layout or ancestor is replaced.
  const style=await row.locator('dd').getAttribute('style');
  let backing: Buffer;
  try {
    await row.locator('dd').evaluate(e => (e as HTMLElement).style.setProperty('color','transparent','important'));
    backing=await page.screenshot({scale:'css',animations:'disabled'});
  } finally {
    await row.locator('dd').evaluate((e,original) => {if(original===null)e.removeAttribute('style');else e.setAttribute('style',original);},style);
  }
  const after=await audit(row);
  expect(after, name+' exact restored production paint').toEqual(before);
  const text=before.boxes.text;
  const backingPixels=pngPixels(backing!);
  expect({width:backingPixels.width,height:backingPixels.height}, name+' backing PNG uses viewport CSS pixels').toEqual(viewport);
  const measured=backingContrast(backing!,before.foreground,{x:text.x,y:text.y,width:text.width,height:text.height});
  await info.attach(name+'-glyph-free-backing',{body:backing!,contentType:'image/png'});
  await info.attach(name+'-computed-and-pixels',{body:JSON.stringify({before,after,viewport,
    visibleSha256:hash(visible),backingSha256:hash(backing!),measured,
    method:'Primary image is real production UI; secondary image temporarily clears dd glyph colour only, then exact computed state is restored. Ratios use computed opaque foreground and every whole backing pixel beneath text rectangle.'},null,2),contentType:'application/json'});
  expect(measured.samples).toBeGreaterThan(0);
  expect(measured.minimum, name+' actual backing-pixel contrast').toBeGreaterThanOrEqual(4.5);
  // Independent meaningful failure control for the reused ratio helper, not a proof rerun.
  const same=measured.backgrounds[0]!.colour;
  const matching=[1,3,5].map(i=>parseInt(same.slice(i,i+2),16)).concat(255);
  expect(backingContrast(backing!,matching,{x:text.x,y:text.y,width:text.width,height:text.height}).minimum, 'foreground=actual backing must fail4.5').toBe(1);
  return before;
}

test('BODY09 real Reports counts: light/dark paint, overlap, backing and fail-closed controls', async ({page,browser},info) => {
  const bindings=qualifiedInputs(), {script,moduleInputs}=await productionBundle();
  const report=coastReportFixture(NOW.getTime());
  report.catches=report.catches.slice(0,1);
  report.catches[0]!.species=[{name:'Synthetic full bar',count:100,disposition:'reported'},
    {name:'Synthetic partial bar',count:25,disposition:'reported'},{name:'Synthetic zero bar',count:0,disposition:'reported'}];
  const unexpected: string[]=[], errors:string[]=[], served:Record<string,string>={};
  const reloadPaths = ['feeds/data/recent-intel.json', 'feeds/data/regions/morro-bay/latest.json', '__p04/data/coasts.json'];
  const reloadRequests: string[] = [];
  page.on('pageerror',e=>errors.push(String(e)));
  await page.clock.setFixedTime(NOW);
  // Every request is handled here before any server/provider; no Worker is started by the dedicated config.
  await page.route('**/*',route=>{
    const url=new URL(route.request().url()),path=url.pathname.slice(1);
    if(url.origin!==ORIGIN){unexpected.push(url.href);return route.abort('blockedbyclient');}
    if(path==='__p04/')return route.fulfill({contentType:'text/html',body:`<!doctype html><html lang="en" data-theme="dark"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover"><title>BODY09 production Reports</title>${HEAD_STYLES.map(p=>`<link rel="stylesheet" href="/${p}">`).join('')}<style>#mount{padding:16px;max-width:760px;margin:0 auto;}</style></head><body><main id="mount"></main><script src="/__p04/host.js"></script></body></html>`});
    if(path==='__p04/host.js'){served[path]=hash(script);return route.fulfill({contentType:'text/javascript',body:script});}
    if(path==='api/coast/report'){served[path]=hash(JSON.stringify(report));return route.fulfill({json:report});}
    if(reloadPaths.includes(path)){reloadRequests.push(path);return route.fulfill({status:503,json:{error:'Synthetic unavailable Reports section'}});}
    if([...STYLES,...FONTS].includes(path)){const body=read(path);served[path]=hash(body);return route.fulfill({body,contentType:path.endsWith('.css')?'text/css':'font/woff2'});}
    unexpected.push(url.href);return route.abort('blockedbyclient');
  });
  await page.goto(ORIGIN+'/__p04/?region=morro-bay&view=reports&profile=boat&target=lingcod');
  await page.evaluate(()=> (window as unknown as {mountP04Reports():Promise<void>}).mountP04Reports());
  const host=page.locator('.app-reports [data-renderer="catchSheet"]');
  const rows=host.locator('.catch-counts > div');
  await expect(rows).toHaveCount(3);
  await expect(rows.locator('dd')).toHaveText(['100','25','0']);
  const results:unknown[]=[];
  for(const theme of ['dark','light']) {
    await page.evaluate(theme=>{document.documentElement.dataset.theme=theme;},theme);
    await expect.poll(()=>host.evaluate(e=>{const links=[...e.shadowRoot!.querySelectorAll<HTMLLinkElement>('link')];return links.length===2&&links.every(l=>!!l.sheet&&!l.disabled);})).toBe(true);
    await page.evaluate(async()=>{await document.fonts.load('15px "DM Sans"');await document.fonts.load('12px "JetBrains Mono"');await document.fonts.ready;});
    for(const [i,kind] of ['full','partial','zero'].entries()) {
      const got=await evidence(page,rows.nth(i),info,`${theme}-${kind}`);
      expect(got.theme).toBe(theme);
      if(kind==='full')expect(got.textBarOverlapFraction).toBeGreaterThan(.99);
      else expect(got.textBarOverlapFraction).toBe(0);
      if(kind==='partial')expect(got.boxes.bar.width).toBeGreaterThan(0);
      if(kind==='zero')expect(got.boxes.bar.width).toBe(0);
      results.push({theme,kind,foreground:got.foreground,panel:got.panel});
    }
    await info.attach(theme+'-reports-visible',{body:await page.screenshot({fullPage:true,scale:'css',animations:'disabled'}),contentType:'image/png'});
  }
  expect((results[0] as {foreground:number[]}).foreground).not.toEqual((results[3] as {foreground:number[]}).foreground);
  // Controls are mutations after primary evidence, restored in finally; never count as production passes.
  const controls=[];
  await rows.first().scrollIntoViewIfNeeded();
  await host.evaluate(e=>{e.shadowRoot!.querySelector<HTMLLinkElement>('link[href$="tokens-bridge.css"]')!.disabled=true;});
  try {const got=await audit(rows.first());expect(got.issues).toContain('bridge_or_panel_not_loaded');controls.push({id:'missing-bridge',issues:got.issues});}
  finally {await host.evaluate(e=>{e.shadowRoot!.querySelector<HTMLLinkElement>('link[href$="tokens-bridge.css"]')!.disabled=false;});}
  await expect.poll(async()=> (await audit(rows.first())).issues).toEqual([]);
  await rows.first().locator('dd').evaluate(e=>(e as HTMLElement).style.setProperty('color','var(--coast-panel)','important'));
  try {const got=await audit(rows.first());expect(got.issues).toContain('count_foreground_not_mint');controls.push({id:'cascade-mismatch',issues:got.issues});}
  finally {await rows.first().locator('dd').evaluate(e=>e.removeAttribute('style'));}
  await host.evaluate(e=>(e as HTMLElement).style.opacity='.5');
  try {const got=await audit(rows.first());expect(got.issues.some(s=>s.startsWith('unsupported_ancestor:'))).toBe(true);controls.push({id:'ancestor-opacity',issues:got.issues});}
  finally {await host.evaluate(e=>e.removeAttribute('style'));}
  const box=await rows.first().locator('dd').boundingBox();expect(box).not.toBeNull();
  await page.evaluate(b=>{const e=document.createElement('div');e.id='p04-control-overlay';e.style.cssText=`position:fixed;left:${b!.x}px;top:${b!.y}px;width:${b!.width}px;height:${b!.height}px;background:black;z-index:2147483647;`;document.body.append(e);},box);
  try {const got=await audit(rows.first());expect(got.issues).toContain('count_occluded');controls.push({id:'overlay',issues:got.issues});}
  finally {await page.locator('#p04-control-overlay').evaluate(e=>e.remove());}
  expect((await audit(rows.first())).issues).toEqual([]);
  expect(errors,'uncaught errors').toEqual([]);
  expect(reloadRequests.sort(), 'failed preloaded sections are read again exactly once').toEqual([...reloadPaths].sort());
  expect(unexpected,'no unstubbed/server/provider/GPU requests').toEqual([]);
  for(const p of [...STYLES,...FONTS].filter(p=>!UNREQUESTED_STYLES.includes(p)))expect(served[p],p+' actually served exact bytes').toBe(bindings.inputs[p]);
  for(const p of UNREQUESTED_STYLES)expect(served[p],p+' is bundled as a URL only and never requested by Reports').toBeUndefined();
  await info.attach('provenance-and-controls',{body:JSON.stringify({bindings,moduleInputs,bundleSha256:hash(script),served,
    gitHead:execFileSync('git',['rev-parse','HEAD'],{cwd:ROOT,encoding:'utf8'}).trim(),
    gitTree:execFileSync('git',['rev-parse','HEAD^{tree}'],{cwd:ROOT,encoding:'utf8'}).trim(),
    runtime:process.version,browser:browser.version(),project:info.project.name,viewport:page.viewportSize(),
    date:NOW.toISOString(),url:page.url(),reportSha256:hash(JSON.stringify(report)),results,controls,
    scope:'Actual production Reports/CatchCards/CoastMarkup/catchSheet in a finite local route host, not full map/shell/GPU/native or legacy fallback acceptance.'},null,2),contentType:'application/json'});
});
