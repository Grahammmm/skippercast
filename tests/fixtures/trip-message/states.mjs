// Made-up trips for the message texts (tests/test_trip_message.mjs). The hour rule and the entrance line are the real ones; only the readings are invented.
import {localHour, tripTimes} from '../../../server/alert-policy.ts';
import {tripCall} from '../../../server/trip-call.ts';
import {entranceLine} from '../../../server/bar-report.ts';

export const ZONE = 'America/Los_Angeles', DAY = '2027-04-03'; // a Saturday
/** Epoch ms of a Pacific summer time: `pacific('2027-04-02', 18)` is Friday 6 pm. */
export const pacific = (date, hour, minute = 0) => Date.parse(`${date}T00:00:00-07:00`) + (hour * 60 + minute) * 60000;
export const FRIDAY_6PM = pacific('2027-04-02', 18), SATURDAY_4AM = pacific(DAY, 4);
export const LINK = 'skippercast.com/t/8Kq2', LONG_LINK = 'skippercast.com/t/Zx_9-QwErTy0123W';
const report = (at, status, restrictions = null) => ({at, status, restrictions});
/** What is stored of the Coast Guard's reports: `status` in force since `at`. */
export const bar = (at, status, restrictions = null, {readAt = at, missing = false} = {}) => {
  const r = report(at, status, restrictions);
  return {report: r, restriction: /restricted|closed/i.test(status) && !/no restrict/i.test(status) ? r : null, missing, readAt};
};

const UNREAD = 'Forecast feed time is missing, stale or invalid';
/**
 * `base` readings for every hour, `at`: {hour: readings} over them. `limits` null: left blank. `boatFt`, `bar` and `hazardousAt` only count from Morro Bay.
 * `forecast: false`: nothing could be read of it.
 */
export function state(set = {}) {
  const o = {date: DAY, start: 6, end: 13, water: 'Estero Bay', morroBay: true, mode: 'boat', limits: {wind: 12, gust: 18, sea: 6, chop: 1}, base: {}, at: {}, notices: [], alertsRead: true,
    bar: bar(pacific('2027-04-02', 14), 'No Restrictions'), boatFt: 18, hazardousAt: null, judged: true, legal: 'reviewed season', rules: null, fogUnchecked: true, stormUnchecked: false, fogAt: null, stormAt: null,
    period: 9, reviewedAt: pacific('2027-03-25', 12), now: FRIDAY_6PM, forecast: true, link: LINK, warningsOnly: false, buoy: undefined, out: false, ...set};
  const own = o.mode === 'boat', limits = own ? {wind: null, gust: null, sea: null, chop: null, ...o.limits} : {wind: null, gust: null, sea: null, chop: null};
  const trip = {point: 'central', date: o.date, species: 'rockfish', start_hour: o.start, end_hour: o.end, wind_limit: limits.wind, gust_limit: limits.gust, sea_limit: limits.sea, chop_limit: limits.chop, travel_mode: o.mode, boat_length_ft: o.boatFt, ...o.out ? {from: Math.floor(o.now / 3600000) * 3600} : {}};
  const times = tripTimes(trip, ZONE), hour = h => { const t = times.find(t => localHour(t, ZONE) === h); if (t === undefined) throw new Error('no such hour: ' + h); return t; };
  const readings = o.forecast ? times.map(t => ({t, wind: 5, gust: 7, sea: 3, chop: .5, ...o.base})) : [];
  for (const [h, values] of Object.entries(o.at)) Object.assign(readings.find(r => r.t === hour(Number(h))), values);
  const values = Object.fromEntries(['wind', 'gust', 'sea', 'chop'].map(k => { const all = readings.map(r => r[k]).filter(v => v !== null); return [k, all.length ? Math.max(...all) : null]; }));
  const line = o.morroBay && o.mode !== 'shore' ? {...entranceLine(o.bar, o.boatFt, o.now), estimate: {hazardous: o.hazardousAt === null ? null : hour(o.hazardousAt), judged: o.judged}} : undefined;
  const numbersOnly = !own || [limits.wind, limits.gust, limits.sea].every(v => v === null), blank = numbersOnly ? [] : ['wind', 'gust', 'sea', 'chop'].filter(k => limits[k] === null);
  const call = tripCall({launch: times[0], hours: readings, limits, blank, conditions: {nws: o.notices.length > 0, coastGuard: line?.blocks === true, entrance: line !== undefined && o.hazardousAt !== null, unchecked: !o.alertsRead, numbersOnly}}, {hour: String, hours: String});
  const chopGaps = values.chop !== null && readings.some(r => r.chop === null);
  const notes = !o.forecast ? [] : [...o.fogUnchecked ? ['Fog not checked'] : [], ...o.stormUnchecked ? ['Thunderstorms not checked'] : [], ...chopGaps ? ['Chop not reported for every hour'] : []];
  const assessment = {status: 'unverified', legal: o.legal, values, issues: o.forecast ? [] : [UNREAD], checked_at: new Date(o.now).toISOString(), runs: {}, call, ...limits.chop === null || numbersOnly ? {} : {chop_limit: limits.chop},
    ...blank.length ? {not_judged: blank} : {}, ...notes.length ? {notes} : {}, ...o.rules ? {rules: o.rules} : {}, ...line ? {entrance: line} : {}, warnings: o.notices.map(n => n.event)};
  return {assessment, notices: o.notices, alertsRead: o.alertsRead, trip, zone: ZONE, water: o.water, link: o.link, warningsOnly: o.warningsOnly, fogAt: o.fogAt === null ? null : hour(o.fogAt), stormAt: o.stormAt === null ? null : hour(o.stormAt),
    period: o.forecast ? o.period : null, reviewedAt: o.reviewedAt, ...o.buoy === undefined ? {} : {buoy: o.buoy}};
}

// ---- every text at its longest ----------------------------------------------------------
// Two-digit dates and hours, the longest water, the 16-character link of the trip page, numbers of two digits.

const D = '2027-10-13', EVE = '2027-10-12'; // a Wednesday
const DAY_TRIP = {date: D, start: 10, end: 23, hours: {near: 22, passing: 23, early: 11, mid: 12}}, NIGHT_TRIP = {date: D, start: 22, end: 11, hours: {near: 10, passing: 11, early: 23, mid: 0}};
const LIMITS = {wind: 22, gust: 28, sea: 9.5, chop: 5.5}, NEAR = {wind: 21, gust: 27}, OVER = {wind: 38, gust: 48, sea: 10.9};
/** Every row of the hour rule's table, the hours of a trip in it. */
export const RESULTS = {
  within: () => ({}), until: h => ({[h.near]: NEAR}), 'until, above': h => ({[h.near]: NEAR, [h.passing]: OVER}), 'until, then above': h => ({[h.near]: OVER}),
  close: h => ({[h.early]: NEAR}), 'close, above': h => ({[h.early]: NEAR, [h.near]: OVER}), above: h => ({[h.early]: OVER}),
};
const old = pacific('2027-09-30', 10, 55), read = {readAt: pacific(EVE, 17)};
/** How the entrance stands. `clear` has none: the trip starts elsewhere. */
export const ENTRANCES = {
  'not at Morro Bay': {morroBay: false}, 'no restrictions': {today: 'No Restrictions'}, 'none yet today': {bar: bar(old, 'No Restrictions', null, read)}, 'not checked': {today: 'Unmanned'},
  'another length': {bar: bar(old, 'Restricted', '20 ft', read), boatFt: 26}, 'report out for a day': {bar: null},
  length: {bar: bar(old, 'Restricted', '36 ft', read), boatFt: 26}, 'no length held': {bar: bar(old, 'Restricted', '36 ft', read), boatFt: null}, 'all boats': {bar: bar(old, 'Restricted', 'All recreational', read)}, closed: {bar: bar(old, 'Closed', null, read)}, unreadable: {bar: bar(old, 'Restricted', 'see harbor notice', read)},
};
const until = pacific(D, 23);
export const NOTICES = {none: [], one: [{event: 'Hurricane Force Wind Warning', until}], two: [{event: 'Hurricane Force Wind Warning', until}, {event: 'Special Marine Warning', until}]};
export const LAND_NOTICES = {none: [], one: [{event: 'Beach Hazards Statement', until}], two: [{event: 'Hurricane Force Wind Warning', until}, {event: 'Beach Hazards Statement', until}]};
/** Lines a trip may need on top. */
export const EXTRAS = {
  'season closed': {legal: 'closed', rules: ['Outside the reviewed species season']}, 'season not confirmed': {legal: 'unverified', rules: ['Rules changed or need a fresh source check']}, 'season restricted': {legal: 'restricted', rules: ['Depth limit']},
  'one limit blank': {limits: {...LIMITS, chop: null}}, 'two limits blank': {limits: {...LIMITS, gust: null, chop: null}}, 'long swell': {period: 18}, 'fog and storms forecast': {fog: true}, 'chop not reported': {base: {chop: null}},
  'our estimate hazardous': {hazard: true}, 'no estimate': {judged: false}, 'hours missing': {gap: true}, 'alerts not read': {alertsRead: false},
};
/** One longest state. `extras`: names from EXTRAS. `out`: in its first hour on the water, with every hour of the trip still ahead. */
export function longest({trip = DAY_TRIP, result = 'within', entrance = 'no restrictions', notices = [], extras = [], morning = false, out = false, ...rest} = {}) {
  const {hours, ...when} = trip, set = Object.assign({}, ...extras.map(name => EXTRAS[name])), {fog, hazard, gap, base, ...more} = set, has = entrance !== 'not at Morro Bay', day = morning || out ? D : EVE, {today, ...line} = ENTRANCES[entrance], now = pacific(day, out ? trip.start : morning ? 10 : 18, 57);
  if (out && line.bar) line.bar = {...line.bar, readAt: now};
  const at = RESULTS[result](hours);
  if (gap) at[hours.mid] = {...at[hours.mid], sea: null};
  return state({...when, water: 'Point Estero', limits: LIMITS, base: {wind: 18, gust: 20, sea: 9, chop: 5, ...base}, at, notices, now, out, link: LONG_LINK, reviewedAt: pacific('2027-09-25', 12), ...line, ...today ? {bar: bar(pacific(day, 10, 55), today)} : {},
    ...morning ? {buoy: {name: 'Diablo Canyon', at: pacific(D, 10, 30), seas: 10.9, period: 13, wind: null, gust: null}} : {},
    ...fog ? {fogAt: hours.early, stormAt: hours.near, fogUnchecked: false} : {}, ...hazard && has ? {hazardousAt: hours.early} : {}, ...more, ...rest});
}
export {DAY_TRIP, NIGHT_TRIP, D as LONG_DAY};
