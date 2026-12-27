// The timer asks for the trip checks before it works on the boats' list, and a trip's message doesn't wait for that list (server/index.ts).
import assert from 'node:assert/strict';
import test from 'node:test';
import {at, planWorld, saved} from './helpers/plan-world.mjs';
const {default: worker} = await import('../server/index.ts');
const {TRIP_QUEUE} = await import('../server/trip-queue.ts');
const START = at('2027-03-01', 10);

test('work on the boats that hangs, or a list that cannot be read, costs no trip its check', async t => {
  const s = await planWorld(t, START, {sale: null, keys: false, limits: null}); s.person('ann'); const id = saved(await s.save('ann', '2027-03-03')), sent = [];
  let asked; const queued = new Promise(done => { asked = done; });
  // The plans' own message never gets away either.
  s.env.STRIPE_SECRET_KEY = 'made-up'; s.env.TRIP_QUEUE = {sendBatch: async list => { if (list.some(m => m.body.plans)) return new Promise(() => {}); sent.push(...list.map(m => m.body)); if (sent.some(body => body.owners)) asked(); }};
  // The boats' private store never answers.
  const waits = () => new Promise(() => {}); s.env.ADVISOR_MEDIA = {get: waits, head: waits, list: waits, put: waits, delete: waits};
  void worker.scheduled({cron: '*/15 * * * *', scheduledTime: START}, s.env, {waitUntil() {}}).catch(() => {});
  await queued; assert.ok(sent.some(body => body.owners?.includes('ann')), JSON.stringify(sent));
  // And one that refuses: the trip's message is worked on all the same.
  const no = async () => { throw Error('made-up: the store is down'); }; s.env.ADVISOR_MEDIA = {get: no, head: no, list: no, put: no, delete: no};
  const seen = []; await worker.queue({queue: TRIP_QUEUE, messages: [{id: 'm', timestamp: new Date(START), attempts: 1, body: sent.find(body => body.owners), ack() { seen.push('ack'); }, retry() { seen.push('retry'); }}], ackAll() {}, retryAll() {}}, s.env);
  assert.deepEqual(seen, ['ack']); assert.ok(s.sql.prepare('SELECT last_assessment FROM trips WHERE id=?').get(id).last_assessment, 'checked');
});
