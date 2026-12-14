// Fish Brain card clarity (AGE-2433, specs/work-flow/work/SKIPPERCAST/fish-brain-card-clarity-1209.md): the private spot
// answer as G reads it on a phone. Two questions first, WHERE (a beach, pier or launch) and then HOW (only the ways that
// place allows: shore, pier, kayak or boat; one way is chosen for you), and nothing else is asked (G 12-09, the journey
// outline approved on AGE-2481: Where, then How, then the answer). Each place's answer then leads with one headline
// (Go, Skip or Can't tell, plus the window on a go), gives two or three plain reasons and one line of what was assumed,
// and keeps the rest in a collapsed Details block: window, forecast age, local surf check, exposure, habitat, unknowns
// and sources. Wave 2 fs (AGE-2378, DESIGN-BRAIN step 5): one summary line under the reasons (month band, a go's evidence,
// forecast age, early, unproven); the season, tide, bait and reading lines sit in their own collapsed block under the
// recheck, said once to be advice only.
// The answers come from GET /api/admin/fish-brain/spot (server/advisor/fish-brain-spot-card.ts, FB04 and wave 2), and the
// evaluator is unchanged. The assumed line comes from the request the server actually evaluated, so it cannot drift from
// the call. Check 4: the angler can correct those defaults (times and personal limits for the chosen way; wave 2 t, AGE-2378:
// the fish on a beach or pier) under the
// answer; a corrected ask is a POST with the values in the body (AGE-2378 7628b1b9), each value the angler set is marked
// "yours", and the hard vetoes do not move. Wave 2 w: "Which day this week?" under one place's answer asks the week
// (POST /api/admin/fish-brain/week) for the same place, way and corrections. The choices live in this component's memory only: they are not put in the
// URL or saved, and are sent only as the ask itself. Admin only. Early, unproven.
import {useEffect, useState} from 'preact/hooks';
import {ADMIN_COPY} from '../advisor/copy.ts';
import {ApiError, when} from './api.ts';
import {habitatLines, otherUnknowns, type SpotHabitat, type WeekCard} from './fish-brain-week.tsx';

interface SpotPart {kind: string; ft: number; period_s: number | null; from_deg: number; incidence: number; fan: string; exposure: string}
/** The request the server evaluated (server/advisor/fish-brain-spot.ts SpotRequest), as far as the assumed line reads it. */
export interface SpotAsked {
  mode: string; date?: string; available: {start: string; end: string}; fish_min: number; target: string; surf_limit_ft?: number;
  overhead_min?: number; speed_kt?: number; paddle_kt?: number; range_nmi?: number; fuel_gal?: number; reserve_gal?: number; max_gust_kt?: number;
  max_wind_kt?: number; max_wave_ft?: number;
}
export interface SpotAnswer {
  id: string; title: string; request?: SpotAsked; changed?: string[];
  /** Wave 2 t (AGE-2378): what the fish's driver card says of the trip month (shore and pier); never a veto. */
  season?: {fish: string; peak: string; month: string; inside: boolean; said: string; sources: string[]};
  /** Wave 2 h (AGE-2378): the card's tide, light and bait advice applied to the answer's span (shore and pier); advice only. */
  timing?: SpotTiming;
  /** Wave 2 fw (AGE-2378): the fish card's measured diet studies, each with where and when (wave 2 bt: launches too); never a vote. */
  diet?: {fish: string; measured: DietRow[]; not_measured: {said: string; sources: string[]} | null};
  /** Wave 2 bt (AGE-2378): an answer with no timing (rockfish, cabezon, kelp greenling; launches): its card's bait and (launch)
   *  depth words; advice only. */
  how?: {fish: string; bait: CardSaid | null; depth: CardSaid | null};
  /** Wave 2 wt (AGE-2378): the sea surface temperature near the place (satellite analysis) beside the fish card's words; advice only. */
  water?: SpotWater;
  /** Wave 2 cw (AGE-2378): a launch answer's NWS coastal waters forecast for its free time, with the limits it passes; advice only. */
  marine?: {said: string; product: string; source: string};
  /** Wave 2 ob (AGE-2378): what the nearest measuring wave buoy recorded before the day; advice only. */
  buoy?: SpotBuoy;
  /** Wave 2 sf (AGE-2378): the driver card's peak months point the other way from the RecFIN month band (said, no vote). */
  fit_card_disagrees?: true;
  /** Wave 2 wl (AGE-2378): how NOAA's tide gauge read the last high and low waters against the tide predictions; advice only. */
  gauge?: SpotGauge;
  result: {decision: string; mode?: string; instruction: string; reasons: string[]; window: {start: string; end: string; return_by?: string} | null;
    where: {area: string; sector?: string} | null; data_age_h: number | null; unknowns: {id: string; why: string}[];
    /** Wave 2 fs (AGE-2378): how well the evidence supports a go (server/advisor/fish-brain-spot.ts SpotResult). */
    evidence?: string;
    exposure: {id: string; normal_deg: number; parts: SpotPart[]}[] | null; habitat?: SpotHabitat | null;
    /** Wave 2 sf (AGE-2378): the month's seasonal band (RecFIN month rank for this fish, mode and district); never a gate. */
    fit?: string; fit_basis?: SpotFitBasis;
    /** Wave 2 rn (AGE-2378): the model's rain around a shore or pier go's window; never a veto. */
    rain?: string;
    data?: {local_surf: string | null; beach_alerts?: string | null; bar?: string | null; forecast_issued?: string; alerts_checked?: string | null; closures_checked?: string | null; rules_checked?: string | null; rules_watch?: string; groundfish_watch?: string; mpa_watch?: string; book_watch?: string}};
}
export type PlaceKind = 'shore' | 'launch' | 'pier';
type Span = {start: string; end: string};
/** server/advisor/fish-brain-timing.ts SpotTiming, as far as the card reads it. */
export interface SpotTiming {
  fish: string; span: Span & {of: string}; rising: Span[] | null; tides: string; sunrise: string | null; sunset: string | null;
  light: Span[] | null; both: Span[] | null; tide_said: string; light_said: string; confidence: string; sources: string[];
  bait: {said: string; sources: string[]} | null;
}
/** server/advisor/answers/audience.ts DietRow. */
export interface DietRow {who: string; ate: string; where: string; when: string; method: string; n: number | null; source: string}
/** server/advisor/fish-brain-spot-card.ts CardSaid. */
export interface CardSaid {said: string; confidence: string; sources: string[]}
/** server/advisor/fish-brain-water.ts SpotWater, as far as the card reads it. */
export interface SpotWater {said: string; product: string; source: string; analysis: string; card: {said: string; sources: string[]} | null}
/** server/advisor/fish-brain-buoy.ts SpotBuoy, as far as the card reads it. */
export interface SpotBuoy {said: string; buoys: {name: string; cdip: string; wmo: string; setting: string; depth_m: number; page: string}[]; product: string | null; source: string | null;
  retrieved_at: string | null; after_as_of: boolean}
/** server/advisor/fish-brain-fit.ts SeasonalFit, as far as the card reads it. */
export interface SpotFitBasis {band: string | null; said: string; source: string; reviewed_at: string}
/** server/advisor/fish-brain-gauge.ts SpotGauge, as far as the card reads it. */
export interface SpotGauge {said: string; tides: {type: 'H' | 'L'; predicted_at: string; predicted_ft: number; measured_at: string; measured_ft: number; diff_ft: number}[];
  station: string; datum: string; product: string | null; source: string | null; retrieved_at: string | null; after_as_of: boolean}
export interface SpotPlace {id: string; name: string; kind: PlaceKind; substrate?: string; fish?: string[]}
export interface SpotCard {label: string; recipe: string; frozen_day: string; issued_at: string; as_of: string; served_at: string; answers: SpotAnswer[];
  places?: SpotPlace[]}

/** The month band's first-screen words (server/advisor/fish-brain-fit.ts FitBand). */
const FIT_WORDS: Record<string, string> = {favorable: 'Favorable month', mixed: 'Mixed month', poor: 'Poor month'};

export const SPOT_COPY = {
  heading: 'Ask Fish Brain',
  intro: (day: string, issued: string, asOf: string) => `Answers for ${day} from the forecast issued ${issued}, replayed as of ${asOf} (its last alert and closure check).`,
  where: 'Where will you fish?',
  how: 'How will you fish?',
  pickPlace: '— choose a place —',
  startOver: 'Start over',
  session: 'Only where and how are asked. Your choices stay on this page: not saved, cleared when you reload.',
  trial: 'The trial trips',
  noPlaces: 'No public places are indexed yet, so Fish Brain can’t tell.',
  kinds: {shore: 'Beaches', pier: 'Piers', launch: 'Launches'} as Record<PlaceKind, string>,
  notIndexed: (kinds: string[]) => `No ${kinds.join(' or ').toLowerCase()} are indexed yet.`,
  assumed: 'Assumed',
  assumedWhy: 'Not asked yet. Fish Brain will ask about one of these only when it would change the call.',
  assumedFix: 'Change any of these below. Alerts, closures, the rules table and bar or entrance checks never move.',
  yours: 'yours',
  correct: 'Change what was assumed',
  correctAsk: 'Ask again',
  correctDefaults: 'Use the defaults',
  correctBlank: 'Leave a box empty to use its default.',
  correctBad: (label: string) => `${label}: enter a number or leave it empty.`,
  correctBadTime: (label: string) => `${label}: enter a time like 06:30 or leave it empty.`,
  correctBadChoice: (label: string, options: string[]) => `${label}: choose ${options.join(' or ')}.`,
  correctRefused: (why: string) => `Fish Brain did not take that change (${why}). Fix it or use the defaults.`,
  fields: {target: 'Fish', start: 'Free from', end: 'Free until', surf_limit_ft: 'Surf limit (ft)', max_gust_kt: 'Gust limit (kt)',
    speed_kt: 'Skiff speed (kt)', paddle_kt: 'Paddle speed (kt)', range_nmi: 'Range (nmi)', fuel_gal: 'Fuel (gal)',
    max_wind_kt: 'Wind limit (kt)', max_wave_ft: 'Wave limit (ft)'} as Record<string, string>,
  season: (s: NonNullable<SpotAnswer['season']>) => `Season: ${s.month} is ${s.inside ? 'inside' : 'outside'} the peak months for ${s.fish} (${s.peak}). Only a seasonal guess.`,
  seasonCard: 'Season (driver card)',
  fit: (f: SpotFitBasis, cardPeak: string | null) => `Month: ${f.said}.${cardPeak ? ` The driver card's peak months (${cardPeak}) say otherwise; both are seasonal records, so the card adds no second vote.` : ''}`,
  /** Wave 2 fs (AGE-2378, DESIGN-BRAIN step 5): one first-screen line of how good the month is, the evidence behind a go,
   *  the forecast's age and the label. A month with no band is "not rated", never poor. */
  summary: (fit: string | undefined, evidence: string | null, ageH: number | null) => [
    FIT_WORDS[fit ?? ''] ?? 'Month not rated', evidence ? `${evidence} evidence` : '',
    ageH === null ? 'forecast age unknown' : `forecast ${ageH} h old at the replay`, 'early, unproven',
  ].filter(Boolean).join(' · '),
  advice: (n: number) => `Season, tide, bait and readings (${n}): advice only, none of them change the answer`,
  fitRead: 'Usual month (RecFIN)',
  fitFrom: (f: SpotFitBasis) => `${f.said} (${f.source}, reviewed ${f.reviewed_at})`,
  timing: (t: SpotTiming) => {
    const span = t.span.of === 'go window' ? 'your go window' : 'your free time';
    const list = (xs: Span[]) => xs.map(x => `${x.start}-${x.end}`).join(' and ');
    const tide = t.rising === null ? `no tide predictions for ${span}` : t.rising.length ? `rising tide ${list(t.rising)}` : 'no rising tide';
    const light = t.light === null ? 'sun not timed here' : `sunrise ${t.sunrise}, sunset ${t.sunset}${t.light.length ? ` (first or last hour of light: ${list(t.light)})` : ''}`;
    const both = t.both?.length ? `; both at once ${list(t.both)}` : '';
    return `Timing in ${span} ${t.span.start}-${t.span.end} (beach-guide advice, ${t.confidence} confidence): ${tide}; ${light}${both}.`;
  },
  bait: (t: SpotTiming) => (t.bait ? `Bait (driver card, what ${t.fish} eat): ${t.bait.said}` : ''),
  howBait: (fish: string, b: CardSaid) => `Bait (driver card, what ${fish} eat): ${b.said}`,
  howDepth: (fish: string, d: CardSaid) => `Depth (driver card, ${fish}): ${d.said}`,
  depthCard: 'Depth (driver card)',
  timingCard: 'Tide and light (driver card)',
  tidesRead: 'Tides read',
  baitCard: 'Bait (driver card)',
  dietCard: 'Found eating (stomach studies, not a sign of what is there today)',
  rain: (said: string) => `Rain: ${said}.`,
  water: (w: SpotWater) => `Water: ${w.said}.`,
  waterRead: 'Water (satellite; driver card)',
  marine: (said: string) => `${said}.`,
  marineRead: 'Coastal waters',
  buoy: (said: string) => `Buoy: ${said}.`,
  buoyRead: 'Wave buoy (measured)',
  buoyFrom: (b: SpotBuoy) => `${b.buoys.map(x => `${x.name}, CDIP ${x.cdip} (NDBC ${x.wmo}), ${x.depth_m} m deep, ${x.setting} (${x.page})`).join('; ')}${b.buoys.length ? '. ' : ''}`
    + `${b.product ?? 'Wave buoys'} (${b.source ?? 'no source'})${b.retrieved_at ? `, retrieved ${b.retrieved_at}${b.after_as_of ? ', after the as-of' : ''}` : ''}`,
  gauge: (said: string) => `Tide gauge: ${said}.`,
  gaugeRead: 'Tide gauge (measured)',
  gaugeFrom: (g: SpotGauge) => `${g.tides.map(t => `${t.type === 'H' ? 'high' : 'low'} water predicted ${t.predicted_at} at ${t.predicted_ft} ft, read ${t.measured_ft} ft at ${t.measured_at}`
    + ` (${t.diff_ft >= 0 ? '+' : ''}${t.diff_ft} ft)`).join('; ')}${g.tides.length ? '. ' : ''}${g.product ?? 'Observed water level'}, station ${g.station}, ft above ${g.datum},`
    + ` preliminary (${g.source ?? 'no source'})${g.retrieved_at ? `, retrieved ${g.retrieved_at}${g.after_as_of ? ', after the as-of' : ''}` : ''}`,
  diet: (d: DietRow) => `${d.who}${d.n ? ` (${d.n} fish)` : ''}: ${d.ate} ${d.where}, ${d.when}; ${d.method}. (${d.source})`,
  details: (n: number) => (n ? `Details · ${n} not checked` : 'Details'),
  exposure: 'Exposure at the start of your free time',
  window: 'Window',
  where_: 'Where',
  age: 'Forecast age at the replay time',
  surf: 'Local surf check',
  noSurf: 'none in force for this place at the replay time',
  beach: 'NWS beach hazard alerts',
  noBeach: 'not checked for this place at the replay time',
  rulesWatch: 'CDFW in-season changes',
  groundfishWatch: 'CDFW groundfish rules',
  mpaWatch: 'CDFW protected-area pages',
  bookWatch: 'CDFW booklet and general rules',
  bar: 'Bar estimate (not a Coast Guard bar status)',
  unknowns: 'Could not check',
  habitat: 'Measured here / Not measured here',
  recheck: 'Before you leave, get a fresh official check of alerts, closures and conditions (current NWS marine alerts and CDFW rules): this answer replays one frozen forecast day.',
  placesLoading: 'Loading the places…',
  weekAsk: 'Which day this week?',
  weekLoading: 'Checking each date…',
  weekFailed: 'The week did not load.',
  weekNote: 'The same place, way and changes, checked on each date the frozen forecast covers. Season, tide and light lines are for the day above only.',
  placesFailed: 'The list of places did not load, so Fish Brain can’t ask where yet. Reload to try again.',
  headlines: {'go': 'Go', 'skip': 'Skip', 'do-not-target': 'Skip', 'cannot-recommend': 'Can’t tell', 'no-call': 'Can’t tell'} as Record<string, string>,
  modes: [
    {id: 'shore', label: 'Shore', kind: 'shore'},
    {id: 'pier', label: 'Pier', kind: 'pier'},
    {id: 'kayak', label: 'Kayak', kind: 'launch'},
    {id: 'boat', label: 'Boat', kind: 'launch'},
  ] as {id: string; label: string; kind: PlaceKind}[],
};
const S = SPOT_COPY;
const KINDS: PlaceKind[] = ['shore', 'pier', 'launch'];
/** The ways of fishing a place of this kind allows, in button order (a launch: kayak or boat; a beach: shore only). */
export const waysFor = (kind: PlaceKind | undefined): string[] => S.modes.filter(m => m.kind === kind).map(m => m.id);

export const toneOf = (decision: string): string => (decision === 'go' ? 'is-go' : decision === 'skip' || decision === 'do-not-target' ? 'is-rough' : 'is-caution');
const sentence = (s: string): string => (s ? s[0]!.toUpperCase() + s.slice(1) : s);
/** "2026-12-10" -> "Thu, Dec 10" (the trip date is a Pacific calendar date, read at noon UTC so no zone moves it). */
export const dayName = (date: string): string => {
  const d = new Date(`${date}T12:00:00Z`);
  return Number.isNaN(d.getTime()) ? date : d.toLocaleDateString('en-US', {weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC'});
};
const hours = (min: number): string => (min % 60 === 0 ? `${min / 60} h` : `${(min / 60).toFixed(1).replace(/\.0$/, '')} h`);

/** One line of what the server assumed for this answer, from the request it evaluated; empty when it sent none. A value
 *  the angler set (the answer's `changed`) is marked "yours"; every other value is a stated default. */
export function assumedLine(r: SpotAsked | undefined, changed: string[] = [], place?: SpotPlace | null): string {
  if (!r) return '';
  const mine = (ids: string[], t: string) => (ids.some(id => changed.includes(id)) ? `${t} (${S.yours})` : t);
  const parts = [mine(['start', 'end'], `free ${r.available.start}-${r.available.end}`), `at least ${hours(r.fish_min)} fishing`, mine(['target'], r.target)];
  const unused = unusedFor(r.mode, place);
  const add = (id: keyof SpotAsked, t: (v: number) => string) => { const v = r[id]; if (typeof v === 'number' && !unused.includes(id)) parts.push(mine([id], t(v))); };
  add('surf_limit_ft', v => `surf up to ${v} ft`);
  add('speed_kt', v => `a skiff at ${v} kt`);
  add('paddle_kt', v => `paddling at ${v} kt`);
  add('range_nmi', v => `${v} nmi range`);
  add('fuel_gal', v => `${v} gal fuel${r.reserve_gal !== undefined ? ` (keep ${r.reserve_gal})` : ''}`);
  add('max_gust_kt', v => `gusts up to ${v} kt`);
  add('max_wind_kt', v => `wind up to ${v} kt`);
  add('max_wave_ft', v => `waves up to ${v} ft`);
  return parts.join(' · ');
}

/** The defaults each way of fishing lets the angler correct (POST /api/admin/fish-brain/spot, AGE-2378 7628b1b9). A pier
 *  takes a surf limit only at a jetty or breakwater (unusedFor). Wave 2 t: a beach or pier also takes the fish. */
export const CORRECTABLE: Record<string, string[]> = {
  shore: ['target', 'start', 'end', 'surf_limit_ft'],
  pier: ['target', 'start', 'end', 'max_gust_kt', 'surf_limit_ft'],
  boat: ['start', 'end', 'speed_kt', 'range_nmi', 'fuel_gal', 'max_gust_kt', 'max_wave_ft'],
  kayak: ['start', 'end', 'paddle_kt', 'range_nmi', 'max_wind_kt', 'max_wave_ft'],
};
/** Wave 2 t: the fish a beach or pier answer can be asked for (the server's SHORE_FISH targets, first the default). Wave
 *  2 t2: a place offers its own `fish` (rockfish, cabezon and kelp greenling only from rock, a jetty or a breakwater); this
 *  list is the fallback. Wave 2 js: jacksmelt from every beach and pier. Wave 2 hb: California halibut from a sand beach
 *  or a pier. Wave 2 bn: Pacific bonito from a pier, jetty or breakwater. Wave 2 ws: white seabass from the same. Wave 2
 *  wc: white croaker from the same. Wave 2 lb: leopard shark and bat ray from a sand beach or a pier. Wave 2 mp: monkeyface
 *  prickleback from rock, a jetty or a breakwater. */
export const SHORE_FISH = ['surfperch', 'striped bass', 'nearshore rockfish', 'cabezon', 'kelp greenling', 'California halibut', 'Pacific bonito', 'white seabass', 'white croaker', 'leopard shark', 'bat ray', 'monkeyface prickleback', 'jacksmelt'];
/** The values the angler set, by the request's own field names; kept in memory only. */
export type Limits = Record<string, string | number>;
export interface CorrectField {id: string; label: string; kind: 'time' | 'number' | 'choice'; value: string; options?: string[]}

/** The defaults a request carries that its place never reads: a plain pier's surf limit (the evaluator and the server's
 *  correctableFor read it only on a jetty or breakwater), so it is neither shown as assumed nor offered as a box. */
export function unusedFor(how: string, place?: SpotPlace | null): string[] {
  return how === 'pier' && place?.kind === 'pier' && place.substrate === 'pier' ? ['surf_limit_ft'] : [];
}

/** The boxes for one answer: each correctable field of this way of fishing that the evaluated request carries and the
 *  place reads. */
export function correctionFields(how: string, r: SpotAsked | undefined, place?: SpotPlace | null): CorrectField[] {
  if (!r) return [];
  const unused = unusedFor(how, place);
  return (CORRECTABLE[how] ?? []).filter(id => !unused.includes(id)).flatMap((id): CorrectField[] => {
    const v = id === 'start' || id === 'end' ? r.available[id] : r[id as keyof SpotAsked];
    if (id === 'target') return typeof v === 'string' ? [{id, label: S.fields[id] ?? id, kind: 'choice' as const, value: v, options: [...(place?.fish ?? SHORE_FISH)]}] : [];
    return typeof v === 'number' || typeof v === 'string'
      ? [{id, label: S.fields[id] ?? id, kind: id === 'start' || id === 'end' ? 'time' as const : 'number' as const, value: String(v)}] : [];
  });
}

/** The limits to send from the boxes: a field the angler already set, or one whose box now differs from the shown
 *  value; an empty box goes back to its default. A box that is not a time, a number or one of its choices is refused
 *  here, before asking. */
export function readCorrection(fields: CorrectField[], draft: Record<string, string>, limits: Limits): {limits: Limits} | {error: string} {
  const out: Limits = {};
  for (const f of fields) {
    const v = (draft[f.id] ?? f.value).trim();
    if (!v || (!(f.id in limits) && v === f.value)) continue;
    if (f.kind === 'choice') {
      if (!f.options?.includes(v)) return {error: S.correctBadChoice(f.label, f.options ?? [])};
      out[f.id] = v;
    } else if (f.kind === 'time') {
      if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(v)) return {error: S.correctBadTime(f.label)};
      out[f.id] = v;
    } else {
      const n = Number(v);
      if (!Number.isFinite(n)) return {error: S.correctBad(f.label)};
      out[f.id] = n;
    }
  }
  return {limits: out};
}

/** What the first screen of one answer shows: one headline, at most three plain reasons, the window on a go and (wave 2
 *  fs) one summary line of month, evidence (a go only), forecast age and the label. */
export function answerView(a: SpotAnswer, place?: SpotPlace | null): {headline: string; tone: string; window: string; reasons: string[]; assumed: string; summary: string} {
  const r = a.result;
  const w = r.decision === 'go' && r.window ? `${r.window.start}-${r.window.end}${r.window.return_by ? `, back by ${r.window.return_by}` : ''}` : '';
  return {headline: S.headlines[r.decision] ?? S.headlines['no-call']!, tone: toneOf(r.decision), window: w,
    reasons: r.reasons.slice(0, 3).map(sentence), assumed: assumedLine(a.request, a.changed ?? [], place),
    summary: S.summary(r.fit, r.decision === 'go' ? r.evidence ?? null : null, typeof r.data_age_h === 'number' ? r.data_age_h : null)};
}

/** Wave 2 fs (AGE-2378): the season, tide, bait and reading lines, in the order they used to stand on the first screen.
 *  None of them is a gate; they sit in their own collapsed block under the recheck. */
export function adviceLines(a: SpotAnswer): string[] {
  const r = a.result;
  return [
    a.season ? S.season(a.season) : '',
    r.fit_basis?.band ? S.fit(r.fit_basis, a.fit_card_disagrees && a.season ? a.season.peak : null) : '',
    a.timing ? S.timing(a.timing) : '',
    a.timing?.bait ? S.bait(a.timing) : '',
    a.how?.bait ? S.howBait(a.how.fish, a.how.bait) : '',
    a.how?.depth ? S.howDepth(a.how.fish, a.how.depth) : '',
    r.rain ? S.rain(r.rain) : '',
    a.water ? S.water(a.water) : '',
    a.marine ? S.marine(a.marine.said) : '',
    a.buoy ? S.buoy(a.buoy.said) : '',
    a.gauge ? S.gauge(a.gauge.said) : '',
  ].filter(Boolean);
}

/** One place's answer: headline, reasons, the summary line, assumed line and recheck first; the advice lines and
 *  everything else collapsed. */
export function AnswerCard({answer: a, day, correctable = false, place = null}: {answer: SpotAnswer; day: string; correctable?: boolean; place?: SpotPlace | null}) {
  const v = answerView(a, place);
  const r = a.result;
  const mode = r.mode ?? a.request?.mode;
  const habitat = habitatLines(r.habitat);
  const unknowns = otherUnknowns(r.unknowns, r.habitat).filter(u => u.id !== 'departure_recheck');
  const advice = adviceLines(a);
  return (
    <article class="fb-answer" aria-labelledby={`fb-answer-${a.id}`}>
      <p class="fb-answer-place">{a.title} · {dayName(day)}</p>
      <h3 id={`fb-answer-${a.id}`} class={`fb-answer-headline ${v.tone}`}>{v.headline}{v.window ? <span class="fb-answer-window"> {v.window}</span> : null}</h3>
      {r.decision === 'go' && r.where ? <p class="fb-answer-where">{r.where.area}{r.where.sector ? `, ${r.where.sector}` : ''}</p> : null}
      <ul class="fb-answer-reasons">{v.reasons.map(t => <li key={t}>{t}</li>)}</ul>
      <p class="fb-answer-summary">{v.summary}</p>
      {v.assumed ? <p class="fb-answer-assumed"><strong>{S.assumed}:</strong> {v.assumed}. <span class="admin-muted">{correctable ? S.assumedFix : S.assumedWhy}</span></p> : null}
      <p class="fb-answer-recheck">{S.recheck}</p>
      {advice.length ? <details class="fb-answer-advice">
        <summary>{S.advice(advice.length)}</summary>
        {advice.map(t => <p key={t} class="fb-answer-season">{t}</p>)}
      </details> : null}
      <details class="fb-answer-details">
        <summary>{S.details(unknowns.length)}</summary>
        {r.instruction ? <p>{r.instruction}</p> : null}
        <dl class="admin-fields">
          {r.window ? <><dt>{S.window}</dt><dd>{r.window.start}-{r.window.end}{r.window.return_by ? `, back by ${r.window.return_by}` : ''}</dd></> : null}
          {r.where ? <><dt>{S.where_}</dt><dd>{r.where.area}{r.where.sector ? `, ${r.where.sector}` : ''}</dd></> : null}
          <dt>{S.age}</dt><dd>{r.data_age_h === null ? '—' : `${r.data_age_h} h`}</dd>
          {mode !== 'boat' ? <><dt>{S.surf}</dt><dd>{r.data?.local_surf ?? S.noSurf}</dd></> : null}
          {mode === 'shore' || mode === 'pier' ? <><dt>{S.beach}</dt><dd>{r.data?.beach_alerts ?? S.noBeach}</dd></> : null}
          {r.data?.bar ? <><dt>{S.bar}</dt><dd>{r.data.bar}</dd></> : null}
          {r.data?.rules_watch ? <><dt>{S.rulesWatch}</dt><dd>{r.data.rules_watch}</dd></> : null}
          {r.data?.groundfish_watch ? <><dt>{S.groundfishWatch}</dt><dd>{r.data.groundfish_watch}</dd></> : null}
          {r.data?.mpa_watch ? <><dt>{S.mpaWatch}</dt><dd>{r.data.mpa_watch}</dd></> : null}
          {r.data?.book_watch ? <><dt>{S.bookWatch}</dt><dd>{r.data.book_watch}</dd></> : null}
          {a.season ? <><dt>{S.seasonCard}</dt><dd>{a.season.said}{a.season.sources.length ? ` (${a.season.sources.join(', ')})` : ''}</dd></> : null}
          {r.fit_basis ? <><dt>{S.fitRead}</dt><dd>{S.fitFrom(r.fit_basis)}</dd></> : null}
          {a.timing ? <><dt>{S.timingCard}</dt><dd>{a.timing.tide_said} {a.timing.light_said}{a.timing.sources.length ? ` (${a.timing.sources.join(', ')})` : ''}</dd>
            <dt>{S.tidesRead}</dt><dd>{a.timing.tides}</dd></> : null}
          {a.timing?.bait ? <><dt>{S.baitCard}</dt><dd>{a.timing.bait.said}{a.timing.bait.sources.length ? ` (${a.timing.bait.sources.join(', ')})` : ''}</dd></> : null}
          {a.how?.bait ? <><dt>{S.baitCard}</dt><dd>{a.how.bait.said} ({a.how.bait.confidence} confidence{a.how.bait.sources.length ? `; ${a.how.bait.sources.join(', ')}` : ''})</dd></> : null}
          {a.how?.depth ? <><dt>{S.depthCard}</dt><dd>{a.how.depth.said} ({a.how.depth.confidence} confidence{a.how.depth.sources.length ? `; ${a.how.depth.sources.join(', ')}` : ''})</dd></> : null}
          {a.diet ? <><dt>{S.dietCard}</dt>{a.diet.measured.map(d => <dd key={d.source}>{S.diet(d)}</dd>)}
            {a.diet.not_measured ? <dd>{a.diet.not_measured.said} ({a.diet.not_measured.sources.join(', ')})</dd> : null}</> : null}
          {a.water ? <><dt>{S.waterRead}</dt><dd>{a.water.product}, {a.water.analysis} ({a.water.source}){a.water.card ? `. ${a.water.card.said}${a.water.card.sources.length ? ` (${a.water.card.sources.join(', ')})` : ''}` : ''}</dd></> : null}
          {a.marine ? <><dt>{S.marineRead}</dt><dd>{a.marine.product} ({a.marine.source})</dd></> : null}
          {a.buoy ? <><dt>{S.buoyRead}</dt><dd>{S.buoyFrom(a.buoy)}</dd></> : null}
          {a.gauge ? <><dt>{S.gaugeRead}</dt><dd>{S.gaugeFrom(a.gauge)}</dd></> : null}
        </dl>
        {unknowns.length ? <><h4>{S.unknowns}</h4><ul>{unknowns.map(u => <li key={u.id}>{sentence(u.why)}</li>)}</ul></> : null}
        {r.exposure?.length ? <><h4>{S.exposure}</h4><ul>{r.exposure.map(e => (
          <li key={e.id}>faces {e.normal_deg}°: {e.parts.map(p => `${p.kind} ${p.ft} ft from ${p.from_deg}° ${p.exposure} (${p.fan})`).join('; ')}</li>
        ))}</ul></> : null}
        {habitat.length ? <><h4>{S.habitat}</h4><ul>{habitat.map(t => <li key={t}>{t}</li>)}</ul></> : null}
      </details>
    </article>
  );
}

/** `place`: one indexed public place by id (wave 2, AGE-2378); empty for the trial trips. A launch asked with `how`
 *  'kayak' is sent with mode=kayak (the route's only other launch mode is the default boat). With `limits` (the defaults
 *  the angler corrected) the ask is a POST, so trip details stay out of the URL; without them it is the plain GET. */
export async function getSpotTrial(place = '', how = '', limits: Limits = {}): Promise<SpotCard> {
  const corrected = place && Object.keys(limits).length;
  const query = place && !corrected ? `?place=${encodeURIComponent(place)}${how === 'kayak' ? '&mode=kayak' : ''}` : '';
  const response = await fetch(`/api/admin/fish-brain/spot${query}`, corrected
    ? {method: 'POST', credentials: 'same-origin', cache: 'no-store', headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({place, ...(how === 'kayak' ? {mode: how} : {}), ...limits})}
    : {credentials: 'same-origin', cache: 'no-store'});
  const data = await response.json().catch(() => null) as SpotCard | {error?: string} | null;
  if (!response.ok || !data || !('answers' in data)) throw new ApiError(response.status, (data && 'error' in data && data.error) || `HTTP ${response.status}`);
  return data;
}

export type Load = 'loading' | 'ready' | 'failed';

/** Wave 2 w (AGE-2378): the week of the shown answer's place, way and corrections (POST /api/admin/fish-brain/week, the
 *  corrected spot ask's body: nothing in a URL, nothing saved). */
export async function postPlaceWeek(place: string, how: string, limits: Limits): Promise<WeekCard> {
  const response = await fetch('/api/admin/fish-brain/week', {method: 'POST', credentials: 'same-origin', cache: 'no-store',
    headers: {'Content-Type': 'application/json'}, body: JSON.stringify({place, ...(how === 'kayak' ? {mode: how} : {}), ...limits})});
  const data = await response.json().catch(() => null) as WeekCard | {error?: string} | null;
  if (!response.ok || !data || !('days' in data)) throw new ApiError(response.status, (data && 'error' in data && data.error) || `HTTP ${response.status}`);
  return data;
}
/** The week's own qualifier on a call that covers only part of the free time (fish-brain-week.ts weekWindow `part`: the
 *  forecast's hours, or wave 2 wk the local surf check's). */
const PARTLY = / \([^()]*: the rest of your free time is unknown\)$/;
/** One line per date: Go with its window, or the date's first reason, keeping the week's "the rest is unknown" qualifier. */
export const weekLines = (card: WeekCard): string[] => card.days.map(d => {
  const r = d.result;
  const what = d.state !== 'call' || !r ? sentence(d.why)
    : r.decision === 'go' && r.window ? `${S.headlines.go} ${r.window.start}-${r.window.end}${r.window.return_by ? `, back by ${r.window.return_by}` : ''}`
    : `${S.headlines[r.decision] ?? S.headlines['no-call']}: ${r.reasons[0] ?? ''}${PARTLY.exec(d.why)?.[0] ?? ''}`;
  return `${dayName(d.date)}: ${what}`;
});
/** The week button and its answer, for one place, way and set of corrections (AskView keys it by them, so a change starts
 *  over; placeWeekAsk drops a reply that comes after it stopped). */
export interface PlaceWeekSnap {state: Load | 'idle'; card: WeekCard | null}
type PostWeek = (place: string, how: string, limits: Limits) => Promise<WeekCard>;
export function placeWeekAsk(place: string, how: string, limits: Limits, post: PostWeek, notify: (s: PlaceWeekSnap) => void): {ask(): void; stop(): void} {
  let live = true;
  return {
    ask() {
      notify({state: 'loading', card: null});
      post(place, how, limits).then(card => { if (live) notify({state: 'ready', card}); }, () => { if (live) notify({state: 'failed', card: null}); });
    },
    stop() { live = false; },
  };
}
export function PlaceWeekView({state, card, ask}: PlaceWeekSnap & {ask: () => void}) {
  return (
    <div class="fb-place-week">
      {state === 'idle' || state === 'failed' ? <button type="button" class="admin-button" onClick={ask}>{S.weekAsk}</button> : null}
      {state === 'loading' ? <p>{S.weekLoading}</p> : state === 'failed' ? <p class="admin-error" role="alert">{S.weekFailed}</p> : null}
      {card ? <><h4>{card.headline}</h4><ul>{weekLines(card).map(t => <li key={t}>{t}</li>)}</ul><p class="admin-hint">{S.weekNote}</p></> : null}
    </div>
  );
}
export function PlaceWeek({place, how, limits}: {place: string; how: string; limits: Limits}) {
  const [s, setS] = useState<PlaceWeekSnap>({state: 'idle', card: null});
  const [asker] = useState(() => placeWeekAsk(place, how, limits, postPlaceWeek, setS));
  useEffect(() => () => asker.stop(), [asker]);
  return <PlaceWeekView {...s} ask={asker.ask} />;
}
/** What the ask shows. `card` is the answer to the current place, never an older one; `places` is the index's state.
 *  `limits` are the defaults the angler corrected for this place and way, `asked` the request the last answer for them
 *  evaluated (the correction boxes start from it), and `refused` the server's reason when it refused a correction. */
export interface AskSnapshot {how: string; place: string; places: SpotPlace[]; placesState: Load; card: SpotCard | null; state: Load;
  limits: Limits; asked?: SpotAsked; refused: string}
export interface AskSession {start(): void; stop(): void; setHow(how: string): void; setPlace(place: string): void; reset(): void; correct(limits: Limits): void}
export const EMPTY_ASK: AskSnapshot = {how: '', place: '', places: [], placesState: 'loading', card: null, state: 'loading', limits: {}, refused: ''};

/**
 * The ask's session, kept in memory only (the place id, the way and any corrected defaults are all that is sent). Every
 * new place drops the shown answer at once ('loading') and only the reply to the newest request is taken (success or
 * failure), so an answer never shows under another place, and an older ask of the same place (A, B, A) never replaces
 * the newer one. The index of places comes with the first reply; until it arrives (or if it fails) the Where question
 * says loading (or failed), not "none indexed".
 * Where comes first (G 12-09): a place keeps the chosen way if it allows it, takes its only way (a beach: shore), or
 * waits for How (a launch: kayak or boat) with nothing asked and no answer shown. A way the place does not allow is
 * ignored, so a place is never asked about by the wrong way.
 * Corrected defaults (AGE-2433 check 4) belong to one place and way: a new place, a new way or Start over drops them, so
 * a kayak's range never rides along to a beach. A correction asks again under the same newest-only rule.
 */
export function askSession(get: (place: string, how: string, limits: Limits) => Promise<SpotCard>, notify: (s: AskSnapshot) => void): AskSession {
  let snap: AskSnapshot = EMPTY_ASK;
  let live = false;
  let asked = 0;   // the newest request; a reply to any older one is dropped, even for the same place (A, B, A)
  const set = (patch: Partial<AskSnapshot>) => { snap = {...snap, ...patch}; if (live) notify(snap); };
  const ways = (place: string) => waysFor(snap.places.find(p => p.id === place)?.kind);
  const fresh = {limits: {}, asked: undefined, refused: ''};
  const load = (place: string) => {
    const mine = ++asked;
    const limits = snap.limits;
    set({place, card: null, state: 'loading', refused: ''});
    get(place, snap.how, limits).then(c => {
      if (!live || mine !== asked) return;   // a reply to a request no longer the newest
      // The index arrives with the replies; an empty list is taken only while none has loaded (then "none indexed").
      const index = Array.isArray(c.places) && (c.places.length || snap.placesState !== 'ready');
      set({card: c, state: 'ready', asked: place ? c.answers[0]?.request : undefined,
        ...(index ? {places: c.places!, placesState: 'ready' as Load} : {})});
    }).catch((e: unknown) => {
      if (!live || mine !== asked) return;
      // A correction the server refuses (400) says why, so the angler can fix the box; anything else is a load failure.
      const status = (e as {status?: unknown} | null)?.status;
      const refused = status === 400 && Object.keys(limits).length ? String((e as Error).message || status) : '';
      set({state: 'failed', refused, ...(snap.placesState === 'loading' ? {placesState: 'failed' as Load} : {})});
    });
  };
  return {
    start() { live = true; notify(snap); load(''); },
    stop() { live = false; },
    setPlace(place) {
      if (place === snap.place) return;
      if (!place) { set({how: '', ...fresh}); load(''); return; }
      const w = ways(place);
      if (!w.length) return;   // not an indexed place
      set({how: w.includes(snap.how) ? snap.how : w.length === 1 ? w[0]! : '', ...fresh});
      if (snap.how) { load(place); return; }
      ++asked;   // waiting for How: drop any reply still in flight, show no answer
      set({place, card: null, state: 'loading'});
    },
    setHow(how) { if (how !== snap.how && snap.place && ways(snap.place).includes(how)) { set({how, ...fresh}); load(snap.place); } },
    reset() { set({how: '', ...fresh}); if (snap.place || snap.state === 'failed') load(''); },
    correct(limits) { if (snap.place && snap.how) { set({limits}); load(snap.place); } },
  };
}

/** The boxes for the defaults one answer assumed, collapsed until opened (open while the angler has set any). */
export function CorrectForm({fields, limits, refused, correct}: {fields: CorrectField[]; limits: Limits; refused: string; correct: (l: Limits) => void}) {
  const [draft, setDraft] = useState<Record<string, string>>({});
  const [error, setError] = useState('');
  const set = Object.keys(limits).length > 0;
  const submit = (e: Event) => {
    e.preventDefault();
    const r = readCorrection(fields, draft, limits);
    if ('error' in r) { setError(r.error); return; }
    setError('');
    correct(r.limits);
  };
  return (
    <details class="fb-correct" open={set || !!refused}>
      <summary>{S.correct}</summary>
      <form onSubmit={submit}>
        <div class="fb-correct-fields">
          {fields.map(f => (
            <label key={f.id}><span>{f.label}{f.id in limits ? ` (${S.yours})` : ''}</span>
              {f.kind === 'choice'
                ? <select name={f.id} value={draft[f.id] ?? f.value} onChange={e => setDraft({...draft, [f.id]: (e.currentTarget as HTMLSelectElement).value})}>
                  {(f.options ?? []).map(o => <option key={o} value={o}>{o}</option>)}
                </select>
                : f.kind === 'time'
                ? <input type="time" name={f.id} value={draft[f.id] ?? f.value} onInput={e => setDraft({...draft, [f.id]: (e.currentTarget as HTMLInputElement).value})} />
                : <input type="number" inputMode="decimal" step="any" name={f.id} value={draft[f.id] ?? f.value}
                  onInput={e => setDraft({...draft, [f.id]: (e.currentTarget as HTMLInputElement).value})} />}
            </label>
          ))}
        </div>
        <p class="admin-hint">{S.correctBlank}</p>
        {error ? <p class="admin-error" role="alert">{error}</p> : null}
        <div class="fb-correct-actions">
          <button type="submit" class="admin-button is-primary">{S.correctAsk}</button>
          {set ? <button type="button" class="admin-button" onClick={() => { setDraft({}); setError(''); correct({}); }}>{S.correctDefaults}</button> : null}
        </div>
      </form>
    </details>
  );
}

export interface AskProps extends AskSnapshot {setHow: (how: string) => void; setPlace: (place: string) => void; reset: () => void; correct?: (l: Limits) => void}

/** The two questions, Where then How, and the answers (pure: askSession owns the state and the requests). */
export function AskView({how, place, places, placesState, card, state, limits = {}, asked, refused = '', setHow, setPlace, reset, correct}: AskProps) {
  const chosen = places.find(p => p.id === place) ?? null;
  const ways = S.modes.filter(m => chosen && m.kind === chosen.kind);
  const missing = KINDS.filter(k => !places.some(p => p.kind === k)).map(k => S.kinds[k]);
  const waiting = chosen !== null && !how;   // a place is chosen and its way not yet: no answer to show
  const shown = state === 'ready' && card ? card : null;
  // Corrections are for one asked place and way only (not the trial trips), from the request its answer evaluated.
  const fields = chosen && how && correct ? correctionFields(how, asked, chosen) : [];
  return (
    <section class="fb-ask" aria-labelledby="fb-spot">
      <h2 id="fb-spot">{S.heading}</h2>
      {placesState === 'loading' ? <p>{S.placesLoading}</p>
        : placesState === 'failed' ? <p class="admin-error" role="alert">{S.placesFailed}</p>
        : !places.length ? <p class="fb-ask-none">{S.noPlaces}</p>
        : (
          <label class="fb-ask-where"><span class="fb-ask-q">{S.where}</span>
            <select value={place} onChange={e => setPlace((e.currentTarget as HTMLSelectElement).value)}>
              <option value="">{S.pickPlace}</option>
              {KINDS.map(k => {
                const these = places.filter(p => p.kind === k);
                return these.length ? <optgroup key={k} label={S.kinds[k]}>
                  {these.map(p => <option key={p.id} value={p.id}>{p.name}{p.substrate && p.substrate !== p.kind ? ` (${p.substrate})` : ''}</option>)}
                </optgroup> : null;
              })}
            </select>
            {missing.length ? <span class="admin-muted">{S.notIndexed(missing)}</span> : null}
          </label>
        )}
      {chosen ? <>
        <p class="fb-ask-q">{S.how}</p>
        <div class="fb-ask-modes" role="group" aria-label={S.how}>
          {ways.map(m => (
            <button key={m.id} type="button" class={`admin-button${m.id === how ? ' is-primary' : ''}`} aria-pressed={m.id === how ? 'true' : 'false'}
              onClick={() => setHow(m.id)}>{m.label}</button>
          ))}
        </div>
      </> : null}
      <p class="admin-hint">{S.session} {place || how ? <button type="button" class="admin-button is-small" onClick={reset}>{S.startOver}</button> : null}</p>
      {waiting ? null
        : state === 'failed' ? <p class="admin-error" role="alert">{refused ? S.correctRefused(refused) : ADMIN_COPY.loadFailed}</p>
        : !shown ? <p>{ADMIN_COPY.loading}</p>
        : (
          <>
            {!place ? <h3>{S.trial}</h3> : null}
            {shown.answers.map(a => <AnswerCard key={a.id} answer={a} day={shown.frozen_day} correctable={fields.length > 0} place={place ? chosen : null} />)}
          </>
        )}
      {fields.length && correct ? <CorrectForm key={`${place}|${how}|${JSON.stringify(asked)}`} fields={fields} limits={limits} refused={refused} correct={correct} /> : null}
      {chosen && how && shown ? <PlaceWeek key={`${place}|${how}|${JSON.stringify(limits)}`} place={place} how={how} limits={limits} /> : null}
      {!waiting && shown ? <p class="admin-meta">{S.intro(shown.frozen_day, when(shown.issued_at), when(shown.as_of))} <em>{shown.label}</em> · {shown.recipe}</p> : null}
    </section>
  );
}

export function SpotAsk() {
  const [snap, setSnap] = useState<AskSnapshot>(EMPTY_ASK);
  const [session] = useState(() => askSession(getSpotTrial, setSnap));
  useEffect(() => { session.start(); return () => session.stop(); }, [session]);
  return <AskView {...snap} setHow={session.setHow} setPlace={session.setPlace} reset={session.reset} correct={session.correct} />;
}
