#!/usr/bin/env node
// Project the California 2026 research dataset into advisor columns only.
// Usage: node scripts/advisor/ca-rules-catalog.mjs <dataset-dir> [output-file]
import {readFileSync, readdirSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {isDate} from '../../server/advisor/score/legal.ts';
import {speciesKeyFor} from './import-rules.mjs';

const AREAS = ['northern', 'mendocino', 'san-francisco', 'central', 'southern'].map(a => `california-${a}`);
const OUTPUT = fileURLToPath(new URL('../../catalog/advisor/ca-rules-2026.json', import.meta.url));
const FIELDS = ['species_label', 'size_min_in', 'size_max_in', 'bag_limit', 'bag_notes', 'depth_limit_ft', 'gear_notes'];
const seasonDate = value => value == null || isDate(value) || (/^\d{2}-\d{2}$/.test(value) && isDate(`2024-${value}`));

export function convertRules(dir) {
  const counts = {read: 0, kept_confirmed: 0, skipped_likely: 0, skipped_federal: 0, skipped_unknown_species: 0};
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
      const species_key = speciesKeyFor(rule.species_key);
      if (species_key === 'other') { counts.skipped_unknown_species++; continue; }
      const areas = rule.jurisdiction === 'california' ? AREAS : [rule.jurisdiction];
      if (areas.some(a => !AREAS.includes(a)) || rule.region !== '*') throw Error(`${rule.id}: unexpected scope`);
      if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(rule.id ?? '') || seen.has(rule.id)) throw Error(`${rule.id}: missing or duplicate rule id`);
      seen.add(rule.id);
      const latest = (rule.sources ?? []).reduce((best, s) => {
        if (!isDate(s.access_date)) throw Error(`${rule.id}: invalid source access date`);
        return !best || s.access_date > best.access_date || (s.access_date === best.access_date && s.url === rule.source_url) ? s : best;
      }, null);
      if (!latest?.title || new URL(latest.url).protocol !== 'https:') throw Error(`${rule.id}: missing dated HTTPS source`);
      const {season_open: open = null, season_close: close = null} = rule;
      if (!seasonDate(open) || !seasonDate(close)) throw Error(`${rule.id}: invalid season date`);
      // MM-DD is already the advisor's recurring season format. A *closed* interval must not become an open season.
      const closed = (open || close) && (rule.bag_limit === 0 || /^closed\b/i.test(rule.bag_notes ?? ''));
      const fields = Object.fromEntries(FIELDS.map(k => [k, rule[k] ?? null]));
      if (closed) fields.bag_limit = null; // Zero with no season would mean closed all year.
      const scope = [rule.area?.name, rule.mode?.length && `Mode: ${rule.mode.join(', ')}.`,
        closed && `Closed window: ${[open, close].filter(Boolean).join(' to ')}.`, rule.area_notes].filter(Boolean).join(' ');
      for (const jurisdiction of areas) rows.push({id: rule.id, region: '*', jurisdiction, species_key, ...fields,
        season_open: closed ? null : open, season_close: closed ? null : close, area_notes: scope || null,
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
