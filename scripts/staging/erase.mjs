#!/usr/bin/env node
// Erases a made-up boat on the real staging address, and looks for it everywhere until it is gone (docs/staging.md, "The erase proof"):
//   node scripts/staging/erase.mjs <address> <commit> <mark>    the proof, on that commit only; <mark>: a new random UUID
//   node scripts/staging/erase.mjs <address> clear <mark>       takes away what the run with that mark has left when it was cut off
// Two boats of one operator, A and B, stand in every table, in the private bucket, in a feed file and in the files of a made-up computer of ours
// (scripts/staging/erase_box.py). An admin erases A in the app. B must stay as it is. About 80 minutes, nearly all of it the wait for the app's last receipt.
// Needs the test account's key, and staging's TEST_CALLER_KEY for the computer's side: only a job on staging's own branches has them.
import {execFile} from 'node:child_process';
import {createHash} from 'node:crypto';
import {mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname, join} from 'node:path';
import {setTimeout as sleep} from 'node:timers/promises';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {isDeepStrictEqual, promisify} from 'node:util';
import {TEST_FEEDS} from '../../server/staging.ts';
import {fillBoat, fillOperator, id32} from '../../tests/fixtures/fleet-boats.mjs';
import {api, approve, counter, inspect} from './account.mjs';
import {BUCKET, guardEnvironment, PRIVATE_BUCKET, Refused} from './plan.mjs';
import {address, signUp, Unproven} from './prove.mjs';
import {ACCOUNT_TABLES, isMark} from './watched.mjs';

const MINUTE = 60_000, HOUR = 60 * MINUTE, DAY = 24 * HOUR;
/** No run is older: its job ends after two and a half hours. */
const LONGEST = 3 * HOUR;
/** Whatever the Worker had begun when a run was cut off has ended by then. */
const SETTLED = 40_000;
/** server/fleet/erase.ts LIST_COPY, which plain Node can't load. A test holds them together. */
export const LIST_COPY = 'fleet/do-not-collect.json';
const DOOR = '/staging/jobs/', FEEDS = 'data/erase-proof/';
const fail = text => { throw new Unproven(`Staging's erase: ${text}`); };
const sha = text => createHash('sha256').update(text).digest('hex');
const quote = value => value === null ? 'NULL' : typeof value === 'number' ? String(value) : `'${String(value).replaceAll("'", "''")}'`;
const clockOf = at => new Intl.DateTimeFormat('en-US', {timeZone: 'America/Los_Angeles', hour: 'numeric', minute: '2-digit'}).format(at);

/**
 * Everything a run plants, by its mark and the time it began, so that a clean-up finds it all again. The boats are the tests' A and B
 * (tests/fixtures/fleet-boats.mjs) with names and numbers of the run's own: a tester can have the tests' boats here, and a cut-off run its own.
 */
export function made(run, began) {
  const mark = sha(run).slice(0, 12), at = new Date(Math.floor(began / MINUTE) * MINUTE - 5 * DAY).toISOString(), op = `operator-${mark}`, crew = `crew-${mark}`;
  const h = sha(`${run} numbers`), number = (from, digits, plus) => String(parseInt(h.slice(from, from + 8), 16) % (10 ** digits / 2) * 2 + plus).padStart(digits, '0');
  const boat = (n, plus, first, old) => {
    const own = sha(`${run} ${n}`), word = from => [...own.slice(from, from + 8)].map(c => String.fromCharCode(97 + parseInt(c, 16))).join(''), capital = s => s[0].toUpperCase() + s.slice(1);
    const name = `${first} ${capital(word(0))}`, doc = `99${number(0, 5, plus)}`;
    return {id: id32(`CA:uscg:${doc}`), name, slug: name.toLowerCase().replace(' ', '-'), norm: name.toUpperCase().replace(' ', ''), doc, reg: `CF${number(8, 4, plus)}ZZ`, hin: `ZZZ${number(16, 5, plus)}A123`, cs: `WZZ${number(24, 4, plus)}`,
      mmsi: `3669${number(32, 5, plus)}`, alias: `${old} ${capital(word(8))}`, boat: `advisor-${own.slice(16, 32)}`, trip: id32(`trip ${run} ${n}`), n: `${n}-${mark}`, season: `${n}-${mark}`, port: `${n}-${mark}`, op, at, crew, words: [word(0), word(8)]};
  };
  const a = boat('a', 0, 'Alder', 'Elder'), b = boat('b', 1, 'Birch', 'Rowan');
  const yes = JSON.stringify({scope: ['profile'], note: 'Made up.', written_on: at.slice(0, 10), written_how: 'signed paper'});
  const rows = (fill, ...more) => { const out = []; fill((table, row) => out.push([table, row]), ...more); return out; };
  const objects = x => ({[`advisor/media/${crew}/media-${x.n}.jpg`]: 'a photo', [`advisor/derived/media-${x.n}/s.webp`]: 'a small photo', [`advisor/exports/contact-${x.n}/${at.slice(0, 10)}.json`]: {boat: x.name}});
  return {a, b, mark, rows: {a: rows(fillBoat, a), b: rows(fillBoat, b), of: admin => rows(fillOperator, a, b, {admin, yes, name: `Landing ${mark}`, slug: `landing-${mark}`, n: `-${mark}`})},
    objects: {a: objects(a), b: objects(b)}, feed: `${FEEDS}${mark}.json`, person: `Staging erase ${run}`, calls: ['before', 'after'].map(when => `erase-${mark}-${when}`)};
}
/** What says that it is this boat, in small letters. */
const says = x => [x.id, x.doc, x.reg, x.hin, x.cs, x.mmsi, x.boat, x.trip, ...x.words].map(w => w.toLowerCase());
/** How the do-not-collect list knows the boat (server/fleet/do-not-collect.ts). */
const vesselKey = x => sha(`do-not-collect|vessel|${x.id}`);
/** A file's path without the ids in it. */
const plain = file => file.replaceAll(/[\w-]*[0-9a-f]{32}/g, '(id)');
/** The first column of each planted row finds it again (tests/fixtures/fleet-boats.mjs). */
const which = ([table, row]) => { const [key, value] = Object.entries(row)[0]; return `${table} WHERE ${key}=${quote(value)}`; };
const insert = ([table, row]) => `INSERT INTO ${table}(${Object.keys(row).join(',')}) VALUES(${Object.values(row).map(quote).join(',')})`;

/** The names of all tables with their columns. */
async function schema(sql) {
  const tables = (await sql("SELECT name FROM sqlite_master WHERE type='table' AND substr(name,1,7)<>'sqlite_' AND substr(name,1,4)<>'_cf_' ORDER BY name")).map(r => r.name);
  const columns = await sql(tables.map(t => `PRAGMA table_info("${t}")`));
  return tables.map((table, i) => ({table, columns: columns[i].map(c => c.name)}));
}
/** The tables in which any row says one of the words, in any column. Each column with its table: json_each has an `id`, a `key` and a `value` too. */
async function naming(sql, words) {
  const all = await schema(sql), found = [];
  for (let i = 0; i < all.length; i += 40) {
    const part = all.slice(i, i + 40), counts = await sql(part.map(({table, columns}) => `SELECT count(*) AS n FROM "${table}" WHERE EXISTS (SELECT 1 FROM json_each(${quote(JSON.stringify(words))}) w WHERE instr(lower(json_array(${columns.map(c => `CAST("${table}"."${c}" AS TEXT)`).join(',')})),w.value)>0)`));
    found.push(...part.filter((_, j) => counts[j][0].n).map(({table}) => table));
  }
  if (!all.some(t => t.table === 'fleet_vessels')) fail('the database shows no table of boats');
  return found;
}

/**
 * Takes away all that the run with this mark has made, B too, also when it was cut off, and nothing of anybody else's. It can be done twice. The mark goes last.
 * The database and the private copy of the do-not-collect list restore each other, and the Worker can still be at it. So it looks again a while later, until all stays away.
 */
export async function clear({sql, feeds, kept, wait = sleep}, run) {
  const [began] = await sql(`SELECT at FROM staging_erase WHERE run=${quote(run)}`);
  if (!began) return;
  const m = made(run, began.at), person = `SELECT id FROM users WHERE display_name=${quote(m.person)}`, people = new Set(), subjects = new Set(), vessel = vesselKey(m.a);
  const mine = list => `(${[...list].map(quote).join(',') || 'NULL'})`, listed = async () => JSON.parse(await kept.get(LIST_COPY) ?? '{"keys":{}}');
  const ofRun = (keys = {}) => Object.keys(keys).filter(key => subjects.has(keys[key][1]));
  for (let left, tries = 5; ;) {
    for (const {id} of await sql(person)) people.add(id);
    for (const {subject} of await sql(`SELECT subject FROM fleet_do_not_collect WHERE key=${quote(vessel)}`)) subjects.add(subject);
    const before = await listed(); if (before.keys[vessel]) subjects.add(before.keys[vessel][1]);
    const rows = [...m.rows.a, ...m.rows.b, ...m.rows.of('')].map(which).concat(m.calls.map(id => `fleet_runs WHERE id=${quote(`${id}:registry.0`)}`), `fleet_do_not_collect WHERE subject IN ${mine(subjects)}`,
      `fleet_erasure_jobs WHERE erasure_id IN (SELECT id FROM fleet_erasures WHERE requested_by IN ${mine(people)})`, `fleet_erasures WHERE requested_by IN ${mine(people)}`,
      `terms_acceptance WHERE account IN ${mine(people)}`, Object.entries(ACCOUNT_TABLES).map(([table, column]) => `${table} WHERE ${column} IN ${mine(people)}`));
    await sql(rows.map(from => `DELETE FROM ${from}`), true);
    const gone = ofRun(before.keys);
    if (gone.length) {
      for (const key of gone) delete before.keys[key];
      if (Object.keys(before.keys).length) await kept.put(LIST_COPY, before); else await kept.remove(LIST_COPY);
    }
    const files = async () => [...(await kept.list('advisor/')).filter(key => key.includes(m.mark)).map(key => [kept, key]), ...(await feeds.list(m.feed)).map(key => [feeds, key]), ...((await feeds.get(TEST_FEEDS))?.includes(run) ? [[feeds, TEST_FEEDS]] : [])];
    for (const [bucket, key] of await files()) await bucket.remove(key);
    await wait(SETTLED);
    left = (await sql([...rows, `users WHERE display_name=${quote(m.person)}`].map(from => `SELECT count(*) AS n FROM ${from}`))).some(([{n}]) => n) || (await files()).length || ofRun((await listed()).keys).length;
    if (!left) break;
    if (!--tries) fail('what the run made up comes back again and again');
  }
  await sql(`DELETE FROM staging_erase WHERE run=${quote(run)}`, true);
}

/**
 * `sql(text or list, again)`: runs it on staging's database, a list as one batch, and gives the rows (of each); `again`: it may be repeated. `feeds` and `kept`: the two buckets.
 * `box(home, what)`: scripts/staging/erase_box.py. `now` and `wait`: the clock, which the test simulates.
 */
export async function erased({site, commit, run, key, sql, feeds, kept, box, fetcher = fetch, now = Date.now, wait = sleep, log = console.log}) {
  if (!isMark(run)) fail('a run needs a mark of its own');
  /** A read that got no answer, or 5xx, is asked twice more: one lost packet must not end 80 minutes. */
  const steady = async go => { for (let left = 3; ;) { try { const r = await go(); if (r.status < 500 || !--left) return r; } catch (error) { if (error instanceof Unproven || !--left) throw error; } await wait(5_000); } };
  const once = async (path, headers, init) => { const r = await fetcher(site + path, {redirect: 'manual', signal: AbortSignal.timeout(20_000), ...init, headers: {'Accept-Language': 'en', ...headers}}); return {status: r.status, text: await r.text()}; };
  const page = (path, headers = {}, init = {}) => init.method ? once(path, headers, init) : steady(() => once(path, headers, init));
  /** All of it has to be seen on one version. */
  const sameVersion = async () => { let there = null; try { there = JSON.parse((await page('/deploy.json')).text).commit; } catch { /* no answer is no proof */ } if (there !== commit) fail('another version is running than the one under test'); };
  const until = async (what, look, end) => { for (;;) { const found = await look(); if (found) return found; if (now() >= end) fail(`${what}: not by ${clockOf(end)}`); await wait(MINUTE); } };
  const home = mkdtempSync(join(tmpdir(), 'staging-erase-'));
  let failure = null;
  try {
    await sameVersion();
    for (const old of await sql(`SELECT run FROM staging_erase WHERE at<${now() - LONGEST}`)) await clear({sql, feeds, kept, wait}, old.run);
    const began = now(), m = made(run, began), {a, b} = m;
    // Before the mark is written: a clean-up goes by the mark, and would take away the rows of a tester's boat that has one of these names or numbers.
    const had = await naming(sql, [...says(a), ...says(b)]), ids = [a, b].map(vesselKey), copied = JSON.parse(await kept.get(LIST_COPY) ?? '{"keys":{}}').keys, own = [...m.rows.a, ...m.rows.b, ...m.rows.of('')];
    (await sql(own.map(r => `SELECT count(*) AS n FROM ${which(r)}`))).forEach(([{n}], i) => { if (n && !had.includes(own[i][0])) had.push(own[i][0]); });
    if ((await sql(`SELECT key FROM fleet_do_not_collect WHERE key IN (${ids.map(quote)})`)).length || ids.some(id => copied[id])) had.push('the do-not-collect list');
    if (had.length) fail(`${had.join(', ')} has one of the names or numbers of this run already`);
    // One statement, so of two proofs that start together one gets in.
    await sql(`INSERT INTO staging_erase(run,at) SELECT ${quote(run)},${began} WHERE NOT EXISTS (SELECT 1 FROM staging_erase)`);
    if ((await sql('SELECT run FROM staging_erase'))[0]?.run !== run) fail('another proof is under way, or one was cut off less than three hours ago');
    if (await feeds.get(TEST_FEEDS) !== null) fail("somebody else's made-up feeds are switched on");

    // The admin, the two boats everywhere, and the same attempt to store A that is made again at the end.
    const admin = await signUp(site, m.person, fetcher), [who] = await sql(`SELECT id FROM users WHERE display_name=${quote(m.person)}`);
    if (!who) fail("the made-up admin isn't in staging's database");
    const terms = await admin.ask('/api/terms');
    if ((await admin.ask('/api/terms', 'POST', {version: terms.json?.version, lang: 'en'})).status !== 201) fail("the made-up admin can't accept the terms");
    await sql(`UPDATE users SET role='admin' WHERE id=${quote(who.id)}`);
    await sql([...m.rows.of(who.id), ...m.rows.a, ...m.rows.b].map(insert));
    for (const [name, content] of Object.entries({...m.objects.a, ...m.objects.b})) await kept.put(name, content);
    writeFileSync(join(home, 'boats.json'), JSON.stringify([a, b].map(x => ({...x, mark: m.mark}))));
    await box(home, 'fill');
    const copy = join(home, 'feeds', m.feed);
    await feeds.put(m.feed, JSON.parse(readFileSync(copy, 'utf8'))); await feeds.put(TEST_FEEDS, {run});
    const job = async (path, body, given = key) => { const r = await page(DOOR + path, {'Content-Type': 'application/json', ...(given ? {Authorization: `Bearer ${given}`} : {})}, body ? {method: 'POST', body: JSON.stringify(body)} : {}); let json = null; try { json = JSON.parse(r.text); } catch { /* not JSON */ } return {status: r.status, json}; };
    const store = i => job('registry', {region: 'CA', run_id: m.calls[i], ops: [{op: 'vessel.upsert', id: a.id, slug: a.slug, name: a.name, name_norm: a.norm, uscg_doc: a.doc, first_seen_at: a.at, last_seen_at: a.at}]});
    for (const wrong of ['', `${key}x`]) if ((await job('do-not-collect', null, wrong)).status !== 404) fail("the door for our computer opens without staging's key");
    const taken = await store(0);
    if (taken.status !== 200 || taken.json?.refused) fail(`the registry doesn't take the boat before the erase (${taken.status}), so a refusal afterward would prove nothing`);
    if ((await box(home, 'back')).kept.length !== 2) fail("the collector doesn't take the boat before the erase, so a refusal afterward would prove nothing");

    const LISTED = "our computer's list for a person, with its radio number";
    const planted = async rows => (await sql(rows.map(r => `SELECT * FROM ${which(r)}`))).map((found, i) => [rows[i][0], found]);
    /** Every place that still holds A, and all that is B's. */
    async function look() {
      const at = [], names = await naming(sql, says(a)), mine = await planted(m.rows.a), files = await box(home, 'look');
      at.push(...names.map(t => `the table ${t}`));
      // The person who texted for the boat stays, without the boat (RULES in server/fleet/erase.ts).
      at.push(...mine.filter(([table, found]) => found.some(r => table !== 'advisor_contacts' || r.boat_id !== null)).map(([table]) => `the table ${table}`));
      const all = await kept.list(''), theirs = {};
      for (const name of all) {
        const text = await kept.get(name) ?? '';
        if (name.includes(`-${a.n}`) || says(a).some(w => `${name} ${text}`.toLowerCase().includes(w))) at.push('the private bucket');
        if (name.includes(`-${b.n}`)) theirs[name] = text;
      }
      const stored = await feeds.get(m.feed) ?? '', shown = await page('/feeds/' + m.feed), its = await page(`/boats/${a.slug}`), other = await page(`/boats/${b.slug}`), map = await page('/sitemap-advisor.xml');
      if (![200, 404].includes(shown.status) || map.status !== 200) fail(`the feed answers ${shown.status} and the site map ${map.status}, so nothing can be read there`);
      const has = (text, x) => says(x).some(w => text.toLowerCase().includes(w)), entries = text => { try { return JSON.parse(text).reports.filter(r => has(JSON.stringify(r), b)); } catch { return []; } };
      if (has(stored, a)) at.push('the stored feed');
      if (has(shown.text, a)) at.push('the feed');
      if (its.status !== 404 || has(its.text.replaceAll(a.slug, ''), a)) at.push('its page');
      if (has(map.text, a)) at.push('the site map');
      if (files.radios.includes(Number(a.mmsi))) at.push(LISTED);
      at.push(...Object.keys(files.a).map(f => `the file ${plain(f)}`));
      return {a: [...new Set(at)], b: {rows: await planted(m.rows.b), objects: theirs, files: files.b, stored: entries(stored), feed: entries(shown.text), page: other.status === 200 && other.text.includes(b.name), map: map.text.includes(`/boats/${b.slug}<`),
        operator: (await planted(m.rows.of(who.id).slice(0, 1)))[0][1].length}};
    }
    const unchanged = (was, is) => { for (const part of Object.keys(was)) if (!isDeepStrictEqual(is[part], was[part])) { const table = part === 'rows' ? was.rows.find((r, i) => !isDeepStrictEqual(r, is.rows[i]))[0] : ''; const file = part === 'files' ? Object.keys({...was.files, ...is.files}).find(f => was.files[f] !== is.files[f]) : ''; fail(`the other boat isn't as it was: ${table ? `the table ${table}` : `its ${part}`}${file && ` (${plain(file)})`}`); } };

    // A proof that starts empty proves nothing.
    const STORES = {'the radio files': 'fleet/CA/ais/raw/', 'the archive': 'archive/CA/', 'the boat search': 'fleet/CA/runs/', 'the private map': 'fleet/CA/grounds/', 'the schedules': 'fleet/CA/schedule-evidence/', 'the papers': 'fleet/osint/paper-', 'the copy of the feeds': `feeds/${m.feed}`};
    // The last four say A only in the words of somebody else's row, so they also show that the search through all tables works.
    const everywhere = [...new Set([...m.rows.a.map(([table]) => table), 'fleet_operators', 'fleet_outreach', 'fleet_runs', 'advisor_messages'].map(table => `the table ${table}`)), 'the private bucket', 'the stored feed', 'the feed', 'its page', 'the site map'];
    let start; const missing = () => [...everywhere.filter(p => !start.a.includes(p)), ...Object.keys(STORES).filter(s => !start.a.some(p => p.startsWith(`the file ${STORES[s]}`)))];
    for (const end = now() + 10 * MINUTE; ;) { start = await look(); if (!missing().length) break; if (now() >= end) fail(`before the erase the boat isn't in ${missing().join(', ')}, so this proves nothing`); await wait(MINUTE); }
    const absent = Object.entries(start.b).filter(([, v]) => !v || (typeof v === 'object' && !Object.keys(v).length)).map(([part]) => part);
    if (absent.length || start.b.rows.some(([, found]) => !found.length)) fail(`before the erase the other boat isn't everywhere: ${absent.join(', ') || 'a table'}`);
    log(`${clockOf(now())}  Two made-up boats stand in ${everywhere.filter(p => p.startsWith('the table')).length} tables, the private bucket, a feed file, ${start.a.filter(p => p.startsWith('the file')).length} files of a made-up computer of ours, on their pages and in the site map.`);

    // The erase, as an admin does it: the preview, then the name and every number confirmed.
    const path = `/api/admin/fleet/vessels/${a.id}/erase`, preview = await steady(() => admin.ask(path)), numbers = preview.json?.numbers ?? [];
    if (preview.status !== 200 || preview.json.name !== a.name || !numbers.length || numbers.some(n => n.other_boat)) fail(`the app doesn't show the boat before the erase as this run's own (${preview.status})`);
    const done = await admin.ask(path, 'POST', {confirm_name: a.name, cannot_be_undone: true, only_this_boats: numbers.map(n => n.key)}), erasedAt = now(), end = erasedAt + HOUR;
    if (done.status !== 200 || !done.json?.id) fail(`the app doesn't erase the boat (${done.status})`);
    const passed = (at = now()) => `${Math.ceil((at - erasedAt) / MINUTE)} minutes after the erase`;
    log(`${clockOf(erasedAt)}  The made-up admin erased the first boat. The hour runs from here.`);
    const line = async () => (await steady(() => admin.ask('/api/admin/fleet/erasures'))).json?.erasures?.find(e => e.id === done.json.id) ?? fail('the app no longer lists this erase');
    const open = async (...not) => (await line()).stores.filter(s => !s.done_at && !not.includes(s.store));
    const sign = async (name, removed) => { const r = await admin.ask(`/api/admin/fleet/erasures/${done.json.id}/receipt`, 'POST', {store: name, removed}); if (r.status !== 200) fail(`the app doesn't take the receipt for ${name} (${r.status})`); };

    // Our computer clears its files and sends its receipts. What it leaves to a person is looked at, and only then signed.
    const cleared = await box(home, 'clear');
    if (!cleared.stores || Object.values(cleared.stores).some(s => s.remaining !== 0)) fail('our computer could not clear every store');
    const byHand = await box(home, 'list');
    for (const s of (await open()).filter(x => x.who === 'box' && x.undecided)) {
      const its = byHand.filter(f => f.store === s.store);
      if (!its.length || its.some(f => f.says)) fail(`a file that our computer left to a person still says the boat, or isn't on the list (${s.store})`);
      await sign(s.store, 0); log(`${clockOf(now())}  ${its.length} files that our computer left to a person (${s.store}) were read: none says the boat. Signed.`);
    }
    const papers = await box(home, 'papers'); await sign('box-papers', papers.removed);
    // The old feeds: a copy from storage, the real clearing with --feeds, and back.
    writeFileSync(copy, await feeds.get(m.feed) ?? fail('the feed file is gone from storage'));
    if ((await box(home, 'feeds')).code !== 0) fail('the feeds could not be cleared');
    await feeds.put(m.feed, JSON.parse(readFileSync(copy, 'utf8'))); await sign('feed-history', 1);
    await until('the receipts of every store but the page cache', async () => { const left = await open('page-cache'), person = left.filter(s => ['person', 'lawyer'].includes(s.who)); if (person.length) fail(`the app leaves ${person.map(s => s.store).join(', ')} to a person, which this proof doesn't expect`); return !left.length; }, end);
    log(`${clockOf(now())}  Every receipt but the page cache's is in, ${passed()}.`);

    for (;;) {
      const is = await look(); unchanged(start.b, is.b);
      if (now() > end || (is.a.length && now() >= end)) fail(is.a.length ? `after 60 minutes the erased boat is still in ${is.a.join(', ')}` : 'the boat was gone only after more than 60 minutes');
      if (!is.a.length) break;
      await wait(MINUTE);
    }
    await sameVersion();
    log(`${clockOf(now())}  GONE, ${passed()}: in no table, no object, no feed and no file, its page answers 404, and it isn't in the site map. The other boat is as it was, everywhere.`);

    // It can't come back.
    const refused = await store(1), kepts = (await box(home, 'back')).kept;
    if (refused.status !== 200 || refused.json?.refused !== 1) fail(`the Worker takes the erased boat back (${refused.status})`);
    if (!isDeepStrictEqual(kepts, [b.id])) fail('the collector takes the erased boat back, or the other one no longer');
    const after = async () => { const is = await look(); return {a: is.a.filter(p => p !== LISTED), listed: is.a.includes(LISTED), b: is.b}; };
    const tried = await after(); unchanged(start.b, tried.b);
    if (tried.a.length) fail(`after an attempt to collect it again the boat is in ${tried.a.join(', ')}`);
    log(`${clockOf(now())}  The same attempts that worked before the erase are refused now, by the Worker and by the collector.${tried.listed ? " Only its radio number is back, on our computer's list for a person (erase-by-hand.json): a radio sent the erased name." : ''}`);

    const last = await until('the app calls the erase finished', async () => { const l = await line(); return l.finished_at && l; }, end + 30 * MINUTE);
    const over = await after(); unchanged(start.b, over.b);
    if (over.a.length) fail(`at the end the boat is back in ${over.a.join(', ')}`);
    await sameVersion();
    log(`${clockOf(now())}  FINISHED, says the app, ${passed(Date.parse(last.finished_at))}. That is its receipt for saved pages, which comes with the first quarter hour after the hour; the boat itself was gone before.`);
  } catch (error) { failure = error; }
  // A failure of the clean-up doesn't hide the first one. The job's last step does it again.
  try { await clear({sql, feeds, kept, wait}, run); } catch (error) { log('What this run made up could not be taken away.'); failure ??= error; }
  rmSync(home, {recursive: true, force: true});
  if (failure) throw failure;
}

/** The database, by the call that Wrangler makes too. */
export const database = (call, id, pause = sleep) => async (text, again = [text].flat().every(t => /^(?:SELECT|PRAGMA)/.test(t))) => {
  const list = [text].flat();
  // A write that got no answer may have been done.
  for (let left = again ? 3 : 1; ;) {
    try { const out = await call('use the database', `/accounts/{account}/d1/database/${id}/query`, {method: 'POST', body: {sql: list.join(';\n')}}); return Array.isArray(text) ? out.map(r => r.results) : out[0].results; }
    catch (error) { if (!--left) throw error; await pause(20_000); }
  }
};
/** One of staging's two buckets. An object is JSON, or a text that is stored as a JSON string. */
export function storage(account, token, bucket, fetcher = fetch) {
  const ask = async (what, path, init = {}, may = []) => {
    const r = await fetcher(`https://api.cloudflare.com/client/v4/accounts/${account}/r2/buckets/${bucket}/objects${path}`, {redirect: 'error', ...init, headers: {Authorization: ['Bearer', token].join(' '), 'Content-Type': 'application/json'}});
    if (!r.ok && !may.includes(r.status)) fail(`storage answered ${r.status} when asked to ${what}`);
    return r;
  };
  return {
    async get(name) { const r = await ask('read an object', `/${name}`, {}, [404]); return r.status === 404 ? null : r.text(); },
    async put(name, value) { await ask('write an object', `/${name}`, {method: 'PUT', body: JSON.stringify(value)}); },
    async remove(name) { await ask('delete an object', `/${name}`, {method: 'DELETE'}, [404]); },
    async list(prefix) {
      for (let out = [], cursor = ''; ;) {
        const {success, result, result_info: info} = await (await ask('list objects', `?${new URLSearchParams({per_page: 1000, prefix, ...(cursor && {cursor})})}`)).json();
        if (!success || !Array.isArray(result)) fail("storage doesn't list its objects");
        out = out.concat(result.map(o => o.key)); cursor = info?.is_truncated ? info.cursor : '';
        if (!cursor) return out;
      }
    },
  };
}
/** The Python side as a process of its own. It gets staging's address and key, and nothing of Cloudflare's. */
export const computer = (site, key, python = 'python3') => async (home, what) => {
  mkdirSync(dirname(join(home, 'x')), {recursive: true});
  const {stdout} = await promisify(execFile)(python, ['-B', fileURLToPath(new URL('erase_box.py', import.meta.url)), home, what],
    {env: {PATH: process.env.PATH, HOME: process.env.HOME, SITE: site, BP_TEST_TEST_CALLER_KEY: key}, maxBuffer: 1 << 24, timeout: 5 * MINUTE}).catch(error => fail(`our computer's side stopped at "${what}" (${/"stopped": "(\w+)"/.exec(error.stdout ?? '')?.[1] ?? 'no answer'})`));
  return JSON.parse(stdout.trim().split('\n').at(-1));
};

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    guardEnvironment(process.env);
    const [, , given, what = '', run] = process.argv, site = address(given), {CLOUDFLARE_ACCOUNT_ID: account, CLOUDFLARE_API_TOKEN: token, BP_TEST_TEST_CALLER_KEY: key} = process.env;
    if (!isMark(run) || !(what === 'clear' || /^[0-9a-f]{40}$/.test(what))) fail('say which commit, or clear, and the mark of the run');
    if (what !== 'clear' && !key) fail('BP_TEST_TEST_CALLER_KEY is missing');
    const timed = (url, init) => fetch(url, {...init, signal: AbortSignal.timeout(30_000)}), call = api(account, token, timed);
    await approve(account, call, counter(account, token, timed));
    const {database: id, buckets} = await inspect(call);
    if (!id || buckets.length !== 2) fail("staging's database or one of its buckets isn't there");
    const world = {sql: database(call, id), feeds: storage(account, token, BUCKET, timed), kept: storage(account, token, PRIVATE_BUCKET, timed)};
    if (what === 'clear') { await clear(world, run); console.log('Nothing of this proof is left.'); }
    else await erased({...world, site, commit: what, run, key, box: computer(site, key)});
  } catch (error) {
    // The address is hidden in the public job log, and an unexpected error could repeat it.
    console.error(`::error::${error instanceof Unproven || error instanceof Refused ? error.message : `Staging's erase stopped: unexpected ${error.name}`}`);
    process.exitCode = 1;
  }
}
