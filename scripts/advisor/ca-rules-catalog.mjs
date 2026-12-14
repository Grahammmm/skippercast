#!/usr/bin/env node
// Project the California 2026 research dataset into advisor columns only.
// Usage: node scripts/advisor/ca-rules-catalog.mjs <dataset-dir> [output-file]
import {readFileSync, readdirSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {isDate} from '../../server/advisor/score/legal.ts';
import {speciesKeyFor} from './import-rules.mjs';

const AREAS = ['northern', 'mendocino', 'san-francisco', 'central', 'southern'];
const NORTH_OF_CONCEPTION = AREAS.slice(0, -1);
// A table row applies to its whole jurisdiction. Only map dataset area labels
// to jurisdictions they cover; do not infer scope from "california" or a name
// containing "statewide". Keep partial jurisdictions out of the table.
const AREA_SCOPE = new Map([
  ...['California statewide ocean waters', 'Statewide', 'Statewide ocean waters',
    'Statewide (all Groundfish Management Areas)', 'Statewide (state waters and state rules for landings)',
    'Statewide ocean waters and San Francisco Bay District'].map(name => [name, AREAS]),
  ['Northern Groundfish Management Area', ['northern']],
  ['Mendocino Groundfish Management Area', ['mendocino']],
  ['San Francisco Groundfish Management Area', ['san-francisco']],
  ['Central Groundfish Management Area (Pigeon Point to Point Conception)', ['central']],
  ['Southern Groundfish Management Area (Point Conception to U.S./Mexico border)', ['southern']],
  ['Mendocino, San Francisco, Central and Southern Groundfish Management Areas', AREAS.slice(1)],
  ['Central and Southern GMAs (statewide rule)', ['central', 'southern']],
  ['North of Point Conception', NORTH_OF_CONCEPTION],
  ['Fishing Zones 1-5: California/Oregon border to Point Conception', NORTH_OF_CONCEPTION],
  ['South of Point Conception', ['southern']],
  ['North of Point Arena', ['northern', 'mendocino']],
  ['Statewide (except south of Point Conception from March 15 to June 15)', NORTH_OF_CONCEPTION],
  ['California Klamath Management Zone (KMZ)', ['northern']],
  ['Fort Bragg', ['mendocino']],
  ['San Francisco', ['san-francisco']],
  ['Monterey', ['central', 'southern']],
  ['Del Norte, Humboldt and Mendocino counties', ['northern', 'mendocino']],
  // The county boundary splits the San Francisco GMA; the rule also excludes the bays.
  ['All counties other than Del Norte, Humboldt and Mendocino', ['central', 'southern']],
  // Both bays lie inside the San Francisco GMA, so only the other four GMAs are wholly outside them.
  ['All areas other than San Francisco Bay and San Pablo Bay', ['northern', 'mendocino', 'central', 'southern']],
]);
// Rules-table keys for fish with no catalog or species-extra entry (species-synonyms.json rules_only, which get_rules also
// reads to turn "striped bass" or "sanddabs" into these keys), so no species page, photo ID target or link is added.
const SYNONYMS = new URL('../../catalog/advisor/species-synonyms.json', import.meta.url);
const RULES_ONLY_KEYS = new Set(Object.keys(JSON.parse(readFileSync(SYNONYMS, 'utf8')).rules_only));
const OUTPUT = fileURLToPath(new URL('../../catalog/advisor/ca-rules-2026.json', import.meta.url));
const FIELDS = ['species_label', 'size_min_in', 'size_max_in', 'bag_limit', 'bag_notes', 'depth_limit_ft', 'gear_notes'];
const seasonDate = value => value == null || isDate(value) || (/^\d{2}-\d{2}$/.test(value) && isDate(`2024-${value}`));
const DAY_MS = 86_400_000;
const shiftMonthDay = (md, days) => new Date(Date.UTC(2024, +md.slice(0, 2) - 1, +md.slice(3)) + days * DAY_MS).toISOString().slice(5, 10);

/**
 * The open season around a closed MM-DD window: the rest of the year (closed 01-01 to 03-31 -> 04-01 to 12-31; closed
 * 11-01 to 03-31 -> 04-01 to 10-31). The season columns are the only form the rules readers read, so a closure kept in
 * words alone read open every day (AGE-915 6bbff11c). Dated or one-sided windows stay in words with no bounds.
 */
export function openAround(open, close) {
  if (!/^\d{2}-\d{2}$/.test(open ?? '') || !/^\d{2}-\d{2}$/.test(close ?? '')) return [null, null];
  const from = shiftMonthDay(close, 1), to = shiftMonthDay(open, -1);
  if (from === open) throw Error(`closed window ${open} to ${close} covers the whole year`);
  return [from, to];
}

export function convertRules(dir) {
  const counts = {read: 0, kept_confirmed: 0, skipped_likely: 0, skipped_federal: 0, skipped_unknown_species: 0, skipped_restricted_area: 0};
  const rows = [], seen = new Set();
  for (const file of readdirSync(dir).filter(f => f.endsWith('.json')).sort()) {
    const data = JSON.parse(readFileSync(join(dir, file), 'utf8'));
    // MPA objects are not species rows and must not be broadened to entire jurisdictions.
    if (Array.isArray(data.mpas) && data.rules === undefined) continue;
    if (!Array.isArray(data.rules)) throw Error(`${file}: expected a rules array`);
    for (const rule of data.rules) {
      counts.read++;
      if (rule.confidence === 'LIKELY') { counts.skipped_likely++; continue; }
      if (rule.confidence !== 'CONFIRMED') throw Error(`${rule.id}: unexpected confidence`);
      if (rule.jurisdiction === 'federal') { counts.skipped_federal++; continue; }
      const species_key = RULES_ONLY_KEYS.has(rule.species_key) ? rule.species_key : speciesKeyFor(rule.species_key);
      if (species_key === 'other') { counts.skipped_unknown_species++; continue; }
      if ((rule.jurisdiction !== 'california' && !AREAS.some(a => `california-${a}` === rule.jurisdiction))
          || rule.region !== '*') throw Error(`${rule.id}: unexpected scope`);
      if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(rule.id ?? '') || seen.has(rule.id)) throw Error(`${rule.id}: missing or duplicate rule id`);
      seen.add(rule.id);
      const areas = (AREA_SCOPE.get(rule.area?.name) ?? []).map(a => `california-${a}`)
        .filter(a => rule.jurisdiction === 'california' || rule.jurisdiction === a);
      if (!areas.length) { counts.skipped_restricted_area++; continue; }
      const latest = (rule.sources ?? []).reduce((best, s) => {
        if (!isDate(s.access_date)) throw Error(`${rule.id}: invalid source access date`);
        return !best || s.access_date > best.access_date || (s.access_date === best.access_date && s.url === rule.source_url) ? s : best;
      }, null);
      if (!latest?.title || new URL(latest.url).protocol !== 'https:') throw Error(`${rule.id}: missing dated HTTPS source`);
      const {season_open: open = null, season_close: close = null} = rule;
      if (!seasonDate(open) || !seasonDate(close)) throw Error(`${rule.id}: invalid season date`);
      // MM-DD is already the advisor's recurring season format. A *closed* interval must not become an open season:
      // a recurring one becomes the season around it (openAround), a dated one stays in words.
      const closed = (open || close) && (rule.bag_limit === 0 || /^closed\b/i.test(rule.bag_notes ?? ''));
      const fields = Object.fromEntries(FIELDS.map(k => [k, rule[k] ?? null]));
      if (closed) fields.bag_limit = null; // Zero with no season would mean closed all year.
      const [seasonOpen, seasonClose] = closed ? openAround(open, close) : [open, close];
      const scope = [rule.area?.name, rule.mode?.length && `Mode: ${rule.mode.join(', ')}.`,
        closed && `Closed window: ${[open, close].filter(Boolean).join(' to ')}.`, rule.area_notes].filter(Boolean).join(' ');
      for (const jurisdiction of areas) rows.push({id: rule.id, region: '*', jurisdiction, species_key, ...fields,
        season_open: seasonOpen, season_close: seasonClose, area_notes: scope || null,
        source_name: latest.title, source_url: latest.url, checked: latest.access_date});
      counts.kept_confirmed++;
    }
  }
  if (!rows.length) throw Error('no importable rules');
  return {rows, counts};
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  const [dir, output = OUTPUT] = process.argv.slice(2);
  if (!dir || process.argv.length > 4) throw Error('usage: ca-rules-catalog.mjs <dataset-dir> [output-file]');
  const {rows, counts} = convertRules(dir);
  writeFileSync(output, '[\n' + rows.map(r => `  ${JSON.stringify(r)}`).join(',\n') + '\n]\n');
  console.log(JSON.stringify({...counts, catalog_rows: rows.length}));
}
