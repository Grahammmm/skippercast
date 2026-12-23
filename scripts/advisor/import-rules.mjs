#!/usr/bin/env node
// Seeds advisor_rules (docs/plans/text-advisor/02-data-model.md § advisor_rules,
// OP-6) from the reviewed regulation files the app already publishes: every
// jurisdictions/<id>.json names its regulations_asset under dist/, and every
// dist/data/regulations*.json carries its jurisdiction_id. One row per
// jurisdiction and species (region '*': the file covers the whole management
// area), plus the sub-species the rockfish text names (copper, canary,
// vermilion/sunset sub-limits; yelloweye, quillback, cowcod, bronzespotted
// no-retention) and the cabezon/greenling members of the RCG group. A species
// the catalogs do not know becomes species_key 'other' with its label kept.
//
// Every row starts as status 'review' (02: nothing is quotable as current until
// an admin marks it 'active'), reviewed_at = the day a person checked its source
// (the file's own date, never the import time: AGE-3341; without a valid one the import stops), review_due = now + 90 days
// (or the season end, when that is sooner and still ahead). Ids are
// deterministic, so running it twice changes nothing. Only this feed's
// non-retired rows can be updated; changed content sends them back to 'review'.
//
//   node scripts/advisor/import-rules.mjs            print the SQL
//   node scripts/advisor/import-rules.mjs --apply    run it on the remote D1 (wrangler)
//   node scripts/advisor/import-rules.mjs --ca-rules-2026   print SQL for the private-preview dataset only
// CI adds --expect-database=skippercast for a count-only dry run and guarded apply.
// Add --complete=<jurisdiction> only for a verified complete snapshot of that jurisdiction.
import {createHash} from 'node:crypto';
import {readFileSync, readdirSync, writeFileSync, mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {isDate, isLaterSeason} from '../../server/advisor/score/legal.ts';

export const DATABASE = 'skippercast';
const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const json = path => JSON.parse(readFileSync(join(ROOT, path), 'utf8'));
const DAY = 86400000;
export const REVIEW_DAYS = 90;
export const UPDATED_BY = 'import-rules';
// Stable feed identity, independent of the last editor and the cited rule URL.
const IMPORT_ORIGIN = 'published-regulations';
export const DATASET_ORIGIN = 'ca-rules-2026';
// job_state key of the public pages' cache version (PAGES_VERSION_KEY in server/advisor/intake/reports.ts).
const PAGES_VERSION_KEY = 'advisor.pages.version';

const CATALOG = json('catalog/species.json').species;
const EXTRA = json('catalog/advisor/species-extra.json').species;
/** Every species key the advisor recognises (catalog + species-extra, synonyms canonicalised). */
export const SPECIES_KEYS = new Set([...CATALOG.map(s => s.id), ...EXTRA.filter(e => !e.same_as_parent).map(e => e.key)]);
const SYNONYM = new Map(EXTRA.filter(e => e.same_as_parent).map(e => [e.key, e.parent]));
const NAMES = new Map([...CATALOG.map(s => [s.id, s.name]), ...EXTRA.map(e => [e.key, e.name])]);
// Words the regulation text uses for a species -> the advisor key.
const WORDS = new Map([
  ['copper', 'copper'], ['canary', 'canary'], ['vermilion', 'vermilion'], ['yelloweye', 'yelloweye'], ['cowcod', 'cowcod'],
  ['bronzespotted', 'bronzespotted'], ['bocaccio', 'bocaccio'], ['chilipepper', 'chilipepper'], ['black', 'black'], ['blue', 'blue'],
  ['gopher', 'gopher'], ['cabezon', 'cabezon'], ['greenling', 'kelp-greenling'], ['greenlings', 'kelp-greenling'],
]);

/**
 * The species_key for a regulation file's species id or a word from its text:
 * a catalog or species-extra key (synonyms canonicalised), else 'other'.
 */
export function speciesKeyFor(name) {
  const raw = String(name ?? '').trim().toLowerCase();
  const key = SYNONYM.get(raw) ?? WORDS.get(raw) ?? raw;
  return SPECIES_KEYS.has(key) ? key : 'other';
}

/** The jurisdictions and their regulation files: [{jurisdiction, path, data}]. */
export function regulationFiles(root = ROOT) {
  const read = p => JSON.parse(readFileSync(join(root, p), 'utf8'));
  const out = new Map();
  for (const f of readdirSync(join(root, 'jurisdictions')).filter(f => f.endsWith('.json')).sort()) {
    const j = read(`jurisdictions/${f}`);
    const path = `dist/${j.regulations_asset}`;
    out.set(path, {jurisdiction: j.id, path, data: read(path)});
  }
  // Any dist/data/regulations*.json a jurisdiction file does not point at still gets imported, by its own jurisdiction_id.
  for (const f of readdirSync(join(root, 'dist/data')).filter(f => /^regulations.*\.json$/.test(f)).sort()) {
    const path = `dist/data/${f}`;
    if (!out.has(path)) { const data = read(path); out.set(path, {jurisdiction: data.jurisdiction_id, path, data}); }
  }
  for (const file of out.values()) if (file.data.jurisdiction_id && file.data.jurisdiction_id !== file.jurisdiction)
    throw Error(`${file.path}: jurisdiction_id ${file.data.jurisdiction_id} is not ${file.jurisdiction}`);
  return [...out.values()];
}

const SPECIES_SOURCE = {dungeness: 'rules-crab'};
const FRACTIONS ={'¼': 0.25, '½': 0.5, '¾': 0.75};
/** "22 in minimum total length." -> 22, "5¾ in shell width" -> 5.75; "No minimum" -> null. */
export function sizeInches(text) {
  const m = /^\s*(\d+(?:\.\d+)?)([¼½¾])?\s*in\b/i.exec(String(text ?? ''));
  return m ? Number(m[1]) + (m[2] ? FRACTIONS[m[2]] : 0) : null;
}
/** The daily bag when the text leads with it ("2 per person daily", "When open: 10 per person", "10 total rockfish"); else null. */
export function bagLimit(text) {
  const m = /^\s*(?:when open:\s*)?(\d+)\s+(?:per\b|total\b|combined\b|salmon\b|albacore\b|fish\b|dungeness\b|california\b)/i.exec(String(text ?? ''));
  return m ? Number(m[1]) : null;
}

/**
 * Season bounds from the reviewed windows, one entry for each run of windows that follow on; none -> closed (null, null,
 * closed). A gap is a closure, and one pair of bounds cannot hold it: sheephead's Mar 1 to Dec 31 and next March's window read
 * as open through its January and February boat closure (duet-hermes #601). Each later run becomes a row of its own.
 */
function seasons(windows) {
  const all = Array.isArray(windows) ? windows.filter(w => w?.start && w?.end) : [];
  if (!all.length) return [{open: null, close: null, closed: true}];
  const runs = [];
  for (const w of all) {
    const run = runs.at(-1);
    if (!run || Date.parse(w.start) - Date.parse(run.close) > DAY) runs.push({open: w.start, close: w.end, closed: false, notes: [w.restriction]});
    else { run.close = w.end > run.close ? w.end : run.close; run.notes.push(w.restriction); }
  }
  return runs.map(run => ({...run, notes: run.notes.filter(Boolean)}));
}

const clean = s => String(s ?? '').replace(/\s+/g, ' ').trim();
const join_ = parts => parts.map(clean).filter(Boolean).join(' ') || null;

/** The rule rows (before ids and dates) for one regulation file. */
export function rowsForFile({jurisdiction, data}) {
  const rows = [];
  for (const [id, sp] of Object.entries(data.species ?? {})) {
    // The most specific CDFW page: the species' own (rules-salmon, rules-crab, ...), then the area's, then the first listed.
    const listed = (sp.source_ids ?? []).filter(s => data.sources?.[s]);
    const own = SPECIES_SOURCE[id] ?? `rules-${id}`, area = `rules-${String(jurisdiction).replace(/^california-/, '')}`;
    const sourceId = listed.find(s => s === own) ?? listed.find(s => s === area) ?? listed[0] ?? null;
    const source = sourceId ? data.sources[sourceId] : {name: 'CDFW official regulation index', url: data.official_map_url};
    const key = speciesKeyFor(id);
    const seasonText = clean(sp.season);
    // One set of rows per run of windows, each saying where the next takes over (silentOn in score/legal.ts).
    const runs = seasons(sp.windows);
    for (const [run, s] of runs.entries()) {
      const added = rows.length;
      const base = {
        region: '*', jurisdiction, file_species: id,
        season_open: s.open, season_close: s.close,
        area_notes: join_([s.closed ? `Closed: ${seasonText}` : `Season: ${seasonText}`, ...(s.notes ?? []), data.scope,
          run ? `Later season from ${s.open}.` : '', runs[run + 1] ? `Next season from ${runs[run + 1].open}.` : '']),
        source_name: clean(source.name), source_url: source.url, source_checked: source.reviewed_at ?? data.reviewed_at,
      };
      const details = (sp.details ?? []).map(clean);
      rows.push({...base, species_key: key, species_label: key === 'other' ? clean(sp.name || id) : clean(sp.name || NAMES.get(key) || id),
        size_min_in: sizeInches(sp.size), size_max_in: null, bag_limit: s.closed ? 0 : bagLimit(sp.bag), bag_notes: clean(sp.bag) || null,
        depth_limit_ft: null, gear_notes: join_([clean(sp.size), ...details]) });
      if (id !== 'rockfish') continue;
      // Sub-species the rockfish text names.
      const text = [sp.bag, ...details].join(' ');
      const sub = (word, fields, label) => {
        const k = speciesKeyFor(word);
        const name = k === 'other' ? label : NAMES.get(k);
        if (!rows.slice(added).some(r => r.species_key === k && r.species_label === name))
          rows.push({...base, species_key: k, species_label: name, size_min_in: null, size_max_in: null, depth_limit_ft: null,
            gear_notes: details.find(d => /hook|descending/i.test(d)) ?? null, ...fields});
      };
      const subLimit = /at most\s+([^.]+?)(?:\s+rockfish)?\s+combined/i.exec(text);
      if (subLimit) for (const m of subLimit[1].matchAll(/(\d+)\s+([a-z]+(?:\/[a-z]+)?)/gi)) {
        const words = m[2].toLowerCase().split('/');
        for (const w of words) sub(w, {bag_limit: Number(m[1]), bag_notes: clean(`Within the rockfish limit: at most ${m[1]} ${m[2]}${words.length > 1 ? ' combined' : ''}. ${clean(sp.bag)}`)},
          `${w[0].toUpperCase()}${w.slice(1)} rockfish`);
      }
      const none = /(?:no retention of|do not retain)\s+([^.]+?)\s+rockfish/i.exec(text);
      if (none) for (const w of none[1].split(/,\s*|\s+or\s+|\s+and\s+/).map(x => x.trim().toLowerCase()).filter(Boolean))
        sub(w, {bag_limit: 0, bag_notes: clean(`No retention. ${none[0]}.`)}, `${w[0].toUpperCase()}${w.slice(1)} rockfish`);
      if (/cabezon/i.test(sp.bag ?? '')) sub('cabezon', {bag_limit: null, bag_notes: clean(`Counts toward: ${clean(sp.bag)}`)}, 'Cabezon');
      if (/greenling/i.test(sp.bag ?? '')) sub('greenling', {bag_limit: null, bag_notes: clean(`Counts toward: ${clean(sp.bag)}`)}, 'Kelp greenling');
    }
  }
  return rows;
}

/** The deterministic row id: (jurisdiction, region, species_key), plus the label for 'other' and a later season's first day. */
export const ruleId = row => createHash('sha256').update([row.jurisdiction, row.region, row.species_key, row.species_key === 'other' ? row.species_label : '',
  ...(isLaterSeason(row) ? [row.season_open] : [])].join('|')).digest('hex').slice(0, 32);

const isoDay = ms => new Date(ms).toISOString().slice(0, 10);
/**
 * When a person read a rule's source, as written there ("2026-12-06" or with a time). A date that is missing, unreadable or still
 * to come stops the import: the import time in its place would tell an angler the rule was checked today. Still to come by the
 * real clock, so a replay at an earlier `now` keeps the true date.
 */
function checkedAt(date, rule) {
  const text = String(date ?? ''), at = isDate(text.slice(0, 10)) && /^.{10}(?:T.+)?$/.test(text) ? Date.parse(text) : NaN;
  if (!(at <= Date.now())) throw new Error(`No valid review date (${text || 'missing'}): ${rule}`);
  return new Date(at).toISOString();
}
/** Every row with its id, status 'review', reviewed_at from its source and review_due (90 days, or the season end when sooner and not past). */
export function importRows(now = Date.now(), files = regulationFiles()) {
  const today = isoDay(now), due90 = isoDay(now + REVIEW_DAYS * DAY), stamp = new Date(now).toISOString();
  const out = files.flatMap(rowsForFile).map(row => {
    const end = /^\d{4}-\d{2}-\d{2}$/.test(row.season_close ?? '') && row.season_close >= today && row.season_close < due90 ? row.season_close : due90;
    const {file_species, source_checked, ...rest} = row;
    return {id: ruleId(row), ...rest, reviewed_at: checkedAt(source_checked, `${row.jurisdiction}/${file_species}`), review_due: end, status: 'review', updated_by: UPDATED_BY, updated_at: stamp, file_species};
  });
  return uniqueRows(out);
}

export function datasetRows(now = Date.now(), rows = json('catalog/advisor/ca-rules-2026.json')) {
  return uniqueRows(rows.map(({id, checked, ...row}) => {
    const stamp = new Date(now).toISOString();
    return {...row, id: createHash('sha256').update(`${DATASET_ORIGIN}|${row.jurisdiction}|${id}`).digest('hex').slice(0, 32),
      reviewed_at: checkedAt(checked, `${row.jurisdiction}/${id}`), review_due: isoDay(Date.parse(checked) + REVIEW_DAYS * DAY),
      status: 'review', updated_by: UPDATED_BY, updated_at: stamp};
  }));
}

function uniqueRows(out) {
  // Two rows with one id would overwrite each other in the upserts, so input order would pick the stored limit: refuse the batch.
  const seen = new Set();
  for (const r of out) {
    if (seen.has(r.id)) throw new Error(`Duplicate imported rule: ${r.jurisdiction}/${r.region}/${r.species_key}`);
    seen.add(r.id);
  }
  return out;
}

export const COLUMNS = ['id', 'region', 'jurisdiction', 'species_key', 'species_label', 'size_min_in', 'size_max_in', 'bag_limit', 'bag_notes',
  'season_open', 'season_close', 'depth_limit_ft', 'area_notes', 'gear_notes', 'source_name', 'source_url', 'reviewed_at', 'review_due',
  'status', 'updated_by', 'updated_at', 'import_origin'];
// The imported content: a change in any of these sends the row back to review.
const CONTENT = ['species_label', 'size_min_in', 'size_max_in', 'bag_limit', 'bag_notes', 'season_open', 'season_close', 'depth_limit_ft',
  'area_notes', 'gear_notes', 'source_name', 'source_url'];

const literal = v => v === null || v === undefined ? 'NULL' : typeof v === 'number' ? (Number.isFinite(v) ? String(v) : 'NULL') : `'${String(v).replace(/'/g, "''")}'`;

/** Seed by default. A snapshot is a no-op unless complete and nonempty in the named jurisdiction. */
export function rulesSql(rows, {state = 'seed', jurisdiction, origin = IMPORT_ORIGIN} = {}) {
  if (state !== 'seed' && (state !== 'complete' || origin !== IMPORT_ORIGIN)) return '';
  if (state === 'complete') rows = rows.filter(r => r.jurisdiction === jurisdiction && r.region === '*');
  if (!rows.length) return '';
  const set = [...CONTENT.map(c => `${c}=excluded.${c}`), 'reviewed_at=excluded.reviewed_at', 'review_due=excluded.review_due',
    "status='review'", 'updated_by=excluded.updated_by', 'updated_at=excluded.updated_at'];
  const compared = origin === DATASET_ORIGIN ? [...CONTENT, 'reviewed_at'] : CONTENT;
  // A feed row stored with the import time gets its source's date, unless a person has approved or edited it since.
  const early = "(advisor_rules.status='review' AND advisor_rules.updated_by=excluded.updated_by AND excluded.reviewed_at<advisor_rules.reviewed_at)";
  // A later season this import retired comes back to review when the season returns; a person's retirement stays.
  const returned = "(advisor_rules.status='retired' AND advisor_rules.updated_by=excluded.updated_by AND advisor_rules.area_notes LIKE '%Later season from %')";
  const changed = [...compared.map(c => `advisor_rules.${c} IS NOT excluded.${c}`), ...(origin === IMPORT_ORIGIN ? [early, returned] : [])].join(' OR ');
  const open = origin === IMPORT_ORIGIN ? `(advisor_rules.status<>'retired' OR ${returned})` : "advisor_rules.status<>'retired'";
  // The species pages cache on advisor.pages.version (server/advisor/intake/reports.ts pagesVersionWrite): bump it right after any
  // statement that actually wrote a row (changes() > 0; a no-op rerun leaves it alone), so a cached page cannot keep an old rule as current.
  const stamp = literal(new Date(rows[0].updated_at).toISOString());
  const bump = `INSERT INTO job_state(key,value,updated_at) SELECT ${literal(PAGES_VERSION_KEY)},'1',${stamp} WHERE changes() > 0 ON CONFLICT(key) DO UPDATE SET value=CAST(CAST(value AS INTEGER)+1 AS TEXT),updated_at=excluded.updated_at;`;
  const sql = rows.flatMap(r => [`INSERT INTO advisor_rules(${COLUMNS.join(',')}) VALUES(${COLUMNS.map(c => literal(c === 'import_origin' ? origin : r[c])).join(',')}) ON CONFLICT(id) DO UPDATE SET ${set.join(',')} WHERE advisor_rules.import_origin=excluded.import_origin AND ${open} AND (${changed});`, bump]);
  // A later season has its own row id (its first day), so a season that moved or was withdrawn gets no upsert: retire it.
  // Only for a fish this batch still has, so a jurisdiction or fish missing from a feed keeps its rows.
  // The same fish as ruleId has it: a renamed species is still that fish; only 'other' is told apart by its label.
  const fish = r => [r.jurisdiction, r.species_key, r.species_key === 'other' ? r.species_label : ''].join('|');
  if (origin === IMPORT_ORIGIN) {
    sql.push(`UPDATE advisor_rules SET status='retired',updated_by=${literal(rows[0].updated_by)},updated_at=${stamp} WHERE import_origin=${literal(origin)} AND status<>'retired' AND region='*' AND area_notes LIKE '%Later season from %' AND jurisdiction||'|'||species_key||'|'||CASE WHEN species_key='other' THEN species_label ELSE '' END IN (${[...new Set(rows.map(fish))].map(literal).join(',')}) AND id NOT IN (${rows.map(r => literal(r.id)).join(',')});`, bump);
  }
  if (state === 'complete') {
    sql.push(`UPDATE advisor_rules SET status='review' WHERE status='active' AND import_origin=${literal(IMPORT_ORIGIN)} AND jurisdiction=${literal(jurisdiction)} AND region='*' AND id NOT IN (${rows.map(r => literal(r.id)).join(',')});`, bump);
  }
  return sql.join('\n') + '\n';
}

const WRANGLER = process.env.WRANGLER || join(ROOT, 'scripts/deploy-tools/node_modules/.bin/wrangler');
export const wranglerArgs = file => ['d1', 'execute', DATABASE, '--remote', '--file', file];

class PreviewImportError extends Error {}

function applyPreview(run, dir, file) {
  // Do not let the checked-in Worker config's placeholder UUID override the database name.
  const config = join(dir, 'wrangler.json');
  writeFileSync(config, '{}');
  const result = run(WRANGLER, [...wranglerArgs(file),
    '--config', config, '--json'], {cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe']});
  if (result.status === 0) return;
  // Wrangler can include a signed upload URL and SQL in its diagnostics. Never forward either stream.
  for (const output of [result.stdout, result.stderr]) {
    let error;
    try { error = JSON.parse(output)?.error; } catch { continue; }
    if (error?.status === 403 || error?.code === 10000)
      throw new PreviewImportError('NEEDS G: The stored Cloudflare credential was denied. Required permission: Account > D1 > Edit on the SkipperCast account.');
  }
  throw new PreviewImportError('Private-preview D1 rules import failed; no Wrangler output was published.');
}

export function main(argv, {run = spawnSync, log = console.log, now = Date.now()} = {}) {
  let jurisdiction, expectedDatabase, dataset = false;
  for (const a of argv) {
    if (a === '--apply') continue;
    if (a === '--ca-rules-2026' && !dataset) dataset = true;
    else if (expectedDatabase === undefined && a.startsWith('--expect-database=')) expectedDatabase = a.slice('--expect-database='.length);
    else if (jurisdiction === undefined && /^--complete=[\w-]+$/.test(a)) jurisdiction = a.slice('--complete='.length);
    else throw Error(`unknown option ${a}\nusage: node scripts/advisor/import-rules.mjs [--apply] [--complete=<jurisdiction>] | --ca-rules-2026 [--expect-database=<name> [--apply]]`);
  }
  const apply = argv.includes('--apply');
  const preview = expectedDatabase !== undefined;
  if (preview && (!dataset || jurisdiction !== undefined || expectedDatabase !== DATABASE))
    throw new PreviewImportError('Private-preview D1 database or import mode did not match the expected target');
  if (dataset && (jurisdiction !== undefined || (apply && !preview))) throw Error('--ca-rules-2026 only prints seed SQL without an expected database');
  const rows = dataset ? datasetRows(now) : null;
  const sql = dataset ? rulesSql(rows, {origin: DATASET_ORIGIN})
    : rulesSql(importRows(now), jurisdiction === undefined ? undefined : {state: 'complete', jurisdiction});
  if (preview && !sql) throw new PreviewImportError('Private-preview rules batch is empty');
  if (!sql) return 0;
  if (!apply) { log(preview ? `database=${DATABASE} rows=${rows.length}` : sql.trimEnd()); return 0; }
  const dir = mkdtempSync(join(tmpdir(), 'skippercast-rules-')), file = join(dir, 'advisor-rules.sql');
  try {
    writeFileSync(file, sql);
    if (preview) {
      applyPreview(run, dir, file);
      log(`Imported rules batch rows: ${rows.length}`);
      return 0;
    }
    const result = run(WRANGLER, wranglerArgs(file), {stdio: 'inherit'});
    return result.status ?? 1;
  } finally { rmSync(dir, {recursive: true, force: true}); }
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  try { process.exitCode = main(process.argv.slice(2)); } catch (e) {
    // In the workflow, parsing/IO errors must not print input fragments or temp paths either.
    console.error(process.argv.some(arg => arg.startsWith('--expect-database=')) &&
      !(e instanceof PreviewImportError) ? 'Private-preview rules import could not prepare the batch.' : e.message);
    process.exitCode = 2;
  }
}
