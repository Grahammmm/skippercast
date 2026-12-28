// AGE-5688: a marine zone whose check carries a time still to come proves nothing, on the page and in the saved copy, also
// once that time has passed. Bug caught: an empty check one second ahead hid a new Gale Warning, or dropped one already shown,
// and the trip then had a score and asked for no fresh check. The built page's own modules and worker run on invented
// answers. No network.
import test, {after, before} from 'node:test';
import assert from 'node:assert/strict';
import {cp, mkdir, mkdtemp, readFile, rm} from 'node:fs/promises';
import {runInNewContext} from 'node:vm';
import {tmpdir} from 'node:os';
import {extname, join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {addChartNames} from '../scripts/guest-chart-names.mjs';
import {addGuestEditions} from '../scripts/guest-editions.mjs';
import original from '../release/rebuild-a/server/edition.mjs';
import {printEntry} from './helpers/guest-entry.mjs';

const kit = new URL('../release/rebuild-a/', import.meta.url), {scope, directory} = original, origin = 'https://sc.test';
const T = Date.parse('2026-12-24T04:45:00-08:00') / 1000, date = '2026-12-25', slot = 10, start = Date.parse(date + 'T10:00:00-08:00') / 1000;
const port = id => directory.ports.find(p => p.id === id), area = directory.areas.find(a => a.region === port('morro-bay').region), [near, far] = area.zones;
const event = name => ({name, from: start - 7200, until: start + 6 * 3600, expires: T + 8 * 3600}), gale = event('Gale Warning'), craft = event('Small Craft Advisory');
let dist, root, files, sw, entryText;
const file = (id, nth = -1) => files.filter(f => f.startsWith(id + '.') && f.endsWith('.js')).at(nth);
const load = (id, nth) => import(pathToFileURL(join(root, file(id, nth))));

before(async () => {
  dist = await mkdtemp(join(tmpdir(), 'marine-clock-'));
  root = join(dist, 'client', scope);
  const entry = join(dist, 'server/edition.mjs');
  await mkdir(join(dist, 'server'));
  await cp(new URL('server/edition.mjs', kit), entry);
  await cp(new URL('client' + scope, kit), root, {recursive: true, filter: path => !extname(path) || path.endsWith('.js') || path.endsWith('/style.css') || path.endsWith('/how-we-score.html')});
  await addChartNames(dist);
  ({entryText} = await addGuestEditions(dist));
  ({staticFiles: files, sw} = (await import(pathToFileURL(entry))).default);
});
after(async () => { if (dist) await rm(dist, {recursive: true, force: true}); });

const row = (checked, events = [], more) => ({zone: near, checked, events, ...more});
/** One answer. The other zone always has a good check and its own advisory. */
const pack = (first, {saved = T - 300, other = {zone: far, checked: T - 200, events: [craft]}} = {}) => ({id: area.region, saved, buoys: [], tides: {}, zones: [first, other],
  points: Object.fromEntries(directory.ports.filter(p => p.region === area.region).map(p => [p.point, {windAt: T - 3600, seaAt: T - 3600, second: {windAt: T - 3600, seaAt: T - 3600, missing: []},
    hours: Array.from({length: 48}, (_, i) => [start + (i - 24) * 3600, 4, 6, 90, 2, 10, 2, 9, 9000])}]))});
const names = (answer, zone = near) => answer.zones.filter(z => z.zone === zone).flatMap(z => z.events.map(e => e.name));
/** [is the first zone checked, its warnings] as every plan reads them. */
const read = (day, answer, at) => { const {checked, warnings} = day.checkZones({zones: [near]}, answer, start, at); return [checked, warnings.map(w => w.name)]; };
const honest = (answer, at) => { for (const z of answer.zones) for (const t of [z.checked, z.seen]) assert.ok(t == null || Number.isFinite(t) && t <= at, JSON.stringify(z)); };

/** An open page: each answer goes through the rule with the one it has. */
const tab = day => { let held = null; return async (answer, at) => held = day.keepWarnings(structuredClone(answer), held, at); };
/** A phone with the real worker. `answer` null is offline. The reply and the saved copy have to agree. `told` collects what open pages hear. */
function phone(stored, told = []) {
  const path = scope + 'data/' + area.region + '.json', events = {}, store = new Map(stored ? [[path, Response.json(stored)]] : []);
  let clock = T, next, turn = 0, body = 0;
  // The save lock comes free at `turn`, and the last of the body arrives at `body`.
  const lock = {request: async (name, a, b) => { clock = Math.max(clock, turn); return (b || a)(); }};
  const slow = answer => new Response(new ReadableStream({pull(to) { clock = Math.max(clock, body); to.enqueue(new TextEncoder().encode(JSON.stringify(answer))); to.close(); }}, {highWaterMark: 0}), {headers: {'Content-Type': 'application/json'}});
  const self = {location: {origin}, registration: {scope: origin + scope}, clients: {matchAll: async () => [{postMessage: m => told.push(m)}]}, navigator: {get locks() { return turn ? lock : undefined; }}, addEventListener: (kind, run) => { events[kind] = run; }};
  const caches = {open: async () => ({match: async key => store.get(key)?.clone(), put: async (key, reply) => { store.set(key, reply.clone()); }, delete: async key => store.delete(key)})};
  runInNewContext(sw, {self, caches, URL, Headers, Response, AbortSignal, AbortController, Blob, setTimeout, clearTimeout, Date: class extends Date { static now() { return clock * 1000; } },
    fetch: async url => { if (url !== path || !next) throw Error('Offline'); return body ? slow(next) : Response.json(next); }});
  const visit = async (answer, at, free = 0) => {
    let reply; const waits = [];
    clock = at; next = answer; turn = free; body = 0;
    events.fetch({request: {url: origin + path, method: 'GET', mode: 'cors', cache: 'no-cache', headers: new Headers()}, respondWith: p => { reply = p; }, waitUntil: p => waits.push(p)});
    const response = await reply, given = await response.json(); await Promise.all(waits);
    assert.equal(response.headers.has('X-SC-Saved'), !answer);
    assert.deepEqual(await visit.saved(), given);
    return given;
  };
  visit.saved = () => store.get(path).clone().json();
  visit.tell = async (page, at, {answer = null, free = 0, read = 0} = {}) => { let done; clock = at; next = answer; turn = free; body = read; const sent = [];
    events.message({data: {region: area.region, saved: page.saved, zones: page.zones, shore: page.shore, attempt: 1}, source: {postMessage: m => sent.push(m)}, waitUntil: p => { done = p; }}); await done; return sent; };
  return visit;
}
/** Every way a time can be no time. */
const ahead = {'a second ahead': {checked: T + 1}, 'eighteen minutes ahead': {checked: T + 1080}, 'seen ahead': {checked: null, seen: T + 1}, 'both ahead': {checked: T + 1080, seen: T + 1080},
  'seen ahead of a good check': {checked: T - 5, seen: T + 1}, 'in words': {checked: 'today'}, 'a number in words': {checked: String(T)}};

test('an empty marine check ahead of the clock hides no warning, whichever comes first, also after that time', async () => {
  const day = await load('day');
  for (const open of [() => tab(day), phone]) for (const [why, times] of Object.entries(ahead)) {
    const wrong = pack(row(null, [], times)), good = pack(row(T - 70, [gale]), {saved: T - 298});
    // First: the new warning arrives at once, or after the wrong time has come. The first answer alone is no check.
    for (const at of why === 'seen ahead of a good check' ? [T + 120] : [T, T + 120]) {
      const visit = open(), first = await visit(wrong, T);
      assert.deepEqual(read(day, first, T), [false, []], why);
      assert.deepEqual(read(day, first, T + 120), [false, []], why + ', the clock alone checks nothing'); honest(first, T);
      const later = await visit(at > T ? pack(row(T + 50, [gale]), {saved: T + 60}) : good, at);
      assert.deepEqual(read(day, later, at), [true, [gale.name]], why);
      assert.equal(later.saved, at > T ? T + 60 : good.saved);
    }
    // Second: the warning that was there stays, unchecked, until a real later check.
    const visit = open(); await visit(good, T);
    const after = await visit({...wrong, saved: T}, T);
    assert.deepEqual([read(day, after, T), after.saved], [[false, [gale.name]], T], why); honest(after, T);
    assert.deepEqual(names(after, far), [craft.name]);
    assert.deepEqual(read(day, await visit(pack(row(T + 5, [gale]), {saved: T}), T + 120), T + 120), [true, [gale.name]], why);
    assert.deepEqual(read(day, await visit(pack(row(T + 60), {saved: T}), T + 120), T + 120), [true, []], why + ', a real clear');
  }
});

test('without a signal the phone still has the warning, and no time ahead, after the clock has passed it', async () => {
  const day = await load('day');
  for (const order of ['ahead', 'reverse', 'both']) {
    const visit = phone(), wrong = saved => pack(row(T + 480), {saved}), good = saved => pack(row(T - 60, [gale]), {saved});
    await visit(order === 'reverse' ? good(T - 600) : wrong(T - 600), T);
    const online = await visit(order === 'ahead' ? good(T - 420) : wrong(T - 420), T);
    for (const at of [T + 5, T + 600]) {
      const offline = await visit(null, at);
      assert.deepEqual(offline, online); honest(offline, T);
      assert.deepEqual(names(offline), order === 'both' ? [] : [gale.name], order);
      assert.equal(read(day, offline, at)[0], order === 'ahead', order);
    }
  }
  // A copy that an earlier release saved with its time ahead. The next answer, or the page that shows it, puts it right.
  for (const by of ['answer', 'page']) {
    const legacy = pack(row(T + 480), {saved: T - 600}), visit = phone(legacy), shown = day.keepWarnings(await visit(null, T), null, T);
    assert.deepEqual(read(day, shown, T + 600), [false, []]);
    if (by === 'page') await visit.tell(shown, T); else await visit(pack(row(T - 60, [gale]), {saved: T - 600}), T);
    honest(await visit.saved(), T);
    assert.deepEqual(names(await visit(pack(row(T + 100, [gale]), {saved: T - 600}), T + 600)), [gale.name], by);
  }
  // A page with the warning tells a phone whose own copy is ahead, and is sent nothing that lacks it.
  const visit = phone(pack(row(T + 480), {saved: T - 600})), sent = await visit.tell(day.keepWarnings(pack(row(T - 60, [gale]), {saved: T - 600}), null, T), T);
  assert.deepEqual(names(await visit.saved()), [gale.name]);
  for (const {update} of sent) if (update) assert.deepEqual(names(update), [gale.name]);
});

// Bug caught: a blank marine row in a copy from an earlier release stopped the news. The new warning was saved, but no open page heard of it.
for (const [order, add] of Object.entries({'no blank row': rows => rows, 'a blank row first': rows => [null, ...rows], 'a blank row last': rows => [...rows, null]}))
  for (const by of ['answer', 'page']) test(`open pages hear of a new warning from an ${by === 'page' ? 'offline page' : 'answer'} over a saved copy with ${order}`, async () => {
    const day = await load('day'), told = [], old = pack(row(T - 240), {saved: T - 600}), next = pack(row(T - 60, [gale])), heard = () => told.map(m => [m.region, m.live, names(m.update), names(m.update, far)]);
    const visit = phone({...old, zones: add(old.zones)}, told), send = (answer, at) => by === 'page' ? visit.tell(answer, at) : visit(answer, at);
    await send(next, T);
    const news = [[area.region, by === 'answer', [gale.name], [craft.name]]];
    assert.deepEqual(read(day, await visit.saved(), T), [true, [gale.name]]);
    assert.deepEqual(heard(), news);
    // The same warning again is no news, and neither is a real later clear, which does lift it.
    await send(next, T + 5);
    await send(pack(row(T + 60), {saved: T + 60}), T + 90);
    assert.deepEqual(read(day, await visit.saved(), T + 90), [true, []]);
    assert.deepEqual(heard(), news);
  });

test('a wait for the save lock, or for the end of a download, does not make a time valid', async () => {
  const day = await load('day'), late = T + 120, good = pack(row(T - 60, [gale]));
  for (const at of [T, T + 1, T + 2]) {
    const valid = at > T, wrong = pack(row(T + 1)), why = String(at - T), expected = valid ? [true, []] : [false, [gale.name]];
    // Second, behind another save. Then a real clear, which waits too.
    const visit = phone(good), after = await visit(wrong, at, late);
    assert.deepEqual(read(day, after, late), expected, why);
    assert.deepEqual(read(day, await visit(pack(row(T + 60)), late, late + 5), late + 5), [true, []], why + ', a real clear');
    // First. The warning that follows is a check of its own.
    const first = phone(), alone = await first(wrong, at, late);
    assert.deepEqual(read(day, alone, late), [valid, []], why);
    assert.deepEqual(read(day, await first(good, late, late + 5), late + 5), [true, valid ? [] : [gale.name]], why);
    // A page of an earlier release reports the time as it came.
    const told = phone(good); await told.tell(wrong, at, {free: late});
    assert.deepEqual(read(day, await told.saved(), late), expected, why + ', from a page');
    // Saving a trip reads its forecast to the end first.
    const saving = phone(); await saving.tell({saved: wrong.saved}, at, {answer: wrong, free: late, read: T + 60});
    assert.deepEqual(read(day, await saving.saved(), late), [valid, []], why + ', a slow download');
  }
  // What another answer stored during the wait keeps its own later check.
  const visit = phone(pack(row(T + 60))); await visit.tell(good, T, {free: late});
  assert.deepEqual(read(day, await visit.saved(), late), [true, []]);
});

test('a warning in a row with a wrong time or a damaged part is kept until a later check', async () => {
  const day = await load('day');
  for (const open of [() => tab(day), phone]) {
    for (const times of [{checked: T + 1}, {checked: T + 1080, seen: T + 1080}, {checked: null, seen: T + 1}]) {
      const visit = open(), first = await visit(pack(row(null, [gale], times)), T);
      assert.deepEqual(read(day, first, T), [false, [gale.name]]); honest(first, T);
      // A clear from before the warning came lifts nothing. The other notice in the held zone stays too.
      assert.deepEqual(read(day, await visit(pack(row(T - 60)), T), T), [false, [gale.name]]);
      assert.deepEqual(read(day, await visit(pack(row(T - 50, [craft])), T), T)[1].sort(), [gale.name, craft.name]);
      assert.deepEqual(read(day, await visit(pack(row(T + 30)), T + 60), T + 60), [true, []]);
    }
    const damaged = {'no row': null, 'a word': 'x', 'no zone': {checked: T, events: []}, 'no list': {zone: near, checked: T}, 'an empty event': row(T, [null]), 'an event without an end': row(T, [{...craft, until: null}])};
    for (const [why, bad] of Object.entries(damaged)) for (const reverse of [false, true]) {
      const visit = open(), both = [pack(row(T - 70, [gale])), pack(bad)];
      for (const answer of reverse ? both.toReversed() : both) await visit(answer, T);
      const [checked, seen] = read(day, await visit(pack(null), T), T);
      assert.ok(!checked && seen.includes(gale.name), [why, reverse].join());
      assert.deepEqual(read(day, await visit(pack(row(T + 30)), T + 60), T + 60), [true, []], why);
    }
    // The zone twice: both notices count, and neither row is a check.
    const visit = open(), twice = pack(row(T - 60)); twice.zones.unshift(row(T - 60, [gale]));
    assert.deepEqual(read(day, await visit(twice, T), T), [false, [gale.name]]);
  }
});

test('good marine answers keep their order, ties, zones and weather exactly as published', async () => {
  const days = await Promise.all(files.filter(f => /^day\.[0-9a-f]+\.js$/.test(f)).map(f => readFile(join(root, f), 'utf8')));
  const day = await load('day'), was = await load('day', days.findIndex(text => text.includes('"CAZ"+'))), answers = [];
  for (const saved of [T - 9000, T - 300]) for (const events of [[], [gale], [gale, craft], [{...gale, from: T - 7200, until: T - 1, expires: T - 1}]])
    for (const times of [{checked: T}, {checked: T - 70}, {checked: T - 70, seen: T - 80}, {checked: null}, {checked: null, seen: T - 70}, {}]) answers.push(pack({zone: near, events, ...times}, {saved}));
  answers.push(pack(row(T), {other: row(T, [], {zone: 'PZZ999'})}), {...pack(row(T)), zones: []}, {...pack(row(T, [gale])), id: 'monterey-point-sur'});
  for (const next of answers) for (const held of [null, undefined, ...answers]) { const known = structuredClone(held); assert.deepEqual(day.keepWarnings(next, known, T), was.keepWarnings(next, known, T)); }
  // The rule as published did hide the warning, so the cases above can see it.
  assert.deepEqual(read(was, await tab(was)(pack(row(T + 1)), T), T + 120), [true, []]);
  // A wrong time in one zone says nothing about the other.
  const other = {zone: far, checked: T + 1080, events: []}, held = pack(row(T - 90)), next = pack(row(T - 60, [gale]), {other});
  const kept = day.keepWarnings(next, held, T);
  assert.deepEqual([kept.zones[0], names(kept, far), kept.zones[1].checked], [next.zones[0], [craft.name], null]);
});

test('a Charter compared between two ports shows the warning, or asks for a check, and never a clear score', async () => {
  const [day, styleGuide, {trip, panel}, guide] = await Promise.all([load('day'), load('conditions'), load('views'), readFile(new URL('client' + scope + 'data/guide.json', kit), 'utf8').then(JSON.parse)]);
  const show = (id, answer, at) => { const ctx = {places: directory, place: port(id), area, guide, day: date, slot, now: at, pack: answer, styleGuide, target: 'reef-fish', mode: 'Charter', view: 'trip', heat: true};
    ctx.r = day.outlook(ctx); return {r: ctx.r, page: String(trip(ctx)), sheet: String(panel('warnings', ctx))}; };
  const quiet = {zone: far, checked: T - 200, events: []}, visit = tab(day);
  const first = await visit(pack(row(T + 1), {other: quiet}), T);
  for (const at of [T, T + 120]) {
    const seen = show('morro-bay', first, at);
    assert.equal(seen.r.checked, false); assert.match(seen.page, /Recheck marine bulletins|Check marine bulletins/);
    assert.match(seen.sheet, /need a fresh check/); assert.doesNotMatch(seen.sheet, /No listed alert overlaps/);
  }
  const second = show('port-san-luis', await visit(pack(row(T - 70, [gale]), {other: quiet}), T), T + 120);
  assert.deepEqual([second.r.checked, second.r.warnings.map(w => w.name)], [true, [gale.name]]);
  assert.match(second.page, /Gale Warning/);
  const clear = show('morro-bay', await visit(pack(row(T + 100), {other: {...quiet, checked: T + 100}}), T + 120), T + 120);
  assert.deepEqual([clear.r.checked, clear.r.warnings.length], [true, 0]); assert.ok(clear.r.comfortScore > (second.r.comfortScore ?? 0));
});

test('the app judges a time when the answer arrives, however long the page then waits for its other parts', async () => {
  const app = await printEntry(entryText, await readFile(join(root, file('app')), 'utf8')), day = await load('day'), wrong = pack(row(T + 1)), good = pack(row(T - 50, [gale]));
  let clock = T;
  const keepWarnings = (next, held, at = clock) => day.keepWarnings(next, held, at), nowSec = () => clock, place = port('morro-bay');
  const Clock = class extends Date { static now() { return clock * 1000; } }, path = scope + 'data/' + area.region + '.json';
  // The page's own reader. The last of the body can arrive later than the reply.
  const reader = app.match(/const load = async[\s\S]*?\n\};/)[0].replaceAll('import(', 'modules(');
  const reply = (body = 0) => ({ok: true, headers: new Headers(), json: async () => { clock = Math.max(clock, body); return structuredClone(wrong); }});
  const loader = (fetch, planner = Promise.resolve(), held = new Map()) => Function('held', 'fetch', 'placesURL', 'guideURL', 'guestOnly', 'tripCatalog', 'modules', 'Date', reader + 'return load;')(
    held, fetch, '', '', true, null, () => planner.then(() => ({...day, keepWarnings})), Clock);
  // Opening a port. The planner is there two minutes later, or the app itself is late for a reply that reads.js asked for.
  const opening = app.match(/const arrival = load\([\s\S]*?recovery\(place, choice\.signal\)\);/)[0];
  const open = Function('load', 'regionURL', 'place', 'within', 'planner', 'keepWarnings', 'recovery', 'choice', 'nowSec', 'let copied;' + opening + 'return arrival;');
  const early = await readFile(join(root, file('reads')), 'utf8');
  for (const ahead of [false, true]) for (const at of [T, T + 1, T + 2]) {
    const planner = Promise.withResolvers(), page = {AbortSignal, Date: Clock, document: {querySelector: () => ({getAttribute: () => path})}}, why = [ahead ? 'early read' : 'own read', at - T].join();
    let asked = 0;
    const fetch = async () => { asked++; return reply(); };
    clock = at;
    if (ahead) { runInNewContext(early, {...page, fetch, get globalThis() { return page; }}); await new Promise(setImmediate); clock = T + 60; }
    const waiting = open(loader(fetch, planner.promise, page.firstReads), () => path, place, () => null, planner.promise, keepWarnings, () => assert.fail('no backup'), {}, nowSec);
    await new Promise(setImmediate);
    assert.equal(asked, 1, why + ', the request does not wait');
    clock = T + 120; planner.resolve();
    const answer = await waiting, valid = at > T;
    assert.deepEqual([names(answer), answer.zones[0].checked, answer.saved, answer.points], [[], valid ? T + 1 : null, wrong.saved, wrong.points], why);
    for (const [next, held] of [[answer, good], [good, answer]]) {
      const both = keepWarnings(next, held);
      assert.deepEqual(read(day, both, clock), valid ? [true, []] : [next === good, [gale.name]], why);
      assert.deepEqual(read(day, keepWarnings(pack(row(T + 60)), both), clock), [true, []], why + ', a real clear');
    }
  }
  clock = T;
  // The recheck of an open trip.
  const recheck = app.match(/let last;\s*let pack = await first \|\| await freshForecast\([\s\S]*?active\);/)[0];
  const again = await Function('load', 'regionURL', 'place', 'keepWarnings', 'freshForecast', 'active', 'nowSec', 'let first;return (async()=>{' + recheck + 'return [pack,last];})()')(
    loader(async () => reply(T + 60)), () => path, place, keepWarnings, (id, prior, ask) => ask(() => {}), () => true, nowSec);
  clock = T;
  // A coast plan, which several styles can share for a minute.
  const coast = (await readFile(join(root, file('coast')), 'utf8')).match(/const ask=fresh=>\{[\s\S]*?\n {2}\};/)[0];
  const ask = Function('navigator', 'load', 'spot', 'keepWarnings', 'nowSec', 'back', coast + 'return ask;')({onLine: true}, loader(async () => reply(T + 60)), {region: area.region}, keepWarnings, nowSec, 0);
  const shared = (await ask().request).pack;
  clock = T + 120;
  for (const answer of [...again, shared]) {
    honest(answer, T);
    assert.deepEqual(read(day, keepWarnings(answer, null), clock), [false, []]);
    for (const [next, held] of [[answer, good], [good, answer]]) assert.deepEqual(names(keepWarnings(next, held)), [gale.name]);
  }
  // News from the worker, in an open page that already has the warning.
  const receiver = app.match(/let saveId = [\s\S]*?if \(sw\) \{[\s\S]*?\n\}/)[0], events = {}, worker = {scriptURL: origin + scope + 'sw.js', state: 'activated'}, c = {pack: good, cached: false, regionReady: true};
  clock = T;
  runInNewContext(receiver, {c, navigator: {serviceWorker: {controller: worker, addEventListener: (k, f) => { events[k] = f; }}, onLine: true}, guestOnly: true, front: false, location: {origin}, URL, activePanel: null, keepWarnings, nowSec,
    update() {}, tr: t => t, message() {}, window: {addEventListener() {}}, document: {documentElement: {hasAttribute: () => false}, querySelectorAll: () => []}});
  for (const saved of [good.saved, T - 9000, T - 10]) {
    events.message({source: worker, data: {region: area.region, saved: c.pack.saved, update: {...wrong, saved}, live: true}});
    assert.deepEqual(read(day, c.pack, T + 120), [false, [gale.name]]); honest(c.pack, T);
  }
});
