// K-10, late answers in every order: up to three messages of one trip, each sent once or again, their answers in every order, one phone. The real
// queue consumer, trip check, trip page and export on a memory database, against the rule below. Made-up people; nothing leaves the process.
//
// THE RULE. Of the messages that arrived, the one sent last stands on his phone. A message that is sent again takes its place anew. When an answer comes
// decides nothing. The trip page quotes that message with the time it was sent. The export says of every attempt what became of it. The next check sends a
// message if the trip is no longer what that message says; if it still is, at most the one that was open already, once.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import test from 'node:test';
import {clock, HOUR, TICK} from './helpers/trip-clock.mjs';

const {app} = await import('../server/app.ts');
const {pageData} = await import('../server/trip-page.ts');
const {regionById} = await import('../server/config.ts');
const {TRIP_TERMS} = await import('../web/trip-page-terms.ts');

const ORIGIN = 'https://skippercast.com', START = Date.parse('2027-04-01T15:00:00Z'), sha = (text, how) => createHash('sha256').update(text).digest(how);
/** Wind by state. `T`: what he was told on time, before the first answer that is late. */
const WIND = {T: 20, A: 5, B: 9, C: 25}, WITHIN = {T: false, A: true, B: true, C: false};
const WORD = {201: 'accepted', 400: 'failed', 503: 'failed', null: 'uncertain'};
const TABLES = ['trips', 'alert_events', 'delivery_receipts', 'kept_records', 'bar_reports', 'job_state'];
const iso = ms => new Date(ms).toISOString();

/** Every order in which up to `n` messages are sent, each once or twice: 'ABA' is A, B, and A again. */
function sequences(n, most) {
  const out = new Set(), go = seq => {
    if (seq) out.add(seq); if (seq.length === most) return;
    for (const [i, x] of [...'ABC'].slice(0, n).entries()) if (seq.split(x).length < 3 && (i === 0 || seq.includes('ABC'[i - 1]))) go(seq + x);
  };
  go(''); return [...out];
}
const orders = list => list.length < 2 ? [list] : list.flatMap((x, i) => orders(list.toSpliced(i, 1)).map(rest => [x, ...rest]));
/** What becomes of every push that is sent: `soon`: refused at once, so it is tried again; else its late answer. */
function fates(seq, words) {
  return [...seq].reduce((all, x, i) => all.flatMap(f => [...words, ...seq.indexOf(x, i + 1) > 0 && seq.indexOf(x) === i ? ['soon'] : []].map(w => [...f, w])), [[]]);
}
/** @returns {{seq: string, told: boolean, fate: (number|null|'soon')[], order: number[], gone: number|null, given?: boolean}[]} `given`: a check in between gives up every push that has no answer yet. */
export function cases(most = 4) {
  const out = [];
  for (const seq of sequences(3, most)) for (const told of seq.length < 4 ? [true, false] : [true]) {
    // One or two pushes: every kind of answer in every order. Three: every order of the ones that say yes; the others (refused, or no answer) come first or last.
    // Four and more: every order of a yes to all. After each answer everything is looked at, so any of them may also be the last that ever comes.
    if (seq.length < 3) { for (const fate of fates(seq, [201, 400, 503, null])) for (const order of orders(fate.flatMap((f, i) => f === 'soon' ? [] : [i]))) out.push({seq, told, fate, order, gone: null}); }
    else for (const yes of fates(seq, seq.length < 4 ? [201, 'no'] : [201])) {
      const fate = yes.map((f, i) => f === 'no' ? [null, 400, 503][(i + out.length) % 3] : f), late = fate.flatMap((f, i) => f === 201 || f === 'soon' ? [] : [i]);
      for (const order of orders(fate.flatMap((f, i) => f === 201 ? [i] : []))) out.push({seq, told, fate, order: out.length % 2 ? [...late, ...order] : [...order, ...late], gone: null});
    }
  }
  const up = out.filter(c => c.seq.length < 4 && c.told && c.fate.every(f => f === 201 || f === 'soon')).map(c => ({...c, given: true}));
  // The trip deleted before the first answer, or after it.
  return [...out, ...up].flatMap((c, i) => c.told && !c.given && c.order.length && (c.seq.length < 3 ? i % 3 === 0 : i % 11 === 0) ? [c, {...c, gone: 0}, ...c.order.length > 1 ? [{...c, gone: 1}] : []] : [c]);
}
export const label = c => `${c.told ? 'T ' : ''}${c.seq} [${c.fate.map(f => f ?? 'none')}] answers ${c.order.map(i => c.seq[i] + (i + 1)).join(' ')}${c.given ? ', each given up before' : ''}${c.gone === null ? '' : `, trip deleted before answer ${c.gone + 1}`}`;

/** One world for all cases; `play` runs one from the same start. */
export async function stage(t) {
  const s = clock(t, START), token = sha('token', 'base64url'), {fetch} = globalThis, statements = new Map(), {prepare} = s.sql; let hang = null;
  // The same few statements, some hundred thousand times.
  s.sql.prepare = q => { if (!statements.has(q)) statements.set(q, prepare.call(s.sql, q)); return statements.get(q); };
  /** One check of his trips by the queue's consumer, as after the cron. The bar report is always the first one, just read. */
  const check = async now => { s.set(now); s.sql.prepare("UPDATE bar_reports SET read_at=?,report=json_set(report,'$.at',?)").run(iso(now), now); s.queued.push({owners: ['pat'], slot: now}); await s.deliver(); };
  Object.assign(s.env, {IDENTITY_PROVIDER: 'skippercast', ASSETS: {fetch: async () => new Response('', {status: 404})}});
  s.sql.prepare("INSERT INTO users(id,created_at,display_name) VALUES('pat',?,'Pat')").run(iso(START)); s.sql.prepare("INSERT INTO sessions(id,user_id,created_at,expires_at) VALUES(?,'pat',?,4000000000)").run(sha(token, 'hex'), iso(START));
  s.sql.prepare("INSERT INTO terms_acceptance(id,account,version,words,language,accepted_at) VALUES('t','pat',?,'box','en',?)").run(TRIP_TERMS.version, iso(START));
  await s.tick(START); s.trip('pat', '2027-04-03', 6, 13, {terms_version: TRIP_TERMS.version, travel_mode: 'boat'});
  globalThis.fetch = async (...args) => hang && String(args[0].url ?? args[0]).includes('fcm.googleapis') ? hang() : fetch(...args);
  const call = async (method, path, body) => { const r = await app.fetch(new Request(ORIGIN + path, {method, headers: {Cookie: `__Host-sc_session=${token}`, Origin: ORIGIN, 'CF-Connecting-IP': '198.51.100.7', ...(body ? {'Content-Type': 'application/json'} : {})}, body: body && JSON.stringify(body)}), s.env); s.sql.exec('DELETE FROM request_limits'); assert.equal(r.status, 200); return r.json(); };
  // Put back between two cases, and after a look at what the next check would do.
  const columns = Object.fromEntries(TABLES.map(x => [x, ['rowid', ...s.sql.prepare(`SELECT name FROM pragma_table_info('${x}')`).all().map(r => r.name)].join(',')]));
  const saver = name => { for (const x of TABLES) s.sql.exec(`CREATE TEMP TABLE ${name}_${x} AS SELECT rowid AS rid,* FROM ${x} WHERE 0`); let now;
    return {keep() { now = s.now; for (const x of TABLES) s.sql.exec(`DELETE FROM ${name}_${x}; INSERT INTO ${name}_${x} SELECT rowid,* FROM ${x}`); },
      back() { s.set(now); s.sql.exec('PRAGMA foreign_keys=OFF'); for (const x of TABLES) s.sql.exec(`DELETE FROM ${x}; INSERT INTO ${x}(${columns[x]}) SELECT * FROM ${name}_${x}`); }}; };
  const start = saver('start'), told = saver('told'), here = saver('here'); start.keep(); let first;
  // Two orders that leave the same rows at the same time need only one look at the next check. Not counted: when an answer came, which no check reads.
  const looked = new Map(), paths = new Map(), rows = () => JSON.stringify([s.now, ...TABLES.slice(0, 4).map(x => s.sql.prepare(`SELECT * FROM ${x} ORDER BY rowid`).all().map(r => x === 'kept_records' ? {...r, id: '', body: r.body.replace(/"delivered_at":(null|"[^"]*")/, '')} : {...r, delivered_at: ''}))]);
  /** The next check; if it sends nothing, the one after it. */
  const next = async (n = 2) => { const before = s.pushes.length; while (n-- && s.pushes.length === before) { await check(s.now + 3 * TICK); } return s.pushes.length - before; };
  const trip = () => s.sql.prepare('SELECT * FROM trips').get();

  /** The weather is `state` until a push goes out, which waits for `answer`. */
  async function send(state) {
    s.wind = () => WIND[state];
    for (let n = 0; n < 5; n++) {
      let out, answer; const sent = new Promise(r => { out = r; }), reply = new Promise(r => { answer = r; });
      hang = async () => { hang = null; out(true); const status = await reply; if (status === null) throw new DOMException('timed out', 'TimeoutError'); return new Response(null, {status}); };
      const done = check(s.now + TICK), went = await Promise.race([sent, done.then(() => false)]); hang = null;
      if (went) { const r = s.sql.prepare("SELECT e.id,e.kind,e.created_at AS made,r.attempt_at FROM delivery_receipts r JOIN alert_events e ON e.id=r.event_id ORDER BY r.attempt_at DESC LIMIT 1").get();
        return {...r, state, at: s.now, status: 'sending', answer: async status => { answer(status); await done; }}; }
    }
    return null;
  }
  async function play(c) {
    start.back(); s.pushStatus = 201; if (c.told && first) told.back(); const sends = [], wrong = [], expect = (ok, what) => { if (!ok) wrong.push(what); };
    if (c.told) { if (!first) { first = await send('T'); await first.answer(201); told.keep(); } sends.push({...first, status: 'accepted'}); }
    for (const [i, state] of [...c.seq].entries()) { const one = await send(state); if (!one) return {wrong: [`nothing was sent for ${state}, number ${i + 1}`]}; one.n = i; sends.push(one); if (c.fate[i] === 'soon') { await one.answer(503); one.status = 'failed'; } else if (c.given) await check(s.now + TICK); }
    // The same pushes with the same answers so far: looked at already.
    let path = `${c.told} ${c.given} ${c.seq} ${c.fate.map(f => f === 'soon')}`;
    const look = async (step, what) => {
      path += ' ' + what; if (paths.has(path)) { if (paths.get(path)) wrong.push(paths.get(path)); return; }
      const before = wrong.length; await looking(step); paths.set(path, wrong.slice(before).join('\n    '));
    };
    const looking = async step => {
      const arrived = sends.filter(x => x.status === 'accepted'), last = arrived.at(-1), row = trip();
      const data = await call('GET', '/api/privacy'), of = source => data.records.filter(r => r.source === source), events = [...data.events, ...of('alert_events')], receipts = [...data.receipts, ...of('delivery_receipts')];
      for (const x of sends) {
        expect(receipts.filter(r => r.event_id === x.id && r.attempt_at === x.attempt_at).map(r => r.status).join() === x.status, `${step}: the export's receipt of ${x.state} at ${x.attempt_at}`);
        const mine = events.filter(e => e.id === x.id && e.created_at === x.made), yes = arrived.some(a => a.id === x.id && a.made === x.made);
        expect(mine.length === 1 && (mine[0].status === 'delivered') === yes, `${step}: the export says ${mine.map(e => e.status)} of ${x.state} made ${x.made}, arrived: ${yes}`);
      }
      if (!row) return;
      for (const state of ['T', 'A']) {
        s.wind = () => WIND[state]; const {told, withdrawn} = await pageData(s.env, row, regionById(row.region), s.now);
        expect(last ? told?.within === WITHIN[last.state] && told.at === last.at : told === null, `${step}: the page quotes ${told && (told.within ? 'within' : 'above') + ' of ' + iso(told.at)}, not ${last && last.state + ' of ' + iso(last.at)}`);
        expect(withdrawn === (!WITHIN[state] && Boolean(last && WITHIN[last.state] || arrived.some(x => x.kind === 'retraction'))), `${step}: withdrawn is ${withdrawn} with the weather of ${state}`);
      }
      const key = last?.at + new Set(c.seq).size + rows(); if (looked.has(key)) { for (const what of looked.get(key)) expect(false, `${step}: ${what}`); return; }
      const odd = []; looked.set(key, odd); here.keep(); s.pushStatus = 201;
      for (const state of new Set(['T', ...c.seq])) {
        s.wind = () => WIND[state]; const went = await next();
        if (!last || last.state !== state ? went !== 1 : went > 1) odd.push(`${last ? last.state : 'nothing'} is on his phone, the weather is that of ${state}, and ${went} went out`);
        if (went) { const {told} = await pageData(s.env, trip(), regionById('morro-bay'), s.now); if (told?.at !== s.now || told.within !== WITHIN[state]) odd.push('the page after that'); if (await next(1)) odd.push(`${state} came twice`); }
        here.back();
      }
      for (const what of odd) expect(false, `${step}: ${what}`);
    };
    if (c.gone === null) await look('before any answer', '');
    for (const [n, i] of c.order.entries()) {
      if (c.gone === n) { await call('DELETE', '/api/trips', {id: 'trip-pat', confirmed: true}); await look('deleted', 'gone'); }
      s.set(s.now + 1000); const one = sends.find(x => x.n === i); await one.answer(c.fate[i]); one.status = WORD[c.fate[i]];
      await look(`answer ${n + 1}`, `${i}:${c.fate[i]}`);
    }
    if (c.gone !== null) { const n = s.pushes.length; for (const state of ['T', 'A']) { s.wind = () => WIND[state]; await next(1); } expect(s.pushes.length === n, 'a deleted trip was sent something'); }
    return {wrong};
  }
  return {play, s, looks: () => looked.size};
}

test('late answers in every order: the trip page, the export and the next check follow the message that was sent last of those that arrived', async t => {
  const list = cases(Number(process.env.LATE_SENDS ?? 4)), {play, looks} = await stage(t), show = Number(process.env.LATE_SHOW ?? 5), bad = [], started = performance.now(); let n = 0;
  for (const c of list) { if (bad.length > show) break; n++; const {wrong} = await play(c); if (wrong.length) bad.push(`${label(c)}\n    ${wrong.join('\n    ')}`); }
  t.diagnostic(`${n} of ${list.length} cases, ${looks()} looks at the next check, ${bad.length} wrong, ${((performance.now() - started) / 1000).toFixed(1)} s`);
  assert.equal(bad.length, 0, `${bad.length} of the first ${n} cases:\n${bad.join('\n')}`);
});
