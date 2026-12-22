// duet-hermes #602 (AGE-5157): the "tide times may be missing" note also showed on days with a real 17-hour wait between tides, up to
// 18 days a year in the south. It must stay for a lost tide. The fixture holds NOAA's own lists, nine days each, as our feed keeps them.
import test, {after, before} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {cp, mkdir, mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {extname, join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {addChartNames} from '../scripts/guest-chart-names.mjs';
import {addGuestEditions} from '../scripts/guest-editions.mjs';
import original from '../release/rebuild-a/server/edition.mjs';
import * as page from '../server/advisor/pages/tide-gap.ts';

const {weeks} = JSON.parse(readFileSync(new URL('./fixtures/noaa-tide-gaps.json', import.meta.url)));
// The guest app's saved forecast keeps heights to a tenth of a foot (release/rebuild-a/server/tools/feeds.mjs).
const tenths = turns => turns.map(([at, kind, feet]) => [at, kind, +feet.toFixed(1)]);
const H = 3600, kit = new URL('../release/rebuild-a/', import.meta.url), {scope} = original;
const long = turns => turns.flatMap((t, i) => i && t[0] - turns[i - 1][0] > 12 * H ? [i] : []);
let dist, guest;
before(async () => {
  dist = await mkdtemp(join(tmpdir(), 'guest-tide-gap-'));
  const root = join(dist, 'client', scope);
  await mkdir(join(dist, 'server'));
  await cp(new URL('server/edition.mjs', kit), join(dist, 'server/edition.mjs'));
  await cp(new URL('client' + scope, kit), root, {recursive: true, filter: path => !extname(path) || path.endsWith('.js') || path.endsWith('/style.css') || path.endsWith('/how-we-score.html')});
  await addChartNames(dist); await addGuestEditions(dist);
  const edition = (await import(pathToFileURL(join(dist, 'server/edition.mjs')))).default;
  guest = await import(pathToFileURL(join(root, edition.staticFiles.findLast(f => f.startsWith('day.') && f.endsWith('.js')))));
});
after(async () => { if (dist) await rm(dist, {recursive: true, force: true}); });

test('a real 17-hour wait shows no note', () => {
  // The rule would rather keep a note than miss a lost tide, so four of the 24 real waits in these lists still have it.
  for (const [name, {tideHole}] of Object.entries({page, guest})) {
    const noted = [], gaps = weeks.flatMap(w => long(w.turns).map(i => ({...w, i})));
    for (const {station, from, turns, i} of gaps) if (tideHole(name === 'guest' ? tenths(turns) : turns, turns[i - 1][0] + H, turns[i][0] - H)) noted.push(`${station} ${from} ${i}`);
    assert.ok(gaps.length >= 15);
    assert.deepEqual(noted, ['9410170 2026-08-19 5', '9410170 2026-08-19 7', '9410170 2027-02-24 15', '9410170 2027-02-24 17'], name);
  }
});

test('a lost tide still shows the note: any pair with a range over 1 ft, or a single turn', () => {
  let pairs = 0;
  for (const {station, turns} of weeks) for (let i = 1; i < turns.length - 2; i++) {
    const [a, b, c, d] = turns.slice(i - 1, i + 3);
    for (const [name, {tideHole}] of Object.entries({page, guest})) {
      assert.equal(tideHole(turns.toSpliced(i, 1), a[0] + H, c[0] - H), true, `${name}, ${station}: one turn lost at ${b[0]}`);
      if (Math.abs(b[2] - c[2]) > 1) { pairs++; assert.equal(tideHole((name === 'guest' ? tenths(turns) : turns).toSpliced(i, 2), a[0] + H, d[0] - H), true, `${name}, ${station}: a pair lost at ${b[0]}`); }
    }
  }
  assert.ok(pairs > 800, `${pairs} lost pairs read`);
});

test('with too few days around it, or a height we could not read, a long wait keeps the note', () => {
  const {turns} = weeks[0], i = long(turns)[0], from = turns[i - 1][0] + H, to = turns[i][0] - H;
  for (const {tideHole} of [page, guest]) {
    assert.equal(tideHole(turns.slice(i - 1, i + 1), from, to), true, 'only the two turns');
    assert.equal(tideHole(turns.map(t => [t[0], t[1], NaN]), from, to), true, 'no heights');
    assert.equal(tideHole([], from, to), false);
  }
});

test('the guest app and the port pages give the same answer', () => {
  for (const {turns} of weeks) for (let i = 1; i < turns.length - 2; i++) for (const list of [turns, turns.toSpliced(i, 2), tenths(turns)]) for (let j = 1; j < list.length; j++)
    assert.equal(guest.tideFades(list, j), page.tideFades(list, j));
});
