// AGE-915 (notes 6bbff11c, a67f1e79): the own-key boat season rows for lingcod, cabezon and greenlings name the boat closed
// window in words, so the photo ID reply and the planning season quote the closure on a closed date instead of the statewide
// "Mode: all" row ("open all year"). Source: CDFW Groundfish Summary, re-read 2026-12-14: Northern, Mendocino and San Francisco
// "Jan 1 - Mar 31: Closed - unlawful to possess in all waters"; Southern nearshore rockfish, cabezon and greenlings also
// "Oct 1 - Dec 31: Closed", Southern lingcod "Oct 1 - Dec 31: 50 Fathom - Offshore Only" (open). Planning knows no mode,
// so it reads such a boat-only closure as limited and names it (closureOn, #4541), never open and never "closed".
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {advisorDatabase, sqliteUnavailable} from './_advisor_d1.mjs';

const read = p => JSON.parse(readFileSync(new URL(p, import.meta.url)));
const REGIONS = ['crescent-city', 'southern-california'];
globalThis.REGIONS = Object.fromEntries(REGIONS.map(r => [r, read(`../regions/${r}/region.json`)]));
globalThis.DEPLOYMENT = read('../deployments/production.json');
globalThis.SHELLS = {'/': '/index.0123456789.html'};
globalThis.BUILD_ID = 'build-test';
const importer = await import('../scripts/advisor/import-rules.mjs');
const {closedWindow} = await import('../server/advisor/answers/rules.ts');
const {answerFor} = await import('../server/advisor/answers/fishid.ts');
const {seasonFor} = await import('../server/advisor/answers/planning.ts');

const dbTest = (name, fn) => test(name, {skip: sqliteUnavailable || false}, fn);
const noon = day => Date.parse(`${day}T20:00:00Z`);
const fishId = key => ({candidates: [{species_key: key, label: key, confidence: 0.95, cues: []}], needs_better_photo: false, reason: null,
  provider: 'claude', model: 'm', ms: 1});
const OWN = /^ca-gf-(lingcod|cabezon|kelp-greenling|rock-greenling)-(northern|mendocino|sf|southern)-boat-/;
const shift = (md, days) => new Date(Date.parse(`2027-${md}T12:00:00Z`) + days * 864e5).toISOString().slice(5, 10);

test('each own-key boat season row names its closed window, and the window is the rest of the year', () => {
  const rows = read('../catalog/advisor/ca-rules-2026.json').filter(r => OWN.test(r.id));
  assert.equal(rows.length, 16);
  for (const r of rows) {
    assert.deepEqual(closedWindow(r), {from: shift(r.season_close, 1), to: shift(r.season_open, -1), boat: true}, r.id);
  }
  const south = Object.fromEntries(rows.filter(r => r.id.includes('-southern-')).map(r => [r.species_key, closedWindow(r)]));
  assert.deepEqual([south.lingcod.from, south.cabezon.from, south['kelp-greenling'].from, south['rock-greenling'].from],
    ['01-01', '10-01', '10-01', '10-01'], 'Southern lingcod stays open offshore Oct-Dec; the nearshore fish close');
});

for (const seed of ['dataset', 'feed+dataset']) {
  dbTest(`seeded ${seed}: photo ID says closed from a boat and planning limited on closed dates; both stay open on open dates`, async t => {
    const now0 = Date.parse('2026-12-12T18:00:00Z');
    const {sql, db} = advisorDatabase();
    t.after(() => sql.close());
    if (seed !== 'dataset') sql.exec(importer.rulesSql(importer.importRows(now0)));
    sql.exec(importer.rulesSql(importer.datasetRows(now0), {origin: importer.DATASET_ORIGIN}));
    sql.prepare("UPDATE advisor_rules SET status='active', review_due='2099-01-01'").run();
    const reply = async (region, key, day) => (await answerFor(fishId(key), {db, region, now: noon(day), language: 'en'})).text;
    const brief = async (region, key, day) => seasonFor(db, region, key, key, [day], noon(day), 'en');
    const season = async (region, key, day) => (await brief(region, key, day)).status;
    const limited = async (region, key, day, window) => {
      const s = await brief(region, key, day);
      assert.equal(s.status, 'limited', `${region} ${key} ${day}: ${s.line}`);
      assert.match(s.line, new RegExp(`limited closure that day \\(.*closed from a boat ${window}\\)`), `${region} ${key} ${day}: ${s.line}`);
    };
    // Open 2027 dates are checked as the deploy seeds (dataset only): the published feed's Southern rows carry dated 2026
    // seasons and read closed in 2027 on main too (a feed matter, not this table).
    const openDays = seed === 'dataset';

    for (const key of ['cabezon', 'kelp-greenling', 'rock-greenling']) {
      // The Oct 1 - Mar 31 own-row closure is "2026 only." (#4676): in Jan 2027 the area's Jan 1 - Mar 31 closure (confirmed
      // for 2027) is quoted instead. Either way the day reads closed from a boat, never open.
      for (const [day, window] of [['2026-12-20', 'Oct 1 to Mar 31'], ['2027-01-15', 'Jan 1 to Mar 31']]) {
        const text = await reply('southern-california', key, day);
        if (key === 'rock-greenling' && day.startsWith('2027')) {
          // Rock greenling has no host row binding (only lingcod, cabezon and kelp greenling do), so with its own 2026 window
          // lapsed the reply says double-check, and planning never reads the day as plainly open.
          assert.match(text, /due for review, so double-check with CDFW/, `${key} ${day}: ${text}`);
          const s = await brief('southern-california', key, day);
          assert.ok(s.status !== 'open' || s.stale, `${key} ${day}: ${s.line}`);
          continue;
        }
        assert.match(text, new RegExp(`closed from a boat ${window}`), `${key} ${day}: ${text}`);
        assert.doesNotMatch(text, /open all year/, `${key} ${day}`);
        await limited('southern-california', key, day, window);
      }
      // In May 2027 the 2026 boat season ("2026 only.") has lapsed (#4676): planning flags the day for review, never a plain open.
      if (openDays) {
        const may = await brief('southern-california', key, '2027-05-15');
        assert.equal(may.stale, true, `${key} in May 2027: ${may.line}`);
        assert.equal(await season('southern-california', key, '2026-05-15'), 'open', `${key} in May 2026`);
      }
    }
    for (const region of REGIONS) {
      const text = await reply(region, 'lingcod', '2027-01-15');
      assert.match(text, /closed from a boat Jan 1 to Mar 31/, `${region}: ${text}`);
      await limited(region, 'lingcod', '2027-01-15', 'Jan 1 to Mar 31');
      if (!openDays) continue;
      assert.equal(await season(region, 'lingcod', '2027-04-15'), 'open', region);
      assert.doesNotMatch(await reply(region, 'lingcod', '2027-04-15'), /closed/i, region);
    }
    assert.equal(await season('southern-california', 'lingcod', '2026-12-20'), 'open', 'Southern lingcod: offshore of the RCA line in Dec');
  });
}
