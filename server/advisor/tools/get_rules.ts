// get_rules (docs/plans/text-advisor/04-advisor-engine.md § Tools, 06 § fish ID
// step 3, ID-2, OP-6): the reviewed rules table for a species in a region. Each
// rule carries its source, the date a person last checked it and `stale`; the
// model must say "double-check" for a stale rule and give the rules link. An
// empty list is still a real answer (the engine's rules guard counts any call
// that is not an error or `unavailable`): the model then says to check CDFW.
import type {AdvisorTool} from './tool.ts';
import {closedOn, closedWindow, evidenceLapsed, evidenceYear, expired, lookupGateRules, outOfEvidenceYear, yearEnded, type Rule} from '../answers/rules.ts';
import {contactRegion, rulesSpecies} from '../answers/resolve.ts';
import {regionConfig} from '../data/regions.ts';
import {ALL_SPECIES_KEYS, canonicalSpecies} from '../vision/species.ts';
import {datedRules} from '../answers/dated-rules.ts';
import {MPA_NOTE, mpaNotice} from '../answers/mpa-notice.ts';
import {areaAnswer} from '../answers/protected-areas.ts';
import {localDate} from '../answers/time.ts';
import {isDate, silentOn} from '../score/legal.ts';

const NOTE = 280, SHORT_NOTE = 100;
/** Larger than TOOL_RESULT_MAX (AGE-3341): a rockfish question has up to 18 rows, and a limit or a boundary cut out is a wrong
 * answer. The longest one from the real tables is under 16,000 with its notes at NOTE. */
export const RULES_RESULT_MAX = 18000;
/** How to say a dated rule (slice 6b): in force through its date; after it, never "allowed now". */
export const DATED_NOTE = 'dated_rules hold on day: mention each touching their trip (their fish\'s season; a shore, pier, kayak or near-shore gear rule). in_force: through valid_through. check_cdfw: it may have ended or been extended, check CDFW first; never say it is allowed now. extension: only what it says, never a newer limit. applies "may": only on the side of the line it names. review_required: "double-check" + the source.';
const clip = (s: string | null, n: number): string | null => s && s.length > n ? `${s.slice(0, n - 1).replace(/\s+\S*$/, '')}…` : s;
/** A rule row as rulesForDay hands it on: `reviewed_for` marks a restriction kept on a day outside its "<year> only." year. */
export type DayRule = Rule & {reviewed_for?: number};
/** One row as the model gets it: an empty field is left out, so more rows fit. */
const row = (r: DayRule, n: number): object => { const shut = closedWindow(r); return Object.fromEntries(Object.entries({
  species_key: r.species_key, label: r.species_label, applies_as: r.applies_as,
  size_min_in: r.size_min_in, size_max_in: r.size_max_in, bag_limit: r.bag_limit, bag_notes: clip(r.bag_notes, n),
  season_open: r.season_open, season_close: r.season_close, depth_limit_ft: r.depth_limit_ft,
  area_notes: clip(r.area_notes, n), gear_notes: clip(r.gear_notes, n),
  source_name: r.source_name, source_url: r.source_url, checked: r.reviewed_at.slice(0, 10), review_due: r.review_due, stale: r.stale,
  closed: shut && `${shut.from} to ${shut.to}${shut.boat ? ', from a boat' : ''}`,   // whole: the clip can cut the dates out of area_notes
  // AGE-915 (#4676 RETURN 2): "<year> only." ends area_notes, past both clips; the field carries it whole. On a day in
  // another year a kept restriction carries reviewed_for instead (RETURN 3): it is not said to hold only in that year.
  ...(r.reviewed_for ? {reviewed_for: r.reviewed_for} : evidenceYear(r) ? {only_year: Number(evidenceYear(r))} : {}),
}).filter(([, value]) => value !== null)); };
/** How to say a row the table reviewed for one year only (only_year), a restriction last reviewed for another year
 * (reviewed_for), and season rows left out because the trip day is in another year. */
export const ONLY_YEAR_NOTE = 'only_year: that row holds in that year only.';
export const REVIEWED_FOR_NOTE = 'reviewed_for: a limit or no-take rule last reviewed for that year, not a season: quote it with its source and "double-check"; never say it has ended or no longer applies.';
export const lapsedNote = (n: number, years: string, day: string) =>
  `${n} season row${n > 1 ? 's' : ''} reviewed for ${years} only ${n > 1 ? 'are' : 'is'} left out: no season is confirmed for ${day} in this table. Say the season for that day is not confirmed, double-check with CDFW and give the link; never quote a ${years} season for it.`;

/** Fish that share the rockfish season rows (NAMED_IN_LABEL) but not their 10-fish limit: lingcod has its own (14 CCR 28.27). */
const OWN_LIMIT: ReadonlySet<string> = new Set(['lingcod']);
/** Another fish's season row as this fish may be told it: the season, area and gear, never the other fish's limit. */
const seasonOnly = (r: Rule, species: string): Rule => r.species_key === species || !OWN_LIMIT.has(species) ? r
  : {...r, bag_limit: null, size_min_in: null, size_max_in: null, bag_notes: /^Closed\b[^.]*\./.exec(r.bag_notes ?? '')?.[0] ?? null};

/** Whether a row states a season: open or close bounds, or a named closed window ("Closed window: ..."). */
const statesWindow = (r: Rule): boolean => r.season_open !== null || r.season_close !== null || closedWindow(r) !== null;

/**
 * The rows get_rules may quote for a trip day (AGE-915, #4676 RETURN 2 and 3). On a day in another year than its
 * "<year> only." marker:
 * - a season row (bounds or a closed window) is left out: its season is not evidence for that day, and its label and
 *   notes word that year's window; every other row of the same level then reads stale, as fishid.ts evidenceLapsed does
 *   for the photo reply, except a closure in force on the day (the recurring Jan 1 - Mar 31 boat closure);
 * - any other row (a bag, size or no-take restriction such as giant sea bass: bag 0, return incidental fish) is kept,
 *   with its source, as stale and reviewed_for that year: a prohibition is never dropped for being last reviewed in 2026.
 * A row with no such marker whose dated season or closed window ended before the trip day (yearEnded: "2026-01-01 to
 * 2026-12-31" asked in December about a January trip) is kept with its dates, as stale.
 */
export function rulesForDay(all: Rule[], day: string): {rules: DayRule[]; lapsed: Rule[]} {
  const rules = all.map(r => r.stale || !yearEnded(r, day) ? r : {...r, stale: true});
  const old = rules.filter(r => outOfEvidenceYear(r, day));
  if (!old.length) return {rules, lapsed: []};
  const lapsed = old.filter(statesWindow);
  const kept = rules.filter(r => !lapsed.includes(r)).map((r): DayRule => old.includes(r)
    ? {...r, stale: true, reviewed_for: Number(evidenceYear(r))}
    : r.stale || !evidenceLapsed(lapsed, r, day) ? r : {...r, stale: true});
  return {rules: kept, lapsed};
}

/**
 * The rows in the order they give way when the result is too long (AGE-3341): what the trip day needs first. By label, as the
 * table returns them, "Descending device requirement" came before the rockfish bag limit, which was then cut.
 *   0 a limit, a season, or a closure in force on the day; 1 a closure on other days; 2 how to fish (gear, transit); 3 expired.
 * Within a rank the fish's own rows come before its group's, and a bag limit or a closure before the rest.
 */
export function rowsByNeed<R extends Rule>(rules: readonly R[], day: string): R[] {
  const rank = (r: Rule): number => expired(r, day) ? 3 : closedWindow(r) && r.season_open === null && r.bag_limit === null ? (closedOn(r, day) ? 0 : 1)
    : [r.bag_limit, r.bag_notes, r.size_min_in, r.size_max_in, r.depth_limit_ft, r.season_open, r.season_close].some(v => v !== null) ? 0 : 2;
  const key = (r: Rule): number => rank(r) * 4 + (r.applies_as === 'group' ? 2 : 0) + (r.bag_limit !== null || closedOn(r, day) ? 0 : 1);
  return [...rules].sort((a, b) => key(a) - key(b));   // a stable sort: the region's own rows stay first
}

/**
 * Keep the whole get_rules result inside the engine's tool-result limit (engine.ts cuts longer JSON, which would not parse
 * and would lose the how-to-say note). The dated rules, the protected-area notice (when sent) and the note are never cut; only the table rows give way: first their
 * notes get shorter, then whole rows drop from the end and `cut` says how many are not shown (the caller's any_stale still
 * covers every row). Same margin as planning.ts fit(). If even the zero-row result does not fit, `noCall` (built only from
 * short known fields, never the model's words) is returned instead of JSON the engine would cut (#3889 RETURN 2).
 */
export function fitRules(make: (rows: object[], cut: number) => object, rules: Rule[], max = RULES_RESULT_MAX - 100, noCall?: (cut: number) => object): object {
  const fits = (o: object) => JSON.stringify(o).length <= max;
  const full = make(rules.map(r => row(r, NOTE)), 0);
  if (fits(full)) return full;
  const short = rules.map(r => row(r, SHORT_NOTE));
  for (let n = short.length; n > 0; n--) {
    const o = make(short.slice(0, n), short.length - n);
    if (fits(o)) return o;
  }
  const none = make([], short.length);
  return fits(none) || !noCall ? none : noCall(short.length);
}

/** The model's species words are echoed at most this long when they match no species (they are never sent whole). */
export const ASKED_MAX = 60;

export const getRules: AdvisorTool = {
  name: 'get_rules',
  description: "The current fishing rules for a species in a region from SkipperCast's reviewed rules table, with the source and the date a person last checked it, plus any dated rule (such as an emergency gear rule or a dated season) in force on the trip day. With area, the official rule of a named marine protected area, reserve or special closure: what a visitor may take there and how. The only source of size limits, bag limits, seasons, closures, depth limits, gear rules and protected-area rules: never state one without calling this. A row with stale: true must be quoted with \"double-check\".",
  input_schema: {type: 'object', additionalProperties: false, properties: {species_key: {type: 'string', description: 'The fish; may be left out only with area'},
    area: {type: 'string', description: 'A marine protected area they named, with the kind or "MPA" when they said it ("Point Lobos SMR", "Point Lobos MPA")'}, region: {type: 'string', description: 'Region id; default: the contact region'},
    date: {type: 'string', description: 'The trip day YYYY-MM-DD when they named one; default today'}}},
  roles: ['angler', 'skipper', 'crew'],
  intent: 'rules',
  resultMax: RULES_RESULT_MAX,
  async run(input, ctx) {
    const asked = String(input.species_key ?? ''), place = typeof input.area === 'string' ? input.area.trim() : '';
    const matched = rulesSpecies(asked)?.key ?? null;
    const species = matched ?? asked.trim().toLowerCase();
    // An unmatched description is echoed at most ASKED_MAX characters, never whole (it could push the result past the engine limit).
    const named = {species_key: matched ?? species.slice(0, ASKED_MAX)};
    // Neither a fish nor an area: nothing was looked up, so it is no source for a rule (engine.ts usableRules).
    if (!asked.trim() && !place) return {result: {unavailable: true, note: 'Nothing was looked up: name the fish, or the protected area.', link: '{{link:rules}}', rules: []}};
    const near = typeof input.region === 'string' && regionConfig(input.region) ? input.region : contactRegion(ctx.contact, ctx.settings);
    const known = ALL_SPECIES_KEYS.has(canonicalSpecies(species));   // as links.ts linkPath('rules:<key>'): only a link that resolves
    // Rules that end on their own date (slice 6b) for the trip day, or today. They and the note come before the table rows,
    // and fitRules keeps the whole result inside the engine limit so neither is ever cut off.
    const day = typeof input.date === 'string' && isDate(input.date) ? input.date : localDate(ctx.now, regionConfig(near)?.timezone);
    // A named protected area (AGE-3342): its own rule, whole, and the fish's rows for the region it lies in, not the home port's.
    const area = place ? areaAnswer(place, day) : null, wanted = area?.region && regionConfig(area.region) ? area.region : near;
    // No fish rows for a question about the area alone, nor where a visitor may take nothing (a bag limit there reads as leave to
    // fish) or the region's rows are not the ones that apply.
    if (area && (!asked.trim() || (area.matched && !area.region))) {
      return {result: {...(asked.trim() ? named : {}), protected_area: area.block, note: area.note, rules: []}};
    }
    const table = await lookupGateRules(ctx.db, {region: wanted, speciesKey: species, now: ctx.now});
    const found = rulesForDay(table.filter(r => !silentOn(r, day)).map(r => seasonOnly(r, species)), day);
    const rules = rowsByNeed(found.rules, day);
    const years = [...new Set(found.lapsed.map(r => evidenceYear(r)!))].sort().join(' and ');
    const yearNotes = [found.lapsed.length ? lapsedNote(found.lapsed.length, years, day) : '',
      rules.some(r => !r.reviewed_for && evidenceYear(r)) ? ONLY_YEAR_NOTE : '', rules.some(r => r.reviewed_for) ? REVIEWED_FOR_NOTE : ''];
    const dated = datedRules(wanted, day, undefined, matched);
    // The region's named protected areas (slice 6c-1), only with settings.mpaNotice (no deployment sets it before slice
    // 6c-2's reply path); kept whole beside the dated rules, never cut for table rows. Off, the result is as before.
    const mpa = ctx.settings.mpaNotice === true ? mpaNotice(wanted) : null;
    const fixed = {...(dated.length ? {day, dated_rules: dated} : {}), ...(mpa ? {mpa_notice: mpa} : {}), ...(area ? {protected_area: area.block} : {})};
    const anyStale = found.lapsed.length > 0 || rules.some(r => r.stale);
    // The table holds only rows for the whole management area; without this, "north of Point Conception" was read as leaving out a port that is north of it.
    const where = (regionConfig(wanted) as {name?: string} | null)?.name, covers = where ? ` The limit, season or closure a row states applies at ${where}. Another closure mentioned in its notes holds only where the notes say.` : '';
    const link = known ? `{{link:rules:${species}}}` : '{{link:rules}}';
    // Last resort when even the zero-row result is too long: no rule shown, dated rules + notice + guidance + link kept whole.
    const noCall = (cut: number) => ({
      species_key: named.species_key, region: wanted, ...fixed,
      note: [area?.note ?? '', 'No rule can be shown here: say to check the current CDFW rules and give the link. Do not state a number.', ...yearNotes,
        mpa ? MPA_NOTE : '', dated.length ? DATED_NOTE : ''].filter(Boolean).join(' '),
      link, any_stale: anyStale, rules_not_shown: cut, rules: [],
    });
    return {result: fitRules((rows, cut) => ({
      ...named, region: wanted, ...fixed,
      note: [area?.note ?? '', rules.length ? `Quote only these rows, with the source and checked date. A stale row: say "double-check" and give the link.${covers}` : 'No reviewed rule for this species here: say to check the current CDFW rules and give the link. Do not state a number.',
        cut ? `${cut} more rule row${cut > 1 ? 's' : ''} not shown (too long to send): say there are more rules and give the link.` : '',
        ...yearNotes,
        mpa ? MPA_NOTE : '', dated.length ? DATED_NOTE : ''].filter(Boolean).join(' '),
      link,
      any_stale: anyStale,
      ...(cut ? {rules_not_shown: cut} : {}),
      rules: rows,
    }), rules, RULES_RESULT_MAX - 100, noCall)};
  },
};
