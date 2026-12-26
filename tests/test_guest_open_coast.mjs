// AGE-5688: a Shore or Spearfishing plan for a beach or pier that stays open reads its notices again, as Kayak does.
// Bug caught: a surf or marine notice posted after the plan opened stayed off the page until it was reloaded. The rest is
// what reading again can break: an older, failed, saved or partial answer taken for an all-clear, or one for a plan that was left.
// The built page's own openCoast runs on invented answers and a simulated clock. No network.
import test, {after, before} from 'node:test';
import assert from 'node:assert/strict';
import {cp, mkdir, mkdtemp, readFile, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {extname, join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {addChartNames} from '../scripts/guest-chart-names.mjs';
import {addGuestEditions} from '../scripts/guest-editions.mjs';
import original from '../release/rebuild-a/server/edition.mjs';
import {landZones} from '../release/rebuild-a/server/worker/regions.mjs';

const kit = new URL('../release/rebuild-a/', import.meta.url), {scope, directory} = original;
const start = Date.parse('2026-12-23T04:30:00-08:00') / 1000, home = 'santa-cruz-monterey-bay';
const spots = {[home]: 'g236700', 'morro-bay': 'olde-port-beach'}, surf = 'High Surf Advisory', gale = 'Gale Warning';
const styles = ['Shore', 'Spearfishing'], settle = () => new Promise(resolve => setTimeout(resolve, 5));
let dist, root, places, sides, visit = 0;

before(async () => {
  dist = await mkdtemp(join(tmpdir(), 'open-coast-'));
  root = join(dist, 'client', scope);
  const entry = join(dist, 'server/edition.mjs');
  await mkdir(join(dist, 'server'));
  await cp(new URL('server/edition.mjs', kit), entry);
  await cp(new URL('client' + scope, kit), root, {recursive: true, filter: path => !extname(path) || path.endsWith('.js') || path.endsWith('/style.css') || path.endsWith('/how-we-score.html')});
  await addChartNames(dist);
  await addGuestEditions(dist);
  places = JSON.parse(await readFile(join(new URL('client' + scope, kit).pathname, 'data/places.json')));
  const {staticFiles} = (await import(pathToFileURL(entry))).default;
  const coasts = await Promise.all(staticFiles.filter(f => /^coast\.[0-9a-f]+\.js$/.test(f)).map(async name => ({name, text: await readFile(join(root, name), 'utf8')})));
  // Every published module stays in the build: the one served now, the first with patch 123 and the one just before it.
  const first = coasts.findIndex(c => c.text.includes('const regions=new Map()'));
  assert.ok(first > 0, 'a page that keeps the notices of each region');
  sides = {latest: coasts.at(-1), first: coasts[first], before: coasts[first - 1]};
});
after(async () => { if (dist) await rm(dist, {recursive: true, force: true}); });

const event = name => ({name, from: start - 3600, until: start + 3 * 86400, expires: start + 2 * 86400});
/** A region's answer as of `minutes` after the start. `land` and `sea` name a notice in the first zone of each list; `edit` changes the result. */
function pack(minutes, {land, sea, region = home, wind = 4, edit} = {}) {
  const at = start + minutes * 60, area = directory.areas.find(a => a.region === region);
  const point = {windAt: start, seaAt: start, hours: Array.from({length: 150}, (_, i) => [start - 1800 + i * 3600, wind, 6, 180, 2, 10, wind / 4, 9, 9000])};
  const rows = (zones, name) => zones.map((zone, i) => ({zone, checked: at, events: name && !i ? [event(name)] : []}));
  const data = {id: region, saved: at, buoys: [], tides: {}, zones: rows(area.zones, sea), shore: rows(landZones.get(region), land),
    points: Object.fromEntries([...directory.areas, ...directory.ports].filter(p => p.region === region).map(p => [p.point, point]))};
  edit?.(data);
  return structuredClone(data);
}
/** One tab. `open` follows a link, `tick` is the page's minute timer, `signal` the phone's own word on its connection. */
async function tab(t, side, run) {
  const heard = [], listen = (type, call) => heard.push([type, call]);
  const page = {location: {hash: ''}, navigator: {onLine: true}, window: {scrollTo() {}, scrollBy() {}, addEventListener: listen}, addEventListener: listen,
    document: {body: {}, hidden: false, createElement: () => ({innerHTML: '', content: {children: []}})}, fetch: async () => { throw Error('offline'); }};
  const held = Object.keys(page).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]), {name, text} = sides[side];
  let clock = start, box, refresh;
  t.mock.method(Date, 'now', () => clock * 1000);
  // Loaded first, so that it is there in time for every page alike.
  await import(pathToFileURL(join(root, text.match(/\.\/(reasons\.[0-9a-f]+\.js)/)[1])));
  const {openCoast} = await import(pathToFileURL(join(root, name)) + '?tab=' + visit++);
  const own = {page, heard, reads: [], answer: null, html: () => box.innerHTML,
    async load(path, saved, signal, fresh) {
      if (!path.includes('/data/')) throw Error('offline');
      own.reads.push({region: path.match(/([a-z-]+)\.json$/)[1], fresh, at: (clock - start) / 60});
      const answer = await own.answer;
      if (!answer || answer instanceof Error) throw answer || Error('offline');
      if (answer.copy) saved(); // the network gave nothing, the phone had this
      return structuredClone(answer.copy ?? answer);
    },
    async open(mode, minute, answer = own.answer, {region = home, day = '2026-12-25'} = {}) {
      own.leave();
      clock = start + minute * 60; own.answer = answer;
      page.location.hash = `#coast:${spots[region]}:${mode}:${day}:13`;
      const mine = box = {isConnected: true, innerHTML: '', addEventListener() {}, contains: () => false, querySelector: () => null, querySelectorAll: () => []};
      const opened = openCoast({innerHTML: '', querySelector: () => mine, querySelectorAll: () => []}, places, own.load, () => mine.isConnected, () => {})
        .then(next => { if (mine.isConnected) refresh = next; });
      if (!(answer instanceof Promise)) await opened;
      await settle();
      return mine.innerHTML;
    },
    leave() { if (box) box.isConnected = false; refresh = null; },
    async tick(minute, answer = own.answer) { clock = start + minute * 60; own.answer = answer; refresh?.(); await settle(); return box.innerHTML; },
    async signal(type, minute, answer = own.answer) {
      clock = start + minute * 60; own.answer = answer; page.navigator.onLine = type === 'online';
      for (const [kind, call] of [...heard]) if (kind === type) call();
      await settle();
      return box.innerHTML;
    }};
  try {
    for (const [key, value] of Object.entries(page)) Object.defineProperty(globalThis, key, {value, configurable: true, writable: true});
    await run(own);
  } finally {
    own.leave();
    for (const [key, value] of held) if (value) Object.defineProperty(globalThis, key, value); else delete globalThis[key];
  }
}
/** What the plan says of its alerts: the notices it names, and whether they still have to be checked. */
const said = html => [[surf, gale].filter(name => html.includes(name)).join(), /on file\. Recheck for updates|Recheck marine alerts before fishing|Marine alerts need a fresh check/.test(html)];
const check = (html, names, recheck, why) => assert.deepEqual(said(html), [names, recheck], why);
/** The two kinds of notice: from land and from sea. */
const notices = [[surf, {land: surf}], [gale, {sea: gale}]];

test('a notice posted later appears, stays through an older and a failed check, and goes with a newer one', async t => {
  for (const mode of [...styles, 'Kayak']) for (const [name, posted] of notices) await tab(t, 'latest', async own => {
    const shown = [await own.open(mode, 0, pack(0)), await own.tick(11, pack(11, posted)), await own.tick(22, pack(4)), await own.tick(33, Error('lost')),
      await own.tick(44, pack(44)), await own.open(mode, 45, pack(45, posted))];
    assert.equal(shown.map(html => Number(html.includes(name))).join(''), '011101', `${mode}, ${name}`);
    assert.deepEqual(own.reads.map(read => read.at), [0, 11, 22, 33, 44, 45], mode);
    assert.ok(own.reads.every(read => read.region === home) && own.reads.slice(1, 5).every(read => read.fresh), mode);
  });
});

test('an open plan reads every ten minutes, and a minute after a failed or a partial answer', async t => {
  const edits = {
    'a marine zone not checked': data => { data.zones.at(-1).checked = null; }, 'a marine zone missing': data => { data.zones.pop(); },
    'a land zone not checked': data => { data.shore.at(-1).checked = null; }, 'no land zones': data => { delete data.shore; },
  };
  for (const mode of styles) for (const [why, answer] of [['failed', () => Error('lost')], ...Object.entries(edits).map(([name, edit]) => [name, at => pack(at, {edit})])]) await tab(t, 'latest', async own => {
    await own.open(mode, 0, pack(0));
    for (let minute = 1; minute <= 32; minute++) await own.tick(minute, minute === 10 ? answer(10) : pack(minute));
    assert.deepEqual(own.reads.map(read => read.at), [0, 10, 11, 21, 31], `${mode}, ${why}`);
    // The first answer of a plan counts the same.
    await own.open(mode, 40, answer(40)); check(own.html(), '', true, `${mode}, ${why}`);
    await own.tick(40.5); assert.equal(own.reads.length, 6);
    check(await own.tick(41, pack(41)), '', false, `${mode}, ${why}`); assert.equal(own.reads.length, 7);
  });
});

test('a land list with a zone missing, added, twice, swapped or damaged is never a full check, and its notice stays', async t => {
  const [first, second, third] = landZones.get(home), row = zone => ({zone, checked: start, events: []});
  const edits = {
    missing: list => list.slice(0, 2), added: list => [...list, row('CAZ043')], twice: list => [...list, row(third)], swapped: list => [...list.slice(0, 2), row('CAZ043')],
    'no row': list => [...list.slice(0, 2), null], 'no zone': list => [...list.slice(0, 2), {checked: start, events: []}], 'no events': list => [...list.slice(0, 2), {zone: third, checked: start}],
    'an empty event': list => [...list.slice(0, 2), {...row(third), events: [null]}], 'an empty event beside the notice': ([one, ...rest]) => [{...one, events: [null, ...one.events]}, ...rest],
  };
  assert.ok(first && second && third);
  const beach = /Surf, beach and coastal flood alerts were not checked/;
  for (const [why, edit] of Object.entries(edits)) await tab(t, 'latest', async own => {
    const answer = pack(0, {land: surf, edit: data => { data.shore = edit(data.shore); }});
    for (const mode of styles) check(await own.open(mode, 0, answer), surf, true, `${mode}, ${why}`);
    const html = await own.open('Kayak', 0, answer);
    assert.ok(html.includes(surf) && beach.test(html), 'Kayak, ' + why);
  });
  await tab(t, 'latest', async own => {
    const answer = pack(0, {land: surf, edit: data => { data.shore.reverse(); }});
    for (const mode of styles) check(await own.open(mode, 0, answer), surf, false, mode + ', another order');
    assert.doesNotMatch(await own.open('Kayak', 0, answer), beach);
  });
});

test('after a wrong zone, a false time or a nameless row the plan is checked again by the next full answer', async t => {
  const [first] = landZones.get(home), row = (zone, events = []) => ({zone, checked: start + 600, events}), lost = ([, ...rest]) => rest;
  const edits = {
    added: list => [...list, row('CAZ043')], swapped: list => [row('CAZ043'), ...lost(list)], 'an hour ahead': ([one, ...rest]) => [{...one, checked: start + 4200}, ...rest], 'in words': ([one, ...rest]) => [{...one, checked: 'today'}, ...rest],
    'without an end': list => [{...row(first), events: [{...event('Other'), until: null}]}, ...lost(list)], 'no row': list => [null, ...lost(list)],
  };
  const beach = /Surf, beach and coastal flood alerts were not checked/;
  for (const mode of [...styles, 'Kayak']) for (const [why, edit] of Object.entries(edits)) await tab(t, 'latest', async own => {
    const label = `${mode}, ${why}`, unchecked = html => mode === 'Kayak' ? beach.test(html) : said(html)[1];
    await own.open(mode, 0, pack(0, {land: surf}));
    const bad = await own.tick(11, pack(10, {edit: data => { data.shore = edit(data.shore); }}));
    // With only a zone added, each real zone has its later check, so the notice is over.
    assert.deepEqual([bad.includes(surf), unchecked(bad)], [why !== 'added', true], label);
    const good = await own.tick(22, pack(22));
    assert.deepEqual([good.includes(surf), unchecked(good)], [false, false], label);
  });
  // A notice in a row without a zone stays through a partial list and a full one while it is in force.
  for (const mode of styles) await tab(t, 'latest', async own => {
    check(await own.open(mode, 0, pack(0, {edit: data => { data.shore.push({checked: start, events: [event(surf)]}); }})), surf, true, mode);
    check(await own.tick(11, pack(11, {edit: data => { data.shore.pop(); }})), surf, true, mode);
    check(await own.tick(22, pack(22)), surf, true, mode);
  });
});

test('only a newer and complete check of the same zone lifts a notice', async t => {
  const each = change => data => { for (const list of [data.zones, data.shore]) list.forEach(change); };
  const answers = {
    older: () => pack(5), 'the same second': () => pack(10), failed: () => Error('lost'), 'another region': () => pack(20, {region: 'morro-bay'}),
    'not checked': () => pack(20, {edit: each(z => { z.checked = null; })}), 'no zones': () => pack(20, {edit: data => { data.zones = []; data.shore = []; }}),
    'no lists': () => pack(20, {edit: data => { delete data.zones; delete data.shore; }}), 'no events': () => pack(20, {edit: each(z => { delete z.events; })}),
    'rows without a zone': () => pack(20, {edit: data => { data.zones = [null]; data.shore = [{}]; }}),
    'an older copy on the phone': () => ({copy: pack(5)}), 'a newer copy on the phone': () => ({copy: pack(20)}),
  };
  for (const mode of styles) for (const [name, posted] of notices) for (const [why, answer] of Object.entries(answers)) await tab(t, 'latest', async own => {
    const label = `${mode}, ${name}, ${why}`;
    await own.open(mode, 0, pack(0));
    check(await own.tick(10, pack(10, posted)), name, false, label);
    check(await own.tick(20, answer()), name, why !== 'older', label);
    // The same for another day chosen on the page, which asks for itself.
    check(await own.open(mode, 22, answer(), {day: '2026-12-24'}), name, why !== 'older', label + ', another day');
    check(await own.tick(33, pack(33)), '', false, label + ', then a newer check');
  });
  // A newer check of the other zones leaves this one. A copy can bring a notice, but is never a check.
  for (const mode of styles) await tab(t, 'latest', async own => {
    await own.open(mode, 0, pack(0, {land: surf, sea: gale}));
    check(await own.tick(10, pack(10, {edit: data => { data.shore[0].checked = null; }})), surf, true, mode);
    check(await own.tick(11, pack(11, {edit: data => { data.shore.shift(); }})), surf, true, mode);
    check(await own.tick(12, pack(12)), '', false, mode);
    check(await own.tick(22, {copy: pack(20, {sea: gale})}), gale, true, mode);
  });
});

test('back online the plan reads once and at once; hidden or left it reads nothing', async t => {
  for (const mode of styles) for (const [name, posted] of notices) await tab(t, 'latest', async own => {
    await own.open(mode, 0, pack(0));
    await own.signal('offline', 3);
    assert.match(await own.tick(3), /Saved conditions\. Check again when connected\./); await own.tick(20);
    assert.equal(own.reads.length, 1, 'offline');
    const html = await own.signal('online', 21, pack(21, posted));
    check(html, name, false, mode); assert.doesNotMatch(html, /Saved conditions/);
    await own.tick(22); assert.equal(own.reads.length, 2, 'one read');
    own.page.document.hidden = true;
    await own.tick(50); await own.signal('online', 51); assert.equal(own.reads.length, 2, 'hidden');
    own.page.document.hidden = false;
    check(await own.tick(52, pack(52)), '', false, mode); assert.equal(own.reads.length, 3, 'seen again');
    // A read under way when the phone is back online is asked again once, however it ends.
    let end; void own.tick(63, new Promise(resolve => { end = resolve; })); await settle();
    await own.signal('online', 63.1, pack(63, posted)); await own.tick(63.2);
    assert.equal(own.reads.length, 4, 'one at a time');
    end(pack(62)); await settle(); check(own.html(), name, false, mode); assert.equal(own.reads.length, 5);
    await own.tick(64); assert.equal(own.reads.length, 5);
    own.leave(); await own.tick(90); await own.signal('offline', 91); await own.signal('online', 92);
    assert.equal(own.reads.length, 5, 'left'); assert.equal(own.heard.filter(([type]) => type === 'online').length, 1, 'one listener');
  });
});

test('an answer for a plan that was left does not reach the next one, and each region keeps its own notices', async t => {
  const away = {region: 'morro-bay'};
  for (const mode of styles) for (const [name, posted] of notices) await tab(t, 'latest', async own => {
    // The first read and a later one are both still under way when the visitor moves on.
    for (const [minute, begin] of [[0, late => own.open(mode, 0, late)], [30, async late => { await own.open(mode, 19, pack(19)); await own.tick(30, late); }]]) {
      let end; const late = new Promise(resolve => { end = resolve; });
      await begin(late);
      check(await own.open(mode, minute + 1, pack(minute + 1, away), away), '', false, mode);
      const {length} = own.reads, before = own.html();
      end(pack(minute, posted)); await settle(); await own.tick(minute + 2);
      assert.equal(own.html(), before, `${mode}, ${name}, a late answer`); assert.equal(own.reads.length, length);
    }
    // There and back: the other region's all-clear lifts nothing here, nor does an older answer or none.
    check(await own.open(mode, 40, pack(40, posted)), name, false, mode);
    check(await own.open(mode, 42, pack(42, away), away), '', false, mode + ' elsewhere');
    const back = await own.open(mode, 44, Error('lost'));
    check(back, name, true, mode + ' back'); assert.match(back, /Forecast unavailable\./);
    await own.open(mode, 46, Error('lost'), away);
    check(await own.open(mode, 48, pack(39)), name, true, mode + ' back, an older answer');
    check(await own.tick(50, pack(50)), '', false, mode + ' back, a newer check');
  });
});

test('the plan read again is the plan a visitor who opens it then would see, with its day, hour and style', async t => {
  // Keep the original notice comparison. For today's layout (including the larger
  // style button), compare two fresh tabs on the same edition.
  for (const [refresh, fresh] of [['first', 'before'], ['latest', 'latest']]) {
    for (const mode of styles) for (const later of [pack(10, {wind: 12}), ...notices.map(([, posted]) => pack(10, {...posted, wind: 12}))]) {
      let again, opened;
      await tab(t, refresh, async own => {
        const first = await own.open(mode, 0, pack(0)); again = await own.tick(10, later);
        assert.notEqual(again, first); assert.equal(own.page.location.hash, `#coast:g236700:${mode}:2026-12-25:13`);
        assert.equal(await own.tick(20, pack(5)), again, 'an older answer brings no old numbers');
      });
      await tab(t, fresh, async own => { opened = await own.open(mode, 10, later); });
      // The reasons for a score come from a late file, which a page just opened does not have yet.
      const plain = html => html.replace(/<p data-why>.*?<\/p>/gs, '').replace(/Without [a-z ]+ readings, shore comfort is limited to 5\/10\./, '').replace(/\s+/g, ' ');
      assert.equal(plain(again), plain(opened), refresh + ' ' + mode);
    }
  }
});

test('Shore and Spearfishing open as before, and Kayak, Boat and Charter do not change', async t => {
  const answers = [pack(0), pack(0, {land: surf}), pack(0, {sea: gale}), pack(0, {edit: data => { delete data.shore; }}), pack(0, {edit: data => { data.zones[0].checked = null; }}), {copy: pack(0, {land: surf})}, Error('lost')];
  for (const mode of styles) for (const [i, answer] of answers.entries()) {
    const seen = {};
    for (const side of ['before', 'first']) await tab(t, side, async own => { seen[side] = await own.open(mode, 0, answer); });
    assert.equal(seen.first, seen.before, mode + ' ' + i); assert.match(seen.first, /data-forecast/);
  }
  const steps = [[10, pack(10, {land: surf, sea: gale})], [20, pack(5)], [30, Error('lost')], [31, pack(31, {edit: data => { data.zones[0].checked = null; }})], [41, {copy: pack(41)}], [42, pack(42)]];
  for (const mode of ['Kayak', 'Boat', 'Charter']) {
    const seen = {};
    for (const side of ['before', 'first']) await tab(t, side, async own => {
      const pages = seen[side] = [await own.open(mode, 0, pack(0))];
      for (const [minute, answer] of steps) pages.push(await own.tick(minute, answer));
      pages.push(await own.signal('offline', 50), await own.tick(50), await own.signal('online', 51, pack(51, {land: surf})), await own.open(mode, 53, pack(52), {day: '2026-12-24'}), JSON.stringify(own.reads));
    });
    assert.deepEqual(seen.first, seen.before, mode);
  }
});
