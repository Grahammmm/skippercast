// AGE-2481: the /next preview's Home words (web/app/next-home.ts) and its route (server/routes/assets.ts).
import assert from 'node:assert/strict';
import test from 'node:test';

const {nextWindow, keepUnits, profileFor, suggestedPrompts, VERDICT, HOW, whereFor, findSpots, WHERE_SEARCH, WHERE_NO_MATCH, project, nearestPoint, mapLabel, labelPlaces, labelBox, MAP, LABEL, labelsClash, labelOnDot, labelOnLine, coastLine} = await import('../web/app/next-home.ts');
const {shellFor} = await import('../server/routes/assets.ts');

const days = [{day: '2026-12-10', weekday: 'Thu'}, {day: '2026-12-11', weekday: 'Fri'}, {day: '2026-12-12', weekday: 'Sat'}];
const answers = verdicts => new Map(days.map((d, i) => [d.day, {at: null, verdict: verdicts[i], held: null, limit: `limit ${d.weekday}`}]));

test('next_window_pending: no live answer yet reads as checking, never as a verdict; a failed read says so', () => {
  const card = nextWindow(new Map(), days);
  assert.equal(card.state, 'pending');
  assert.equal(card.why, 'Checking the forecast...');
  const failed = nextWindow(new Map(), days, true);
  assert.deepEqual([failed.state, failed.headline, failed.why], ['failed', "Couldn't load the forecast", 'Your spot is saved.']);
  assert.equal(nextWindow(answers(['comfortable', 'rough', 'rough']), days, true).state, 'go', 'a live answer wins over a stale failure flag');
});

test('next_window_first_go: the first Comfortable morning wins over an earlier Marginal one', () => {
  const card = nextWindow(answers(['marginal', 'rough', 'comfortable']), days);
  assert.deepEqual([card.state, card.headline, card.chip, card.why, card.day], ['go', 'Sat morning', 'Go', 'limit Sat', '2026-12-12']);
});

test('next_window_today: today reads "This morning"', () => {
  assert.equal(nextWindow(answers(['comfortable', 'rough', 'rough']), days).headline, 'This morning');
});

test('next_window_after_noon: an answer that rates the afternoon is never a morning; the next morning wins and the count leaves it out', () => {
  const late = (verdicts, rates) => new Map([...answers(verdicts)].map(([day, a], i) => [day, {...a, rates: rates[i]}]));
  const card = nextWindow(late(['comfortable', 'marginal', 'comfortable'], ['afternoon', 'morning', 'morning']), days);
  assert.deepEqual([card.state, card.headline, card.day], ['go', 'Sat morning', '2026-12-12']);
  const none = nextWindow(late(['comfortable', 'rough', 'rough'], ['afternoon', 'morning', 'morning']), days);
  assert.deepEqual([none.state, none.headline], ['none', 'No good morning in the next 2 days']);
});

test('next_window_marginal_best: with no Comfortable morning the first Marginal one is the best on offer', () => {
  const card = nextWindow(answers(['rough', 'marginal', 'unknown']), days);
  assert.deepEqual([card.state, card.headline, card.chip], ['marginal', 'Fri morning', 'Marginal']);
});

test('next_window_least_bad: every morning Skip names the best-scoring one as the least bad, still Skip, never good (pick 02 B)', async () => {
  const {LEAST_BAD} = await import('../web/app/next-home.ts');
  const scored = (verdicts, calm) => new Map([...answers(verdicts)].map(([day, a], i) => [day, {...a, calm: calm[i] === null ? null : [calm[i]].flat()}]));
  const card = nextWindow(scored(['rough', 'rough', 'rough'], [3.1, 4.6, 4.1]), days);
  assert.deepEqual([card.state, card.headline, card.chip, card.why, card.day], ['least', 'Fri morning', 'Still Skip', 'limit Fri', '2026-12-11']);
  assert.equal(card.note, `No good morning in the next 3 days. ${LEAST_BAD}`);
  assert.ok(!/\b(go|good window|comfortable)\b/i.test(card.chip), 'the chip never reads as good');
  // An alert day has no score (day-verdicts.ts), so it is never the least bad; a tie keeps the earlier morning; unknown days stay out.
  assert.equal(nextWindow(scored(['rough', 'rough', 'unknown'], [null, 2.0, null]), days).day, '2026-12-11');
  assert.equal(nextWindow(scored(['rough', 'rough', 'rough'], [4.0, 4.0, 3.0]), days).day, '2026-12-10');
  assert.equal(nextWindow(scored(['rough', 'rough', 'unknown'], [2.0, 3.0, 9.0]), days).note, `No good morning in the 2 days we can read. ${LEAST_BAD}`);
  // A Marginal morning still wins over any score; with no score at all the card says no good morning, as before.
  assert.equal(nextWindow(scored(['rough', 'marginal', 'rough'], [9.0, 1.0, 9.0]), days).state, 'marginal');
  assert.deepEqual(nextWindow(scored(['rough', 'rough', 'rough'], [null, null, null]), days).state, 'none');
  // A profile key ([-grade, -grader score]): the grade decides first, then the lower grader score; never the raw score alone.
  assert.equal(nextWindow(scored(['rough', 'rough', 'rough'], [[-2, -1], [-1, -4], [-2, -3]]), days).day, '2026-12-11');
  assert.equal(nextWindow(scored(['rough', 'rough', 'rough'], [[-2, -3.5], [-2, -5], [-2, -4]]), days).day, '2026-12-10');
  const {calmer} = await import('../web/app/next-home.ts');
  assert.deepEqual([calmer([5], [4]), calmer([4], [4]), calmer([-1, -9], [-2, 0]), calmer([-2, 0], [-1, -9])], [true, false, true, false]);
});

test('next_window_none_and_unknown: all Rough says so; nothing known says Can\'t tell', () => {
  const none = nextWindow(answers(['rough', 'rough', 'unknown']), days);
  assert.deepEqual([none.state, none.headline, none.chip], ['none', 'No good morning in the 2 days we can read', null]);
  assert.equal(nextWindow(answers(['rough', 'rough', 'rough']), days).headline, 'No good morning in the next 3 days');
  const unknown = nextWindow(answers(['unknown', 'unknown', 'unknown']), days);
  assert.deepEqual([unknown.state, unknown.chip], ['unknown', VERDICT.unknown]);
});

test('next_how: four choices in G\'s order; Pier reads with the shore profile', () => {
  assert.deepEqual(HOW.map(h => h.id), ['shore', 'pier', 'kayak', 'boat']);
  assert.equal(profileFor('pier'), 'shore');
  assert.equal(profileFor('boat'), 'boat');
});

test('next_where_by_how: a boat picks a named port; shore, pier and kayak start from location; a skipped How gets both (G 12-11 pick 01)', () => {
  assert.deepEqual(['boat', 'shore', 'pier', 'kayak', null].map(whereFor), ['ports', 'nearby', 'nearby', 'nearby', 'both']);
});

test('next_where_search: a coast area that is no port name finds its port; an unknown town says no match; no words promise a town search', async () => {
  const {readFile} = await import('node:fs/promises');
  const {ports} = JSON.parse(await readFile(new URL('../dist/data/home-ports.json', import.meta.url), 'utf8'));
  const ids = q => findSpots(ports, q).map(r => `${r.port.id}${r.area ? ' (area)' : ''}`);
  assert.deepEqual(ids('Santa Monica'), ['marina-del-rey (area)'], 'Santa Monica is no port name; its forecast area is Marina del Rey\'s');
  assert.deepEqual(ids('malibu'), ['marina-del-rey (area)']);
  assert.deepEqual(ids('Huntington'), ['newport-beach (area)']);
  assert.deepEqual(ids('Morro'), ['morro-bay'], 'a name match shows the port as before');
  assert.deepEqual(ids('santa').slice(0, 2), ['santa-cruz', 'santa-barbara'], 'name matches come before area matches');
  assert.ok(ids('santa').includes('marina-del-rey (area)'));
  assert.deepEqual(ids('Pacifica'), [], 'a town we do not list finds nothing');
  assert.deepEqual(ids('  '), []);
  assert.ok(findSpots(ports, 'a').length <= 5);
  for (const words of [...Object.values(WHERE_SEARCH), WHERE_NO_MATCH]) assert.doesNotMatch(words, /town/i, words);
});

test('next_map_tap: a tap on the Morro Bay dot picks Morro Bay, not Port San Luis 11 units away; a tap far from every dot picks none', () => {
  const ports = [['morro-bay', [35.3667, -120.868]], ['port-san-luis', [35.1767, -120.76]], ['santa-barbara', [34.4, -119.69]]];
  const points = ports.map(([, at]) => project(at));
  const [mx, my] = points[0], [sx, sy] = points[1];
  assert.equal(nearestPoint(points, mx, my), 0);
  assert.equal(nearestPoint(points, mx + 2, my + 4), 0, 'a tap just south of Morro Bay, still nearer it');
  assert.equal(nearestPoint(points, sx, sy), 1);
  assert.equal(nearestPoint(points, 20, 20), -1);
});

test('next_map_labels: short names; inside the map, no two labels touch, no label covers a dot, sits nearer another dot or crosses the coast, save one forced case', async () => {
  assert.equal(mapLabel('Noyo Harbor · Fort Bragg'), 'Noyo Harbor');
  assert.equal(mapLabel('Ventura / Channel Islands'), 'Ventura');
  assert.equal(mapLabel('Morro Bay'), 'Morro Bay');
  const {readFile} = await import('node:fs/promises');
  const {ports} = JSON.parse(await readFile(new URL('../catalog/home-ports.json', import.meta.url), 'utf8'));
  const points = ports.map(p => project(p.match)), labels = ports.map(p => mapLabel(p.name));
  const places = labelPlaces(points, labels);
  const boxes = points.map((point, i) => labelBox(point, labels[i], places[i]));
  for (const b of boxes) assert.ok(b.x >= 0 && b.x + b.w <= MAP.w && b.y - LABEL.half >= 0 && b.y + LABEL.half <= MAP.h, 'inside the map');
  const clash = [], covers = [], nearer = [], crosses = [];
  const coast = coastLine(points);
  boxes.forEach((a, i) => {
    boxes.forEach((b, j) => { if (i < j && labelsClash(a, b)) clash.push([labels[i], labels[j]]); });
    const end = [places[i].side === 'right' ? a.x : a.x + a.w, a.y], from = d => Math.hypot(end[0] - d[0], end[1] - d[1]);
    points.forEach((d, j) => {
      if (j !== i && labelOnDot(a, d)) covers.push(`${labels[i]} > ${labels[j]}`);
      if (j !== i && from(d) < from(points[i])) nearer.push(`${labels[i]} > ${labels[j]}`);
    });
    if (coast.slice(1).some((q, k) => labelOnLine(a, coast[k], q))) crosses.push(labels[i]);
  });
  assert.deepEqual(clash, []);
  // Long Beach's dot is 14 units up-left of Newport Beach's, and Newport's name only fits on the left (it would run
  // off the map on the right), so that one cover and crossing are forced; every other label is clear.
  assert.deepEqual(covers, ['Newport Beach > Long Beach']);
  assert.deepEqual(crosses, ['Newport Beach']);
  assert.deepEqual(nearer, []);
  assert.ok(places.every(p => Math.abs(p.dy) <= 16));
  // The same port gets the same place whatever order the ports come in (reversed, and a fixed shuffle).
  const placeOf = list => {
    const got = labelPlaces(list.map(q => project(q.match)), list.map(q => mapLabel(q.name)));
    return Object.fromEntries(list.map((p, i) => [p.id, got[i]]));
  };
  const given = placeOf(ports);
  for (const order of [[...ports].reverse(), ports.map((p, i) => [(i * 7) % ports.length, p]).sort((a, b) => a[0] - b[0]).map(([, p]) => p)]) {
    assert.deepEqual(placeOf(order), given);
  }
});

test('next_map_labels_crowd: three dots in a tight diagonal get names that neither touch nor cover a dot', () => {
  const points = [[300, 100], [310, 110], [320, 120]], labels = ['Alpha Harbor', 'Beta Cove', 'Gamma Point'];
  const places = labelPlaces(points, labels, 390, 200);
  const boxes = points.map((point, i) => labelBox(point, labels[i], places[i]));
  boxes.forEach((a, i) => boxes.forEach((b, j) => { if (i < j) assert.ok(!labelsClash(a, b), `${labels[i]} / ${labels[j]}`); }));
  boxes.forEach((a, i) => points.forEach((d, j) => { if (i !== j) assert.ok(!labelOnDot(a, d), `${labels[i]} covers ${labels[j]}`); }));
});

test('next_prompts: three per style, the spot filled in, none about bites or catches', () => {
  for (const h of HOW) {
    const prompts = suggestedPrompts(h.id, 'Morro Bay');
    assert.equal(prompts.length, 3);
    assert.ok(prompts.some(p => p.includes('Morro Bay')), `${h.id}: the spot is named`);
    assert.ok(prompts.every(p => !/bit(e|ing)|catch/i.test(p)), `${h.id}: no bite claims`);
  }
});

test('next_keep_units: a number stays on the line with its unit; words and other numbers are untouched', () => {
  const nb = '\u00a0';
  assert.equal(keepUnits('Strong wind offshore, long-period swell at 8 am.'), `Strong wind offshore, long-period swell at 8${nb}am.`);
  assert.equal(keepUnits('Heavy seas (5.1 ft at 15 s), surf at 6 pm'), `Heavy seas (5.1${nb}ft at 15${nb}s), surf at 6${nb}pm`);
  assert.equal(keepUnits('15 kt wind gusting 22 at 8 am, with 5 ft seas.'), `15${nb}kt wind gusting 22 at 8${nb}am, with 5${nb}ft seas.`);
  assert.equal(keepUnits('No good morning in the 3 days, 2 seas and 4 small'), 'No good morning in the 3 days, 2 seas and 4 small');
  assert.equal(keepUnits(''), '');
});

test('next_route: /next serves the app shell; nothing else changed', () => {
  assert.equal(shellFor('/next', new URLSearchParams()), '/app.html');
  assert.equal(shellFor('/map', new URLSearchParams()), '/app.html');
  assert.equal(shellFor('/', new URLSearchParams()), '/landing.html');
  assert.equal(shellFor('/next/', new URLSearchParams()), undefined);
});
