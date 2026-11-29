// get_rules (docs/plans/text-advisor/04-advisor-engine.md § Tools, 06 § fish ID
// step 3, ID-2, OP-6): the reviewed rules table for a species in a region. Each
// rule carries its source, the date a person last checked it and `stale`; the
// model must say "double-check" for a stale rule and give the rules link. An
// empty list is still a real answer (the engine's rules guard counts any call
// that is not an error or `unavailable`): the model then says to check CDFW.
import {TOOL_RESULT_MAX, type AdvisorTool} from './tool.ts';
import {lookupRules, type Rule} from '../answers/rules.ts';
import {contactRegion, resolveSpecies} from '../answers/resolve.ts';
import {regionConfig} from '../answers/regions.ts';
import {ALL_SPECIES_KEYS, canonicalSpecies} from '../vision/species.ts';
import {datedRules} from '../answers/dated-rules.ts';
import {MPA_NOTE, mpaNotice} from '../answers/mpa-notice.ts';
import {localDate} from '../answers/time.ts';
import {isDate} from '../score/legal.ts';

const MAX_RULES = 6, NOTE = 280, SHORT_NOTE = 100;
/**
 * get_rules' own result limit (slice 6c). With the dated rule's approved wording, the protected-area notice and a species'
 * group row plus its own row, the result at the shared TOOL_RESULT_MAX would shorten every rockfish row's notes; this tool
 * alone gets 1,000 more characters (about 250 tokens on a rules turn). engine.ts cuts at it, fitRules stays 100 inside it.
 */
export const RULES_RESULT_MAX = TOOL_RESULT_MAX + 1000;
/** How to say a dated rule (slice 6b): in force through its date; after it, never "allowed now". */
export const DATED_NOTE = 'dated_rules hold on day for every fish: mention each one that touches their trip (shore, pier, kayak or near shore). in_force: state it as in force through valid_through. check_cdfw: say it may have ended or been extended and to check CDFW before using that gear; never say it is allowed now. applies "may": say it applies only on the side of the line it names. review_required: add "double-check" and the source.';
const clip = (s: string | null, n: number): string | null => s && s.length > n ? `${s.slice(0, n - 1).replace(/\s+\S*$/, '')}…` : s;
const row = (r: Rule, n: number) => ({
  species_key: r.species_key, label: r.species_label, applies_as: r.applies_as,
  size_min_in: r.size_min_in, size_max_in: r.size_max_in, bag_limit: r.bag_limit, bag_notes: clip(r.bag_notes, n),
  season_open: r.season_open, season_close: r.season_close, depth_limit_ft: r.depth_limit_ft,
  area_notes: clip(r.area_notes, n), gear_notes: clip(r.gear_notes, n),
  source_name: r.source_name, source_url: r.source_url, checked: r.reviewed_at.slice(0, 10), review_due: r.review_due, stale: r.stale,
});

/**
 * Keep the whole get_rules result inside its tool-result limit (RULES_RESULT_MAX; engine.ts cuts longer JSON, which would not parse
 * and would lose the how-to-say note). The dated rules, the protected-area notice and the note are never cut; only the table rows give way: first their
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
  description: "The current fishing rules for a species in a region from SkipperCast's reviewed rules table, with the source and the date a person last checked it, plus any dated rule (such as an emergency gear rule) in force on the trip day and the region's named marine protected areas (a partial regional list: no spot is checked against them). The only source of size limits, bag limits, seasons, closures, depth limits and gear rules: never state one without calling this. A row with stale: true must be quoted with \"double-check\".",
  input_schema: {type: 'object', additionalProperties: false, required: ['species_key'], properties: {species_key: {type: 'string'}, region: {type: 'string', description: 'Region id; default: the contact region'},
    date: {type: 'string', description: 'The trip day YYYY-MM-DD when they named one; default today'}}},
  roles: ['angler', 'skipper', 'crew'],
  intent: 'rules',
  resultMax: RULES_RESULT_MAX,
  async run(input, ctx) {
    const asked = String(input.species_key ?? '');
    const matched = resolveSpecies(asked)?.key ?? null;
    const species = matched ?? asked.trim().toLowerCase();
    // An unmatched description is echoed at most ASKED_MAX characters, never whole (it could push the result past the engine limit).
    const named = {species_key: matched ?? species.slice(0, ASKED_MAX)};
    const wanted = typeof input.region === 'string' && regionConfig(input.region) ? input.region : contactRegion(ctx.contact, ctx.settings);
    const known = ALL_SPECIES_KEYS.has(canonicalSpecies(species));   // as links.ts linkPath('rules:<key>'): only a link that resolves
    const rules = (await lookupRules(ctx.db, {region: wanted, speciesKey: species, now: ctx.now})).slice(0, MAX_RULES);
    // Rules that end on their own date (slice 6b) for the trip day, or today. They and the note come before the table rows,
    // and fitRules keeps the whole result inside the engine limit so neither is ever cut off.
    const day = typeof input.date === 'string' && isDate(input.date) ? input.date : localDate(ctx.now, regionConfig(wanted)?.timezone);
    const dated = datedRules(wanted, day);
    // The region's named protected areas (slice 6c): kept whole beside the dated rules, never cut for table rows.
    const mpa = mpaNotice(wanted);
    const fixed = {...(dated.length ? {day, dated_rules: dated} : {}), ...(mpa ? {mpa_notice: mpa} : {})};
    const anyStale = rules.some(r => r.stale);
    const link = known ? `{{link:rules:${species}}}` : '{{link:rules}}';
    // Last resort when even the zero-row result is too long: no rule shown, dated rules + MPA notice + guidance + link kept whole.
    const noCall = (cut: number) => ({
      species_key: named.species_key, region: wanted, ...fixed,
      note: ['No rule can be shown here: say to check the current CDFW rules and give the link. Do not state a number.',
        mpa ? MPA_NOTE : '', dated.length ? DATED_NOTE : ''].filter(Boolean).join(' '),
      link, any_stale: anyStale, rules_not_shown: cut, rules: [],
    });
    return {result: fitRules((rows, cut) => ({
      ...named, region: wanted, ...fixed,
      note: [rules.length ? 'Quote only these rows, with the source and checked date. A stale row: say "double-check" and give the link.' : 'No reviewed rule for this species here: say to check the current CDFW rules and give the link. Do not state a number.',
        cut ? `${cut} more rule row${cut > 1 ? 's' : ''} not shown (too long to send): say there are more rules and give the link.` : '',
        mpa ? MPA_NOTE : '', dated.length ? DATED_NOTE : ''].filter(Boolean).join(' '),
      link,
      any_stale: anyStale,
      ...(cut ? {rules_not_shown: cut} : {}),
      rules: rows,
    }), rules, RULES_RESULT_MAX - 100, noCall)};
  },
};
