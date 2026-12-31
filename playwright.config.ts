// Browser tests (P4-09a): Playwright + axe against the built site served by
// `wrangler dev` (e2e/serve.mjs). Two viewports: a phone (390×844) and a
// laptop (1280×800). Run `pnpm build && pnpm e2e`.
// `E2E_REUSE=1` reuses a server already on `E2E_PORT` (only when you started it from this checkout).
//
// Browser: CI installs Playwright's Chromium (`npx playwright install
// chromium`). Where that download is not possible, set PW_CHROMIUM to a
// Chromium binary; if unset, an existing /opt/pw-browsers/chromium-*/ build
// is used when Playwright's own is missing (local sandboxes only).
import {existsSync, readFileSync, readdirSync} from 'node:fs';
import {defineConfig, devices} from '@playwright/test';
import {registry} from './scripts/e2e-flakes.mjs';

// Invalid or unowned quarantine entries must fail before any browser test runs.
registry();

const port = process.env.E2E_PORT || '8787';
function localChromium(): string | undefined {
  if (process.env.PW_CHROMIUM) return process.env.PW_CHROMIUM;
  if (process.env.CI) return undefined;
  const dir = '/opt/pw-browsers';
  if (!existsSync(dir)) return undefined;
  const found = readdirSync(dir).filter(n => /^chromium-\d+$/.test(n)).sort().reverse()
    .map(n => `${dir}/${n}/chrome-linux/chrome`).find(p => existsSync(p));
  return found;
}
const executablePath = localChromium();

// Specs that open only the old map app. A pull request that changes nothing but the new app leaves them out
// (scripts/ci_select.py, old_app). `main` and the nightly run never do; a spec missing here always runs.
const oldApp: string[] = JSON.parse(readFileSync(new URL('e2e/old-app.json', import.meta.url), 'utf8'));

export default defineConfig({
  testDir: 'e2e',
  testIgnore: process.env.E2E_OLD_APP === 'false' ? oldApp.map(name => `**/e2e/${name}`) : [],
  outputDir: 'test-results/e2e',
  fullyParallel: true,
  workers: process.env.CI ? 4 : 3,
  // Only the bounded @flaky describe in flaky.tsv overrides this to two.
  retries: 0,
  timeout: 60_000,
  expect: {timeout: 15_000},
  forbidOnly: !!process.env.CI,
  // Built output is loaded as built. Playwright would otherwise put each file a test imports through Babel, and the
  // generated card-type.mjs (200 kB, imported by the guest front door) overflows the stack there at random (J251).
  build: {external: ['**/dist/**']},
  reporter: process.env.CI ? [['list'], ['github'], ['json', {outputFile: 'test-results/e2e-run.json'}]] : [['list'], ['json', {outputFile: 'test-results/e2e-run.json'}]],
  globalTeardown: './e2e/axe-summary.ts',
  use: {
    baseURL: `http://localhost:${port}`,
    timezoneId: 'America/Los_Angeles',
    locale: 'en-US',
    // MB-04: Auto theme follows the OS scheme, and Playwright emulates `light` by default.
    // Keep this suite on the dark theme it was written and gated for. Light-theme e2e/axe
    // coverage arrives with the light overlay and restyle cards (MB-20, MB-21).
    colorScheme: 'dark',
    trace: 'retain-on-failure',
    // Service workers would answer requests the tests' routing cannot see;
    // only the offline test turns them on.
    serviceWorkers: 'block',
    screenshot: 'only-on-failure',
    launchOptions: executablePath ? {executablePath} : {},
  },
  projects: [
    {name: 'phone', use: {...devices['Desktop Chrome'], viewport: {width: 390, height: 844}, hasTouch: true, isMobile: true}},
    {name: 'laptop', use: {...devices['Desktop Chrome'], viewport: {width: 1280, height: 800}}},
    // UXFIX-12: five more sizes (`E2E_WIDE=1` in ci.yml's e2e step, set for every event: CI-2, CI-PARITY-1). They run just the specs that take
    // the project size (e2e/fixtures.ts wideViewport), not the whole suite. A pull request and main run the same projects:
    // main must never run a test a pull request cannot run (one exception: oldApp above).
    ...(process.env.E2E_WIDE === '1' ? ([
      ['phone-small', 360, 640, true], ['phone-land', 844, 390, true], ['tablet', 768, 1024, true],
      ['laptop-1024', 1024, 768, false], ['laptop-1366', 1366, 768, false],
    ] as const).map(([name, width, height, touch]) => ({
      name, testMatch: /(net-faults|wcag-views|v2-dialog-fit|v2-sheet-reach|v2-desktop-fit)\.spec\.ts$/,
      use: {...devices['Desktop Chrome'], viewport: {width, height}, hasTouch: touch, isMobile: touch},
    })) : []),
  ],
  webServer: {
    command: 'node e2e/serve.mjs',
    url: `http://localhost:${port}/api/health`,
    reuseExistingServer: !process.env.CI && process.env.E2E_REUSE === '1',
    timeout: 120_000,
    stdout: 'ignore',
    stderr: 'pipe',
  },
});
