// A harbor's own alert zones. The National Weather Service has one for the Humboldt Bay bar (PZZ410) and one for the bay (PZZ415), and no part of the region
// names them. A trip there reads them beside the zone of its water, unless he fishes from shore. The clock and the alerts are made up (helpers/trip-clock.mjs).
import test from 'node:test';
import assert from 'node:assert/strict';
import {existsSync, readdirSync, readFileSync} from 'node:fs';
import {clock, notice, HOUR} from './helpers/trip-clock.mjs';
const {marineZone, storedZones, tripZones} = await import('../server/trip-zones.ts');

const REGIONS = readdirSync(new URL('../regions/', import.meta.url)).map(id => new URL(`../regions/${id}/region.json`, import.meta.url)).filter(existsSync).map(file => JSON.parse(readFileSync(file)));
const HUMBOLDT = 'humboldt-bay-cape-mendocino', BAR = 'PZZ410', BAY = 'PZZ415', START = Date.parse('2027-02-10T17:30:00-08:00');
const humboldt = REGIONS.find(r => r.id === HUMBOLDT);

test('a trip at Humboldt Bay hears a gale that is posted for the bar only', async t => {
  const s = clock(t, START), names = z => z.alerts.map(a => a.event);
  for (const zone of [BAR, BAY]) for (const point of humboldt.forecast_points) {
    s.alerts = {[zone]: [notice('Gale Warning', zone, START, START + 48 * HOUR)]};
    for (const mode of ['boat', 'charter', 'kayak', 'dive', null]) {
      const read = await tripZones(s.env, humboldt, point, mode, s.now, new Map());
      assert.deepEqual([names(read), read.unread], [['Gale Warning'], false], `${point.id}, ${mode}`);
      const page = await storedZones(s.env, humboldt, point, mode, s.now);
      assert.deepEqual([names(page), page.unread], [['Gale Warning'], false], `${point.id}, ${mode}, the trip page`);
    }
    assert.deepEqual(names(await tripZones(s.env, humboldt, point, 'shore', s.now, new Map())), [], 'from shore nobody crosses the bar');
    s.set(s.now + 60000);
  }
});

test('a bar zone that cannot be read for an hour leaves the trip unchecked', async t => {
  const s = clock(t, START), [point] = humboldt.forecast_points, read = () => tripZones(s.env, humboldt, point, 'boat', s.now, new Map());
  assert.equal((await read()).unread, false);
  s.deaf.add(BAR); s.set(START + 30 * 60000); assert.equal((await read()).unread, false, 'the last reading stands for its hour');
  s.set(START + HOUR); assert.equal((await read()).unread, true);
});

test('every other region asks for the one zone of the water, as before', async t => {
  const s = clock(t, START);
  for (const region of REGIONS) for (const point of region.forecast_points) {
    s.nwsReads.length = 0; await tripZones(s.env, region, point, 'boat', s.now, new Map());
    assert.deepEqual(s.nwsReads, [marineZone(region, point), ...region.id === HUMBOLDT ? [BAR, BAY] : []], `${region.id}, ${point.id}`);
  }
});
