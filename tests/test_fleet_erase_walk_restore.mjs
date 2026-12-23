// A backup from every moment of a history comes back, in the Worker (_fleet_erase_walk.mjs says what is walked and what must hold).
import test from 'node:test';
import assert from 'node:assert/strict';
import {writeFileSync} from 'node:fs';
import {histories, J, KINDS, quiet, read, skip, WORDS} from './_fleet_erase_walk.mjs';

// What the Worker sends our computer in each history is kept for the walk over there (tests/unit/test_fleet_erase_walk.py): the same words from both sides.
// `ERASE_WALK_WRITE=1 node --test tests/test_fleet_erase_walk_restore.mjs` writes the file again.
const TOLD = new URL('./fixtures/fleet/do-not-collect/histories.json', import.meta.url);
test('a backup from every moment of a history comes back, and the rule still holds', {skip, concurrency: 4}, async t => {
  const told = {entries: [], jobs: [], replies: [], courses: {}}, at = (table, row) => { const n = told[table].findIndex(x => J(x) === J(row)); return n < 0 ? told[table].push(row) - 1 : n; };   // each only once: they are much the same
  const reply = sent => at('replies', [Object.entries(sent.keys).map(e => at('entries', e)), sent.open.map(j => at('jobs', j))]);
  await quiet(async () => { for (const kind of Object.keys(KINDS)) await t.test(`histories of one ${WORDS[kind]}`, async () => {
    const wrong = [], count = await histories(kind, wrong, kind === 'mmsi' || kind === 'name' ? (label, course) => { told.courses[label] = course.map(({when, sent, boats, refusing}) => [when, reply(sent), boats.map(b => [b.erased, b.has, b.yes].map(Number).join('')).join(' '), refusing]); } : undefined);
    assert.equal(wrong.length, 0, `${wrong.length} wrong in ${count} restores:\n${wrong.join('\n')}`); t.diagnostic(`${kind}: ${count} restores`);
  }); });
  if (process.env.ERASE_WALK_WRITE) writeFileSync(TOLD, `{${['entries', 'jobs', 'replies'].map(t => `"${t}": [\n${told[t].map(r => J(r)).join(',\n')}\n]`).join(',\n')},\n"courses": {\n${Object.entries(told.courses).map(([k, v]) => `${J(k)}: ${J(v)}`).join(',\n')}\n}}\n`);
  assert.deepEqual(read(TOLD), told, 'our computer walks what the Worker sends now');
});
