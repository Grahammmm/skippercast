// SC1352-07: the temperature-front card and its status lines in Spanish.
// The producers keep their English strings and attach catalogue parts; the card, rail and legend resolve them at render.
// Synthetic fixtures, no network.
import './helpers/spanish-ready.mjs';   // SC1407-09: the Spanish table, before the Spanish renders
import assert from 'node:assert/strict';
import test from 'node:test';
import strings from '../catalog/app/strings.json' with {type: 'json'};
import {copyText, resolveMarkCopy} from '../web/mark-copy.ts';
import {frontsMark, frontsStatus, readFronts} from '../web/map/fronts.ts';
import {resolveStatusText, statusIn, statusText} from '../web/map/status-copy.ts';

const HOUR = 3_600_000, NOW = new Date('2026-10-16T12:00:00Z');
const es = mark => resolveMarkCopy(mark, 'es'), en = mark => resolveMarkCopy(mark, 'en');
const FIELDS = ['name', 'kind', 'reading', 'source', 'basis'];

test('evidence_card_language_round_trip: English is byte-identical to the producer strings; Spanish leaves published text alone', () => {
  const d = frontsStatus(true, {state: 'ready', doc: readFronts(frontsDoc(6), 'test-coast')}, NOW).drawn;
  const f = frontsMark(d, {lon: -120.9, lat: 35.1}, NOW);
  for (const mark of [f]) {
    const before = JSON.stringify(mark);
    for (const key of FIELDS) {
      // The Spanish forms of dates and decimals are formatted when the descriptor is built (as SC1352-05's are), so the English parity check swaps them back.
      const english = key in mark.copy ? copyText(mark.copy[key], 'en').replace(/(\d),(\d)/g, '$1.$2') : null;
      if (english !== null) assert.equal(english, mark[key], `${mark.id} ${key}: the catalogue English is the producer's English`);
      assert.equal(en(mark)[key], mark[key]);
    }
    const spanish = es(mark);
    assert.equal(JSON.stringify(mark), before, 'resolving Spanish does not change the mark');
    assert.equal(en(mark).kind, mark.kind, 'en -> es -> en');
    for (const english of ['not catch rates', 'remains unverified', 'not a fish or catch', 'exact stops unknown', 'age limit', 'not qualified']) assert.ok(!spanish.basis.includes(english), `${mark.id}: "${english}" is not left embedded in the Spanish basis`);
  }
  // Published text stays as published.
  const sf = es(f);
  assert.equal(sf.source.slice(0, 'Fixture product'.length), 'Fixture product');
});

const frontsDoc = (hours, extra = {}) => ({schema_version: 1, region_id: 'test-coast', layer_id: 'sst-fronts', product: 'Fixture product', credit: 'NOAA CoastWatch', max_age_hours: 48,
  observed_at: new Date(+NOW - hours * HOUR).toISOString(), fronts: [{id: 'f1', observed_at: new Date(+NOW - hours * HOUR).toISOString(), strength_c_per_km: 0.2, uncertainty_c: 0.3, band_half_width_km: 1.5,
    geometry: {type: 'LineString', coordinates: [[-121, 35], [-120.8, 35.2]]}}], ...extra});
const status = (doc, now = NOW) => frontsStatus(true, doc === null || typeof doc === 'string' ? {state: doc ?? 'none'} : {state: 'ready', doc: readFronts(doc, 'test-coast')}, now);

test('front_refusal_is_not_no_front: each refusal keeps its own complete Spanish reason; English is unchanged', () => {
  const sp = (s, key = 'reason') => resolveStatusText(s[key], s.copy[key], 'es');
  assert.equal(sp(status('none')), 'No hay datos actuales de frentes: aún no se publican frentes de temperatura mar adentro para esta región.');
  assert.equal(sp(status('error')), 'No hay datos actuales de frentes: no se pudo leer el archivo de frentes de la región o no pasó sus comprobaciones.');
  assert.equal(sp(status(frontsDoc(60))), 'No hay datos actuales de frentes: los frentes más recientes superan su límite de antigüedad de 48 horas o no tienen una hora de observación utilizable.');
  assert.match(sp(status(frontsDoc(80, {max_age_hours: 200}))), /límite de antigüedad de 72 horas/, 'the 72-hour cap');
  assert.match(sp(status(frontsDoc(1, {max_age_hours: 6, observed_at: 'bad', fronts: []}))), /límite de antigüedad de 6 horas/, 'a custom shorter limit');
  assert.equal(sp(status(frontsDoc(1, {fronts: []}))), 'No se encontró ningún frente en el análisis observado hace 1 hora.', 'a fresh analysis with no front is not a refusal');
  assert.equal(sp(status(frontsDoc(1, {fronts: []})), 'note'), 'sin frente · observado hace 1 hora');
  assert.equal(sp(status('none'), 'note'), 'sin datos actuales de frentes');
  assert.equal(frontsStatus(true, null, NOW).copy.reason[0].id, 'mark.layer.fronts.status.loading');
  assert.equal(sp(frontsStatus(true, null, NOW), 'note'), 'cargando');
  for (const s of [status('none'), status('error'), status(frontsDoc(60)), status(frontsDoc(1, {fronts: []})), frontsStatus(true, null, NOW)])
    for (const key of ['note', 'reason']) assert.equal(statusIn(s.copy[key], 'en'), s[key], `English ${key} is byte-identical`);
  // A refusal never reads as a found front, and off says nothing.
  assert.equal(frontsStatus(false, null, NOW).copy, undefined);
  assert.equal(status('error').drawn, null);
});

test('front_card_and_basis: age words use the same buckets; the safety statements, credit and uncertainty survive', () => {
  const at = h => frontsStatus(true, {state: 'ready', doc: readFronts(frontsDoc(h), 'test-coast')}, NOW);
  const note = (h, lang) => statusText(at(h).note, at(h).copy.note, lang).text;
  assert.equal(note(0.01, 'es'), '1 frente · observado hace menos de un minuto');
  assert.equal(note(1 / 60, 'es'), '1 frente · observado hace 1 minuto');
  assert.equal(note(6, 'es'), '1 frente · observado hace 6 horas');
  assert.equal(note(1, 'es'), '1 frente · observado hace 1 hora');
  assert.equal(note(47.9, 'es'), '1 frente · observado hace 47 horas');
  assert.equal(note(48, 'es'), '1 frente · observado hace 2 días');
  for (const h of [0.001, 0.5, 1 / 60, 1, 6, 47.9, 48, 60]) { const s = at(Math.min(h, 47)); assert.equal(statusIn(s.copy.note, 'en'), s.note); }
  for (const h of [0.001, 1 / 60, 0.5, 1, 6, 47]) { const s = at(h); assert.equal(statusIn(s.copy.stamp, 'en'), `Fixture product · ${s.note}`); assert.equal(statusIn(s.copy.basis, 'en'), s.basis); }
  const s = at(6), basis = statusText(s.basis, s.copy.basis, 'es');
  assert.equal(basis.translated, true);
  assert.ok(basis.text.includes('observado hace 6 horas'));
  assert.ok(basis.text.includes('la posición es incierta según el error declarado del propio análisis dividido por la intensidad del frente, a cada lado de la línea.'));
  assert.ok(basis.text.includes('Se retira al superar su límite de antigüedad de 48 horas. Solo agua superficial; un frente es un borde para orientar la búsqueda, no un pez ni un lugar de captura.'));
  assert.ok(basis.text.endsWith('no un pez ni un lugar de captura.'));
  assert.ok(!basis.text.includes('NOAA CoastWatch') && !basis.text.includes('Crédito'), 'MAP-SOURCES-PAGE-1: the basis carries no credit; the Sources page does');
  const noCredit = frontsStatus(true, {state: 'ready', doc: readFronts(frontsDoc(6, {credit: ''}), 'test-coast')}, NOW);
  assert.equal(statusIn(noCredit.copy.basis, 'en'), noCredit.basis);
  const mark = frontsMark(s.drawn, {lon: -120.9, lat: 35.1}, NOW);
  const sm = es(mark);
  assert.equal(sm.name, 'Frente de temperatura'); assert.equal(sm.kind, 'Observado hace 6 horas');
  assert.equal(sm.reading, '0,20 °C por km, posición incierta en unos ±1,5 km (error del análisis 0,30 °C)');
  assert.equal(sm.source, 'Fixture product · observado hace 6 horas');
  assert.equal(en(mark).reading, mark.reading);
});

test('evidence_catalogue_negative_controls: placeholders match, unknown parts fall back, nothing leaks into the data', () => {
  const ids = Object.keys(strings.strings).filter(k => /^mark\.layer\.fronts\./.test(k));
  assert.ok(ids.length >= 10);
  const holes = s => [...s.matchAll(/\{(\w+)\}/g)].map(m => m[1]).sort().join();
  for (const id of ids) { const e = strings.strings[id]; assert.ok(e.es && e.es.trim(), `${id}: Spanish value`); assert.equal(holes(e.es), holes(e.en), `${id}: same placeholders`); }
  assert.equal(resolveStatusText('Producer line', [{id: 'mark.layer.fronts.status.nope'}], 'es'), 'Producer line');
  assert.equal(resolveStatusText('Producer line', undefined, 'es'), 'Producer line');
});
