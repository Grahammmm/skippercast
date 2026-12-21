// AGE-5688 (Duet task Grahammmm/duet-hermes#285, review #263): every guest string the public repo authors has a Spanish
// value, and the Spanish follows the marine glossary (duet-hermes results/263/GLOSSARY.md): NWS hazard names in the NWS
// Spanish pattern (Warning = aviso, Watch = vigilancia, Advisory = advertencia, Statement = comunicado), California
// species names (molva de kelp, corvina blanca; lingcod as crews say it, bacalao largo understood; never lubina or perca de superficie), "vaivén" for dive
// surge (resaca is a rip current), "reglas" not "normas", one spelling of "período", and "chárter" for a charter boat.
// Offline.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';

const read = p => JSON.parse(readFileSync(new URL(p, import.meta.url)));
const {PAGES_COPY} = await import('../web/advisor/copy.ts');

const APP = read('../catalog/app/strings.json').strings;
const ADVISOR = read('../catalog/advisor/strings.json').strings;
const PAGES = read('../catalog/advisor/species-pages.json').species;
const LOOKALIKES = read('../catalog/advisor/lookalikes.json').species;
const SYNONYMS = read('../catalog/advisor/species-synonyms.json').species;

/** Every Spanish text a guest can see from these catalogues, as [where, text]. */
function spanish() {
  const out = [];
  for (const [id, v] of Object.entries(APP)) out.push([`app:${id}`, v.es]);
  for (const [id, v] of Object.entries(ADVISOR)) out.push([`advisor:${id}`, v.es]);
  for (const [key, v] of Object.entries(PAGES)) {
    out.push([`species-pages:${key}.names`, v.names.es]);
    for (const [field, x] of Object.entries(v)) if (field !== 'names' && x && typeof x === 'object' && 'es' in x) out.push([`species-pages:${key}.${field}`, x.es]);
  }
  for (const [key, v] of Object.entries(LOOKALIKES)) (v.cues_es ?? []).forEach((c, i) => out.push([`lookalikes:${key}.${i}`, c]));
  const walk = (o, at) => typeof o === 'string' ? out.push([at, o]) : o && typeof o === 'object' && Object.entries(o).forEach(([k, v]) => walk(v, `${at}.${k}`));
  walk(PAGES_COPY.es, 'pages.es');
  return out;
}

test('every guest string id in the public catalogues has a Spanish value', () => {
  for (const [id, v] of [...Object.entries(APP).map(([k, v]) => [`app:${k}`, v]), ...Object.entries(ADVISOR).map(([k, v]) => [`advisor:${k}`, v])]) {
    assert.equal(typeof v.es, 'string', id);
    assert.ok(v.es.trim().length > 0, id);
  }
  for (const [key, v] of Object.entries(PAGES)) {
    assert.ok(v.names.es?.trim(), `species-pages ${key}: Spanish name`);
    if (v.description) assert.ok(v.description.es?.trim(), `species-pages ${key}: Spanish description`);
  }
  for (const [key, v] of Object.entries(LOOKALIKES)) assert.equal((v.cues_es ?? []).length, v.cues.length, `lookalikes ${key}: one Spanish cue per cue`);
  // The Spanish page copy has every key the English copy has (TypeScript checks the shape; this checks no value is blank).
  for (const [k, v] of Object.entries(PAGES_COPY.es)) if (typeof v === 'string') assert.ok(v.trim(), `pages.es.${k}`);
});

// Glossary "do not use" terms, with the reason the glossary gives.
const NEVER = [
  [/\blubina\b/i, 'Spain usage: white seabass is corvina blanca, striped bass lobina rayada'],
  [/perca de superficie/i, 'surfperch is mojarra'],
  [/\bgreenling\b(?!\))/i, 'kelp greenling is molva de kelp (English only in brackets)'],
  [/oleaje alto/i, 'NWS: High Surf = fuerte oleaje'],
  [/\bperiodos?\b/iu, 'one spelling: "período", as the app already writes it (the glossary asks for one spelling)'],
  [/(?<!corrientes de )\bresaca\b/i, 'resaca is a rip current; dive surge is "vaivén"'],
  [/\bnormas?\b/i, 'rules are "reglas"'],
  [/\bbarco de pesca\b(?! deportiva)/i, 'a charter boat is "chárter" / "barco chárter"'],
  [/vientos muy fuertes/i, 'NWS: Gale = galerna'],
  [/alerta por posibles?\b/i, 'NWS: Watch = vigilancia'],
];

test('the Spanish follows the marine glossary: no "do not use" term anywhere', () => {
  const texts = spanish();
  assert.ok(texts.length > 2000, `${texts.length} Spanish texts scanned`);
  for (const [where, text] of texts) for (const [term, why] of NEVER) assert.doesNotMatch(text, term, `${where}: ${why}: ${text}`);
});

test('NWS hazard names follow the NWS Spanish pattern', () => {
  const events = PAGES_COPY.es.portAdvisory.events;
  const word = {warning: /^un aviso /, watch: /^una vigilancia de /, advisory: /^una advertencia /, statement: /^un comunicado de /};
  for (const [event, es] of Object.entries(events)) {
    const kind = event.split(' ').at(-1);
    assert.match(es, word[kind], `${event}: ${es}`);
  }
  // The glossary's NWS table, word for word.
  for (const [event, es] of [['gale warning', 'un aviso de galerna'], ['gale watch', 'una vigilancia de galerna'],
    ['small craft advisory', 'una advertencia para embarcaciones pequeñas'], ['hazardous seas warning', 'un aviso de mares peligrosos'],
    ['high surf warning', 'un aviso de fuerte oleaje'], ['high surf advisory', 'una advertencia de fuerte oleaje'],
    ['beach hazards statement', 'un comunicado de peligros costeros'], ['dense fog advisory', 'una advertencia de neblina densa']]) {
    assert.equal(events[event], es, event);
  }
});

test('species names: the glossary names, the same in the advisor and the species pages, and recognised when texted', () => {
  // Lingcod keeps the crews' word (system.ts: "lingcod" in Spanish replies); "bacalao largo" is understood when texted.
  assert.equal(PAGES.lingcod.names.es, 'Lingcod');
  assert.equal(PAGES['kelp-greenling'].names.es, 'Molva de kelp');
  assert.equal(PAGES['white-seabass'].names.es, 'Corvina blanca');
  assert.equal(PAGES['kelp-bass'].names.es, 'Cabrilla sargacera');
  // The advisor's target names start the species page's Spanish name (same fish, same word).
  for (const [id, v] of Object.entries(ADVISOR)) {
    const key = /^target_(.+)$/.exec(id)?.[1]?.replace(/_/g, '-');
    if (!key || !PAGES[key]) continue;
    assert.ok(PAGES[key].names.es.toLowerCase().startsWith(v.es.toLowerCase()), `${id} "${v.es}" vs species page "${PAGES[key].names.es}"`);
  }
  // A Spanish speaker who texts the page's name is understood.
  assert.ok(SYNONYMS.lingcod.es.includes('bacalao largo'));
  assert.ok(SYNONYMS['kelp-greenling'].es.includes('molva de kelp') && SYNONYMS['kelp-greenling'].es.includes('molva'));
});
