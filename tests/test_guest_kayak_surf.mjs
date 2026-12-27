// AGE-7653: the front planner's Kayak plan names the surf, beach and coastal flood notices of the launch's land zones.
// Bug caught: a full launch plan, with wind and launch surf, under a posted notice that the Shore plan already named.
// NWS's saved answer goes through the Worker's own reader into the built page, next to the page as it was before.
import test, {after, before} from 'node:test';
import assert from 'node:assert/strict';
import {cp, mkdir, mkdtemp, readFile, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {extname, join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {addChartNames} from '../scripts/guest-chart-names.mjs';
import {addGuestEditions} from '../scripts/guest-editions.mjs';
import original from '../release/rebuild-a/server/edition.mjs';
import {regionalReads} from '../release/rebuild-a/server/worker/regions.mjs';

const kit = new URL('../release/rebuild-a/', import.meta.url), {scope, directory} = original;
const saved = JSON.parse(await readFile(new URL('fixtures/nws-land-alerts/CAZ340.json', import.meta.url)));
const at = text => Date.parse(text) / 1000, now = at('2026-12-22T10:05:00-08:00');
const ends = {'High Surf Advisory': at('2026-12-23T03:00:00-08:00'), 'Coastal Flood Advisory': at('2026-12-26T12:00:00-08:00')};
const unchecked = 'Surf, beach and coastal flood alerts were not checked. See weather.gov before launching.';
const modes = ['Shore', 'Spearfishing', 'Boat', 'Charter'];
let dist, root, sides, places, visit = 0;

before(async () => {
  dist = await mkdtemp(join(tmpdir(), 'kayak-surf-'));
  root = join(dist, 'client', scope);
  const entry = join(dist, 'server/edition.mjs');
  await mkdir(join(dist, 'server'));
  await cp(new URL('server/edition.mjs', kit), entry);
  await cp(new URL('client' + scope, kit), root, {recursive: true, filter: path => !extname(path) || path.endsWith('.js') || path.endsWith('/style.css') || path.endsWith('/how-we-score.html')});
  await addChartNames(dist);
  await addGuestEditions(dist);
  places = JSON.parse(await readFile(join(new URL('client' + scope, kit).pathname, 'data/places.json')));
  // Every published module stays in the build. Take the planner that first says this, and the one just before it.
  const {staticFiles} = (await import(pathToFileURL(entry))).default;
  const all = async id => Promise.all(staticFiles.filter(f => f.startsWith(id + '.') && f.endsWith('.js')).map(async name => ({name, text: await readFile(join(root, name), 'utf8')})));
  const paddles = await all('paddle'), coasts = await all('coast'), first = paddles.findIndex(p => p.text.includes(unchecked));
  assert.ok(first > 0, 'the planner says when land alerts were not checked');
  const using = p => coasts.filter(c => c.text.includes(p.name));
  sides = {before: using(paddles[first - 1]).at(-1), after: using(paddles[first])[0], spanish: staticFiles.findLast(f => f.startsWith('spanish.'))};
  // Patch 095 keeps the whole reading: the page just before it, the first with it and the one served now.
  const kept = coasts.findIndex(c => c.text.includes('keepPack'));
  Object.assign(sides, {partly: coasts.at(kept - 1), wholly: coasts.at(kept), latest: coasts.at(-1)});
});
after(async () => { if (dist) await rm(dist, {recursive: true, force: true}); });

/** The Morro Bay pack the Worker makes from an NWS land answer, with light onshore wind so that a clear plan shows its numbers. */
async function pack(land) {
  const answer = features => new Response(JSON.stringify({...saved, features, updated: '2026-12-22T18:00:00Z'}),
    {headers: {'Content-Type': 'application/geo+json', Date: new Date(now * 1000).toUTCString()}});
  const read = regionalReads(directory, async ({url}) => !url.startsWith('https://api.weather.gov/alerts/') ? new Response(null, {status: 503}) :
    url.includes('PZZ') ? answer([]) : land ? answer(land) : new Response(null, {status: 500}), () => now);
  const hours = Array.from({length: 150}, (_, i) => [at('2026-12-22T10:00:00-08:00') + i * 3600, 4, 6, 180, 2, 10, 1, 9, 9000]);
  return {...await read('morro-bay'), id: 'morro-bay', saved: now, points: {avila: {windAt: now, seaAt: now, hours}}};
}
/** Open the coast page the way a phone does and return the plan it draws. */
async function plan(t, side, data, {mode = 'Kayak', day = '2026-12-22', slot = 13, setup = '', spanish = false, online = true, later} = {}) {
  const box = {isConnected: true, innerHTML: '', addEventListener() {}, contains: () => false, querySelector: () => null, querySelectorAll: () => []};
  const heard = {};
  const page = {location: {hash: `#coast:olde-port-beach:${mode}:${day}:${slot}` + (setup && ':reef-fish:' + setup)}, navigator: {onLine: online}, window: {scrollTo() {}, scrollBy() {}, addEventListener() {}},
    document: {body: {}, createElement: () => ({innerHTML: '', content: {children: []}})}, fetch: async () => { throw Error('offline'); }, addEventListener: (type, run) => { heard[type] = run; }};
  const held = Object.keys(page).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]), {name, text} = sides[side];
  let clock = now, answer = data;
  t.mock.method(Date, 'now', () => clock * 1000);
  const ui = await import(pathToFileURL(join(root, text.match(/\.\/(ui\.[0-9a-f]+\.js)/)[1])));
  const {openCoast} = await import(pathToFileURL(join(root, name)) + '?visit=' + visit++);
  try {
    for (const [key, value] of Object.entries(page)) Object.defineProperty(globalThis, key, {value, configurable: true, writable: true});
    if (spanish) ui.useSpanish(await import(pathToFileURL(join(root, sides.spanish))));
    let reads = 0, opened = 0;
    // Only the plan opened last is on the page.
    const open = (mine = ++opened) => openCoast({innerHTML: '', querySelector: () => box, querySelectorAll: () => []}, places, async (path, saved) => {
      if (path.includes('/data/')) reads++;
      if (answer instanceof Error) throw answer;
      if (answer.copy) saved(); // the network gave nothing, the phone had this
      return structuredClone(answer.copy ?? await answer);
    }, () => mine === opened && box.isConnected, () => {});
    let refresh = await open();
    await later?.(async (minutes, next = answer, onLine = true, how = 'tick') => {
      clock = now + minutes * 60; answer = next; page.navigator.onLine = onLine;
      // A minute's tick, the phone's own word that it is back online, or another day chosen on the page.
      if (how === 'tick') refresh(); else if (how === 'online') heard.online(); else { page.location.hash = page.location.hash.replace(/\d{4}-\d\d-\d\d/, how); refresh = await open(); }
      await new Promise(resolve => setTimeout(resolve, 5));
      return {html: box.innerHTML, reads};
    });
  } finally {
    box.isConnected = false; // the visitor leaves, so a late feed does not paint again
    ui.useSpanish(undefined);
    for (const [key, value] of held) if (value) Object.defineProperty(globalThis, key, value); else delete globalThis[key];
  }
  return box.innerHTML;
}
const top = html => html.match(/<section class="card inset"(?: data-paddle data-kayak-launch="olde-port-beach")?><div data-beach-alerts>(.*?)<\/div>/s)?.[1] ?? '';
const score = html => /Fishing <b>\d/.test(html);

test('each posted notice stands above the launch fields for every trip hour it covers, and is gone an hour after it ends', async t => {
  const data = await pack(saved.features);
  for (const day of ['2026-12-22', '2026-12-23', '2026-12-25', '2026-12-26']) for (const slot of [7, 10, 13]) {
    const start = at(`${day}T${String(slot).padStart(2, '0')}:00:00-08:00`);
    if (start < now) continue;
    const html = await plan(t, 'after', data, {day, slot}), notice = top(html), where = `${day} ${slot}`;
    for (const [name, end] of Object.entries(ends)) assert.equal(notice.includes(name), start < end, `${name}, ${where}`);
    assert.equal(html.includes('data-beach-alerts'), start < ends['Coastal Flood Advisory'], where);
    assert.doesNotMatch(html, /Freeze|alerts were not checked/);
    assert.match(html, /id="max-paddle".*Launch surf/s);
    assert.equal(score(html), start >= ends['Coastal Flood Advisory'], 'no fishing score beside a notice, ' + where);
    if (start >= ends['Coastal Flood Advisory']) assert.equal(html, await plan(t, 'before', data, {day, slot}));
  }
  // A notice that begins during the last hour of the outing counts. One that begins after the return does not.
  for (const [hour, named] of [[17, true], [18, false]]) {
    const late = structuredClone(data);
    late.shore[0].events = [{name: 'Beach Hazards Statement', from: at(`2026-12-22T${hour}:00:00-08:00`), until: ends['High Surf Advisory'], expires: now + 7200}];
    assert.equal(top(await plan(t, 'after', late)).includes('Beach Hazards Statement'), named, 'from ' + hour);
  }
  // No launch is chosen yet: the notice still comes first.
  assert.match(top(await plan(t, 'after', data, {setup: 'k1.choose.2.17.auto'})), /High Surf Advisory/);
});

test('with none posted the Kayak plan does not change, with or without a marine alert', async t => {
  const data = await pack([]), sea = structuredClone(data);
  sea.zones[0].events = [{name: 'Small Craft Advisory', from: now - 3600, until: now + 86400, expires: now + 86400}];
  for (const quiet of [data, sea]) {
    const html = await plan(t, 'after', quiet);
    assert.equal(html, await plan(t, 'before', quiet));
    assert.equal(score(html), quiet === data);
  }
});

test('a failed or missing land check says so by name, and never reads as no warning', async t => {
  const failed = await pack(null), {shore, ...missing} = await pack([]), old = await pack([]), part = await pack(saved.features);
  assert.deepEqual([failed.shore[0].checked, shore.length], [null, 1]);
  old.shore[0].checked = now - 7 * 3600;
  part.shore.push({zone: 'CAZ346', name: 'Santa Barbara County Central Coast Beaches', checked: null, events: []});
  for (const [why, data, extra] of [['failed', failed], ['missing', missing], ['seven hours old', old], ['no forecast', null], ['offline', {...missing, shore}, {online: false}], ['one zone of two', part]]) {
    const html = await plan(t, 'after', data, extra), notice = top(html);
    assert.ok(notice.includes(unchecked), why);
    assert.equal(notice.includes('High Surf Advisory'), why === 'one zone of two', why);
    assert.ok(!score(html), why);
  }
});

test('the notice and the missing check are in Spanish on a Spanish page', async t => {
  const posted = top(await plan(t, 'after', await pack(saved.features), {spanish: true}));
  assert.match(posted, /Advertencia de inundación costera · Advertencia de fuerte oleaje/);
  assert.match(posted, /La alerta coincide con la salida/);
  assert.match(top(await plan(t, 'after', await pack(null), {spanish: true})), /No se han consultado las alertas de oleaje, playa e inundación costera\. Consulta weather\.gov antes de salir al agua\./);
});

test('a notice for one of several zones names that zone; one for all of them does not', async t => {
  const data = await pack(saved.features), other = {zone: 'CAZ346', name: 'Santa Barbara County Central Coast Beaches', checked: now, events: []};
  const [flood, surf] = ['Coastal Flood Advisory', 'High Surf Advisory'], own = data.shore[0];
  assert.match(top(await plan(t, 'after', data)), /<strong>Coastal Flood Advisory · High Surf Advisory<\/strong>/);
  const elsewhere = {...data, shore: [{...own, events: own.events.filter(e => e.name === flood)}, {...other, events: own.events}]};
  assert.match(top(await plan(t, 'after', elsewhere)), /<strong>Coastal Flood Advisory · High Surf Advisory \(Santa Barbara County Central Coast Beaches\)<\/strong>/);
  assert.match(top(await plan(t, 'after', {...data, shore: [own, other]})), new RegExp(`${flood} \\(${own.name}\\) · ${surf} \\(${own.name}\\)`));
});

test('a plan that stays open reads the notices again, and an old clear check never stands for a failed one', async t => {
  const clear = await pack([]), posted = await pack(saved.features), later = (data, minutes) => ({...structuredClone(data), saved: now + minutes * 60, shore: data.shore.map(z => ({...z, checked: now + minutes * 60}))});
  {
    const mode = 'Kayak';
    await plan(t, 'after', clear, {later: async tick => {
      let page = await tick(9);
      assert.equal(page.reads, 1, mode); assert.doesNotMatch(page.html, /High Surf Advisory/);
      const windy = later(posted, 10); windy.points.avila.hours = windy.points.avila.hours.map(h => h.with(1, 13).with(2, 17));
      assert.doesNotMatch(page.html, /\b13\b[^<]*\b17 kt/);
      page = await tick(10, windy);
      assert.equal(page.reads, 2, mode); assert.match(page.html, /High Surf Advisory/, mode);
      assert.match(page.html, /\b13\b[^<]*\b17 kt/, 'the numbers are the new ones');
      // The next read fails: what is known stays, and the missing check is said. It is asked for again a minute later.
      page = await tick(20, Error('offline'));
      assert.match(page.html, /High Surf Advisory/, mode);
      assert.ok(top(page.html).includes(unchecked));
      assert.equal((await tick(20.5)).reads, 3, mode);
      page = await tick(21, later(clear, 21));
      assert.equal(page.reads, 4, mode); assert.doesNotMatch(page.html, /High Surf Advisory|alerts were not checked/, mode);
    }});
  }
  await plan(t, 'after', clear, {later: async tick => {
    assert.ok(top((await tick(10, Error('offline'))).html).includes(unchecked), 'a clear check from before does not stand');
    assert.ok(top((await tick(12, clear, false)).html).includes(unchecked), 'offline');
    const page = await tick(12.2, later(posted, 12));
    assert.match(top(page.html), /High Surf Advisory/, 'read at once when the phone is back online'); assert.ok(!top(page.html).includes(unchecked));
    await tick(14, clear, false);
    assert.equal((await tick(14.5, later(posted, 14))).reads, page.reads + 1, 'not only when ten minutes are over');
    // NWS did not answer for the zone: the notice stays, marked as not checked.
    const missed = later(posted, 25); missed.shore = missed.shore.map(z => ({...z, checked: null, events: []}));
    const kept = top((await tick(25, missed)).html);
    assert.match(kept, /High Surf Advisory/); assert.ok(kept.includes(unchecked));
  }});
  // The other plans read once, as before, and stay the same as time goes on.
  for (const mode of modes) {
    const seen = {};
    for (const side of ['before', 'after']) await plan(t, side, posted, {mode, later: async tick => { seen[side] = [await tick(12), await tick(45, later(clear, 45)), await tick(50, Error('offline'))]; }});
    assert.deepEqual(seen.after, seen.before, mode); assert.equal(seen.after[2].reads, 1, mode);
  }
});

test('the newest check of a zone stands, also on another day of the plan and right after the phone is back online', async t => {
  const clear = await pack([]), posted = await pack(saved.features), later = (data, minutes) => ({...structuredClone(data), saved: now + minutes * 60, shore: data.shore.map(z => ({...z, checked: now + minutes * 60}))});
  const missing = (data, minutes) => ({...later(data, minutes), shore: data.shore.map(z => ({...z, checked: null, events: []}))});
  await plan(t, 'after', clear, {later: async tick => {
    await tick(10, later(posted, 10));
    // An older clear answer comes in after the newer one.
    let notice = top((await tick(20, later(clear, 5))).html);
    assert.match(notice, /High Surf Advisory/, 'an older clear check does not lift it');
    // NWS does not answer for the zone, and the paddler picks another day within the minute, then another a while later.
    await tick(30, missing(clear, 30));
    for (const minutes of [30.5, 33]) {
      notice = top((await tick(minutes, missing(clear, minutes), true, minutes === 33 ? '2026-12-22' : '2026-12-23')).html);
      assert.match(notice, minutes === 33 ? /High Surf Advisory/ : /Coastal Flood Advisory/, String(minutes)); assert.ok(notice.includes(unchecked), String(minutes));
    }
    // After a missing check, an answer older than the last good one is no all-clear either.
    notice = top((await tick(44, later(clear, 8))).html);
    assert.match(notice, /High Surf Advisory/); assert.ok(notice.includes(unchecked));
    assert.equal(top((await tick(55, later(clear, 55))).html), '');
  }});
  await plan(t, 'after', clear, {later: async tick => {
    const {reads} = await tick(3), page = await tick(4, later(posted, 4), true, 'online');
    assert.equal(page.reads, reads + 1); assert.match(top(page.html), /High Surf Advisory/);
    assert.ok(!top((await tick(14.5, later(posted, 4))).html).includes(unchecked), 'the same check again is still a check');
    // Another answer of the same second is an all-clear only when it knows the same notices, with the same end.
    let notice = top((await tick(25, later(clear, 4))).html);
    assert.match(notice, /High Surf Advisory/); assert.ok(notice.includes(unchecked));
    await tick(26, later(posted, 26));
    const short = later(posted, 26); short.shore = short.shore.map(z => ({...z, events: z.events.map(e => ({...e, until: now + 3600}))}));
    notice = top((await tick(36.5, short)).html);
    assert.match(notice, /Coastal Flood Advisory · High Surf Advisory/, 'a shorter end from the same second does not lift it'); assert.ok(notice.includes(unchecked));
    // The read fails, and fails again for another hour chosen on the page: the notice stays.
    await tick(38, later(posted, 38)); await tick(48.5, Error('offline'));
    notice = top((await tick(49, Error('offline'), true, '2026-12-23')).html);
    assert.match(notice, /Coastal Flood Advisory/); assert.ok(notice.includes(unchecked));
    // Then the reading from before the failed one comes back: it is not a new check. A newer one is.
    assert.ok(top((await tick(51, later(posted, 38), true, '2026-12-22')).html).includes(unchecked), 'an old check after a failed one');
    assert.ok(!top((await tick(52.5, later(posted, 52))).html).includes(unchecked), 'read again after a minute');
  }});
  // A clear answer, then one of the same second with a notice for another day: they differ, so today is not checked either.
  await plan(t, 'after', clear, {later: async tick => {
    const more = later(clear, 0); more.shore = more.shore.map(z => ({...z, events: [{name: 'High Surf Advisory', from: now + 2 * 86400, until: now + 3 * 86400, expires: now + 3 * 86400}]}));
    const {html} = await tick(10, more); assert.ok(top(html).includes(unchecked)); assert.doesNotMatch(html, /High Surf Advisory/);
    assert.equal(top((await tick(11.5, {...more, shore: more.shore.map(z => ({...z, checked: now + 660}))})).html), '', 'a newer check settles it');
  }});
  // One zone of two that cannot be read is never an all-clear, on the first reading or a later one.
  for (const broken of [{zone: 'CAZ346', checked: now, events: {}}, {zone: 'CAZ346', checked: now}, null]) {
    const part = {...structuredClone(clear), shore: [clear.shore[0], broken]};
    assert.ok(top(await plan(t, 'after', part)).includes(unchecked), JSON.stringify(broken));
    await plan(t, 'after', clear, {later: async tick => {
      const next = later(clear, 10); next.shore.push(broken);
      assert.ok(top((await tick(10, next)).html).includes(unchecked), JSON.stringify(broken));
    }});
  }
  // The phone is back online while a read is still under way, and that read then brings the all-clear from before: it is asked again at once.
  // So is the first read of a plan. One more read, not a row of them.
  for (const how of ['tick', '2026-12-23']) await plan(t, 'after', clear, {later: async tick => {
    let release; const {reads} = await tick(1), slow = tick(12, new Promise(resolve => { release = resolve; }), true, how);
    await new Promise(resolve => setTimeout(resolve, 5));
    await tick(12.1, later(posted, 12), true, 'online');
    release(later(clear, 11)); await slow;
    const page = await tick(12.2, later(posted, 12));
    assert.match(top(page.html), /Coastal Flood Advisory/, how); assert.ok(!top(page.html).includes(unchecked), how);
    assert.equal(page.reads, reads + 2, how);
    assert.equal((await tick(20, later(posted, 20))).reads, reads + 2, 'then every ten minutes again');
  }});
  // The phone is back online while a read is still under way, and that read then fails: the next one starts at once.
  await plan(t, 'after', clear, {later: async tick => {
    let fail; const {reads} = await tick(3), slow = new Promise((_, reject) => { fail = reject; });
    await tick(10, slow); await tick(10.1, slow, true, 'online'); await tick(10.1, later(posted, 10), true, 'online');
    fail(Error('lost')); await new Promise(resolve => setTimeout(resolve, 5));
    const page = await tick(10.2); assert.equal(page.reads, reads + 2); assert.match(top(page.html), /High Surf Advisory/);
  }});
});

test('a copy saved on the phone names a newer notice while the plan is open, and is never a check', async t => {
  const clear = await pack([]), posted = await pack(saved.features), later = (data, minutes) => ({...structuredClone(data), saved: now + minutes * 60, shore: data.shore.map(z => ({...z, checked: now + minutes * 60}))});
  await plan(t, 'after', clear, {later: async tick => {
    const copy = later(posted, 8); copy.points.avila.hours = copy.points.avila.hours.map(h => h.with(1, 13).with(2, 17));
    let {html, reads} = await tick(10, {copy});
    assert.match(top(html), /Coastal Flood Advisory · High Surf Advisory/); assert.ok(top(html).includes(unchecked));
    assert.doesNotMatch(html, /\b13\b[^<]*\b17 kt/, 'the numbers stay those of the last real answer');
    // An older copy lifts nothing, and the next read follows after a minute, as after any failed one.
    ({html} = await tick(11.1, {copy: later(clear, 5)}));
    assert.match(top(html), /High Surf Advisory/); assert.ok(top(html).includes(unchecked));
    const page = await tick(12.2, later(clear, 12)); assert.equal(page.reads, reads + 2); assert.equal(top(page.html), '');
    // Not even a copy with a newer all-clear reads as checked.
    assert.ok(top((await tick(23, {copy: later(clear, 20)})).html).includes(unchecked));
  }});
  // The plan opens on a copy. A real answer older than that copy is no check either; a newer one is.
  assert.ok(top(await plan(t, 'after', {copy: clear})).includes(unchecked));
  await plan(t, 'after', {copy: later(clear, 0)}, {later: async tick => {
    assert.ok(top((await tick(1.1, later(clear, -3))).html).includes(unchecked), 'older than the copy');
    assert.equal(top((await tick(2.2, later(clear, 2))).html), '');
  }});
  // The same on another day of the plan, after a real answer.
  await plan(t, 'after', clear, {later: async tick => {
    await tick(2, {copy: later(posted, 2)}, true, '2026-12-23');
    const notice = top((await tick(3.1, later(clear, 1))).html);
    assert.match(notice, /Coastal Flood Advisory/); assert.ok(notice.includes(unchecked));
  }});
  // A copy with a newer all-clear lifts nothing, while the plan is open and on another day of it. A newer real check does.
  for (const how of ['tick', '2026-12-23']) await plan(t, 'after', posted, {later: async tick => {
    const notice = top((await tick(10, {copy: later(clear, 5)}, true, how)).html);
    assert.match(notice, /Coastal Flood Advisory/); assert.ok(notice.includes(unchecked));
    assert.match(top((await tick(11.1, later(clear, 4))).html), /Coastal Flood Advisory/, 'older than the copy');
    assert.equal(top((await tick(12.2, later(clear, 12))).html), '');
    // Nor does a copy older than that check bring the lifted notice back.
    const old = top((await tick(23, {copy: later(posted, 6)})).html);
    assert.doesNotMatch(old, /Coastal Flood Advisory/); assert.ok(old.includes(unchecked));
  }});
  // The phone may have saved an incomplete answer: a zone without a check, its notices, and the time they were seen.
  const incomplete = (data, minutes) => { const copy = later(data, minutes); return {copy: {...copy, shore: copy.shore.map(z => ({...z, checked: null, seen: z.checked}))}}; };
  await plan(t, 'after', incomplete(posted, 5), {later: async tick => {
    const notice = top((await tick(6.1, later(clear, 4))).html);
    assert.match(notice, /Coastal Flood Advisory/, 'an all-clear older than the notice'); assert.ok(notice.includes(unchecked));
    assert.equal(top((await tick(7.2, later(clear, 7))).html), '');
  }});
  await plan(t, 'after', clear, {later: async tick => {
    const notice = top((await tick(10, incomplete(posted, 5))).html);
    assert.match(notice, /Coastal Flood Advisory/, 'newer than the check'); assert.ok(notice.includes(unchecked));
  }});
  // Nothing at all at first, then a copy.
  await plan(t, 'after', Error('offline'), {later: async tick => {
    const notice = top((await tick(1.1, {copy: later(posted, 0)})).html);
    assert.match(notice, /High Surf Advisory/); assert.ok(notice.includes(unchecked));
  }});
});

// Bug caught: an open plan took the whole of every real answer but its land notices. One from before the answer on the
// page, out of another edge cache, took a Gale Warning away and brought the old hours back for ten minutes.
const gale = 'Gale Warning', unverified = 'Current marine alerts need verification.';
/** A whole answer read `minutes` after opening, with or without the Gale Warning, and with its own wind and gusts. */
function reading(data, minutes, posted, wind, gust) {
  const next = structuredClone(data), checked = next.saved = now + minutes * 60;
  next.zones = next.zones.map(z => ({...z, checked, events: posted ? [{name: gale, from: now - 3600, until: now + 2 * 86400, expires: now + 86400}] : []}));
  next.shore = next.shore.map(z => ({...z, checked}));
  next.points.avila.hours = next.points.avila.hours.map(h => h.with(1, wind).with(2, gust));
  return next;
}
const said = html => ({gale: html.includes(gale), unverified: html.includes(unverified), unchecked: html.includes(unchecked),
  wind: html.match(/Peak wind (\d+) kt · gusts (\d+) kt/)?.slice(1).join() ?? null});

test('an answer older than the one on the page lifts no marine warning and brings no old numbers', async t => {
  const clear = await pack([]), checked = {unverified: false, unchecked: false};
  await plan(t, 'latest', reading(clear, 0, false, 4, 6), {later: async tick => {
    const shown = {gale: true, wind: '13,17', ...checked};
    assert.deepEqual(said((await tick(10, reading(clear, 10, true, 13, 17))).html), shown);
    const old = await tick(20, reading(clear, 5, false, 5, 8));
    assert.equal(old.reads, 3); assert.deepEqual(said(old.html), shown);
    // The same answer on another day of the plan.
    assert.deepEqual(said((await tick(22, reading(clear, 5, false, 5, 8), true, '2026-12-23')).html), shown);
    assert.deepEqual(said((await tick(33, reading(clear, 33, false, 6, 9))).html), {gale: false, wind: '6,9', ...checked}, 'a newer answer lifts it');
  }});
});

test('neither a copy saved on the phone nor a failed read lifts a marine warning, and a copy can add one', async t => {
  const clear = await pack([]), missed = {unverified: true, unchecked: true}, shown = {gale: true, wind: '13,17', ...missed};
  for (const minutes of [5, 15]) await plan(t, 'latest', reading(clear, 0, false, 4, 6), {later: async tick => {
    await tick(10, reading(clear, 10, true, 13, 17));
    assert.deepEqual(said((await tick(20, {copy: reading(clear, minutes, false, 5, 8)})).html), shown, 'a copy from minute ' + minutes);
    assert.deepEqual(said((await tick(21.1, reading(clear, 6, false, 5, 8))).html), shown, 'then a real answer from before');
    assert.deepEqual(said((await tick(22.2, Error('offline'))).html), shown, 'then a failed read');
    assert.deepEqual(said((await tick(23.3, reading(clear, 10, true, 13, 17))).html), shown, 'the answer from before it is no new check');
    // With no forecast for the day chosen now, the warning is named without the old numbers. An old answer still lifts nothing.
    const failed = (await tick(24.4, Error('offline'), true, '2026-12-23')).html;
    assert.deepEqual(said(failed), {...shown, wind: null}); assert.match(failed, /Forecast unavailable/);
    assert.deepEqual(said((await tick(25.5, reading(clear, 6, false, 5, 8))).html), shown);
    assert.deepEqual(said((await tick(26.6, reading(clear, 26, false, 6, 9))).html), {gale: false, wind: '6,9', unverified: false, unchecked: false});
  }});
  await plan(t, 'latest', reading(clear, 0, false, 4, 6), {later: async tick => {
    assert.deepEqual(said((await tick(10, {copy: reading(clear, 8, true, 13, 17)})).html), {gale: true, wind: '4,6', ...missed});
  }});
});

test('a row without a zone counts against its own answer only', async t => {
  const clear = await pack([]);
  for (const row of [null, {}, {zone: '', checked: now, events: []}]) {
    const broken = minutes => { const next = reading(clear, minutes, false, 4, 6); next.shore.push(row); return next; };
    for (const opens of [true, false]) await plan(t, 'latest', opens ? broken(0) : clear, {later: async tick => {
      const why = JSON.stringify(row) + opens;
      assert.ok(said((await tick(opens ? 0.5 : 10, broken(opens ? 0 : 10))).html).unchecked, why);
      assert.equal(top((await tick(11.1, reading(clear, 11, false, 4, 6))).html), '', why + ', the first good answer');
      assert.ok(said((await tick(22, broken(22))).html).unchecked, why + ', again');
      assert.ok(said((await tick(23.1, Error('offline'))).html).unchecked, why + ', then a failed read');
      assert.equal(top((await tick(24.2, reading(clear, 24, false, 4, 6))).html), '', why);
    }});
  }
});

test('keeping the whole reading changes nothing on a first reading, on answers that come in order, or on the other plans', async t => {
  const clear = reading(await pack([]), 0, false, 4, 6), posted = reading(await pack(saved.features), 0, true, 13, 17), {shore, ...missing} = clear;
  for (const data of [clear, posted, missing, {copy: posted}, null, Error('offline')]) for (const mode of ['Kayak', ...modes]) {
    const seen = {};
    for (const side of ['partly', 'wholly']) await plan(t, side, data, {mode, later: async tick => {
      seen[side] = [await tick(1.1), await tick(12, reading(clear, 12, false, 6, 9)), await tick(23, reading(posted, 23, true, 13, 17)), await tick(24, reading(clear, 24, false, 4, 6), true, '2026-12-23')];
    }});
    assert.deepEqual(seen.wholly, seen.partly, mode);
  }
});

test('Shore, Spearfishing, Boat and Charter plans are byte for byte the same', async t => {
  for (const land of [saved.features, null, []]) {
    const data = await pack(land);
    for (const mode of modes) {
      const html = await plan(t, 'after', data, {mode});
      assert.equal(html, await plan(t, 'before', data, {mode}), mode);
      assert.match(html, /data-forecast/, mode);
    }
  }
});
