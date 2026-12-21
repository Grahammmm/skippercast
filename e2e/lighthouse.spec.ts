// AGE-6673: Lighthouse on the main pages at phone width (390 x 844), in the existing browser tier.
// The check fails on script bytes, style bytes and request counts (scripts/lighthouse-budget.json). Score, LCP,
// TBT and CLS are printed for the trend only: shared runners make them move (see e2e-timing.yml).
// Budgets and trend: docs/operations/lighthouse-budget.md.
import {appendFileSync, readFileSync} from 'node:fs';
import {createServer, type Server} from 'node:http';
import type {AddressInfo} from 'node:net';
import {join, extname} from 'node:path';
import lighthouse from 'lighthouse';
import {chromium, test, expect, type LaunchOptions} from '@playwright/test';
import {overBudget, summarize, table} from '../scripts/lighthouse_budget.mjs';

const dist = join(import.meta.dirname, '..', 'dist');
const budgets = JSON.parse(readFileSync(join(import.meta.dirname, '../scripts/lighthouse-budget.json'), 'utf8')).pages;
const TYPES: Record<string, string> = {'.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml', '.webp': 'image/webp', '.png': 'image/png'};

const listen = (server: Server) => new Promise<number>(done => server.listen(0, '127.0.0.1', () => done((server.address() as AddressInfo).port)));
async function freePort() {
  const server = createServer(), port = await listen(server);
  await new Promise(done => server.close(done));
  return port;
}

/** One page in its own browser. Repeats only when Lighthouse measured nothing (a trace error on a busy runner); a measured page is never measured again. */
async function measure(url: string, baseURL: string, launchOptions: LaunchOptions) {
  for (let attempt = 1; ; attempt += 1) {
    const port = await freePort();
    // Only this machine is reachable, so no live service or tile decides a number.
    const browser = await chromium.launch({...launchOptions, args: [`--remote-debugging-port=${port}`, '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1']});
    try {
      const {lhr} = (await lighthouse(url, {
        port, output: 'json', logLevel: 'error', onlyCategories: ['performance'], formFactor: 'mobile',
        screenEmulation: {mobile: true, width: 390, height: 844, deviceScaleFactor: 2, disabled: false},
        // The local Worker would fetch these from upstream; the pages fall back to their committed files.
        blockedUrlPatterns: [`${baseURL}/api/*`, `${baseURL}/feeds/*`],
      }))!;
      if (!lhr.runtimeError || attempt === 3) return summarize(lhr);
      console.log(`[lighthouse] ${url}: ${lhr.runtimeError.code}, nothing measured; attempt ${attempt} of 3`);
    } finally {
      await browser.close();
    }
  }
}

/** The guest app answers only on the production origin, so its built files are served here, with a synthetic forecast (invented values). */
function guestServer() {
  const source = readFileSync(join(dist, 'server/edition.mjs'), 'utf8');
  const {scope, staticFiles, html} = JSON.parse(source.slice('export default '.length).trim().slice(0, -1));
  const start = Math.floor(Date.now() / 3.6e6) * 3600;
  const point = {seaAt: start, windAt: start, hours: Array.from({length: 48}, (_, i) => [start + i * 3600, 4, 6, 90, 2, 10, 2, 9, 9000])};
  const server = createServer((request, response) => {
    const path = new URL(request.url!, 'http://guest').pathname, key = path.slice(scope.length);
    const send = (type: string, body: string | Buffer) => response.writeHead(200, {'Content-Type': type}).end(body);
    if (path === scope) return send('text/html; charset=utf-8', html);
    if (path.startsWith(scope) && staticFiles.includes(key)) return send(TYPES[extname(key)] ?? 'application/octet-stream', readFileSync(join(dist, 'client', scope, key)));
    const region = path.startsWith(scope) && key.match(/^data\/([a-z-]+)\.json$/);
    if (region) return send('application/json', JSON.stringify({id: region[1], saved: start, points: {central: point, north: point, south: point}, buoys: [], zones: [], tides: {}}));
    response.writeHead(404).end();
  });
  return {server, scope: scope as string};
}

test('the main pages stay within their Lighthouse size budgets at phone width', async ({baseURL, launchOptions}, info) => {
  test.skip(info.project.name !== 'phone', 'measured once, at phone size');
  test.setTimeout(150_000);
  const guest = guestServer(), guestPort = await listen(guest.server);
  const pages: Record<string, string> = {
    guest: `http://localhost:${guestPort}${guest.scope}?place=morro-bay`,
    landing: `${baseURL}/`,
    map: `${baseURL}/map?region=morro-bay`,
  };
  const rows: Record<string, ReturnType<typeof summarize>> = {};
  try {
    for (const [name, url] of Object.entries(pages)) rows[name] = await measure(url, baseURL!, launchOptions);
  } finally {
    guest.server.close();
  }
  // One line per run in test-results/e2e-run.json, which CI keeps for 15 days: the trend.
  console.log(`[lighthouse] ${JSON.stringify(rows)}`);
  const report = table(rows, budgets);
  console.log(report);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `## Lighthouse size budget (390 px)\n\n${report}\n`);
  expect(Object.keys(budgets).sort(), 'every page has a budget, and every budget a page').toEqual(Object.keys(rows).sort());
  expect(Object.entries(rows).flatMap(([name, row]) => overBudget(name, row, budgets[name])), 'over budget: docs/operations/lighthouse-budget.md').toEqual([]);
});
