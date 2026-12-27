// get_approach (spec 012 check 2, ops tracker AGE-937): how to answer this person for the way they fish, from
// the reviewed audience playbook and species driver cards (answers/audience.ts). The mode is the one the model
// passes (from what they said), else the contact's saved fishing_mode; with neither it returns need_mode and the
// one short question, so the Friend asks once and saves the answer with update_profile. The region is the named
// port's, else the home port's, else ADVISOR_REGION_DEFAULT. Guidance only: conditions, rules and reports still
// come from get_conditions, get_rules and get_port_report. Offered only in the private preview (tools/index.ts).
// Check 3 slice 1: for a species with a card, worth_it is the rules-based "is it worth going?" read for the day
// (score/drivers.ts): the card's season and water temperature against the trip month and the daily feed's sea
// surface temperature near the harbor, each driver named, and always only a seasonal guess.
// AGE-3342: in pier mode, piers names the structures on CDFW's public pier list at the place they named.
import {echoText, TOOL_RESULT_MAX, type AdvisorTool, type ToolContext} from './tool.ts';
import {approachFor, cardFor, MODE_IDS, modeFrom, type Card} from '../answers/audience.ts';
import {PIER_NOTE, publicPiersFor} from '../answers/public-piers.ts';
import {HORIZON_DAYS, parseTripDate} from '../answers/conditions.ts';
import {dailyFeed, feedReader} from '../data/feeds.ts';
import {regionConfig} from '../data/regions.ts';
import {contactRegion, findPort} from '../answers/resolve.ts';
import {localDate} from '../answers/time.ts';
import {portPlace, portRegion} from '../links.ts';
import {SEA_TOO_FAR, seaTempNear, worthIt, type WorthIt} from '../score/drivers.ts';

export const APPROACH_NOTE = 'Follow HOW THEY FISH: check in check_first order (no_feed: its say, never a guess), lead in answer_order, name drivers with their confidence words, rules only from get_rules.';

/** One tool read, plus room for piers and its note, so a long list never costs the safety part. Only pier mode uses it. */
export const APPROACH_RESULT_MAX = TOOL_RESULT_MAX + 2200;

export const getApproach: AdvisorTool = {
  name: 'get_approach',
  description: "How to answer for the way this person fishes (charter, own boat, kayak, shore, pier or spearfishing) where they fish: which conditions to check first, the safety gate, the rule topics, the order to answer in, and for a species what drives it (season, depth, habitat, water temperature, tide, light, bait, spawning) with how sure, plus worth_it: whether the season and the latest water temperature favour that fish on the day. For someone without a boat, or a question about a public pier or jetty, pass mode pier and the place: piers then names the structures on CDFW's public pier list there. Call it before where, when or is-it-worth-going advice.",
  input_schema: {type: 'object', additionalProperties: false, properties: {
    mode: {type: 'string', enum: [...MODE_IDS], description: "How they fish, when they said so; leave it out to use their saved one"},
    port: {type: 'string', description: 'The harbor, town or pier they fish from, when named'},
    species_key: {type: 'string'},
    date: {type: 'string', description: 'YYYY-MM-DD, or a word they used such as Saturday; leave out for today'},
  }},
  roles: ['angler', 'skipper', 'crew'],
  intent: 'approach',
  resultMax: APPROACH_RESULT_MAX,
  async run(input, ctx) {
    const asked = typeof input.mode === 'string' ? modeFrom(input.mode) : null;
    const saved = modeFrom(ctx.contact.fishing_mode ?? null);
    const place = typeof input.port === 'string' ? input.port : null;
    const piers = (asked ?? saved) === 'pier' ? publicPiersFor(place, ctx.contact.home_port) : null;
    // For a pier, "Newport, Oregon" is not our Newport Beach.
    const port = findPort(piers?.here ?? place);
    // A pier town that is no home port still has its own region; without it, the home port's would answer.
    const region = portRegion(port) ?? (place ? piers?.region : null) ?? contactRegion(ctx.contact, ctx.settings);
    const species = typeof input.species_key === 'string' && input.species_key.trim() ? input.species_key : null;
    const card = species ? cardFor(species) : null;
    // The home port's water only when it is in the region being answered for.
    const home = portRegion(ctx.contact.home_port) === region ? ctx.contact.home_port : null;
    const worth = card ? await worthRead(card, typeof input.date === 'string' ? input.date : null, port ?? home, region, ctx) : null;
    const tail = {
      mode_from: asked ? 'asked' : saved ? 'saved' : null,
      ...(asked && asked !== saved ? {save_mode: `Save it with update_profile fishing_mode ${asked}.`} : {}),
      ...(place !== null && !port && !piers?.region ? {port_unknown: echoText(place)} : {}),
      note: APPROACH_NOTE,
    };
    // The playbook part gets whatever the tail, without piers, leaves of one tool read (merging the two objects adds one comma,
    // drops two braces): the same as before piers were added.
    const {result} = approachFor(asked ?? saved, region, species, TOOL_RESULT_MAX - JSON.stringify(tail).length - 2, worth);
    return {result: {...result, ...tail, ...(piers ? {piers: piers.block, note: `${APPROACH_NOTE} ${PIER_NOTE}`} : {})}};
  },
};

/**
 * worth_it for the day they named (today when none, or when it has passed or cannot be read), with the sea surface
 * temperature at the port's place, else the region's first coastal forecast point. No feed, no reading: the card's
 * water temperature goes to missing, never a guess.
 */
async function worthRead(card: Card, said: string | null, port: string | null, regionId: string, ctx: ToolContext): Promise<WorthIt> {
  const region = regionConfig(regionId);
  const tz = region?.timezone;
  const when = said ? parseTripDate(said, ctx.now, tz) : null;
  const date = when?.parsed && !when.past ? when.dates[0]! : localDate(ctx.now, tz);
  // Today's water is a reading for a trip inside the forecast horizon only, never for next season.
  if (when?.parsed && !when.past && when.days_ahead > HORIZON_DAYS) return worthIt(card, date, null, SEA_TOO_FAR);
  const coastal = region?.forecast_points.find(p => !(p as {offshore?: boolean}).offshore);
  const place = portPlace(port) ?? (coastal ? [coastal.latitude, coastal.longitude] as const : null);
  const daily = region && place ? await dailyFeed(region, feedReader(ctx.deps)) : null;
  return worthIt(card, date, daily && place ? seaTempNear(daily, place[0], place[1], ctx.now) : null);
}
