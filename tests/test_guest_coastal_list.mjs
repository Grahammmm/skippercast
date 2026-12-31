// AGE-5688: a Shore or Spearfishing trip is checked for coastal alerts only when the answer has one good row for each
// land zone of its region, and no other. Bug caught: the page read the list against itself, so an answer that had lost a
// zone, or had another region's in its place, passed for a full check. A warning in any row stays whatever the list lacks.
// The built page's own modules run on invented answers. No network.
import test, {after, before} from 'node:test';
import assert from 'node:assert/strict';
import {cp, mkdir, mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {runInNewContext} from 'node:vm';
import {tmpdir} from 'node:os';
import {extname, join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {addChartNames} from '../scripts/guest-chart-names.mjs';
import {addGuestEditions} from '../scripts/guest-editions.mjs';
import original from '../release/rebuild-a/server/edition.mjs';
import {landZones} from '../release/rebuild-a/server/worker/regions.mjs';

const kit = new URL('../release/rebuild-a/', import.meta.url), {scope, directory} = original;
const now = Date.parse('2026-12-23T07:00:00-08:00') / 1000, date = '2026-12-23', slot = 10, start = now + 3 * 3600;
const coastal = ['Shore', 'Spearfishing'], spots = [...directory.areas, ...directory.ports];
const flood = {name: 'Coastal Flood Warning', from: now, until: now + 86400, expires: now + 43200};
let dist, root, files, guide, sw, unlisted; // `unlisted` is the last day module without the land list. Later editions add more after it.
const file = (id, nth = -1) => files.filter(f => f.startsWith(id + '.') && f.endsWith('.js')).at(nth);
const load = (id, nth) => import(pathToFileURL(join(root, file(id, nth))));

before(async () => {
  dist = await mkdtemp(join(tmpdir(), 'coastal-list-'));
  root = join(dist, 'client', scope);
  const entry = join(dist, 'server/edition.mjs');
  await mkdir(join(dist, 'server'));
  await cp(new URL('server/edition.mjs', kit), entry);
  await cp(new URL('client' + scope, kit), root, {recursive: true, filter: path => !extname(path) || path.endsWith('.js') || path.endsWith('/style.css') || path.endsWith('/how-we-score.html')});
  await addChartNames(dist);
  await addGuestEditions(dist);
  ({staticFiles: files, sw} = (await import(pathToFileURL(entry))).default);
  const days = await Promise.all(files.filter(f => /^day\.[0-9a-f]+\.js$/.test(f)).map(f => readFile(join(root, f), 'utf8')));
  unlisted = days.findIndex(text => text.includes('"CAZ"+')) - 1;
  assert.ok(unlisted >= 0);
  guide = JSON.parse(await readFile(new URL('client' + scope + 'data/guide.json', kit)));
});
after(async () => { if (dist) await rm(dist, {recursive: true, force: true}); });

const row = (zone, events = [], checked = now - 600) => ({zone, name: 'Coast ' + zone, checked, events});
const areaOf = place => directory.areas.find(a => a.region === place.region);
const packOf = (place, shore, zones = areaOf(place).zones.map(zone => row(zone))) => ({id: place.region, saved: now - 60, buoys: [], tides: {}, zones, shore,
  points: {[place.point]: {windAt: now - 3600, seaAt: now - 3600, hours: Array.from({length: 24}, (_, i) => [now + i * 3600, 4, 6, 90, 2, 10, 2, 9, 9000]), coast: Array.from({length: 24}, (_, i) => [now + i * 3600, 4, 6, 0])}}});
/** Every way a list can fall short, from a full one. `kept` is false where the row with the warning itself is gone. */
function* short(codes, rows) {
  const other = [...landZones.values()].flat().find(code => !codes.includes(code));
  yield ['no list', undefined, false]; yield ['an empty list', [], false]; yield ['no list but words', 'none', false];
  yield ['one more zone', [...rows(), row(other)]]; yield ['one more empty row', [...rows(), null]];
  for (const [i, code] of codes.entries()) {
    // The warning is in the first row, or in the second when the first is the one that suffers.
    const list = rows(i ? 0 : 1), kept = codes.length > 1, swap = next => list.map((z, n) => n === i ? next : z);
    yield [code + ' missing', list.filter((_, n) => n !== i), kept];
    yield [code + ' replaced', swap(row(other)), kept];
    yield [code + ' twice', [...list, row(code)], kept];
    if (codes.length > 1) yield [code + ' in place of another', list.map(z => row(code, z.events)), kept];
    for (const [why, next] of Object.entries({'not checked': row(code, [], null), old: row(code, [], now - 7 * 3600), 'from the future': row(code, [], now + 60), 'a date in words': row(code, [], 'today'),
      null: null, 'a word': 'x', 'without a zone': {checked: now, events: []}, 'without events': {zone: code, checked: now}, 'events in one object': {zone: code, checked: now, events: {}},
      'an empty event': row(code, [null]), 'an event without a name': row(code, [{...flood, name: undefined}]), 'an event with a number for a name': row(code, [{...flood, name: 7}]), 'an event without an end': row(code, [{...flood, until: null}])}))
      yield [`${code} ${why}`, swap(next), kept];
  }
}
const listOf = codes => (warned = 0) => codes.map((code, i) => row(code, i === warned ? [flood] : []));

test('every destination of all 21 regions needs exactly its own land zones, in any order', async () => {
  const {checkZones} = await load('day');
  assert.equal(landZones.size, 21); assert.equal(spots.length, 39);
  let cases = 0;
  for (const place of spots) for (const mode of coastal) {
    const codes = landZones.get(place.region), rows = listOf(codes), read = shore => checkZones(areaOf(place), packOf(place, shore), start, now, 3, mode);
    for (const list of [rows(), rows().toReversed(), codes.map(code => row(code))]) {
      const {checked, landChecked, warnings} = read(list);
      assert.deepEqual([checked, landChecked, warnings.map(w => [w.name, w.land, w.stale])], [true, true, list.some(z => z.events.length) ? [[flood.name, true, false]] : []], place.id);
    }
    for (const [why, list, kept = true] of short(codes, rows)) {
      const {checked, landChecked, warnings} = read(list), label = `${place.id}, ${mode}, ${why}`;
      assert.deepEqual([checked, landChecked], [false, false], label);
      if (kept) assert.ok(warnings.some(w => w.name === flood.name && w.land && !w.stale), label);
      cases++;
    }
  }
  assert.ok(cases > 2000, String(cases));
});

test('the page before this one took a missing or a replaced zone for a full check', async () => {
  const day = await Promise.all([unlisted, -1].map(async nth => (await load('day', nth)).checkZones)), wrong = {missing: [0, 0], replaced: [0, 0]};
  for (const place of spots) for (const mode of coastal) {
    const codes = landZones.get(place.region);
    for (const [why, list] of short(codes, listOf(codes))) for (const kind of Object.keys(wrong)) if (why.endsWith(' ' + kind))
      for (const [side, checkZones] of day.entries()) wrong[kind][side] += checkZones(areaOf(place), packOf(place, list), start, now, 3, mode).checked;
  }
  assert.deepEqual(wrong, {missing: [114, 0], replaced: [150, 0]});
});

test('the marine check stays independent while Boat includes notices at its entry', async () => {
  const [old, day] = await Promise.all([load('day', unlisted), load('day')]), gale = {...flood, name: 'Gale Warning'};
  const names = (result, land) => result.warnings.filter(w => w.land === land).map(w => [w.name, w.zone, w.stale]);
  for (const place of spots) {
    const area = areaOf(place), codes = landZones.get(place.region), full = listOf(codes)(), seas = [area.zones.map(zone => row(zone)), area.zones.map(zone => row(zone, [gale])),
      area.zones.slice(1).map(zone => row(zone)), area.zones.map((zone, i) => row(zone, [], i ? now : null)), area.zones.map(zone => row(zone, [{...gale, expires: now - 60}])), [...area.zones, area.zones[0]].map(zone => row(zone)), []];
    for (const zones of seas) for (const duration of [3, 9]) {
      for (const mode of ['Boat', 'Charter', '']) for (const [which, shore] of [['full', full], ...short(codes, listOf(codes))]) {
        const previous = old.checkZones(area, packOf(place, [], zones), start, now, duration, mode);
        const current = day.checkZones(area, packOf(place, shore, zones), start, now, duration, mode);
        assert.deepEqual([current.checked, names(current, false)], [previous.checked, names(previous, false)], place.id + mode);
        if (mode !== 'Boat') assert.deepEqual(names(current, true), [], place.id + mode);
        else {
          assert.ok(names(current, true).every(([, zone]) => codes.includes(zone)), place.id + which);
          if (which === 'full') assert.deepEqual(names(current, true), [[flood.name, codes[0], false]], place.id);
        }
      }
      // With the whole land list, the coastal modes read as before too.
      for (const mode of coastal) {
        const previous = old.checkZones(area, packOf(place, full, zones), start, now, duration, mode);
        const current = day.checkZones(area, packOf(place, full, zones), start, now, duration, mode);
        assert.deepEqual([current.checked, current.landChecked, names(current, false), names(current, true)],
          [previous.checked, previous.landChecked, names(previous, false), names(previous, true)], place.id + mode);
      }
    }
    // Kayak asks for the land list alone.
    const beach = shore => day.checkZones({zones: []}, packOf(place, shore), start, now, 9, 'Shore').landChecked;
    assert.equal(beach(full), true);
    for (const [why, shore] of short(codes, listOf(codes))) assert.equal(beach(shore), false, place.id + ' ' + why);
  }
});

test('Charter, Kayak and Pier alert sheets use their marine check', async () => {
  const [{outlook}, {panel}, styleGuide, {warningDetails}] = await Promise.all(['day', 'views', 'conditions', 'reasons'].map(id => load(id)));
  const place = directory.ports.find(p => p.id === 'morro-bay'), area = areaOf(place);
  for (const mode of ['Charter', 'Kayak', 'Pier']) for (const why of [undefined, {warningDetails}]) {
    const show = pack => {
      const ctx = {places: directory, area, place, guide, mode, pack, day: date, slot, now, styleGuide, why};
      return String(panel('warnings', {...ctx, r: outlook(ctx)}));
    };
    const clear = show(packOf(place));
    assert.match(clear, /No listed alert overlaps/, mode);
    assert.doesNotMatch(clear, /Warnings may be incomplete|need a fresh check/, mode);
    const incomplete = show(packOf(place, [], []));
    assert.match(incomplete, /need a fresh check/, mode);
    assert.doesNotMatch(incomplete, /No listed alert overlaps/, mode);
  }
});

test('Trip, its alert sheet and the picture say what was not checked, keep the warning, and recover with a full answer', async () => {
  const [{outlook, keepWarnings}, {trip, port, panel}, styleGuide, {copy}, {tripCatalog}, {warningDetails}]
    = await Promise.all(['day', 'views', 'conditions', 'share-image', 'places', 'reasons'].map(id => load(id)));
  const species = tripCatalog(guide.species, true);
  for (const id of ['santa-cruz', 'monterey', 'morro-bay']) for (const mode of coastal) {
    const place = directory.ports.find(p => p.id === id), codes = landZones.get(place.region), rows = listOf(codes);
    // As the app does: each answer goes through keepWarnings, with the one on the page.
    const show = (answer, held = null, at = now) => {
      const pack = keepWarnings(answer, held, at), ctx = {places: directory, place, area: areaOf(place), guide: {...guide, species}, day: date, slot, now: at, pack, styleGuide, why:{warningDetails}, target: mode === 'Shore' ? 'surfperch' : 'reef-fish', mode, view: 'trip', heat: true};
      ctx.r = outlook(ctx);
      const sheet = String(panel('warnings', ctx));
      return {pack, r: ctx.r, sheet, page: String(trip(ctx)), all: [trip(ctx), port({...ctx, view: 'port'}), sheet, JSON.stringify(copy(ctx))].join('\n')};
    };
    const withCounties = pack => ({...pack,county:[row('CAC079')]});
    const old = show(packOf(place, codes.map(code => row(code))));
    assert.match(old.sheet, /Warnings may be incomplete/);
    assert.doesNotMatch(old.sheet, /No listed alert overlaps/);
    const quiet = show(withCounties(packOf(place, codes.map(code => row(code)))));
    assert.equal(quiet.r.checked, true);
    assert.match(quiet.sheet, /No listed alert overlaps.*Coastal land zones included/s); assert.doesNotMatch(quiet.sheet, /not checked|fresh check/);
    const warned = show(packOf(place, rows()));
    assert.equal(warned.r.checked, true); assert.match(warned.page, /Coastal Flood Warning/);
    for (const [why, list, kept = true] of short(codes, rows)) {
      const label = `${id}, ${mode}, ${why}`, first = show(packOf(place, list));
      assert.deepEqual([first.r.checked, first.r.landChecked], [false, false], label);
      assert.match(first.sheet, /need a fresh check.*Coastal land alerts not checked/s, label);
      assert.doesNotMatch(first.sheet, /No listed alert overlaps|zones included/, label);
      if (kept) for (const text of [first.page, first.sheet, first.all]) assert.match(text, /Coastal Flood Warning/, label);
      else if (mode === 'Shore') assert.equal(first.r.comfortScore, null, label);
      // The same answer after a full one keeps the warning that was there, unchecked, and a later full answer settles either.
      const later = packOf(place, codes.map(code => row(code, [], now + 200)));
      const second = show(packOf(place, list), warned.pack);
      // An old row changes nothing: the later check of that zone stands.
      assert.equal(second.r.checked, why.endsWith(' old'), label);
      assert.match(second.page, /Coastal Flood Warning/, label);
      for (const held of [first, second]) {
        const third = show(later, held.pack, now + 300);
        assert.deepEqual([third.r.checked, third.r.warnings.length], [true, 0], label);
        assert.doesNotMatch(third.all, /Coastal Flood Warning|not checked/, label);
      }
    }
  }
});

/** One phone. `answer` is what the network gives at that second; the result is the saved copy, which is also the reply. */
function phone(region) {
  const origin = 'https://sc.test', path = scope + 'data/' + region + '.json', events = {}, store = new Map();
  let clock = now, next;
  const self = {location: {origin}, registration: {scope: origin + scope}, clients: {matchAll: async () => []}, navigator: {}, addEventListener: (kind, run) => { events[kind] = run; }};
  const caches = {open: async () => ({match: async key => store.get(key)?.clone(), put: async (key, reply) => { store.set(key, reply.clone()); }})};
  runInNewContext(sw, {self, caches, URL, Headers, Response, AbortSignal, AbortController, Blob, setTimeout, clearTimeout, Date: class extends Date { static now() { return clock * 1000; } },
    fetch: async url => { assert.equal(url, path); return Response.json(next); }});
  return async (answer, at) => {
    let reply; const waits = [];
    clock = at; next = answer;
    events.fetch({request: {url: origin + path, method: 'GET', mode: 'cors', cache: 'no-cache', headers: new Headers()}, respondWith: p => { reply = p; }, waitUntil: p => waits.push(p)});
    const given = await (await reply).json(); await Promise.all(waits);
    assert.deepEqual(await store.get(path).clone().json(), given);
    return given;
  };
}
/** The page does the same with its own copy. */
const tabOf = keepWarnings => { let held = null; return async (answer, at) => held = keepWarnings(answer, held, at); };
const other = codes => [...landZones.values()].flat().find(code => !codes.includes(code));

test('in all 21 regions the page and the saved copy recover with the next full answer, with the same weather', async () => {
  const [old, day] = await Promise.all([load('day', unlisted), load('day')]), last = now + 40, stuck = {}, kinds = {
    'a zone of another region': (list, codes) => [...list, row(other(codes))], 'one zone swapped': (list, codes) => [row(other(codes)), ...list.slice(1)],
    'a check an hour ahead': ([one, ...rest]) => [{...one, checked: now + 3600}, ...rest], 'a check in words': ([one, ...rest]) => [{...one, checked: 'today'}, ...rest],
  };
  for (const [region, codes] of landZones) for (const [kind, edit] of Object.entries(kinds)) for (const warned of [false, true]) {
    const place = directory.areas.find(a => a.region === region), label = [region, kind, warned].join();
    const full = (checked, events = []) => packOf(place, codes.map((code, i) => row(code, i ? [] : events, checked))), bad = packOf(place, edit(full(now - 60).shore, codes));
    const read = (pack, at) => { const {landChecked, warnings} = day.checkZones(areaOf(place), pack, start, at, 3, 'Shore'); return [landChecked, warnings.map(w => w.name)]; };
    const run = async (visit, ends) => {
      const seen = [];
      // One weather time throughout. With only a zone added, the real ones were checked, so the warning is over. The last answer comes when the hour of the false check has passed.
      for (const [answer, at] of [...warned ? [[full(now - 300, [flood]), now - 200]] : [], [bad, now], [full(now + 20), now + 30], [full(last), last], [full(now + 3590, [flood]), now + 3610]]) seen.push(read(await visit(answer, at), at));
      if (ends) assert.deepEqual(seen.slice(warned), [[false, warned && kind !== 'a zone of another region' ? [flood.name] : []], [true, []], [true, []], [true, [flood.name]]], label);
      return seen.slice(warned);
    };
    await run(tabOf(day.keepWarnings), true); await run(phone(region), true);
    // Before: the wrong zone never left, a false hour also hid the warning and held off every check until it had passed.
    if (!warned) { const seen = await run(tabOf(old.keepWarnings)); (stuck[kind] ??= [0, 0]).forEach((_, i, all) => { all[i] += !seen[i + 1][0]; }); }
  }
  assert.deepEqual(stuck, {'a zone of another region': [21, 21], 'one zone swapped': [21, 21], 'a check an hour ahead': [21, 21], 'a check in words': [21, 0]});
});

test('a false or damaged row clears nothing, and a notice in a wrong or nameless zone ends with its own time', async () => {
  const {keepWarnings, checkZones} = await load('day'), place = directory.ports.find(p => p.id === 'santa-cruz'), codes = landZones.get(place.region);
  const full = (checked, events = []) => packOf(place, codes.map((code, i) => row(code, i ? [] : events, checked)));
  const read = (pack, at = now) => { const {landChecked, warnings} = checkZones(areaOf(place), pack, start, at, 3, 'Shore'); return [landChecked, warnings.map(w => w.name)]; };
  const first = edit => { const pack = full(now - 60); pack.shore[0] = edit(pack.shore[0]); return pack; }, kept = [false, [flood.name]];
  const visits = [() => tabOf(keepWarnings), () => phone(place.region)];
  for (const open of visits) {
    for (const [why, edit] of Object.entries({'an hour ahead': z => ({...z, checked: now + 3600}), endless: z => ({...z, checked: 1e999}), 'no time': z => ({...z, checked: null}), 'in words': z => ({...z, checked: 'today'}), 'a number in words': z => ({...z, checked: String(now)}),
      'seen ahead': z => ({...z, checked: null, seen: now + 3600}), 'no events': ({events, ...z}) => z, 'an empty event': z => ({...z, events: [null]}), 'an event without an end': z => ({...z, events: [{...flood, name: 'Other', until: null}]}), 'no row': () => null})) {
      const visit = open();
      await visit(full(now - 300, [flood]), now - 200);
      assert.deepEqual(read(await visit(first(edit), now)), kept, why);
      // An older check and one of the same second as the last good one still prove nothing.
      for (const checked of [now - 400, now - 300]) assert.deepEqual(read(await visit(full(checked), now)), kept, why);
      assert.deepEqual(read(await visit(full(now + 10), now + 20), now + 20), [true, []], why);
    }
    // The zone twice, in either order: the notice in one of them stays through a list without that zone.
    for (const twice of [[row(codes[0], [flood]), row(codes[0])], [row(codes[0]), row(codes[0], [flood])]]) {
      const visit = open(), pack = full(now - 600);
      pack.shore.splice(0, 1, ...twice);
      assert.deepEqual(read(await visit(pack, now)), kept);
      assert.deepEqual(read(await visit(packOf(place, full(now - 30).shore.slice(1)), now)), kept);
      assert.deepEqual(read(await visit(full(now - 20), now)), [true, []]);
    }
    // A damaged row that carries the notice: a clear from before it lifts nothing.
    {
      const visit = open();
      await visit(first(z => ({...z, events: [flood, null]})), now);
      assert.deepEqual(read(await visit(full(now - 90), now)), kept);
      assert.deepEqual(read(await visit(full(now - 30), now)), [true, []]);
    }
    // A first answer an hour ahead: when that hour has come, it still holds back no warning from the check just before it.
    {
      const visit = open();
      await visit(first(z => ({...z, checked: now + 3600})), now);
      assert.deepEqual(read(await visit(full(now + 3590, [flood]), now + 3610), now + 3610), [true, [flood.name]]);
    }
    for (const zone of [other(codes), undefined]) {
      const soon = {...flood, until: start + 600, expires: start + 600}, visit = open(), pack = full(now - 60);
      pack.shore.push(row(zone, [soon], now - 60));
      assert.deepEqual(read(await visit(pack, now)), kept);
      for (const list of [full(now - 40).shore.slice(1), [], full(now - 20).shore]) assert.deepEqual(read(await visit(packOf(place, list), now)), kept, String(zone));
      assert.deepEqual(read(await visit(full(start + 700), start + 710), start + 710), [true, []], String(zone));
    }
    // A wrong zone read after the full list, or in the same second, waits for the next one.
    for (const checked of [now - 90, now - 60]) {
      const visit = open(), pack = full(now - 60);
      pack.shore.push(row(other(codes), [], now - 60));
      await visit(pack, now);
      assert.equal(read(await visit(full(checked), now))[0], false);
      assert.equal(read(await visit(full(now - 30), now))[0], true);
    }
  }
});

/** Spearfishing at one port with the page's own parts. `rate` is the module that rates it. */
async function diver(id, rate) {
  const [{outlook, keepWarnings, timeline}, {trip, panel}, why, {copy}, {tripCatalog}] = await Promise.all(['day', 'views', 'reasons', 'share-image', 'places'].map(name => load(name)));
  const place = directory.ports.find(p => p.id === id), species = tripCatalog(guide.species, true);
  return (answer, {held = null, at = now, mode = 'Spearfishing', ...more} = {}) => {
    const pack = keepWarnings(answer, held, at), ctx = {places: directory, place, area: areaOf(place), guide: {...guide, species}, day: date, slot, now: at, pack, styleGuide: rate, why, target: mode === 'Shore' ? 'surfperch' : 'reef-fish', mode, view: 'trip', heat: true, ...more};
    ctx.r = outlook(ctx);
    const sheet = key => String(panel(key, ctx));
    return {pack, r: ctx.r, page: String(trip(ctx)), scores: sheet('scores'), alerts: sheet('warnings'), windows: sheet('window'), picture: copy(ctx), hours: timeline(ctx).filter(h => h.t >= start && h.t < start + 3 * 3600).map(h => h.comfort)};
  };
}
const advisory = {name: 'Coastal Flood Advisory', from: now - 3600, until: now + 3 * 86400, expires: now + 43200};

test('Dive comfort does not rise when only the check of a named notice lapses', async () => {
  // The module before this rule comes from the same build. It gave 3/10 for every lapse below.
  const rates = files.filter(f => /^conditions\.[0-9a-f]+\.js$/.test(f)), texts = await Promise.all(rates.map(f => readFile(join(root, f), 'utf8')));
  const since = texts.findIndex(text => text.includes('bulletin?1:check?3:7'));
  assert.ok(since > 0);
  // Compare the older scoring and card code in today's page. Only its rendering
  // imports must share the page's Fragment class or cards are escaped as text.
  const baseline = join(root, 'conditions-before-check.mjs');
  await writeFile(baseline, texts[since - 1].replace(/\.\/(ui|highlights)\.[0-9a-f]{16}\.js/g, (_, id) => './' + file(id)), {flag: 'wx'});
  const versions = await Promise.all([load('conditions'), import(pathToFileURL(baseline))]);
  for (const id of ['morro-bay', 'santa-cruz']) {
    const place = directory.ports.find(p => p.id === id), codes = landZones.get(place.region), seas = areaOf(place).zones;
    const answer = (events, land = now - 600, sea = land, first = land) => packOf(place, codes.map((code, i) => row(code, i ? [] : events, i ? land : first)), seas.map(zone => row(zone, [], sea)));
    const [show, was] = await Promise.all(versions.map(rate => diver(id, rate)));
    const fresh = show(answer([advisory]));
    assert.deepEqual([fresh.r.comfortScore, fresh.r.checked, fresh.r.warnings[0].stale], [1, true, false]);
    const old = now - 7 * 3600, lapses = {
      'the check seven hours old': [answer([advisory], old)], 'only the notice’s own zone seven hours old': [answer([advisory], now - 600, now - 600, old)],
      'every zone not checked': [answer([advisory], null)], 'an answer without the notice': [answer([], null), {held: fresh.pack}], 'an answer without the land list': [packOf(place, undefined), {held: fresh.pack}],
      'the bulletin past its own time': [answer([{...advisory, expires: now - 60}])],
    };
    for (const [why, [pack, more]] of Object.entries(lapses)) {
      const label = `${id}, ${why}`, lapsed = show(pack, more), before = was(pack, more);
      assert.deepEqual([lapsed.r.checked, lapsed.r.warnings.map(w => [w.name, w.from, w.until, w.stale])], [false, [[advisory.name, advisory.from, advisory.until, true]]], label);
      assert.deepEqual([lapsed.r.comfortScore, lapsed.picture.comfort, lapsed.hours], [1, 1, [1, 1, 1]], label);
      assert.equal(before.r.comfortScore, 3, label);
      assert.ok(lapsed.r.fishing.score <= fresh.r.fishing.score, label); assert.deepEqual(lapsed.r.fishing, before.r.fishing, label);
      // The notice, its own dates and the need for a check stay as they were. The score and its reason agree.
      assert.equal(lapsed.alerts, before.alerts, label); assert.match(lapsed.alerts, /need a fresh check.*Coastal Flood Advisory/s, label);
      assert.deepEqual({...lapsed.picture, comfort: 3}, before.picture, label); assert.match(lapsed.picture.message, /Check for updates on the Coastal Flood Advisory before leaving/, label);
      assert.match(lapsed.page, /Recheck the entry.*Dive comfort.*>1<em>\/10.*Recheck marine bulletins/s, label);
      assert.match(lapsed.windows, /Comfort 1\/10/, label);
      // An expired bulletin also says when it ended, between the notice and the check it needs.
      const ended = why.startsWith('the bulletin') ? 'Bulletin expired [^.]+ PT\\. ' : '';
      assert.match(lapsed.scores, new RegExp(`A marine alert \\(Coastal Flood Advisory\\) sets this to 1/10\\. ${ended}Marine alerts need a fresh check\\. Check the Coastal Flood Advisory and watch the entry with your buddy\\.`), label);
      assert.match(lapsed.scores, new RegExp(`Coastal Flood Advisory sets dive comfort to 1/10\\.</b><br>${ended}Marine alerts need a fresh check\\.`), label);
      assert.doesNotMatch(lapsed.scores, /Recheck marine alerts\. Limit 3|holds? this to|No weather deductions/, label);
    }
    // A current notice beside a zone that was not checked scored 1 already, but its reason named missing readings and a limit of 3.
    const beside = [answer([advisory], now - 600, null)], [partly, earlier] = [show(...beside), was(...beside)];
    assert.deepEqual([partly.r.comfortScore, earlier.r.comfortScore], [1, 1]);
    assert.match(earlier.scores, /readings hold this to 1\/10.*Limit 3\/10/s); assert.match(partly.scores, /sets this to 1\/10\. Marine alerts need a fresh check\./); assert.doesNotMatch(partly.scores, /Recheck marine alerts\. Limit 3|readings hold/);
    // A later full check without the notice lifts it, with the usual score.
    const lifted = show(answer([], now + 200), {held: show(...lapses['every zone not checked']).pack, at: now + 300});
    assert.deepEqual([lifted.r.checked, lifted.r.warnings.length, lifted.r.comfortScore], [true, 0, 5]);
    // Everything else reads as before, with every word: a missing wind reading still gives no score.
    const windless = pack => { pack.points[place.point].coast = []; pack.points[place.point].hours = []; return pack; }, later = {...advisory, from: start + 86400}, over = {...advisory, until: now, expires: now};
    const same = {
      'all checked': [answer([])], 'the notice checked': [answer([advisory])], 'no notice, an old check': [answer([], old)], 'no notice, not checked': [answer([], null)], 'the notice on another day': [answer([later], null)], 'the notice over before the trip': [answer([over], null)],
      'offline': [answer([advisory], null), {offline: true}], 'offline, no notice': [answer([]), {offline: true}], 'the trip and the notice over': [answer([{...advisory, until: start + 3 * 3600}], null), {at: start + 3 * 3600}], 'no wind': [windless(answer([advisory], null))], 'an old forecast': [{...answer([advisory], null), saved: now - 19 * 3600}],
    };
    for (const [why, [pack, more]] of Object.entries(same)) {
      const expected = plain(was(pack, more));
      if (more?.offline || why === 'an old forecast') {
        // A saved dive keeps the three hours of rain in this fixture. An old forecast must not supply them.
        const rain = more?.offline ? 'Port rain model · 0 in across 3 of 72 hours before departure. Check for recent runoff.'
          : 'No pre-trip rain history here. Check for recent runoff.';
        const date = more?.offline ? 'Saved forecast · model run Dec 23 · 6:00 am PT. ' : '';
        const note = '<p class="caption">' + date + rain + '</p>';
        const beforeExit = '\n      <p class="caption">Check surge and the exit in person.';
        assert.ok(expected.page.includes(beforeExit));
        expected.page = expected.page.replace(beforeExit, note + '\n    ' + beforeExit);
        expected.picture.notes.push({text: rain});
      }
      assert.deepEqual(plain(show(pack, more)), expected, `${id}, ${why}`);
    }
    assert.deepEqual([same['no notice, an old check'], same['no notice, not checked'], same['no wind'], same.offline, [answer([advisory], null), {at: start + 3 * 3600}]].map(args => show(...args).r.comfortScore), [3, 3, null, null, null]);
    // A trip that has begun is still that trip.
    assert.equal(show(answer([advisory], null), {at: start + 3600}).r.comfortScore, 1);
    for (const mode of ['Shore', 'Boat', 'Charter']) for (const [why, [pack, more]] of Object.entries({...lapses, ...same, beside})) assert.deepEqual(plain(show(pack, {...more, mode})), plain(was(pack, {...more, mode})), `${id}, ${mode}, ${why}`);
  }
});
/** What a visitor can read. */
const plain = ({r, pack, ...seen}) => ({...seen, score: r.comfortScore, title: r.title, reason: r.reason, fishing: r.fishing});

test('well-formed answers pass the merge as they did', async () => {
  const [old, day] = await Promise.all([load('day', unlisted), load('day')]), place = directory.ports.find(p => p.id === 'santa-cruz'), rows = listOf(landZones.get(place.region));
  const answers = [packOf(place, rows()), packOf(place, rows(1)), packOf(place, rows().slice(1)), packOf(place, []), packOf(place, undefined), packOf(place, rows().map(z => ({...z, checked: null}))), packOf(place, rows().map(z => ({...z, events: [], checked: now})))];
  for (const next of answers) for (const held of [null, ...answers]) assert.deepEqual(day.keepWarnings(next, held, now), old.keepWarnings(next, held, now));
});
