import './fixtures/sp1605_reports_source_key/offline.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import {load, transport, labels, feedOf, A} from './fixtures/sp1605_reports_source_key/harness.mjs';

test('primary regression', async () => {
  const m = await load(), calls = [], fetchFn = transport(calls);
  await m.openReports('synthetic-region', 'reef', fetchFn);
  assert.equal(m.reportsData.peek().data.evidence, null);
  await m.openReports(A, 'reef', fetchFn);
  assert.deepEqual(labels(m), ['Synthetic A'], 'A1_SOURCE_IDENTITY: another region must load its own evidence');
  assert.equal(calls.filter(url => url === feedOf(A)).length, 1);
  assert.match(m.render(m.h(m.ReportsBody, {data: m.reportsData.peek().data, catches: null})), /Synthetic A/);
});

test('healthy control', async () => {
  const m = await load(), calls = [], fetchFn = transport(calls);
  await m.openReports(A, 'reef', fetchFn);
  await m.openReports(A, 'halibut', fetchFn);
  assert.equal(calls.filter(url => url === feedOf(A)).length, 2, 'changing target still starts a matching load');
  assert.deepEqual(labels(m), ['Synthetic A']);
});

if (process.env.SP1605_SUITE === 'focused') await import('./fixtures/sp1605_reports_source_key/focused.mjs');
