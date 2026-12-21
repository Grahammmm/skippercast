// AGE-6673: the arithmetic of the Lighthouse size budget (scripts/lighthouse_budget.mjs), without a browser.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {GATED, overBudget, summarize, table} from '../scripts/lighthouse_budget.mjs';

const at = 'http://localhost:1';
const item = (path, resourceType, resourceSize, statusCode = 200) => ({url: path.startsWith('http') ? path : at + path, resourceType, resourceSize, statusCode});
const report = (items, extra = {}) => ({requestedUrl: at + '/', finalDisplayedUrl: at + '/', categories: {performance: {score: 0.876}},
  audits: {'network-requests': {details: {items}}, 'largest-contentful-paint': {numericValue: 1200.4}, 'total-blocking-time': {numericValue: 80}, 'cumulative-layout-shift': {numericValue: 0.01234}}, ...extra});
const page = [item('/', 'Document', 900), item('/a.js', 'Script', 100), item('/b.js', 'Script', 50), item('/a.css', 'Stylesheet', 30)];

test('a page row adds up its own scripts, styles and requests', () => {
  assert.deepEqual(summarize(report(page)), {script_bytes: 150, style_bytes: 30, requests: 4, score: 88, lcp_ms: 1200, tbt_ms: 80, cls: 0.012});
});

test('other origins, failed and blocked requests do not count', () => {
  const noise = [item('https://example.com/x.js', 'Script', 9999), item(at + '0/x.js', 'Script', 9999), item('/api/daily', 'Fetch', 0, -1), item('/gone.js', 'Script', 70, 404)];
  assert.equal(summarize(report([...page, ...noise])).script_bytes, 150);
  assert.equal(summarize(report([...page, ...noise])).requests, 4);
});

test('a page Lighthouse could not measure is an error, not a zero', () => {
  assert.throws(() => summarize(report(page, {runtimeError: {code: 'NO_NAVSTART'}})), /NO_NAVSTART/);
  assert.throws(() => summarize(report([item('/', 'Document', 900)])), /No scripts or no styles/);
});

test('a budget fails above its number, never at it', () => {
  const row = {script_bytes: 150, style_bytes: 30, requests: 4};
  assert.deepEqual(overBudget('map', row, {max: row}), []);
  assert.deepEqual(overBudget('map', row, {max: {...row, script_bytes: 149}}), ['map: script_bytes is 150, budget 149']);
  for (const max of [undefined, {}, {...row, requests: true}, {...row, requests: 0}]) assert.throws(() => overBudget('map', row, {max}), /no usable map\.max/);
});

test('the committed budgets are complete, and a change carries a reason', () => {
  const {pages} = JSON.parse(readFileSync(new URL('../scripts/lighthouse-budget.json', import.meta.url), 'utf8'));
  for (const [name, budget] of Object.entries(pages)) {
    assert.deepEqual(overBudget(name, budget.main, budget), [], `${name}: main was within its own budget`);
    assert.deepEqual(budget.history.at(-1).max, budget.max, `${name}: max equals its last history entry`);
    for (const {reason} of budget.history) assert.ok(typeof reason === 'string' && reason.trim(), `${name}: every entry says why`);
    assert.deepEqual(Object.keys(budget.max), GATED);
  }
  const rows = Object.fromEntries(Object.entries(pages).map(([name, {main}]) => [name, {...main, score: 90, lcp_ms: 1, tbt_ms: 1, cls: 0}]));
  assert.match(table(rows, pages), /\| guest \| 159,804 of 168,000 \(0\) \|/);
});
