// K-06: the daily truth check and the sales stop. The real cron, trip check and database statements on the simulated clock of helpers/trip-clock.mjs,
// with the real feed of December 22, 2026 (fixtures/truth-check/feed.json) moved to the morning under test. Nothing is sold, sent or fetched.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {withSessions} from './fixtures/test-sessions.mjs';
import {bars, clock, notice, D1_QUERIES, HOUR, MINUTE} from './helpers/trip-clock.mjs';
const {default: worker} = await import('../server/index.ts');
const {isGreen, maySell, salesFrom, salesNow, salesReport, startSales, truthCheck} = await import('../server/truth-check.ts');

const SAVED = JSON.parse(readFileSync(new URL('./fixtures/truth-check/feed.json', import.meta.url))), SAVED_FOR = '2026-12-23', DAY = 24 * HOUR;
const REGION = globalThis.REGIONS['morro-bay'], INSHORE = REGION.forecast_points.filter(p => !p.offshore).map(p => p.id), ADMIN = 'graham-test';
const plus = (day, n) => new Date(Date.parse(day + 'T12:00Z') + n * DAY).toISOString().slice(0, 10);
const wall = new Intl.DateTimeFormat('en-CA', {timeZone: 'America/Los_Angeles', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23'});
/** The instant of a Pacific wall clock, whatever the season. */
const pt = (day, time) => ['-08:00', '-07:00'].map(zone => Date.parse(`${day}T${time}${zone}`)).find(at => wall.format(at) === `${day}, ${time.slice(0, 5)}`);

/** The saved feed as if it had been collected for the morning of `day`: every clock in it moves, the state's season dates don't. `edit` changes the rules. */
function publish(s, day, edit = () => {}) {
  const move = Date.parse(day) - Date.parse(SAVED_FOR), later = iso => iso && new Date(Date.parse(iso) + move).toISOString(), {intelligence, daily} = structuredClone(SAVED);
  for (const {meta, data} of Object.values(intelligence.forecast.models)) {
    // It was collected at 3 pm the day before. The runs a feed has at 5 am are twelve hours newer, so none is over 18 hours old.
    meta.last_run_initialisation_time += (move + 12 * HOUR) / 1000; meta.data_end_time += move / 1000;
    for (const {hourly} of data) hourly.time = hourly.time.map(t => t + move / 1000);
  }
  for (const check of Object.values(daily.regulations.checks)) check.data_retrieved_at = later(check.data_retrieved_at);
  daily.regulations.checked_at = later(daily.regulations.checked_at);
  for (const row of daily.sources.tides.data.predictions) row.time = later(row.time);
  edit(daily.regulations);
  Object.assign(s, {saved: intelligence, daily});
}
/** A clock at 4:45 on `day`, with its feed. */
function dawn(t, day, edit) { const s = clock(t, pt(day, '04:45')); publish(s, day, edit); return s; }
const row = (s, day) => { const r = s.sql.prepare('SELECT * FROM truth_checks WHERE day=?').get(day); return r && {...r, misses: JSON.parse(r.misses ?? '[]'), ages: JSON.parse(r.ages ?? 'null')}; };
const at = (s, day, time) => { s.set(pt(day, time)); return maySell(s.env); };
const tap = (s, day) => startSales(s.env, day, ADMIN);
/** One morning's feed and its 5 o'clock timer run. */
async function morning(s, day, edit) { publish(s, day, edit); await s.tick(pt(day, '05:00')); return row(s, day); }
/** A green morning on December 23, and Graham's tap. */
async function selling(t) {
  const s = dawn(t, '2026-12-23'), first = await morning(s, '2026-12-23');
  assert.deepEqual([first.green, first.answered, first.total, first.misses], [1, 140, 140, []], 'the real feed answers all of it');
  assert.equal(await tap(s, '2026-12-23'), true); assert.equal(await maySell(s.env), true);
  return s;
}
/** The whole set, seen in the misses of a morning without a forecast. */
async function setOf(t, day, edit) { const s = dawn(t, day, edit); s.readable = false; await s.tick(pt(day, '05:00')); const r = row(s, day); assert.equal(r.misses.length, r.total); return r.misses; }
/** The same on a clock that runs already, at an hour of that day. */
async function setOf2(s, day, time) { s.readable = false; await s.tick(pt(day, time)); return row(s, day).misses; }
const daysOf = (set, species) => [...new Set(set.filter(m => m.species === species).map(m => m.day))];
const week = day => Array.from({length: 7}, (_, i) => plus(day, i));

test('removing one species from the feed stops sales and names it', async t => {
  const s = await selling(t), day = '2026-12-24';
  assert.equal(await at(s, day, '04:59'), true);
  const red = await morning(s, day, rules => { delete rules.species.halibut; });
  assert.deepEqual([red.green, red.answered, red.total], [0, 112, 140], 'still in the set, and not answered');
  assert.deepEqual([...new Set(red.misses.map(m => m.species))], ['halibut']);
  assert.deepEqual([[...new Set(red.misses.map(m => m.point))], daysOf(red.misses, 'halibut')], [INSHORE, week(day)]);
  assert.match(red.misses[0].reason, /^Season not confirmed: Trip-date rules unavailable$/);
  assert.match(red.message, /not selling\. 112 of 140 test trips were answered \(80%\)[\s\S]*No answer at all: Halibut\.\nHalibut, 28 trips: Season not confirmed/);
  assert.equal(await maySell(s.env), false, 'at once, not at 5:30');
  // Salmon is closed all winter. Taken out of the feed, nobody can know that any more.
  const next = await morning(s, plus(day, 1), rules => { delete rules.species.salmon; });
  assert.deepEqual([next.green, next.total, daysOf(next.misses, 'salmon').length], [0, 168, 7]);
});

test('halibut and crab trips are in the set in season, and not out of season; a season\'s last day is the last one in', async t => {
  await t.test('December: both, all week, at the four inshore points', async t => {
    const set = await setOf(t, '2026-12-23');
    for (const species of ['halibut', 'dungeness']) assert.deepEqual([daysOf(set, species), set.filter(m => m.species === species).length], [week('2026-12-23'), 28], species);
    assert.deepEqual(daysOf(set, 'salmon'), [], 'closed'); assert.deepEqual([...new Set(set.map(m => m.point))], INSHORE);
  });
  await t.test('crab opens on November 7', async t => assert.deepEqual(daysOf(await setOf(t, '2026-11-01'), 'dungeness'), ['2026-11-07']));
  await t.test('rockfish and lingcod close after December 31', async t => assert.deepEqual(daysOf(await setOf(t, '2026-12-28'), 'reef'), ['2026-12-28', '2026-12-29', '2026-12-30', '2026-12-31']));
  await t.test('one half of reef can\'t be read while the other is closed', async t => {
    const set = await setOf(t, '2027-01-05', rules => { delete rules.species.lingcod; }); assert.equal(daysOf(set, 'reef').length, 7);
  });
  await t.test('a halibut season that ends on Christmas', async t => {
    const set = await setOf(t, '2026-12-23', rules => { rules.species.halibut.windows[0].end = '2026-12-25'; }); assert.deepEqual(daysOf(set, 'halibut'), ['2026-12-23', '2026-12-24', '2026-12-25']);
  });
});

test('95.0% is green and 94.9% is not', async t => {
  for (const [answered, green] of [[949, false], [9499, false], [950, true], [9500, true]]) assert.equal(isGreen(answered, answered > 1000 ? 10000 : 1000, []), green, String(answered));
  assert.equal(isGreen(0, 0, []), false, 'an empty set proves nothing'); assert.equal(isGreen(99, 100, ['halibut']), false, 'a species without any answer');
  const nearly = salesFrom([{day: '2026-12-23', finished_at: new Date(pt('2026-12-23', '05:01')).toISOString(), answered: 9499, total: 10000, green: 0, opened_at: null}], pt('2026-12-23', '06:00'));
  assert.match(nearly.why, /94\.9% of the test trips/, 'never rounded up to a pass');
  // Whole mornings: 20 days of three species with one day not confirmed, and 19.
  for (const [last, share, green] of [['2026-12-28', [76, 80], 1], ['2026-12-27', [72, 76], 0]]) await t.test(`${share.join(' of ')}`, async t => {
    const s = dawn(t, '2026-12-23', rules => {
      for (const id of ['lingcod', 'rockfish', 'dungeness']) rules.species[id].windows = [];
      rules.species.bluefin.windows[0].end = last;
      rules.species.halibut.windows = [{start: '2026-01-01', end: '2026-12-28'}, {start: '2026-12-29', end: '2027-03-31', requires_opening_review: true}];
    });
    await s.tick(pt('2026-12-23', '05:00')); const r = row(s, '2026-12-23');
    assert.deepEqual([r.answered, r.total, r.green], [...share, green]);
    assert.deepEqual([daysOf(r.misses, 'halibut'), r.misses[0].reason], [['2026-12-29'], 'Season not confirmed: Scheduled opening needs review']);
  });
  await t.test('96.5%, and the only crab day of the week has no answer', async t => {
    const s = dawn(t, '2026-11-01', rules => { rules.species.dungeness.windows[0].requires_opening_review = true; }); await s.tick(pt('2026-11-01', '05:00'));
    const r = row(s, '2026-11-01'); assert.deepEqual([r.answered, r.total, r.green], [112, 116, 0]); assert.match(r.message, /No answer at all: Dungeness\./);
  });
});

test('what counts as an answer', async t => {
  const day = '2026-12-23', cases = [
    ['a warning by the NWS', s => { s.alerts.PZZ645 = [notice('Gale Warning', 'PZZ645', pt(day, '00:00'), pt(plus(day, 9), '00:00'))]; }, 140],
    ['a Coast Guard restriction', s => { s.bar = bars(pt(day, '04:50'), 'Restricted', 'Recreational:ALL / Uninspected Passenger Vessels:ALL'); }, 140],
    ['far over the limits', s => { for (const m of Object.values(s.saved.forecast.models)) for (const {hourly} of m.data) if (hourly.wind_speed_10m) hourly.wind_speed_10m.fill(40); }, 140],
    ['the bar report was never read: three points launch from Morro Bay', s => { s.bar = null; }, 35, /bar report has not been read for a day/],
    ['the NWS does not answer', s => { s.deaf.add('PZZ645'); }, 0, /Could not check: .*Marine advisories unavailable/],
    ['a warning, and one hour without wind', s => { cases[0][1](s); hole(s, 0); }, 135, /Could not check 9 am: No wind, gust forecast from either model/],
    ['over the limits, and one hour without wind', s => { cases[2][1](s); hole(s, 0); }, 135, /Could not check 9 am/],
    ['the pages of the state changed', s => { s.daily.regulations.checks['rules-crab'].status = 'changed'; }, 112, /Season not confirmed: Rules changed or need a fresh source check/],
    ['the rules were edited after their review', s => { s.daily.regulations.rules_review_status = 'content-needs-review'; }, 0, /Season not confirmed: Rules not reviewed/],
  ];
  /** No wind from either model on December 25 at 9 am, at one point. */
  const hole = (s, point) => { for (const id of ['gfs_global', 'ecmwf_ifs025']) { const {hourly} = s.saved.forecast.models[id].data[point], i = hourly.time.indexOf(pt('2026-12-25', '09:00') / 1000); assert.ok(i > 0); hourly.wind_speed_10m[i] = hourly.wind_gusts_10m[i] = null; } };
  for (const [name, change, answered, reason] of cases) await t.test(name, async t => {
    const s = dawn(t, day); change(s); await s.tick(pt(day, '05:00')); const r = row(s, day);
    assert.equal(r.answered, answered); assert.equal(r.green, answered >= 133 ? 1 : 0);
    for (const m of r.misses) assert.match(m.reason, reason);
  });
});

test('a feed that is three hours old still answers; a minute more and nothing does. Without the rules file nothing does either', async t => {
  for (const [minutes, answered] of [[180, 140], [181, 0]]) await t.test(`${minutes} minutes`, async t => {
    const s = dawn(t, '2026-12-23'); s.built = pt('2026-12-23', '05:00') - minutes * MINUTE; await s.tick(pt('2026-12-23', '05:00')); const r = row(s, '2026-12-23');
    assert.deepEqual([r.answered, r.total, r.ages.feed], [answered, 140, minutes]); if (!answered) assert.match(r.misses[0].reason, /^Could not check 6 am to 1 pm: Forecast feed time is missing, stale/);
  });
  await t.test('no rules file', async t => {
    const s = dawn(t, '2026-12-23'); s.daily = null; await s.tick(pt('2026-12-23', '05:00')); const r = row(s, '2026-12-23');
    assert.deepEqual([r.answered, r.total, r.green, r.ages.rules], [0, 168, 0, null], 'every species of the region, none dropped');
    for (const name of ['Reef', 'Halibut', 'Salmon', 'Albacore', 'Bluefin', 'Dungeness']) assert.match(r.message, new RegExp(`No answer at all: .*${name}`));
  });
});

test('a timer that never fires: yesterday counts until 5:29, and 5:30 stops sales until a green morning and a tap', async t => {
  const s = await selling(t), [d2, d3, d4] = [1, 2, 3].map(n => plus('2026-12-23', n));
  assert.equal(await at(s, d2, '05:29'), true); s.set(pt(d2, '05:30') - 1); assert.equal(await maySell(s.env), true);
  assert.equal(await at(s, d2, '05:30'), false); assert.match((await salesNow(s.env)).why, /no result by 5:30/);
  assert.equal(await tap(s, d2), false); assert.equal(await tap(s, '2026-12-23'), false, 'a tap without a green run');
  assert.equal(row(s, d2), undefined, 'nothing had to run for the stop');
  // Nobody asked on that day. The next green morning alone does not hide it, before 5:30 or after.
  assert.equal((await morning(s, d3)).green, 1); assert.equal(await maySell(s.env), false, 'a green run without the tap'); assert.equal(await at(s, d3, '09:00'), false);
  assert.match(row(s, d3).message, /green: 140 of 140 test trips were answered \(100%\)\. Tap "Start sales"/); assert.match((await salesNow(s.env)).why, new RegExp(`stopped on ${d2}: there was no result`));
  assert.equal(await tap(s, d3), true); assert.equal(await maySell(s.env), true); assert.equal(await tap(s, d3), false, 'once');
  assert.equal((await morning(s, d4)).message, null, 'green and selling: nothing to say'); assert.equal(await at(s, d4, '12:00'), true, 'and no new tap needed');
});

test('a red morning: a tap does nothing, a second run changes nothing, and a tap on a green day is spent by the next red one', async t => {
  const s = await selling(t), [d2, d3, d4, d5, d6] = [1, 2, 3, 4, 5].map(n => plus('2026-12-23', n)), broken = rules => { delete rules.species.halibut; };
  await morning(s, d2, broken); assert.equal(await tap(s, d2), false); assert.equal(await tap(s, '2026-12-23'), false);
  publish(s, d2); await s.tick(pt(d2, '05:15')); await s.tick(pt(d2, '12:00'));
  assert.equal(row(s, d2).green, 0, 'one result a day'); assert.equal(await maySell(s.env), false);
  assert.equal((await morning(s, d3)).green, 1); assert.equal(await tap(s, d2), false, 'the page of another day'); assert.equal(await at(s, d4, '05:10'), false);
  assert.equal(await tap(s, d3), true, 'yesterday\'s green still counts at 5:10'); assert.equal(await maySell(s.env), true);
  await s.tick(pt(d4, '05:15')); assert.equal(row(s, d4).green, 0, 'yesterday\'s feed is too old'); assert.equal(await maySell(s.env), false);
  assert.equal((await morning(s, d5)).green, 1); assert.equal(await maySell(s.env), false);
  assert.equal((await morning(s, d6)).green, 1); assert.equal(await tap(s, d5), false, 'a page left open since yesterday'); assert.equal(await maySell(s.env), false); assert.equal(await tap(s, d6), true);
});

test('a run that stops halfway leaves no result, and the next quarter hour makes it; two at once make one', async t => {
  const day = '2026-12-23', failing = (env, at) => {
    let n = 0;
    // The zone reading and its history now share one D1 call. Stop before the whole batch.
    const counted = real => async (...args) => { if (++n === at) throw Error('stopped'); return real(...args); };
    return {...env, DB: {prepare(q) {
      const s = env.DB.prepare(q);
      for (const how of ['first', 'all', 'run']) s[how] = counted(s[how].bind(s));
      return s;
    }, batch: counted(env.DB.batch.bind(env.DB)), get used() { return n; }}};
  };
  let reached = 0, whole = false;
  for (let call = 1; !whole && call <= 20; call++) await t.test(`database call ${call}`, async t => {
    const s = dawn(t, day), told = []; s.set(pt(day, '05:00')); await s.tick(pt(day, '04:59')); s.set(pt(day, '05:00'));
    const env = failing(s.env, call), done = await truthCheck(env, s.now, async (_, n) => { told.push(n); }).catch(() => 'stopped');
    if (env.DB.used < call) { whole = true; assert.equal(done, 'green'); return; }
    // A bar report that can't be read is an answer of its own: three of the four points are held.
    if (done === 'stopped') { reached++; assert.equal(row(s, day), undefined, `call ${call}`); assert.equal(told.length, 0); s.set(pt(day, '05:15')); assert.equal(await truthCheck(s.env, s.now), 'green'); assert.equal(row(s, day).answered, 140); }
    else assert.equal(done, 'red', `call ${call}`);
  });
  assert.ok(whole && reached >= 4, `stopped at ${reached} places`);
  await t.test('late', async t => {
    const s = await selling(t), next = '2026-12-24', told = [], tell = async (_, n) => { told.push(n); };
    publish(s, next); await s.tick(pt(next, '04:45')); s.set(pt(next, '05:30'));
    for (let again = 0; again < 2; again++) { await assert.rejects(truthCheck(failing(s.env, 4), s.now, tell), /stopped/); assert.match(row(s, next).message, /no result by 5:30/); }
    assert.equal(told.length, 1, 'said once'); assert.equal(await tap(s, next), false);
    s.set(pt(next, '05:45')); assert.equal(await truthCheck(s.env, s.now, tell), 'green'); assert.equal(await maySell(s.env), false, 'green, but after 5:30'); assert.match((await salesNow(s.env)).why, /came after 5:30/);
    assert.equal(told.length, 2); assert.equal(await tap(s, next), true); assert.equal(await maySell(s.env), true);
  });
  await t.test('two at once', async t => {
    const s = dawn(t, day, rules => { delete rules.species.halibut; }), told = [], tell = async (_, n) => { told.push(n.day); }; await s.tick(); s.set(pt(day, '05:00'));
    assert.deepEqual((await Promise.all([truthCheck(s.env, s.now, tell), truthCheck(s.env, s.now, tell)])).sort(), ['done', 'red']);
    assert.deepEqual([told, s.sql.prepare('SELECT COUNT(*) n FROM truth_checks').get().n], [[day], 1]);
  });
});

test('the two days the clocks change: one run at 5:00 on the wall, seven days, and 5:30 is 5:30', async t => {
  for (const [day, total] of [['2026-11-01', 116], ['2027-03-14', 112]]) await t.test(day, async t => {
    const eve = plus(day, -1), s = clock(t, pt(eve, '05:00')); publish(s, eve); await s.tick(); assert.equal(row(s, eve).green, 1); assert.equal(await tap(s, eve), true);
    publish(s, day); await s.run(pt(day, '04:45'), now => { if (now === pt(eve, '12:00')) publish(s, day); }); assert.equal(row(s, day), undefined, '4:45');
    assert.equal(await at(s, day, '05:29'), true); assert.equal(await at(s, day, '05:30'), false);
    s.set(pt(day, '05:00')); await s.tick(); const r = row(s, day);
    assert.equal(wall.format(Date.parse(r.finished_at)), `${day}, 05:00`); assert.deepEqual([r.answered, r.total], [total, total]); assert.equal(await at(s, day, '05:30'), true);
    assert.equal(s.sql.prepare('SELECT COUNT(*) n FROM truth_checks').get().n, 2);
  });
});

test('no made-up trip is saved, queued, sent or counted, and one run fits the free plan', async t => {
  const s = dawn(t, '2026-12-23', rules => { delete rules.species.halibut; }), points = [];
  // The shared timer also runs fleet maintenance. Count executions, not prepared statements.
  const fleet = [], prepare = s.env.DB.prepare.bind(s.env.DB);
  t.mock.method(s.env.DB, 'prepare', query => {
    const statement = prepare(query), table = /\bFROM (fleet_\w+)/i.exec(query)?.[1];
    if (table) for (const method of ['first', 'all', 'run']) {
      const execute = statement[method].bind(statement);
      statement[method] = (...args) => { fleet.push(table); return execute(...args); };
    }
    return statement;
  });
  s.env.ANALYTICS = {writeDataPoint: p => points.push(p)};
  await s.tick(pt('2026-12-23', '05:00')); assert.equal(row(s, '2026-12-23').total, 140);
  const tables = s.sql.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all().map(r => r.name), filled = tables.filter(n => s.sql.prepare(`SELECT COUNT(*) n FROM "${n}"`).get().n);
  assert.deepEqual(filled.sort(), ['bar_reports', 'job_state', 'truth_checks']); assert.deepEqual([s.queued, s.deliveries, s.pushes], [[], [], []]);
  assert.doesNotMatch(JSON.stringify([s.sql.prepare('SELECT * FROM job_state').all(), points]), /halibut|avila|140/i); assert.equal(points.find(p => p.indexes[0] === 'cron').doubles[1], 0, 'no owner counted');
  const cron = s.runs.find(r => r.what === 'cron').queries; t.diagnostic(`the 5 am timer run: ${cron} D1 queries of ${D1_QUERIES}`);
  assert.deepEqual(fleet.sort(), ['fleet_do_not_collect', 'fleet_erasure_jobs', 'fleet_erasures', 'fleet_page_requests']);
  assert.equal(cron - fleet.length, 10);
  assert.ok(cron <= D1_QUERIES);
});

test('a run that only comes in the afternoon asks about tomorrow and the six days after it', async t => {
  const day = '2026-12-23', s = dawn(t, day), late = pt(day, '16:30'); publish(s, plus(day, 1)); s.set(late); await s.tick();
  const r = row(s, day); assert.deepEqual([r.answered, r.total], [140, 140]);
  const other = await setOf2(s, plus(day, 1), '16:30'); assert.deepEqual(daysOf(other, 'halibut'), week(plus(day, 2)));
});

test('a person\'s own trip hears nothing of it: the same messages with the check as without', async t => {
  const told = []; for (const with5am of [true, false]) await t.test(with5am ? 'with' : 'without', async t => {
    const p = dawn(t, '2026-12-23'); p.trip('alice', '2026-12-24', 7, 13, {launch_point: 'morro-bay-public-launch'});
    if (!with5am) p.sql.prepare("INSERT INTO truth_checks(day,finished_at) VALUES('2026-12-23','2026-12-23T13:00:00.000Z')").run();
    await p.run(pt('2026-12-23', '05:30')); assert.equal(p.said('alice').length, 1); told.push(p.said('alice'), p.stored('alice'));
  });
  assert.equal(told.length, 4); assert.deepEqual(told.slice(0, 2), told.slice(2));
});

test('a check that can\'t run costs no trip its check, and a table that can\'t be read stops sales', async t => {
  const s = await selling(t); s.sql.exec('DROP TABLE truth_checks'); s.trip('alice', '2026-12-25', 7, 13); publish(s, '2026-12-24');
  assert.equal(await maySell(s.env), false); assert.equal(await maySell({}), false);
  await assert.rejects(s.tick(pt('2026-12-24', '05:00')), /truth_checks/); await s.deliver(); assert.equal(s.said('alice').length, 1);
});

test('the admin page: only an admin sees it and starts sales, with the fleet or the advisor on', async t => {
  const s = dawn(t, '2026-12-23'), site = withSessions(worker), ORIGIN = 'https://skippercast.com';
  s.sql.prepare("INSERT INTO users(id,created_at,role) VALUES(?,?,'admin')").run(ADMIN, new Date(s.now).toISOString());
  const ask = async (path, {owner = ADMIN, day, origin = ORIGIN, on = {FLEET_ENABLED: 'true'}} = {}) => {
    const r = await site.fetch(new Request(ORIGIN + path, {method: day ? 'POST' : 'GET', headers: {'x-test-owner': owner, ...day ? {Origin: origin, 'Content-Type': 'application/json'} : {}}, ...day ? {body: JSON.stringify({day})} : {}}), {...s.env, ...on});
    return {status: r.status, body: await r.json()};
  };
  const SALES = '/api/admin/sales', START = SALES + '/start', day = '2026-12-23';
  assert.deepEqual((await ask(SALES)).body, {open: false, why: 'There is no result from yesterday morning.', start: null, checked_at: new Date(s.now).toISOString(), days: []});
  assert.equal((await ask(START, {day})).status, 409, 'before the run');
  await s.tick(pt(day, '05:00'));
  for (const [name, options, status] of [['someone else', {owner: 'bob'}, 404], ['both features off', {on: {}}, 404], ['another site', {origin: 'https://example.com'}, 400]]) assert.equal((await ask(START, {day, ...options})).status, status, name);
  assert.equal((await ask(SALES, {owner: 'bob'})).status, 404); assert.equal(await maySell(s.env), false);
  assert.equal((await ask(SALES, {on: {TEXT_ADVISOR_ENABLED: 'true'}})).body.start, day);
  const started = await ask(START, {day}); assert.deepEqual([started.status, started.body.open, started.body.days[0].share], [200, true, '100%']); assert.equal(await maySell(s.env), true);
  assert.equal('opened_by' in started.body.days[0], false); assert.equal(row(s, day).opened_by, ADMIN);
  await morning(s, '2026-12-24', rules => { delete rules.species.halibut; });
  const {days: [last]} = await salesReport(s.env); assert.deepEqual([last.green, last.share, last.summary], [false, '80%', ['Halibut, 28 trips: Season not confirmed: Trip-date rules unavailable.']]);
  assert.deepEqual(last.ages, {feed: 0, rules: 888, queue: 0, waiting: null, receipt: null});
});
