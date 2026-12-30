// AGE-5688: the sentence under the fishing score names the notice that sets its limit, and says so when only an old bulletin does.
// Bug caught: a warning whose bulletin had expired read like a current one. The score, the limit and every other word stay.
// The built page's own modules run on invented answers. No network.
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
const now = Date.parse('2026-12-23T07:00:00-08:00') / 1000, date = '2026-12-23', slot = 10;
const place = directory.ports.find(p => p.id === 'newport-beach'), area = directory.areas.find(a => a.region === place.region), codes = landZones.get(place.region);
let dist, root, files, guide, day, views, styleGuide, ui, spanish, why, was, wasViews, wasGuide, firstWhy, firstViews, firstGuide;
const open = name => import(pathToFileURL(join(root, name))), all = id => files.filter(f => f.startsWith(id + '.') && f.endsWith('.js'));
const load = id => open(all(id).at(-1));

before(async () => {
  dist = await mkdtemp(join(tmpdir(), 'notice-why-'));
  root = join(dist, 'client', scope);
  const entry = join(dist, 'server/edition.mjs');
  await mkdir(join(dist, 'server'));
  await cp(new URL('server/edition.mjs', kit), entry);
  await cp(new URL('client' + scope, kit), root, {recursive: true, filter: path => !extname(path) || path.endsWith('.js') || path.endsWith('/style.css') || path.endsWith('/how-we-score.html')});
  await addChartNames(dist);
  await addGuestEditions(dist);
  files = (await import(pathToFileURL(entry))).default.staticFiles;
  [day, views, styleGuide, ui, spanish, why] = await Promise.all(['day', 'views', 'conditions', 'ui', 'spanish', 'reasons'].map(load));
  // The last modules before this rule come from the same build.
  const earlier = async (id, mark, offset = -1) => {
    const texts = await Promise.all(all(id).map(f => readFile(join(root, f), 'utf8')));
    const index = texts.findIndex(text => text.includes(mark));
    assert.ok(index > 0, mark);
    return open(all(id)[index + offset]);
  };
  // Only the editions on each side of this change can share the entire layout.
  [firstViews, firstGuide] = await Promise.all([earlier('views', 'limitWhy', 0), earlier('conditions', 'Bulletin expired', 0)]);
  firstWhy = await earlier('reasons', 'Bulletin expired', 0);
  [was, wasViews, wasGuide] = await Promise.all([earlier('reasons', 'Bulletin expired'), earlier('views', 'limitWhy'), earlier('conditions', 'Bulletin expired')]);
  guide = JSON.parse(await readFile(new URL('client' + scope + 'data/guide.json', kit)));
  guide.species = (await load('places')).tripCatalog(guide.species, true);
});
after(async () => { if (dist) await rm(dist, {recursive: true, force: true}); });

const WARNING = 'Coastal Flood Warning', ADVISORY = 'Coastal Flood Advisory';
const notice = (name, more) => ({name, from: now - 7200, until: now + 86400, expires: now + 43200, ...more}), expired = (name, more) => notice(name, {expires: now - 1800, ...more});
/** One trip. `land` and `sea` give the notices of each zone in turn; `checked` the time of each land check. */
function trip({land = [], sea = [], checked = [], mode = 'Spearfishing', target = 'kelp-bass', change = () => {}, ...more} = {}) {
  const row = (zone, events = [], at = now - 600) => ({zone, name: 'Coast ' + zone, checked: at, events}), hours = v => Array.from({length: 24}, (_, i) => [now + i * 3600, ...v]);
  const point = {windAt: now - 3600, seaAt: now - 3600, second: {windAt: now - 3600, seaAt: now - 3600, missing: []}, hours: hours([4, 6, 90, 2, 10, 2, 9, 9000]), coast: hours([4, 6, 0])};
  const pack = {id: place.region, saved: now - 60, buoys: [], tides: {}, points: {[place.point]: point}, zones: area.zones.map((zone, i) => row(zone, sea[i])), shore: codes.map((zone, i) => row(zone, land[i], checked[i]))};
  change(pack);
  const ctx = {places: directory, place, area, guide, day: date, slot, now, pack, styleGuide: mode === 'Boat' ? undefined : styleGuide, why, target, mode, view: 'trip', heat: true, ...more};
  ctx.r = day.outlook(ctx);
  return ctx;
}
const said = (ctx, by = why) => by.fishingWhy(ctx.r, ctx), limit = name => `This marine alert limits the fishing outlook: ${name}.`;
const oldLimit = name => `A marine alert (${name}) limits fishing to 1/10.`;
const ENDED = ' Bulletin expired Dec 23 at 6:30 am PT. Recheck.', UNCHECKED = ' Marine alerts need a fresh check.';
const EXPIRED_REASON = ' Bulletin expired Dec 23 at 6:30 am PT; check for updates before leaving.';

test('only an old bulletin behind the limit is called old, in any order of the zones', () => {
  assert.ok(codes.length > 1);
  const old = now - 7 * 3600, both = lists => [lists, lists.toReversed()], cases = {
    'expired beside a current Advisory': [both([[notice(ADVISORY)], [expired(WARNING)]]), limit(WARNING) + EXPIRED_REASON],
    'expired in the same zone as a current Advisory': [[[[notice(ADVISORY), expired(WARNING)]], [[expired(WARNING), notice(ADVISORY)]]], limit(WARNING) + EXPIRED_REASON],
    'expired alone': [both([[expired(WARNING)], []]), limit(WARNING) + EXPIRED_REASON],
    current: [both([[notice(WARNING)], []]), limit(WARNING)],
    'current beside an Advisory': [both([[notice(ADVISORY)], [notice(WARNING)]]), limit(WARNING)],
    'current beside the same one expired': [both([[expired(WARNING)], [notice(WARNING)]]), limit(WARNING)],
    'current beside another expired': [both([[expired('High Surf Warning')], [notice(WARNING)]]), limit(WARNING)],
  };
  for (const [name, [orders, words]] of Object.entries(cases)) for (const land of orders) {
    const ctx = trip({land});
    assert.deepEqual([ctx.r.fishing.score, ctx.r.fishing.cap, said(ctx)], [1, 1, words], name);
    // The sentence before named the same notice and nothing more.
    assert.equal(said(ctx, was), oldLimit(WARNING), name);
  }
  // Checked too long ago, but not expired: the bulletin gets no end it does not have. A checked one goes first.
  for (const [checked, words] of [[[old, now - 600], UNCHECKED], [[null, now - 600], UNCHECKED]]) assert.equal(said(trip({land: [[notice(WARNING)]], checked})), limit(WARNING) + words);
  for (const [land, checked] of [[[[notice('High Surf Warning')], [notice(WARNING)]], [old, now - 600]], [[[notice(WARNING)], [notice('High Surf Warning')]], [now - 600, old]]]) assert.equal(said(trip({land, checked})), limit(WARNING));
  // A current warning in a checked zone keeps its words when some other zone was not checked.
  assert.equal(said(trip({land: [[notice(WARNING)], []], checked: [now - 600, null]})), limit(WARNING));
});

test('the same holds for a marine warning by boat, and for an advisory with its own limit', () => {
  const boat = sea => trip({mode: 'Boat', target: 'yellowtail', sea});
  assert.equal(said(boat([[notice('Gale Warning')]])), limit('Gale Warning'));
  for (const sea of [[[notice('Small Craft Advisory')], [expired('Gale Warning')]], [[expired('Gale Warning')], [notice('Small Craft Advisory')]]]) assert.equal(said(boat(sea)), limit('Gale Warning') + EXPIRED_REASON);
  // An advisory reaches its own limit only with a better season than this one.
  const top = ctx => ({...ctx, r: {...ctx.r, fishing: {...ctx.r.fishing, score: ctx.r.fishing.cap}}}), SCA = 'Small Craft Advisory';
  assert.equal(boat([[notice(SCA)]]).r.fishing.cap, 3);
  assert.equal(said(top(boat([[notice(SCA)]]))), limit(SCA));
  const pending = 'Marine alerts still need a fresh check.';
  for (const sea of [[[expired(SCA)]], [[expired('Gale Watch')], [notice(SCA)]], [[notice(SCA)], [expired('Gale Watch')]]]) {
    const ctx = boat(sea);
    assert.equal(said(ctx), pending);
    assert.equal(why.limitWhy(ctx.r), 'Check for new marine alerts.');
    assert.match(String(views.warnings(ctx)), /Bulletin expired Dec 23 at 6:30 am PT/);
    assert.match(String(views.warnings(ctx)), /Small Craft Advisory/);
  }
});

test('nothing else in the scores sheet, the trip or the alert list changes', () => {
  const lift = ctx => ({...ctx, r: {...ctx.r, fishing: {...ctx.r.fishing, score: ctx.r.fishing.cap}}});
  const same = [trip(), trip({land: [[notice(WARNING)]]}), trip({land: [[notice(ADVISORY)]]}), trip({land: [[expired(ADVISORY)]]}), trip({checked: [null]}), lift(trip({checked: [null]})), lift(trip({change: pack => { pack.points = {}; }})),
    trip({pack: null}), trip({offline: true}), trip({land: [[expired(WARNING, {until: now + 3 * 3600})]]}), trip({mode: 'Shore', target: 'surfperch'}), trip({mode: 'Boat', target: 'reef-fish'})];
  for (const ctx of same) assert.equal(said(ctx, firstWhy), said(ctx, was));
  assert.match(said(same[5], firstWhy), /^A pending alert check limits fishing to 4\/10\.$/);
  // Only three sentences in the scores sheet change, and reading them changes no number.
  const ctx = trip({land: [[notice(ADVISORY)], [expired(WARNING)]]}), held = JSON.stringify(ctx.r);
  const page = (by, c) => [String(by.trip(c)), ...['scores', 'comfort', 'warnings', 'window'].map(key => String(by.panel(key, c)))];
  const edits = [[`(${ADVISORY} and ${WARNING}) sets this`, `(${ADVISORY}) sets this`], [oldLimit(WARNING), oldLimit(WARNING) + ENDED],
    [`<p class="score-cap">Check the ${ADVISORY} and watch the entry with your buddy. Limit`, `<p class="score-cap">${WARNING}.${ENDED} Limit`]];
  const shown = page(firstViews, {...ctx, why: firstWhy}), before = page(wasViews, {...ctx, why: was});
  for (const i of [1, 2]) for (const [old, next] of edits) {
    assert.equal(before[i].split(old).length, 2, old);
    before[i] = before[i].replace(old, next);
  }
  assert.deepEqual(shown, before);
  assert.ok(shown[3].includes('Bulletin expired Dec 23 at 6:30 am PT.'), 'the alert list has the same words');
  assert.equal(JSON.stringify(ctx.r), held);
  // With no notice every sheet is the same, with a limit or without one.
  for (const quiet of [trip(), trip({checked: [null]}), trip({pack: null}), trip({mode: 'Boat', target: 'reef-fish'})]) assert.deepEqual(page(firstViews, {...quiet, why: firstWhy}), page(wasViews, {...quiet, why: was}));
});

/** The line under "How scores work" that gives the fishing limit. */
const detail = ctx => [...String(views.fishingDetails(ctx)).matchAll(/<p class="score-cap">(.*?)<\/p>/g)].map(m => m[1].replace(/<[^>]*>/g, '')).join('|');

test('How scores work names the notice that sets the fishing limit, as the sentence above it does', () => {
  const boat = sea => trip({mode: 'Boat', target: 'yellowtail', sea}), SCA = 'Small Craft Advisory', GALE = 'Gale Warning', old = now - 7 * 3600;
  const cases = [
    [trip({land: [[notice(ADVISORY)], [expired(WARNING)]]}), WARNING + '.' + ENDED], [trip({land: [[expired(WARNING)], [notice(ADVISORY)]]}), WARNING + '.' + ENDED],
    [trip({land: [[expired(WARNING)]]}), WARNING + '.' + ENDED], [trip({land: [[notice(WARNING)]], checked: [old]}), WARNING + '.' + UNCHECKED],
    [trip({land: [[notice(ADVISORY)], [notice(WARNING)]]}), WARNING + '.'], [trip({land: [[expired(WARNING)], [notice(WARNING)]]}), WARNING + '.'],
    [trip({land: [[notice(WARNING)]], sea: [[expired(GALE)]]}), WARNING + '.'],
    [boat([[notice(SCA)], [expired(GALE)]]), GALE + '.' + ENDED], [boat([[expired(GALE)], [notice(GALE)]]), GALE + '.'],
    [trip({mode: 'Charter', target: 'yellowtail', sea: [[notice(SCA)], [expired(GALE)]]}), GALE + '.' + ENDED],
  ];
  for (const [ctx, words] of cases) {
    assert.equal(detail(ctx), words + ' Limit 1/10.');
    assert.ok(said(ctx).startsWith(limit(words.slice(0, words.indexOf('.')))));
  }
  // Below its limit the score has another reason, which stays. The limit still names its notice, old or current.
  for (const [event, more] of [[notice(ADVISORY), ''], [expired(ADVISORY), ENDED]]) {
    const ctx = trip({land: [[event]]});
    assert.ok(ctx.r.fishing.score < ctx.r.fishing.cap);
    assert.equal(detail(ctx), `${ADVISORY}.${more} Limit 3/10.`);
    assert.equal(said(ctx, firstWhy), said(ctx, was));
    assert.doesNotMatch(said(ctx), /Coastal Flood|Bulletin expired/);
  }
  // Two fish share the limit.
  const both = trip({land: [[notice(ADVISORY)], [expired(WARNING)]], target: 'halibut', fishChoices: {previous: 'kelp-bass'}});
  assert.equal(detail(both), `${WARNING}.${ENDED} Limit 1/10 for both.`);
  // Without the reasons no notice is named as the cause, and the limit stays.
  for (const [ctx] of cases) assert.equal(detail({...ctx, why: undefined}), 'Marine alert in this window. Limit 1/10.');
});

test('Dive comfort names current notices, and says when it only has an old one', () => {
  const comfort = ctx => { assert.equal(ctx.r.comfortScore, 1); return why.comfortWhy(ctx.r, ctx); }, old = now - 7 * 3600, GALE = 'Gale Warning';
  const sets = names => `A marine alert (${names}) sets this to 1/10.`, check = name => ` Check the ${name} and watch the entry with your buddy.`, END = ' Bulletin expired Dec 23 at 6:30 am PT.';
  for (const land of [[[notice(ADVISORY)], [expired(WARNING)]], [[expired(WARNING)], [notice(ADVISORY)]]]) assert.equal(comfort(trip({land})), sets(ADVISORY) + UNCHECKED + check(ADVISORY));
  assert.equal(comfort(trip({land: [[notice(ADVISORY)], [notice(WARNING)]], sea: [[expired(GALE)]]})), sets(`${WARNING} and ${ADVISORY}`) + UNCHECKED + check(WARNING));
  assert.equal(comfort(trip({land: [[expired(WARNING)], [notice(WARNING)]]})), sets(WARNING) + UNCHECKED + check(WARNING));
  assert.equal(comfort(trip({land: [[expired(WARNING)]]})), sets(WARNING) + END + UNCHECKED + check(WARNING));
  // Two old ones: the one still running needs a check, and has no end to give. Of two that expired, the first in the list.
  assert.equal(comfort(trip({land: [[notice(ADVISORY)], [expired(WARNING)]], checked: [old]})), sets(ADVISORY) + UNCHECKED + check(ADVISORY));
  assert.equal(comfort(trip({land: [[expired(ADVISORY)], [expired(WARNING, {expires: now - 5400})]]})), sets(WARNING) + ' Bulletin expired Dec 23 at 5:30 am PT.' + UNCHECKED + check(WARNING));
  // With every notice current the sentence is as it was. So is a trip by boat, by charter or from shore.
  const same = [trip({land: [[notice(ADVISORY)], [notice(WARNING)]]}), ...['Boat', 'Charter', 'Shore'].flatMap(mode => [notice, expired].map(event => trip({mode, target: 'halibut', land: [[event(WARNING)]], sea: [[event(GALE)]]})))];
  for (const ctx of same) assert.equal(String(why.comfortWhy(ctx.r, ctx)), String(was.comfortWhy(ctx.r, ctx)));
});

/** The first line about dive comfort under "How scores work". It does not need the reasons. */
const rule = (ctx, by = styleGuide) => String(by.explain(ctx)).match(/<p><b>(.*?)<\/p>/s)?.[1].replace(/<br>/g, ' ').replace(/<[^>]*>/g, '');

test('How scores work says when the only notice behind dive comfort has expired, with or without the reasons', () => {
  const sets = name => `${name} sets dive comfort to 1/10.`, END = ' Bulletin expired Dec 23 at 6:30 am PT.', old = now - 7 * 3600, GALE = 'Gale Warning';
  const cases = [
    [{land: [[expired(WARNING)]]}, sets(WARNING) + END + UNCHECKED], [{sea: [[expired(GALE)]]}, sets(GALE) + END + UNCHECKED],
    // Of two that expired, the end belongs to the one it names.
    [{land: [[expired(ADVISORY)], [expired(WARNING, {expires: now - 5400})]]}, sets(WARNING) + ' Bulletin expired Dec 23 at 5:30 am PT.' + UNCHECKED],
    // A notice that still runs sets the same number. It is named, and no end is given.
    [{land: [[expired(WARNING)], [notice(WARNING)]]}, sets(WARNING) + UNCHECKED], [{land: [[notice(WARNING), expired(WARNING)]]}, sets(WARNING) + UNCHECKED],
    [{land: [[expired(WARNING)], [notice(ADVISORY)]]}, sets(ADVISORY) + UNCHECKED], [{land: [[notice(ADVISORY)], [expired(WARNING)]]}, sets(ADVISORY) + UNCHECKED],
    [{land: [[notice(WARNING)]], checked: [old]}, sets(WARNING) + UNCHECKED], [{land: [[notice(WARNING)]], checked: [null]}, sets(WARNING) + UNCHECKED],
    [{land: [[notice(WARNING)]]}, sets(WARNING)],
  ];
  for (const [given, words] of cases) {
    const ctx = trip(given), held = JSON.stringify(ctx.r);
    assert.equal(ctx.r.comfortScore, 1);
    for (const one of [ctx, {...ctx, why: undefined}]) assert.equal(rule(one), words);
    // Without the end every word is as it was, and reading it changes no number.
    assert.equal(String(styleGuide.explain(ctx)).replace(/Bulletin expired [^.]+\. /, ''), String(wasGuide.explain(ctx)));
    assert.equal(JSON.stringify(ctx.r), held);
  }
  // Every other trip keeps this part, and its rating, to the letter.
  const same = [trip(), trip({checked: [null]}), trip({pack: null}), trip({offline: true, land: [[expired(WARNING)]]}), ...['Shore', 'Charter'].flatMap(mode => [notice, expired].map(event => trip({mode, target: 'halibut', land: [[event(WARNING)]], sea: [[event(GALE)]]})))];
  for (const ctx of same) assert.equal(String(styleGuide.explain(ctx)), String(wasGuide.explain(ctx)));
  for (const ctx of [...cases.map(([given]) => trip(given)), ...same]) assert.deepEqual(day.outlook({...ctx, r: undefined, styleGuide: firstGuide}), day.outlook({...ctx, r: undefined, styleGuide: wasGuide}));
});

test('How scores work names the current notice, as the reason does, when one that still runs was not checked lately', () => {
  const HIGH = 'High Surf Warning', old = now - 6 * 3600 - 1, recent = now - 600, sets = name => `${name} sets dive comfort to 1/10.`;
  // The land and its checks, the names in the reason, the one name here, and the notice that the advice asks to check.
  const cases = [
    [[[notice(ADVISORY)], [notice(WARNING)]], [recent, old], ADVISORY, ADVISORY, WARNING], [[[notice(WARNING)], [notice(ADVISORY)]], [old, recent], ADVISORY, ADVISORY, WARNING],
    [[[notice(WARNING)], [notice(ADVISORY)]], [null, recent], ADVISORY, ADVISORY, WARNING],
    // Of two current ones the first is named here, and the reason names both.
    [[[notice(WARNING)], [notice(ADVISORY), notice(HIGH)]], [old, recent], `${HIGH} and ${ADVISORY}`, HIGH, WARNING],
    // The same name twice: the current one counts, whichever comes first, and no end is given.
    [[[notice(WARNING)], [notice(WARNING)]], [old, recent], WARNING, WARNING, WARNING], [[[notice(WARNING)], [notice(WARNING)]], [recent, old], WARNING, WARNING, WARNING],
    [[[expired(ADVISORY), notice(WARNING)], [notice(ADVISORY)]], [old, recent], ADVISORY, ADVISORY, WARNING],
    // None is current: the one still running.
    [[[notice(WARNING)], []], [old, recent], WARNING, WARNING, WARNING], [[[notice(WARNING)], [expired(ADVISORY)]], [old, recent], WARNING, WARNING, WARNING],
  ];
  for (const [land, checked, names, name, check] of cases) {
    const ctx = trip({land, checked}), held = JSON.stringify(ctx.r);
    assert.deepEqual([ctx.r.comfortScore, ctx.r.fishing.score, ctx.r.fishing.cap], [1, 1, 1]);
    for (const one of [ctx, {...ctx, why: undefined}]) assert.equal(rule(one), sets(name) + UNCHECKED);
    assert.equal(why.comfortWhy(ctx.r, ctx), `A marine alert (${names}) sets this to 1/10.${UNCHECKED} Check the ${check} and watch the entry with your buddy.`);
    // Only the name differs from the line before, and reading it changes no number.
    assert.equal(String(styleGuide.explain(ctx)).replace(sets(name), sets(ctx.r.warnings[0].name)), String(wasGuide.explain(ctx)));
    assert.equal(JSON.stringify(ctx.r), held);
  }
  // The Warning that needs a check still sets the fishing limit.
  const ctx = trip({land: cases[0][0], checked: cases[0][1]});
  assert.equal(said(ctx), limit(WARNING) + UNCHECKED);
  assert.equal(detail(ctx), `${WARNING}.${UNCHECKED} Limit 1/10.`);
});

test('Spanish uses the words of its alert list', () => {
  try {
    ui.useSpanish({copy: spanish.copy, hazards: spanish.hazards});
    const [ended, unread] = [trip({land: [[expired(WARNING)]]}), trip({land: [[notice(WARNING)]], checked: [null]})].map(ctx => said(ctx));
    assert.match(ended, /^Este aviso marítimo limita las posibilidades de pesca: [^.]+\. El boletín venció el 23 dic a las 06:30 PT; vuelve a consultar antes de salir\.$/);
    assert.match(unread, /^Este aviso marítimo limita las posibilidades de pesca: [^.]+\. Vuelve a consultar las alertas marinas\.$/);
    assert.doesNotMatch(ended + unread, /Coastal|Flood/);
    const ctx = trip({land: [[notice(ADVISORY)], [expired(WARNING)]]}), words = [detail(ctx), detail({...ctx, why: undefined}), why.comfortWhy(ctx.r, ctx), detail({...ctx, r: trip({land: [[expired(WARNING)]]}).r})];
    assert.match(words[0], /^[^.]+\. El boletín venció el 23 dic a las 06:30 PT\. Vuelve a consultar\. [^.]*1\/10\.$/);
    assert.equal(words[3], words[0]);
    assert.match(words[1], /^Hay una alerta marina en este horario\. [^.]*1\/10\.$/);
    const dive = rule(trip({land: [[expired(WARNING)]]}));
    assert.match(dive, /^La alerta \([^)]+\) fija la comodidad al bucear en 1\/10\. El boletín venció el 23 dic a las 06:30 PT\. Vuelve a consultar las alertas marinas\.$/);
    assert.doesNotMatch([...words, dive].join(' '), /Coastal|Flood|Bulletin|Limit |alert in|\{\d\}/);
  } finally { ui.useSpanish(undefined); }
});
