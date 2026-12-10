#!/usr/bin/env node
// Fish Brain wave 2 slice e4 (AGE-2378, specs/014-fish-brain-mvp/WAVE2-PLAN.md slice e): freeze the latest Coast Guard bar
// report for each regulated bar a Fish Brain launch crosses (of the spot index's launches, only Morro Bay) into
// catalog/advisor/fish-brain-bar-report.json, for the spot evaluator (server/advisor/fish-brain-bar-report.ts). Replays
// read this pinned file, never "latest".
//
//   node scripts/advisor/freeze-fish-brain-bar-report.mjs --fetched <ISO time> <AllBars.xml>
//
// The input is a saved copy of the NWS Portland Local Bar Observations feed
// (https://www.weather.gov/source/pqr/barcams/AllBars.xml, the data behind https://www.weather.gov/pqr/allbars): one
// <barstatus> per bar with the Coast Guard station's last report (time in Pacific local time, status, restrictions by
// vessel type and length, conditions). A report is an observation at its time, not a forecast. The response is bound by
// sha256. Public inputs only.
import {readFileSync, writeFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {fileURLToPath} from 'node:url';

const ROOT = new URL('../../', import.meta.url);
export const OUT = 'catalog/advisor/fish-brain-bar-report.json';
export const VERSION = 'fb-bar-report-v1';
export const URL_XML = 'https://www.weather.gov/source/pqr/barcams/AllBars.xml';
/** Launch id -> the bar's <name> in the feed. */
export const BARS = Object.freeze({'morro-bay-public-launch': 'Morro Bay'});

const sha = t => createHash('sha256').update(t).digest('hex');
const iso = t => new Date(t).toISOString().replace('.000Z', 'Z');
const unescape = s => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, '\'').replace(/&amp;/g, '&');
const field = (block, tag) => {
  const m = new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`).exec(block);
  return m ? unescape(m[1]).replace(/\s+/g, ' ').trim() : null;
};

/** The UTC instant of a Pacific wall-clock time (America/Los_Angeles, PST or PDT); throws on a time that does not exist. */
export function pacificToUtc(y, mo, d, h, mi, s) {
  const fmt = new Intl.DateTimeFormat('en-US', {timeZone: 'America/Los_Angeles', hourCycle: 'h23', year: 'numeric', month: '2-digit',
    day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit'});
  const want = `${String(mo).padStart(2, '0')}/${String(d).padStart(2, '0')}/${y}, ${[h, mi, s].map(x => String(x).padStart(2, '0')).join(':')}`;
  for (const off of [8, 7]) {
    const t = Date.UTC(y, mo - 1, d, h + off, mi, s);
    if (fmt.format(new Date(t)) === want) return t;
  }
  throw new Error(`not a Pacific time: ${want}`);
}

/** Every <barstatus> of a saved feed: name, Pacific local time (ISO, no offset), UTC instant, status, restrictions, conditions. */
export function reportsOf(xml) {
  const blocks = [...xml.matchAll(/<barstatus>([\s\S]*?)<\/barstatus>/g)].map(m => m[1]);
  if (!/<barXML>/.test(xml) || !blocks.length) throw new Error('not an NWS bar observations feed (no <barXML> with <barstatus>)');
  return blocks.map(b => {
    const name = field(b, 'name'), time = field(b, 'time'), status = field(b, 'status');
    const m = /^(\d{1,2})\/(\d{1,2})\/(\d{4}) (\d{1,2}):(\d{2}):(\d{2})$/.exec(time ?? '');
    if (!name || !status || !m) throw new Error(`a bar report without a name, status or M/D/YYYY H:MM:SS time: ${JSON.stringify({name, time, status})}`);
    const [mo, d, y, h, mi, s] = [m[1], m[2], m[3], m[4], m[5], m[6]].map(Number);
    const p2 = x => String(x).padStart(2, '0');
    return {bar: name, observed_local: `${y}-${p2(mo)}-${p2(d)}T${p2(h)}:${p2(mi)}:${p2(s)}`, observed_at: iso(pacificToUtc(y, mo, d, h, mi, s)),
      status, restrictions: field(b, 'restrictions') || null, conditions: field(b, 'conditions') || null};
  });
}

/** The frozen bar-report file from the saved feed text and its fetch time. A launch's bar missing from the feed throws. */
export function freezeBarReport({text, fetchedAt}) {
  const all = reportsOf(text), fetched = iso(fetchedAt);
  const reports = Object.fromEntries(Object.entries(BARS).map(([launch, bar]) => {
    const r = all.filter(x => x.bar === bar);
    if (r.length !== 1) throw new Error(`${bar}: ${r.length} reports in the feed, expected 1`);
    if (r[0].observed_at > fetched) throw new Error(`${bar}: observed ${r[0].observed_at}, after the fetch ${fetched}`);
    return [launch, r[0]];
  }));
  return {
    schema_version: 1, version: VERSION, label: 'early, unproven', timezone: 'America/Los_Angeles',
    source: {name: 'NWS Local Bar Observations (US Coast Guard station bar reports)', url: URL_XML, page: 'https://www.weather.gov/pqr/allbars',
      licence: 'US Government work, public domain'},
    method: 'The latest Coast Guard report for each regulated bar a Fish Brain launch crosses, as NWS Portland publishes it (scripts/advisor/freeze-fish-brain-bar-report.mjs). Report times are Pacific local time. An observation at its time, not a forecast: the spot evaluator lets a same-day closed or restricted report stop a crossing after it, and never lets a report clear the bar.',
    fetched_at: fetched, response_sha256: sha(text), reports,
  };
}

export const render = x => `${JSON.stringify(x, null, 1)}\n`;

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const i = args.indexOf('--fetched'), fetchedAt = i >= 0 ? args[i + 1] : null;
  const file = args.filter((_, j) => j !== i && j !== i + 1)[0];
  if (!fetchedAt || !Number.isFinite(Date.parse(fetchedAt)) || !file) {
    console.error('usage: node scripts/advisor/freeze-fish-brain-bar-report.mjs --fetched <ISO time> <AllBars.xml>');
    process.exit(2);
  }
  const out = freezeBarReport({text: readFileSync(file, 'utf8'), fetchedAt});
  writeFileSync(new URL(OUT, ROOT), render(out));
  for (const [launch, r] of Object.entries(out.reports)) console.log(`${OUT}: ${launch} <- ${r.bar} ${r.observed_local} Pacific ${r.status}${r.restrictions ? ` (${r.restrictions})` : ''}`);
  console.log(`sha256 ${out.response_sha256}`);
}
