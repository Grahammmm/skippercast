// get_best_bets (fishing friend slice 1b, issue #3845; G BESTBET 2026-11-28): the best few
// ground x day x 3-hour block calls for reef fish (rockfish, lingcod) by boat, from the
// pure scorer (score/best-bets.ts) over the same intelligence and daily feeds get_conditions
// reads, with H from the reviewed ground catalog (catalog/advisor/best-bet-grounds.json) so
// the atlas never loads on the reply path. Offered only when ADVISOR_BEST_BETS is on
// (tools/index.ts toolsForRole). Never a percentage, a score number or a coordinate: the
// result carries the call, its reasons and how sure it is in words. A stale or unreadable
// forecast, an incomplete or old marine alert check, or a block with an hour of no
// forecast makes no call. The first call carries its factors (score/explain.ts): every input marked
// helps / neutral / hurts with its source, so the friend can say why; later calls keep theirs while the
// whole result fits the engine's tool-result limit (fitBets). Every day carries "can I go?"
// for the person's angler type (score/safety.ts, slice 5); kayak and shore get no boat-ground calls. Every result also carries
// "is it legal?" per reef fish and trip day from the rules table (score/legal.ts, slice 6a): a day the table's seasons leave out
// both fish is never a best bet (even on a row due for review, which the friend still calls double-check); a table that cannot
// be read gives legal_unavailable. How to say it is in the BEST BETS rule (prompts/system.ts).
import {TOOL_RESULT_MAX, type AdvisorTool} from './tool.ts';
import type {Action, Language} from '../types.ts';
import {bestBetGrounds as catalog} from '../data/catalog.ts';
import {PORT_IDS, portForecastPoint, portName, portRegion} from '../links.ts';
import {BAR_PORTS} from '../answers/bar.ts';
import {BAR_CHECK} from '../../../packages/coast/src/bar-conditions.ts';
import {exactPort} from '../answers/resolve.ts';
import {regionConfig} from '../data/regions.ts';
import {feedReader} from '../data/feeds.ts';
import {doorFeeds} from '../fish-brain-door.ts';
import {HORIZON_DAYS, parseTripDate, singleDay} from '../answers/conditions.ts';
import {forecastClock} from '../answers/forecast-clock.ts';
import {dayWord} from '../answers/planning.ts';
import {addDays, localDate} from '../answers/time.ts';
import {bestBets, scoresFromCatalog, type CatalogGround, type ScoreRow} from '../score/best-bets.ts';
import {factorsFor} from '../score/explain.ts';
import {ANGLER_TYPES, departureOpen, hoursOf, safetyCalls, type AnglerType} from '../score/safety.ts';
import {REEF_SPECIES, shutDays, speciesLegal, type SpeciesLegal} from '../score/legal.ts';
import {lookupRules} from '../answers/rules.ts';

const GROUNDS = (catalog as {regions: Record<string, CatalogGround[]>}).regions;
/** The longest echo of the model's own words (port_asked, asked) a result carries. */
const ECHO_MAX = 60;
const WEEK = 7;   // today and the next six days, as the offline builder scores
/** The ports best bets cover, by name, for the "which harbor?" question. */
const COVERED = [...PORT_IDS].filter(id => Object.hasOwn(GROUNDS, portRegion(id) ?? '')).map(id => portName(id)).join(' or ');

/** How sure, in words (BESTBET: never a percentage). Open rows are Moderate or Low; Insufficient is never ranked. */
export const SURE_WORDS: Readonly<Record<Language, Record<'Moderate' | 'Low', string>>> = Object.freeze({
  en: {Moderate: 'fairly sure on the weather and the bottom', Low: 'a fair call, but the forecast or the map is thin'},
  es: {Moderate: 'bastante seguro del clima y del fondo', Low: 'una apuesta razonable, pero el pronóstico o el mapa son limitados'},
});

export const getBestBets: AdvisorTool = {
  name: 'get_best_bets',
  description: 'Can I go, and the best calls for rockfish and lingcod out of Morro Bay or Avila: a go / no-go per day for how the person fishes (own small boat, charter, kayak or shore), and for boats which named public ground, which day and which 3-hour block, with the reasons (wind, seas, mapped reef structure) and how sure in words, and whether rockfish and lingcod are open each day by the rules table. Call it when someone asks whether they can go, or where or when to go for reef fish; then call get_rules before naming the day.',
  input_schema: {type: 'object', additionalProperties: false, required: ['port'], properties: {
    port: {type: 'string', enum: [...PORT_IDS], description: 'The one harbor the person leaves from (their saved home port counts); if you do not know it, ask before calling'},
    date: {type: 'string', description: 'YYYY-MM-DD, or a word the person used such as Saturday or this weekend; leave out for the coming week'},
    angler: {type: 'string', enum: [...ANGLER_TYPES], description: 'How they fish: small_boat (their own boat), charter (a party or charter boat), kayak or shore; default small_boat'},
  }},
  roles: ['angler', 'skipper', 'crew'],
  intent: 'best_bets',
  async run(input, ctx) {
    // A go is only ever for one harbor the person said: the whole value must be a known port id, name or alias (exactPort),
    // never a port found inside a longer phrase ("Moss Landing (not Morro Bay)", "Morro Bay or Port San Luis"). An unknown,
    // ambiguous or missing port makes no call and asks which harbor (rule-29 re-scope of #3874 after RETURN 3 at a7653472;
    // a home-port / region-default fallback is a later slice of its own).
    const said = typeof input.port === 'string' ? input.port.trim() : '';
    const known = exactPort(said);
    if (!known) return {result: {port_asked: said ? said.slice(0, ECHO_MAX) : null, port: null, go_no_go: [], best_bets: [],
      note: `${said ? 'That is not one harbor you know (port_asked)' : 'They have not said which harbor'}: make no call and no best bet, and do not use another port's. Ask which harbor they leave from (${COVERED}).`}};
    const resolved = {port: known};
    const regionId = portRegion(resolved.port), region = regionConfig(regionId);
    const grounds = regionId && Object.hasOwn(GROUNDS, regionId) ? GROUNDS[regionId]! : [];
    if (!region || !grounds.length) return {result: {unavailable: true, reason: 'best bets cover Morro Bay and Avila only so far',
      note: 'Say plainly you cannot make that call there yet; get_conditions still gives the weather.'}};
    const tz = region.timezone, today = localDate(ctx.now, tz), language = ctx.language;
    // The model's own words come back only as a short echo (every branch below carries it), so they can never push the
    // result past the engine's limit (checker RETURN at cae8e3c9: an overlong date was echoed whole).
    const said_date = typeof input.date === 'string' && input.date.trim() ? input.date : null;
    const asked = said_date ? said_date.slice(0, ECHO_MAX) : null;
    const angler: AnglerType = (ANGLER_TYPES as readonly unknown[]).includes(input.angler) ? input.angler as AnglerType : 'small_boat';
    const when = said_date ? parseTripDate(said_date, ctx.now, tz) : null;
    const head = {port: resolved.port, port_name: portName(resolved.port), asked, date_understood: when ? when.parsed : null, angler};
    if (when?.past) return {result: {...head, error: 'that date has passed'}};
    if (when?.beyond_horizon) return {result: {...head, beyond_horizon: true, note: `The forecast only reaches ${HORIZON_DAYS} days: say so and offer to check closer to the day.`}};
    const dates = when?.parsed ? when.dates : Array.from({length: WEEK}, (_, i) => addDays(today, i));

    const read = feedReader(ctx.deps);
    // The forecast and daily feeds come through the Fish Brain data door (fish-brain-door.ts, FB02), so the private card and
    // this tool read the same dated inputs the door reports.
    const [[intel, daily], reef] = await Promise.all([doorFeeds(regionId!, read), reefLegal(ctx.db, regionId!, dates, ctx.now)]);
    const legal = reef?.legal ?? null;
    if (!intel || forecastClock(intel, ctx.now).state === 'unusable') return {result: {...head, error: 'forecast not usable',
      note: 'Make no call: say the forecast is not fresh enough to pick a day and point to the NWS forecast.'}};
    const file = scoresFromCatalog({region, intel, daily, grounds, dates, now: ctx.now});
    // Slice 8: a call for one day the person named is the trip "how'd it go?" asks about after that day (consumer applies it).
    // Only an unambiguous single day (singleDay, a fail-closed whole-text allowlist): a weekend on its Sunday, "Monday or Tuesday"
    // or "tomorrow through next week" parse to one date but are not one trip.
    const trip: Action | null = ctx.settings.howdItGo && when?.parsed && dates.length === 1 && singleDay(said_date, ctx.now, tz) === dates[0]
      ? {type: 'trip_record', port: resolved.port, tripDate: dates[0]!, angler} : null;
    // Every call is for the port they leave from: a ground's block counts only when that port's own coast is open then too.
    const departure = portForecastPoint(resolved.port);
    const go_no_go = safetyCalls(file, dates, angler, departure, {now: ctx.now, tz}).map(d => ({...d, day: dayWord(d.date, today, language)}));
    const anyOver = go_no_go.some(d => d.call === 'day-over'), dayOver = anyOver && go_no_go.every(d => d.call === 'day-over');
    const call = (r: ScoreRow) => ({area: r.area, date: r.date, day: dayWord(r.date, today, language), hours: hoursOf([r.block]),
      comfort: r.conditions.comfort, factors: factorsFor(r),
      confidence_words: SURE_WORDS[language][r.evidence as 'Moderate' | 'Low']});
    // The grounds are offshore boat grounds: a kayak or shore angler gets "can I go?" and no ground call.
    const boat = angler === 'small_boat' || angler === 'charter';
    const leave = departureOpen(file.rows, departure);
    // Is it legal: a day the rules table's seasons leave out both reef fish is never a best bet (slice 6a), stale row or not.
    const shut = reef?.shut ?? new Set<string>(), allShut = dates.every(d => shut.has(d));
    const best = boat ? bestBets({...file, rows: file.rows.filter(r => leave.has(`${r.date}|${r.block}`) && !shut.has(r.date))}, {n: 3}).map(call) : [];
    const bar = boat && BAR_PORTS.has(resolved.port) ? BAR_CHECK : null;
    const make = (bets: Bet[], cut: boolean) => ({
      ...head, dates, go_no_go, ...(legal ? {legal} : {legal_unavailable: true}), best_bets: bets, ...(bar ? {bar_check: bar} : {}),
      advisories_checked: file.advisories_checked, forecast_issued: file.forecast_issued, forecast_age_hours: file.forecast_age_hours,
      limitations: file.limitations,
      note: ['First answer "can I go?" from go_no_go with its why, for this port only: go names the open areas and their hours (only those); no-go says why; no-call says you cannot call it; captain-decides gives the sea; cannot-clear gives get_conditions and says you cannot clear a kayak or shore trip yet.',
        anyOver ? 'day-over: that day\'s fishing hours have ended; say so and offer the next day.' : '',
        bar ? 'A go is open water, not the bar: give bar_check word for word.' : '',
        !file.advisories_checked ? 'NWS advisories could not be checked or the check is old: make no call, say so and point to the NWS forecast.'
        : dayOver ? 'Every day asked about has passed its fishing hours (day-over): say that plainly, make no call for it, and offer tomorrow.'
        : !boat ? 'No ground call for kayak or shore: these are offshore boat grounds.'
        : bets.length ? `Then make one clear call from the first best bet (area, day, hours)${angler === 'charter' ? ' as the day and hours to book; the captain picks the spot' : ''}: say what helps and anything that hurts from its factors, in plain words, and its confidence_words word for word. Never give a neutral "not used" factor as a reason. Marine alerts are as of the last NWS check: never say the trip is clear of advisories; tell them to check current NWS marine alerts before leaving. It is a call on weather and seafloor structure, not a catch prediction.`
        : allShut ? 'Rockfish and lingcod are both out of season in the rules table on these days: no best bet; say so from legal (closed, or double-check with the rules link).'
        : cut ? 'The best bets did not fit in one read: answer "can I go?" only and offer to check one day for the area and hours.'
        : 'No open block on these days: say so, with go_no_go\'s reasons.',
      'Never a percentage, odds or a score number.'].filter(Boolean).join(' '),
    });
    return {result: fitBets(make, best), ...(trip ? {actions: [trip]} : {})};
  },
};

type Bet = {factors?: unknown[]} & Record<string, unknown>;

/**
 * Each reef fish's rule status per trip day from the rules table (answers/rules.ts) and the days its seasons leave out every
 * reef fish (no best bet), or null when the table cannot be read.
 */
async function reefLegal(db: D1Database | null | undefined, region: string, dates: readonly string[], now: number):
    Promise<{legal: SpeciesLegal[]; shut: Set<string>} | null> {
  if (!db) return null;
  try {
    const rules = await Promise.all(REEF_SPECIES.map(speciesKey => lookupRules(db, {region, speciesKey, now})));
    return {legal: REEF_SPECIES.map((species, i) => speciesLegal(rules[i]!, species, dates)), shut: shutDays(rules, REEF_SPECIES, dates)};
  } catch { return null; }
}

/**
 * Keep the whole result inside the reply engine's tool-result limit (TOOL_RESULT_MAX: engine.ts cuts longer JSON, which would
 * no longer parse and would lose the note with the bar and advisory guidance; checker RETURN at 74c2ea05). Cut only best bets:
 * first the later bets lose their factors (the call is made from the first bet's), then later bets drop from the end; if even
 * the first does not fit, no best bet and the note says so. go_no_go, bar_check, the alert check and the note are never cut.
 * If even that does not fit (checker RETURN at cae8e3c9: the fallback was returned unchecked), the answer is a short no-call
 * that always fits: which port and angler, the bar check word for word when there is one, and a note to ask for one day.
 */
export function fitBets(make: (bets: Bet[], cut: boolean) => object, best: Bet[], max = TOOL_RESULT_MAX - 100): object {
  const fits = (r: object) => JSON.stringify(r).length <= max;
  const whole = make(best, false);
  if (fits(whole)) return whole;
  let bets = best.map((b, i) => { if (!i) return b; const {factors: _, ...rest} = b; return rest; });
  let r = make(bets, true);
  while (!fits(r) && bets.length > 1) r = make(bets = bets.slice(0, -1), true);
  if (fits(r)) return r;
  const none = make([], true);
  return fits(none) ? none : noCall(none as Record<string, unknown>);
}

/** The last resort when nothing else fits: no call at all, built only from short known fields (never the model's words). */
function noCall(r: Record<string, unknown>): object {
  const keep = (k: string) => typeof r[k] === 'string' && (r[k] as string).length <= ECHO_MAX ? {[k]: r[k]} : {};
  const bar = r.bar_check;
  return {...keep('port'), ...keep('port_name'), ...keep('angler'), go_no_go: [], best_bets: [], ...(bar ? {bar_check: bar} : {}),
    note: ['Too much to read in one go: make no call and no best bet. Ask them for one day and check again.',
      bar ? 'A go is open water, not the bar: give bar_check word for word.' : '',
      'Never a percentage, odds or a score number.'].filter(Boolean).join(' ')};
}
