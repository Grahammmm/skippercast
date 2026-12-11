// Fish Brain wave 2 th (AGE-2378): the NWS surf zone forecast's "Thunderstorm Potential" line as a beach and pier gate.
// Contracts: (1) each period's line is read from the issue's verbatim text (a wrapped line joined), and every committed
// issue gives one for every period; (2) the served local surf check carries each covered hour's line, a threat winning
// where two periods meet and a period without a line leaving the hour missing otherwise (a period dropped for its surf
// height still counts its line; a period name the parser cannot place leaves no hour clear); (3) a beach or pier go names
// "none expected" for its window; any other words for an hour of the window skip it, quoting NWS, even when another
// hour has no line; an hour without a line cannot reach go; (4) a hand-made check without lines (not
// wired) answers exactly as before. Offline.
import assert from 'node:assert/strict';
import test from 'node:test';
import {readFileSync} from 'node:fs';

const read = p => JSON.parse(readFileSync(new URL(p, import.meta.url), 'utf8'));
const SURF = read('./fixtures/fish-brain-replay-1210/fish-brain-surf.json');
const INDEX = read('../catalog/advisor/fish-brain-spots.json');
const DAY = read('./fixtures/fish-brain-replay-1210/fish-brain-day.json');
const {localSurfAt, thunderOf} = await import('../server/advisor/fish-brain-surf.ts');
const {evaluateSpot, thunderGate} = await import('../server/advisor/fish-brain-spot.ts');

const OPEN = ['rockfish', 'lingcod', 'surfperch'].map(species => ({species, checked: '2026-11-30'}));
const NONE = 'Thunderstorm Potential........None expected.';
const STORM = 'Slight chance of thunderstorms';
/** The committed issues with every surf line at 2 ft and the thunder lines `edit` makes of the verbatim text. */
const calmSurf = (edit = t => t) => ({...SURF, issues: SURF.issues.map(i => ({...i, text: edit(i.text),
  periods: i.periods.map(p => ({...p, lines: p.lines.map(l => ({...l, max_ft: 2}))}))}))});
const day = {...DAY, as_of: '2026-12-09T01:00:00Z'};
const shoreReq = {mode: 'shore', place: 'cayucos-beach', date: DAY.date, available: {start: '08:30', end: '11:30'}, fish_min: 120, target: 'surfperch', species: ['surfperch'], surf_limit_ft: 3};
const shore = surf => evaluateSpot(shoreReq, {index: INDEX, day, rules: OPEN, local_surf: localSurfAt(surf, INDEX, day.as_of)});
const pointOf = id => INDEX.pier.find(p => p.id === id).forecast_point;
const pierReq = {mode: 'pier', place: 'cayucos-pier', date: DAY.date, available: {start: '08:30', end: '11:30'}, fish_min: 120, target: 'surfperch', species: ['surfperch'], max_gust_kt: 40, surf_limit_ft: 3};
const pierSurf = thunder => ({'cayucos-pier': {source: 'test local surf check', issued_at: DAY.issued_at, headlines: [],
  hours: DAY.points[pointOf('cayucos-pier')].hours.map(h => ({t: h.t, max_ft: 2})),
  ...(thunder ? {thunder: Object.fromEntries(DAY.points[pointOf('cayucos-pier')].hours.map(h => [h.t, thunder(h.t.slice(11, 16))]).filter(([, v]) => v !== null))} : {})}});
const pier = thunder => evaluateSpot(pierReq, {index: INDEX, day: DAY, rules: OPEN, local_surf: pierSurf(thunder)});

test('wave 2 th: each period\'s thunderstorm line is read from the verbatim text; every committed issue has one per period', () => {
  for (const i of SURF.issues) {
    const lines = thunderOf(i.text);
    assert.deepEqual(i.periods.map(p => lines.get(p.name)), i.periods.map(() => 'None expected'), i.id);
  }
  const seg = ['CAZ340-346-100000-', 'X-', '', '.TODAY...', 'Surf Height...................2 to 3 feet.', 'Thunderstorm Potential........Slight chance of thunderstorms',
    '                              in the afternoon.', 'Remarks.......................West swell.', '', '.FRIDAY...', 'Surf Height...................2 to 3 feet.', ''].join('\n');
  assert.deepEqual([...thunderOf(seg)], [['TODAY', 'Slight chance of thunderstorms in the afternoon']], 'a wrapped line is joined; a period without one is absent');
});

test('wave 2 th: the served check carries every covered hour\'s line, and a threat wins where two periods meet', () => {
  const surf = localSurfAt(SURF, INDEX, day.as_of)['cayucos-beach'];
  assert.deepEqual(Object.keys(surf.thunder).sort(), surf.hours.map(h => h.t).sort());
  assert.ok(Object.values(surf.thunder).every(v => v === 'None expected'));
  const s = {thunder: {'2026-12-10T08:00:00-08:00': 'None expected', '2026-12-10T09:00:00-08:00': STORM}};
  const [a, b] = Object.keys(s.thunder).map(t => ({t}));
  assert.equal(thunderGate(s, [a]).status, 'pass');
  assert.deepEqual(thunderGate(s, [a, b]), {status: 'hazard', why: `the NWS surf zone forecast gives "${STORM}" for 09:00: NWS says no place outside is safe when thunderstorms are in the area`});
  assert.equal(thunderGate(s, [{t: '2026-12-10T10:00:00-08:00'}]).status, 'missing');
  assert.equal(thunderGate(s, [{t: '2026-12-10T07:00:00-08:00'}, b]).status, 'hazard', 'a known threat outranks a missing hour');
  assert.equal(thunderGate({}, [a]).status, 'off');
  assert.equal(thunderGate(null, [a]).status, 'off');
  // Two periods meeting at 09:00: the hour takes the threat, whichever period comes first.
  const line = {facing: null, facing_deg: null, text: '2 to 3 feet', max_ft: 3};
  const mk = (first, second) => ({version: 'test', places: {'cayucos-beach': 'CAZ340'}, issues: [{id: 'x', office: 'KLOX', issued_at: '2026-12-09T00:00:00Z', expires: null,
    zones: ['CAZ340'], product_sha256: '', dropped: [], text: `CAZ340-100000-\nX-\n\n.ONE...\nThunderstorm Potential........${first}.\n\n.TWO...\nThunderstorm Potential........${second}.\n`,
    periods: [{name: 'ONE', start: '', end: '', hours: [a.t, b.t], lines: [line]}, {name: 'TWO', start: '', end: '', hours: [b.t, '2026-12-10T10:00:00-08:00'], lines: [line]}]}]});
  for (const [x, y] of [['None expected', STORM], [STORM, 'None expected']]) {
    const th = localSurfAt(mk(x, y), INDEX, '2026-12-09T01:00:00Z')['cayucos-beach'].thunder;
    assert.equal(th[b.t], STORM, `${x} then ${y}`);
  }
});

test('wave 2 th: a beach go names "none expected"; a thunderstorm line skips it; a missing line cannot reach go', () => {
  const go = shore(calmSurf());
  assert.equal(go.decision, 'go', go.reasons.join(' | '));
  assert.match(go.reasons[1], /^the local surf check stays at or under your 3 ft limit \d\d:\d\d-\d\d:\d\d; NWS thunderstorm potential: none expected$/);
  const storm = shore(calmSurf(t => t.replaceAll(NONE, `Thunderstorm Potential........${STORM}.`)));
  assert.equal(storm.decision, 'skip');
  assert.match(storm.reasons[0], /^the NWS surf zone forecast gives "Slight chance of thunderstorms" for 08:00: NWS says no place outside is safe when thunderstorms are in the area$/);
  const gone = shore(calmSurf(t => t.replaceAll(`${NONE}\n`, '')));
  assert.equal(gone.decision, 'cannot-recommend');
  assert.match(gone.reasons.join(' | '), /the NWS surf zone forecast in force gives no thunderstorm line for 08:00: lightning cannot be ruled out/);
});

test('wave 2 th: a pier go names "none expected"; a thunderstorm line in the window skips it, one after it does not; no lines: as before', () => {
  const bare = pier(null);
  assert.equal(bare.decision, 'go', bare.reasons.join(' | '));
  assert.equal(bare.reasons[1], 'no NWS high-surf headline for this zone in the surf forecast in force', 'not wired: the answer is as before');
  const go = pier(() => 'None expected');
  assert.deepEqual([go.decision, go.window], [bare.decision, bare.window]);
  assert.equal(go.reasons[1], 'no NWS high-surf headline for this zone in the surf forecast in force; NWS thunderstorm potential: none expected');
  const late = pier(t => (t >= '12:00' ? STORM : 'None expected'));
  assert.deepEqual([late.decision, late.window], [bare.decision, bare.window], 'a storm after the window does not move it');
  const all = pier(() => STORM);
  assert.equal(all.decision, 'skip');
  assert.match(all.reasons[0], /^the NWS surf zone forecast gives "Slight chance of thunderstorms" for \d\d:00: NWS says no place outside is safe/);
  const hole = pier(t => (t === '10:00' ? null : 'None expected'));
  assert.equal(hole.decision, 'cannot-recommend');
  assert.match(hole.reasons[0], /gives no thunderstorm line for 10:00: lightning cannot be ruled out/);
});

test('wave 2 th: where a period without a line meets one, the hour stays missing unless a threat is named; the window follows', () => {
  const served = localSurfAt(SURF, INDEX, day.as_of)['cayucos-beach'].hours.map(h => h.t).sort();
  const ten = served.find(t => t.startsWith(`${DAY.date}T10:00`));
  const line = {facing: null, facing_deg: null, text: '2 feet', max_ft: 2};
  const text = (wide, narrow) => ['CAZ340-100000-', 'X-', '', '.WIDE...', 'Surf Height...................2 feet.', ...(wide ? [`Thunderstorm Potential........${wide}.`] : []),
    '', '.NARROW...', 'Surf Height...................2 feet.', ...(narrow ? [`Thunderstorm Potential........${narrow}.`] : []), ''].join('\n');
  // WIDE covers every served hour, NARROW only 10:00; both period orders.
  const mk = (wide, narrow, flip) => {
    const periods = [{name: 'WIDE', start: '', end: '', hours: served, lines: [line]}, {name: 'NARROW', start: '', end: '', hours: [ten], lines: [line]}];
    return {version: 'test', places: {'cayucos-beach': 'CAZ340'}, issues: [{id: 'x', office: 'KLOX', issued_at: '2026-12-09T00:00:00Z', expires: null,
      zones: ['CAZ340'], product_sha256: '', dropped: [], text: text(wide, narrow), periods: flip ? periods.reverse() : periods}]};
  };
  for (const flip of [false, true]) {
    const gap = mk('None expected', null, flip), th = localSurfAt(gap, INDEX, day.as_of)['cayucos-beach'].thunder;
    assert.deepEqual(Object.keys(th).sort(), served.filter(t => t !== ten), `flip ${flip}: 10:00 is missing, the rest none expected`);
    const ans = shore(gap);
    assert.equal(ans.decision, 'cannot-recommend', `flip ${flip}: ${ans.reasons.join(' | ')}`);
    assert.match(ans.reasons.join(' | '), /no thunderstorm line for 10:00: lightning cannot be ruled out/);
    // A threat outranks the gap: WIDE has no line, NARROW names a storm at 10:00.
    const storm = mk(null, STORM, flip), ts = localSurfAt(storm, INDEX, day.as_of)['cayucos-beach'].thunder;
    assert.deepEqual(ts, {[ten]: STORM}, `flip ${flip}`);
    const sk = shore(storm);
    assert.equal(sk.decision, 'skip', `flip ${flip}: ${sk.reasons.join(' | ')}`);
    assert.match(sk.reasons[0], /^the NWS surf zone forecast gives "Slight chance of thunderstorms" for 10:00: NWS says no place outside is safe/);
  }
});

test('wave 2 th: a period the parser drops for its surf height still counts its thunderstorm line; an unread period name leaves no hour clear', async () => {
  const {parseSegment} = await import('../scripts/advisor/freeze-fish-brain-surf.mjs');
  const issued = '2026-12-08T22:35:00Z'; // in force at day.as_of; WEDNESDAY THROUGH THURSDAY covers the whole 12-10 window
  const block = (name, surf, storm) => [`.${name}...`, ...(surf ? [`Surf Height...................${surf}`] : []),
    ...(storm ? [`Thunderstorm Potential........${storm}.`] : []), ''];
  const mk = second => {
    const text = ['CAZ340-100000-', 'X-', '', ...block('WEDNESDAY THROUGH THURSDAY', '1 to 2 feet.', 'None expected'), ...second].join('\n');
    return {version: 'test', places: {'cayucos-beach': 'CAZ340', 'cayucos-pier': 'CAZ340'}, issues: [{id: 'x', office: 'KLOX', issued_at: issued,
      expires: null, zones: ['CAZ340'], product_sha256: '', text, ...parseSegment(text, issued)}]};
  };
  const ask = surf => [shore(surf), evaluateSpot(pierReq, {index: INDEX, day, rules: OPEN, local_surf: localSurfAt(surf, INDEX, day.as_of)})];
  // The control: the readable period alone goes at the beach and the pier.
  for (const a of ask(mk([]))) assert.equal(a.decision, 'go', a.reasons.join(' | '));
  for (const surf of ['', 'Flat.']) { // THURSDAY dropped: no surf height, or one the parser cannot read
    for (const a of ask(mk(block('THURSDAY', surf, null)))) {
      assert.equal(a.decision, 'cannot-recommend', `${surf || 'none'} + no line: ${a.reasons.join(' | ')}`);
      assert.match(a.reasons.join(' | '), /no thunderstorm line for 0[89]:00: lightning cannot be ruled out/);
    }
    for (const a of ask(mk(block('THURSDAY', surf, STORM)))) {
      assert.equal(a.decision, 'skip', `${surf || 'none'} + storm: ${a.reasons.join(' | ')}`);
      assert.match(a.reasons[0], /^the NWS surf zone forecast gives "Slight chance of thunderstorms" for 0[89]:00: NWS says no place outside is safe/);
    }
    const quiet = mk(block('THURSDAY', surf, 'None expected'));
    assert.deepEqual(quiet.issues[0].unread.map(p => p.name), ['THURSDAY'], 'the parser keeps the dropped period\'s hours');
    for (const a of ask(quiet)) assert.equal(a.decision, 'go', `${surf || 'none'} + None expected: ${a.reasons.join(' | ')}`);
  }
  // A period name the parser cannot place covers unknown hours: nothing reads "None expected", so nothing goes.
  const blind = mk(block('LATE WEEK', '1 to 2 feet.', 'None expected'));
  assert.deepEqual(blind.issues[0].dropped, ['LATE WEEK: period name not read']);
  for (const a of ask(blind)) assert.equal(a.decision, 'cannot-recommend', `blind: ${a.reasons.join(' | ')}`);
});
