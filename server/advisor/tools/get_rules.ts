// get_rules (docs/plans/text-advisor/04-advisor-engine.md § Tools, 06 § fish ID
// step 3, ID-2, OP-6): the reviewed rules table for a species in a region. Each
// rule carries its source, the date a person last checked it and `stale`; the
// model must say "double-check" for a stale rule and give the rules link. An
// empty list is still a real answer (the engine's rules guard counts any call
// that is not an error or `unavailable`): the model then says to check CDFW.
import {TOOL_RESULT_MAX, type AdvisorTool} from './tool.ts';
import {evidenceLapsed, evidenceYear, lookupRules, outOfEvidenceYear, type Rule} from '../answers/rules.ts';
import {contactRegion, rulesSpecies} from '../answers/resolve.ts';
import {regionConfig} from '../data/regions.ts';
import {ALL_SPECIES_KEYS, canonicalSpecies} from '../vision/species.ts';
import {datedRules} from '../answers/dated-rules.ts';
import {MPA_NOTE, mpaNotice} from '../answers/mpa-notice.ts';
import {localDate} from '../answers/time.ts';
import {isDate} from '../score/legal.ts';

const MAX_RULES = 6, NOTE = 280, SHORT_NOTE = 100;
/** How to say a dated rule (slice 6b): in force through its date; after it, never "allowed now". */
export const DATED_NOTE = 'dated_rules hold on day: mention each touching their trip (their fish\'s season; a shore, pier, kayak or near-shore gear rule). in_force: through valid_through. check_cdfw: it may have ended or been extended, check CDFW first; never say it is allowed now. extension: only what it says, never a newer limit. applies "may": only on the side of the line it names. review_required: "double-check" + the source.';
const clip = (s: string | null, n: number): string | null => s && s.length > n ? `${s.slice(0, n - 1).replace(/\s+\S*$/, '')}…` : s;
const row = (r: Rule, n: number) => ({
  species_key: r.species_key, label: r.species_label, applies_as: r.applies_as,
  size_min_in: r.size_min_in, size_max_in: r.size_max_in, bag_limit: r.bag_limit, bag_notes: clip(r.bag_notes, n),
  season_open: r.season_open, season_close: r.season_close, depth_limit_ft: r.depth_limit_ft,
  area_notes: clip(r.area_notes, n), gear_notes: clip(r.gear_notes, n),
  source_name: r.source_name, source_url: r.source_url, checked: r.reviewed_at.slice(0, 10), review_due: r.review_due, stale: r.stale,
  // AGE-915 (#4676 RETURN 2): "<year> only." ends area_notes, past both clips; the field carries it whole.
  ...(evidenceYear(r) ? {only_year: Number(evidenceYear(r))} : {}),
});
/** How to say a row the table reviewed for one year only (only_year), and rows left out because the trip day is in another year. */
export const ONLY_YEAR_NOTE = 'only_year: that row holds in that year only.';
export const lapsedNote = (n: number, years: string, day: string) =>
  `${n} rule row${n > 1 ? 's' : ''} reviewed for ${years} only ${n > 1 ? 'are' : 'is'} left out: no season is confirmed for ${day} in this table. Say the season for that day is not confirmed, double-check with CDFW and give the link; never quote a ${years} season for it.`;

/**
 * The rows get_rules may quote for a trip day (AGE-915, #4676 RETURN 2): a row marked "<year> only." is left out on a day
 * in another year (its season is not evidence for that day, and its label and notes word that year's window), and every
 * other row of the same level then reads stale, as fishid.ts evidenceLapsed does for the photo reply. A closure in force
 * on the day (the recurring Jan 1 - Mar 31 boat closure) is still quoted as it stands.
 */
export function rulesForDay(rules: Rule[], day: string): {rules: Rule[]; lapsed: Rule[]} {
  const lapsed = rules.filter(r => outOfEvidenceYear(r, day));
  if (!lapsed.length) return {rules, lapsed};
  const kept = rules.filter(r => !lapsed.includes(r)).map(r => r.stale || !evidenceLapsed(rules, r, day) ? r : {...r, stale: true});
  return {rules: kept, lapsed};
}

/**
 * Keep the whole get_rules result inside the engine's tool-result limit (engine.ts cuts longer JSON, which would not parse
 * and would lose the how-to-say note). The dated rules, the protected-area notice (when sent) and the note are never cut; only the table rows give way: first their
 * notes get shorter, then whole rows drop from the end and `cut` says how many are not shown (the caller's any_stale still
 * covers every row). Same margin as planning.ts fit(). If even the zero-row result does not fit, `noCall` (built only from
 * short known fields, never the model's words) is returned instead of JSON the engine would cut (#3889 RETURN 2).
 */
export function fitRules(make: (rows: object[], cut: number) => object, rules: Rule[], max = TOOL_RESULT_MAX - 100, noCall?: (cut: number) => object): object {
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
  description: "The current fishing rules for a species in a region from SkipperCast's reviewed rules table, with the source and the date a person last checked it, plus any dated rule (such as an emergency gear rule or a dated season) in force on the trip day. The only source of size limits, bag limits, seasons, closures, depth limits and gear rules: never state one without calling this. A row with stale: true must be quoted with \"double-check\".",
  input_schema: {type: 'object', additionalProperties: false, required: ['species_key'], properties: {species_key: {type: 'string'}, region: {type: 'string', description: 'Region id; default: the contact region'},
    date: {type: 'string', description: 'The trip day YYYY-MM-DD when they named one; default today'}}},
  roles: ['angler', 'skipper', 'crew'],
  intent: 'rules',
  async run(input, ctx) {
    const asked = String(input.species_key ?? '');
    const matched = rulesSpecies(asked)?.key ?? null;
    const species = matched ?? asked.trim().toLowerCase();
    // An unmatched description is echoed at most ASKED_MAX characters, never whole (it could push the result past the engine limit).
    const named = {species_key: matched ?? species.slice(0, ASKED_MAX)};
    const wanted = typeof input.region === 'string' && regionConfig(input.region) ? input.region : contactRegion(ctx.contact, ctx.settings);
    const known = ALL_SPECIES_KEYS.has(canonicalSpecies(species));   // as links.ts linkPath('rules:<key>'): only a link that resolves
    // Rules that end on their own date (slice 6b) for the trip day, or today. They and the note come before the table rows,
    // and fitRules keeps the whole result inside the engine limit so neither is ever cut off.
    const day = typeof input.date === 'string' && isDate(input.date) ? input.date : localDate(ctx.now, regionConfig(wanted)?.timezone);
    const found = rulesForDay(await lookupRules(ctx.db, {region: wanted, speciesKey: species, now: ctx.now}), day);
    const rules = found.rules.slice(0, MAX_RULES);
    const years = [...new Set(found.lapsed.map(r => evidenceYear(r)!))].sort().join(' and ');
    const yearNotes = [found.lapsed.length ? lapsedNote(found.lapsed.length, years, day) : '', rules.some(r => evidenceYear(r)) ? ONLY_YEAR_NOTE : ''];
    const dated = datedRules(wanted, day, undefined, matched);
    // The region's named protected areas (slice 6c-1), only with settings.mpaNotice (no deployment sets it before slice
    // 6c-2's reply path); kept whole beside the dated rules, never cut for table rows. Off, the result is as before.
    const mpa = ctx.settings.mpaNotice === true ? mpaNotice(wanted) : null;
    const fixed = {...(dated.length ? {day, dated_rules: dated} : {}), ...(mpa ? {mpa_notice: mpa} : {})};
    const anyStale = found.lapsed.length > 0 || rules.some(r => r.stale);
    const link = known ? `{{link:rules:${species}}}` : '{{link:rules}}';
    // Last resort when even the zero-row result is too long: no rule shown, dated rules + notice + guidance + link kept whole.
    const noCall = (cut: number) => ({
      species_key: named.species_key, region: wanted, ...fixed,
      note: ['No rule can be shown here: say to check the current CDFW rules and give the link. Do not state a number.', ...yearNotes,
        mpa ? MPA_NOTE : '', dated.length ? DATED_NOTE : ''].filter(Boolean).join(' '),
      link, any_stale: anyStale, rules_not_shown: cut, rules: [],
    });
    return {result: fitRules((rows, cut) => ({
      ...named, region: wanted, ...fixed,
      note: [rules.length ? 'Quote only these rows, with the source and checked date. A stale row: say "double-check" and give the link.' : 'No reviewed rule for this species here: say to check the current CDFW rules and give the link. Do not state a number.',
        cut ? `${cut} more rule row${cut > 1 ? 's' : ''} not shown (too long to send): say there are more rules and give the link.` : '',
        ...yearNotes,
        mpa ? MPA_NOTE : '', dated.length ? DATED_NOTE : ''].filter(Boolean).join(' '),
      link,
      any_stale: anyStale,
      ...(cut ? {rules_not_shown: cut} : {}),
      rules: rows,
    }), rules, TOOL_RESULT_MAX - 100, noCall)};
  },
};
