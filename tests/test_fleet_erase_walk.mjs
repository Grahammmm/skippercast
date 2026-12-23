// Every place, order and answer of two boats and one number or name, in the Worker (_fleet_erase_walk.mjs says what is walked and what must hold).
import test from 'node:test';
import assert from 'node:assert/strict';
import {advisorDatabase} from './_advisor_d1.mjs';
import {insert, J, KINDS, PLANS, quiet, skip, walk, WORDS} from './_fleet_erase_walk.mjs';
const {addForJobs, boatsOf, listKey, loadList} = await import('../server/fleet/do-not-collect.ts');

test('the rule holds after every combination', {skip, concurrency: 4}, t => quiet(() => Promise.all(Object.keys(KINDS).map(kind => t.test(`two boats and one ${WORDS[kind]}`, async () => {
  const wrong = []; let walked = 0;
  for (const [whose, plans] of Object.entries(PLANS)) for (const place of KINDS[kind].places) for (const steps of plans) {
    if (whose === 'only A' && place !== 'vessel' && !['A yes', 'A no,A later'].includes(String(steps))) continue;
    await walk(kind, whose, place, steps, wrong); walked++;
  }
  assert.equal(wrong.length, 0, `${wrong.length} wrong in ${walked} combinations:\n${wrong.join('\n')}`);
  t.diagnostic(`${kind}: ${walked} combinations`);
})))));

test('what our computer sends back joins the answers of all boats, and is never a yes', {skip}, async () => {
  const K = await listKey('name', 'Sea Example'), S = ['subject-example-01', 'subject-example-02'], ANSWERS = [undefined, 0, 1], wrong = []; let walked = 0;
  // A number that is only 'shared' has no yes, and gets its real kind from either side.
  for (const [had, gets] of [['name', 'name'], ['shared', 'name'], ['name', 'shared'], ['shared', 'shared']]) for (const mine of ANSWERS.flatMap(a => ANSWERS.map(b => [a, b]))) for (const sent of [0, 1, 2, 3].map(n => [n & 1 ? 0 : undefined, n & 2 ? 0 : undefined])) {
    if (had === 'shared' && mine.includes(1)) continue;
    const {sql, db} = advisorDatabase(), has = a => S.map((s, i) => [s, a[i]]).filter(([, x]) => x !== undefined); walked++;
    const [first, ...rest] = has(mine); if (first) insert(sql, 'fleet_do_not_collect', {key: K, kind: had, subject: first[0], confirmed: first[1], others: rest.length ? J(Object.fromEntries(rest)) : null});
    const [head, ...more] = has(sent); if (head) assert.equal((await addForJobs({DB: db}, new Request('https://x', {method: 'POST', body: J({keys: {[K]: [gets, head[0], ...(more.length ? [false, Object.fromEntries(more)] : [])]}})}))).status, 200);
    const entry = (await loadList(db)).keys.get(K), got = entry ? S.map(s => boatsOf(entry)[s]) : [undefined, undefined], want = S.map((_, i) => mine[i] === undefined ? sent[i] === undefined ? undefined : false : mine[i] === 1);
    const kind = entry?.[0], should = [...first ? [had] : [], ...head ? [gets] : []].sort()[0];
    if (J(got) !== J(want) || kind !== should) wrong.push(`${had} ${J(mine)} and ${gets} ${J(sent)}: ${kind} ${J(got)}`);
  }
  assert.deepEqual(wrong, []); assert.equal(walked, 104);
  const {db} = advisorDatabase(); for (const bad of [['name', S[0], true], ['name', S[0], true, {[S[1]]: 0}], ['name', S[0], false, {[S[1]]: 1}], ['name', S[0], false, {x: 0}], ['name', S[0], false, [0]], ['name', S[0], false, null]]) assert.equal((await addForJobs({DB: db}, new Request('https://x', {method: 'POST', body: J({keys: {[K]: bad}})}))).status, 400, J(bad));
});
