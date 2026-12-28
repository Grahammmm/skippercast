import './helpers/spanish-ready.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import {barHours, entranceFor} from '../packages/coast/src/bar-conditions.ts';
import {clockText, entranceCurrentView} from '../web/brief/entrance-current.ts';
import {withTideSelection} from '../web/tide-stations.ts';

const region = 'morro-bay', tz = 'America/Los_Angeles', date = '2026-12-26';
const at = time => `${date}T${time}:00-08:00`;
const now = new Date(at('11:00'));
const events = minute => [['H', '08'], ['L', '14'], ['H', '20']].map(([type, hour]) =>
  ({type, at: at(`${hour}:${minute}`), heightFt: type === 'H' ? 5 : 0}));
const reference = events('10'), choice = events('17');
const source = 'NOAA tide predictions, Port San Luis';
const station = {id: '9412553', name: 'San Simeon'};
const entrance = entranceFor(region, region);
// Window [08:40, 19:40): the first reference turn's slack ends at the start;
// the last reference turn's slack starts at the end and is excluded.
const hours = barHours({entrance, tideEvents: reference, hours: Array.from({length: 11}, (_, i) =>
  ({at: new Date(Date.parse(at('08:40')) + i * 3_600_000).toISOString(), waveFt: 2, wavePeriodS: 10, windKnots: 0, windDirectionDeg: 0}))});
const brief = {
  date, bar: {entrance, hours}, tideEvents: reference,
  entranceTide: {events: reference, fresh: true, source},
  tiles: [{id: 'tide', state: 'fresh', source}, {id: 'swell', state: 'fresh'}],
};
const select = (base, failed = false) => withTideSelection(base, station,
  {station, events: choice, points: [{at: now.toISOString(), heightFt: 3}], fetchedAt: now.toISOString(), failed}, tz, now);
const view = (brief, lang) => entranceCurrentView({brief, forecast: null, region, tz, now, lang});

for (const [lang, prefix, ebb] of [['en', 'Turns:', 'Ebbing:'], ['es', 'Cambios:', 'Vaciante:']]) {
  const clock = event => clockText(Date.parse(event.at), tz, lang);
  test(`${lang}: the entrance keeps the reference when the selected station is fresh or stale`, () => {
    for (const failed of [false, true]) {
      const selected = select(brief, failed);
      assert.equal(selected.tiles[0].state, failed ? 'stale' : 'fresh');
      assert.match(selected.tiles[0].source, /San Simeon/);
      assert.deepEqual(selected.tideEvents, choice);
      assert.deepEqual(selected.tides, [{at: now.toISOString(), heightFt: 3}]);
      const panel = view(selected, lang);
      assert.match(panel.basis, /Port San Luis/);
      assert.ok(panel.timing.startsWith(ebb));
      assert.ok(panel.timing.includes(clock(reference[1])));
      assert.ok(panel.turns.startsWith(prefix));
      assert.ok(panel.turns.includes(clock(reference[0])));
      assert.ok(panel.turns.includes(clock(reference[1])));
      assert.ok(!panel.turns.includes(clock(reference[2])));
      assert.ok(choice.every(event => !panel.turns.includes(clock(event))));
    }
  });

  test(`${lang}: fresh selected events cannot fill a stale or empty reference`, () => {
    for (const [events, fresh, reason] of [[reference, false, 'stale-tide'], [[], true, 'no-tide']]) {
      const panel = view(select({...brief, entranceTide: {events, fresh, source}}), lang);
      assert.equal(panel.reading.timing.reason, reason);
      assert.match(panel.basis, /Port San Luis/);
      assert.equal(panel.turns, '');
    }
  });

  test(`${lang}: older briefs still fall back to the tide tile, and no bar means no panel`, () => {
    const {entranceTide, ...older} = brief;
    const panel = view(select(older), lang);
    assert.match(panel.basis, /San Simeon/);
    assert.ok(panel.timing.includes(clock(choice[1])));
    assert.ok(panel.turns.includes(clock(choice[1])));
    assert.equal(view(select(older, true), lang).turns, '');
    assert.equal(view({...brief, bar: undefined}, lang), null);
  });
}
