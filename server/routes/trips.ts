// Saved trips and their alert events (owner-scoped).
import {Hono} from 'hono';
import {earlyForecasts, warningsIn, validateTrip, validateTripPlan, watchChanged, PLAN_LIMITS, CLOSE_FINAL} from '../trips.ts';
import {stoppedRecord, tripEnd, type Condition} from '../trip-page.ts';
import {claimFirst, coverOf, coverOfNew, endsBefore, lastCovered, mayBeSaved, mayComeAhead, personShown, scheduled, stillCovers, takesPlace, warningsAtMost, type Cover} from '../cover.ts';
import {offerCard} from '../offer.ts';
import {beforeChange, mayBeOwed, toldNow} from '../trip-members.ts';
import {CALL_WITHDRAWN, dateInZone, planWindow, saidResult, withheld, type Assessment} from '../alert-policy.ts';
import {safetyStop} from '../trip-safety.ts';
import {shortDate} from '../advisor/pages/render.ts';
import {regions, regionById} from '../config.ts';
import {json, body, db} from '../http.ts';
import {ClientError} from '../errors.ts';
import {usesMorroBayEntrance} from '../../web/trip-form.ts';
import {assessmentUntilTicked, requireTerms, seesResults, termsOn, untilTicked} from '../terms.ts';
import {deleteTrip, tripRemoval, lateEvent, STAYS, TERMS_NOW} from '../records.ts';
import {TRIP_TERMS} from '../../web/trip-page-terms.ts';
import type {AppEnv} from '../env.ts';
import {CURRENT_OWNER, closedAccount} from './owner-write.ts';
import type {AlertEventRow, TripRow} from '../types.ts';

export const trips = new Hono<AppEnv>();
const ACTIVE_TRIP_LIMIT = 20;
/** 409 to a deletion that leaves a record and doesn't say `confirmed: true`. The app asks then; an older page shows the words. */
export const RECORD_STAYS = {error: 'A record of this stays. Reload this page to read what stays, then delete again.', record_stays: true};
export const RETIRED_AREA = "This trip's area is no longer offered; its plan cannot be changed. Save a new trip.";
// Rows store the planner fields as JSON text; clients get them parsed.
const parse = (text: string | null): unknown => { if (!text) return null; try { return JSON.parse(text); } catch { return null; } };
// What is kept for the trip's page stays there, and so does what an earlier attempt at a message said (`arrived`, server/trips.ts).
const shownAssessment = (text: string | null) => { if (!text?.includes('"arrived"')) return text; const {arrived: _arrived, ...assessment} = (parse(text) ?? {}) as Record<string, unknown>; return Object.keys(assessment).length ? JSON.stringify(assessment) : null; };
export const publicTrip = ({page_kept: _kept, terms_version: _terms, saved_at: _saved, ...row}: TripRow) => ({...row, last_assessment: shownAssessment(row.last_assessment), targets: parse(row.targets) ?? [row.species], plan: parse(row.plan)});
// Both ways to save a trip ask for the terms first.
trips.on(['POST', 'PATCH'], '/api/trips', requireTerms);
trips.get('/api/trips', async c => {
  const owner = c.var.owner, d = db(c.env), ticked = await seesResults(c.env, owner);
  const rows = (await d.prepare(`SELECT *,${STAYS('trips')} AS record_stays FROM trips WHERE owner=? ORDER BY date DESC LIMIT 50`).bind(owner).all<TripRow & {record_stays: number}>()).results, early = await earlyForecasts(rows);
  // `forecast` only on a trip that is not checked yet (more than 72 hours ahead). A `stopped` event is the record K-08 sends from, not a check.
  const events = (await d.prepare("SELECT id,trip_id,kind,message,status,created_at FROM alert_events WHERE owner=? AND kind<>'stopped' ORDER BY created_at DESC LIMIT 30").bind(owner).all<Pick<AlertEventRow, 'id' | 'trip_id' | 'kind' | 'message' | 'status' | 'created_at'>>()).results;
  // Where the free limits count (server/cover.ts): what each trip carries, what the next one would, and which trips are in its way.
  const now = Date.now(), person = await personShown(c.env, owner, now), limits = person.from !== null, next = coverOfNew(person, OWN_BOAT), last = lastCovered(person);
  // `saved`: the trip he saved a moment ago in this sheet, whose card stays as long as the offer does. Every other card has its own moment.
  const fresh = rows.filter(row => row.id === c.req.query('saved')), card = limits ? await offerCard(c.env, person, fresh, now, true) ?? await offerCard(c.env, person, rows, now) : null;
  const carries = (row: TripRow, stored: string | null) => { if (!limits) return {}; const cover = coverOf(person, row); return {cover, ...(cover === 'unwatched' ? {last_assessment: null} : warningsAtMost(cover) ? {last_assessment: warnings(stored)} : {})}; };
  const halted = await safetyStop(c.env) !== null;
  // Apply each restriction to the already filtered result, never to the original row again.
  return json({trips: rows.map(row => {
    const trip = publicTrip(row), shown = {...trip, ...carries(row, trip.last_assessment)};
    const said = halted && parse(shown.last_assessment);
    if (halted) shown.last_assessment = said && typeof said === 'object' ? JSON.stringify(withheld(said as Assessment)) : null;
    if (!ticked) shown.last_assessment = assessmentUntilTicked(shown.last_assessment);
    return {...shown, record_stays: Boolean(row.record_stays), ...(early.has(row.id) && !(limits && warningsAtMost(coverOf(person, row))) ? {forecast: early.get(row.id)} : {})};
  }),
    ...(limits ? {next_trip: {cover: next, in_the_way: next === 'free' ? person.ahead : [], ...(last ? {last_day: last} : {})}} : {}), ...(card ? {offer: card} : {}),
    events: events.map(({message, ...event}) => {
      if (halted && saidResult(message)?.within) {
        const [first, ...lines] = message.split('\n');
        message = [first, ...Object.values(CALL_WITHDRAWN), ...lines.filter(line => /^(?:Season |Hazard note: )/.test(line))].join('\n');
      }
      return {...event, message: ticked ? message : untilTicked(message)};
    }), ...(termsOn(c.env) ? {records_stay: true} : {}), ...(ticked ? {} : {terms_needed: TRIP_TERMS.version})});
});
/** A trip of one's own boat with a limit: the kind the free limits are about. */
/** Any trip that is judged, in a region that is watched: the app asks for no other (web/app/TripAlerts.tsx). */
const OWN_BOAT = {region: 'morro-bay', travel_mode: 'boat', wind_limit: 1, gust_limit: null, sea_limit: null};
const warnings = (stored: string | null): string | null => { try { return stored && JSON.stringify(warningsIn(JSON.parse(stored))); } catch { return null; } };
// A member may still be owed the stop notice, and so may somebody whose cover has ended since. A failed lookup must not discard it.
const keepPendingStop = (env: AppEnv['Bindings'], owner: string, now: number) => mayBeOwed(env, owner, now).catch(() => true);
/** Everything of a trip that goes, and the record that its watch was stopped. */
async function removal(env: AppEnv['Bindings'], owner: string, id: string, now: number, when: Condition): Promise<D1PreparedStatement[]> {
  const d = db(env);
  // Removing a trip that is still ahead stops its watch: that leaves the record the owner is told from, written after the trip's older events go.
  const row = await d.prepare('SELECT * FROM trips WHERE id=? AND owner=?').bind(id, owner).first<TripRow>();
  const stopped = row ? await stoppedRecord(env, row, now, when) : null, untold = await keepPendingStop(env, owner, now);
  return tripRemoval(d, owner, id, stopped, untold, when);
}
/** The trips he agreed to let go for this one. Anything that is not a list of ids is refused. */
function replaced(input: unknown): string[] {
  if (input === undefined) return [];
  if (!Array.isArray(input) || input.length > ACTIVE_TRIP_LIMIT || input.some(id => typeof id !== 'string' || !id || id.length > 64)) throw new ClientError('invalid replace');
  return input as string[];
}
trips.post('/api/trips', async c => {
  const owner = c.var.owner, env = c.env;
  const input = await body(c.req.raw, PLAN_LIMITS.body), t = validateTrip(input), replace = replaced(input.replace);
  const id = crypto.randomUUID(), at = new Date().toISOString(), now = Date.now();
  // `carries` is what the form told him, never a claim. What the trip carries is decided here, and the save is refused where he would get less than he was told, or use up what he was not told of:
  // warnings only, cover that ends (with the day he was shown), or his free first trip when he was told something else, or nothing: the planner sends no `carries`, and leads him to the form (web/planner-alerts.ts).
  const person = await personShown(env, owner, now), cover: Cover = coverOfNew(person, t), limited = cover === 'first free trip' || cover === 'free', ends = endsBefore(person, t);
  if (ends && !(input.carries === 'ends' && input.last_day === ends)) return json({error: `Your cover ends on ${ends}, before this trip is over. Reload SkipperCast and save it again.`, carries: 'ends', last_day: ends}, 409);
  if (cover === 'first free trip' && input.carries !== 'first') return json({error: 'This would be your free watched trip. Reload SkipperCast and save it again.', carries: 'first'}, 409);
  const going = cover === 'free' ? person.ahead.filter(one => replace.includes(one)) : [], may = limited ? mayBeSaved(person, owner, input.carries === 'warnings', going) : cover === 'member' ? stillCovers(owner, Date.now()) : null, room = takesPlace(person, owner, dateInZone(now, regions[t.region]!.timezone), going);
  // Check inside the insert: a watch may have been checked since the list was read.
  const ask = going.length && input.confirmed !== true ? `EXISTS (SELECT 1 FROM trips t WHERE t.owner=? AND t.id IN (SELECT value FROM json_each(?)) AND ${STAYS('t')})` : null;
  if (may && ask) {
    may.sql += ` AND NOT ${ask}`;
    may.values.push(owner, JSON.stringify(going));
  }
  const insert = db(env).prepare(`INSERT INTO trips(id,owner,region,point,species,date,start_hour,end_hour,wind_limit,gust_limit,sea_limit,enabled,created_at,boat_name,boat_sea,boat_wind,boat_chop_period,launch_point,targets,plan,status,updated_at,travel_mode,chop_limit,boat_length_ft,morning_hour,terms_version) SELECT ?,?,?,?,?,?,?,?,?,?,?,1,?,?,?,?,?,?,?,?,?,?,?,?,?,?,n.version FROM (SELECT (SELECT a.version FROM terms_acceptance a WHERE a.account=? AND a.version=?) AS version) n WHERE (n.version IS NOT NULL OR ?=0) AND ${CURRENT_OWNER} AND (SELECT COUNT(*) FROM trips WHERE ${room.sql}) < ?` + (may ? ' AND ' + may.sql : '')).bind(id, owner, t.region, t.point, t.species, t.date, t.start_hour, t.end_hour, t.wind_limit, t.gust_limit, t.sea_limit, at, t.boat?.name ?? null, t.boat?.sea ?? null, t.boat?.wind ?? null, t.boat?.chop_period ?? null, t.launch_point, JSON.stringify(t.targets), t.plan ? JSON.stringify(t.plan) : null, t.status, at, t.travel_mode, t.chop_limit, t.boat_length_ft, t.morning_hour, owner, TRIP_TERMS.version, Number(termsOn(env)), owner, ...room.values, ACTIVE_TRIP_LIMIT, ...may?.values ?? []);
  const full = () => json({error: `Limit of ${ACTIVE_TRIP_LIMIT} active trips`}, 409);
  if (!limited) {
    if ((await insert.run()).meta.changes) return json({id, ...(person.from === null ? {} : {cover})}, 201);
    const gone = await closedAccount(c);
    if (gone) return gone;
    // His cover ended while he saved, by a refund for example: he is told so, and not that his trips are too many.
    return may && coverOfNew(await personShown(env, owner, Date.now()), t) !== cover ? json({error: 'Your cover has changed. Reload SkipperCast and save it again.'}, 409) : full();
  }
  // The trips that make room go only if the new one is in: one transaction.
  const isIn: Condition = {sql: 'EXISTS (SELECT 1 FROM trips WHERE id=? AND owner=?)', values: [id, owner]};
  const saved = await db(env).batch([insert, ...claimFirst(env, person, owner, id, now), ...(await Promise.all(going.map(one => removal(env, owner, one, now, isIn)))).flat()]);
  if (!saved[0]!.meta.changes) {
    const gone = await closedAccount(c);
    if (gone) return gone;
    if (ask && await db(env).prepare(`SELECT 1 WHERE ${ask}`).bind(owner, JSON.stringify(going)).first()) return json(RECORD_STAYS, 409);
  }
  // What became of it is read from the rows, not from what was known before.
  const after = await personShown(env, owner, now);
  if (saved[0]!.meta.changes) {
    const row = await db(env).prepare('SELECT * FROM trips WHERE id=?').bind(id).first<TripRow>();
    if (!row) return json({id}, 201);
    const card = await offerCard(env, after, [row], now, true);
    return json({id, cover: coverOf(after, row), ...(card ? {offer: card} : {})}, 201);
  }
  const way = after.ahead.filter(one => !going.includes(one));
  if (after.mayHaveFirst) return full();
  if (way.length) return json({error: 'Another saved trip is in the way. Reload SkipperCast to replace it.', carries: 'warnings', in_the_way: way}, 409);
  return input.carries === 'warnings' ? full() : json({error: 'This trip would carry only official warnings and "could not check". Reload SkipperCast and save it again.', carries: 'warnings', in_the_way: []}, 409);
});
/** Why a trip that is over was not put ahead again: the two trips by their day. */
async function stays(env: AppEnv['Bindings'], owner: string, row: TripRow): Promise<Response> {
  const d = db(env), id = (await personShown(env, owner, Date.now())).ahead.find(one => one !== row.id), of = async (one: string) => await d.prepare('SELECT * FROM trips WHERE id=? AND owner=?').bind(one, owner).first<TripRow>();
  if (!await of(row.id)) return json({error: 'Not found'}, 404);
  const other = id ? await of(id) : null, day = (trip: TripRow) => `${shortDate(trip.date, 'en')}, ${trip.start_hour}:00–${trip.end_hour}:00`;
  if (!other) return json({error: 'Nothing was changed: your trips changed at the same time. Try again.'}, 409);
  return json({error: `Nothing was changed. Your trip on ${day(row)} is over, and with this return time it would be ahead again. Your trip on ${day(other)} is ahead too, and a free account keeps one such trip at a time. Delete that one first, or leave this one as it is.`, in_the_way: [other.id]}, 409);
}
const PLAN_COLUMNS = ['launch_point', 'targets', 'plan', 'status'] as const;
// PATCH changes the plan of a saved trip (launch point, targets, spots, legs, window,
// exports, status). The alert fields are fixed at save time: change them by saving
// a new trip, so a running alert never silently judges a different window.
trips.patch('/api/trips', async c => {
  const owner = c.var.owner, d = db(c.env), input = await body(c.req.raw, PLAN_LIMITS.body);
  const {id} = input; if (typeof id !== 'string' || !id || id.length > 64) throw new ClientError('trip id required');
  const row = await d.prepare('SELECT * FROM trips WHERE id=? AND owner=?').bind(id, owner).first<TripRow>();
  if (!row) return json({error: 'Not found'}, 404);
  const region = regionById(row.region); if (!region) return json({error: RETIRED_AREA}, 409);
  // Same contract as the saved-place edit: an edit that names a field it cannot change, or no field at
  // all, is refused (400) instead of answering 200 and bumping updated_at while the old value stays.
  // Ownership and the retired-area answer come first, so they never depend on the body.
  const unsupported = Object.keys(input).filter(k => k !== 'id' && !(PLAN_COLUMNS as readonly string[]).includes(k));
  if (unsupported.length) throw new ClientError(`only ${PLAN_COLUMNS.join(', ')} can be changed; the alert fields are fixed at save time, so save a new trip to change them`);
  const sent = PLAN_COLUMNS.filter(k => Object.hasOwn(input, k));
  if (!sent.length) throw new ClientError(`send ${PLAN_COLUMNS.join(', ')} (at least one)`);
  const current = publicTrip(row);
  const next = validateTripPlan({launch_point: sent.includes('launch_point') ? input.launch_point : current.launch_point, targets: sent.includes('targets') ? input.targets : current.targets, plan: sent.includes('plan') ? input.plan : current.plan, status: sent.includes('status') ? input.status : row.status}, region, row.species);
  // A new launch can't go around the question for the boat's length.
  if (row.travel_mode === 'boat' && row.boat_length_ft === null && usesMorroBayEntrance({travel_mode: row.travel_mode, launch_point: next.launch_point, point: row.point}, row.region)) throw new ClientError('boat length required at Morro Bay');
  // Only the sent columns are written (names come from PLAN_COLUMNS, never from the request), so a
  // concurrent change to an omitted field survives; the answer is the row as stored after the write.
  const values = {launch_point: next.launch_point, targets: JSON.stringify(next.targets), plan: next.plan ? JSON.stringify(next.plan) : null, status: next.status};
  const again = () => json({error: 'This trip was changed meanwhile, so nothing was changed now. Reload and try again.'}, 409);
  const changes = Object.fromEntries(sent.map(k => [k, values[k]]));
  // Two extensions of the same return can both stand. Never reapply a stale launch, departure or other plan edit.
  const onlyReturn = (trip: TripRow) => next.plan && trip.plan === JSON.stringify({...next.plan, window: {...next.plan.window, return_by: planWindow(trip).return_by}});
  const save = async (base: TripRow): Promise<Response> => {
    const now = Date.now(), at = new Date(now).toISOString(), after = {...base, ...changes} as TripRow, anew = watchChanged(base, after);
    const held = scheduled(c.env, now) && (sent.includes('launch_point') || sent.includes('plan'));
    if (held && anew) {
      const before = await beforeChange(c.env, base, now);
      if (before === 'changed') return again();
      if (before === 'not judged') return json({error: "This trip can't be changed right now. Try again in a minute."}, 503);
    }
    // Check both the exact version judged (even within one millisecond) and the free trip limit at write time.
    const may = sent.includes('plan') ? mayComeAhead(await personShown(c.env, owner, now), base, after, now) : null;
    const same = held ? ' AND saved_at IS ? AND launch_point IS ? AND plan IS ?' : '';
    const write = d.prepare(`UPDATE trips SET ${[...sent.map(k => `${k}=?`), 'updated_at=?', `terms_version=${TERMS_NOW}`, ...anew ? ['saved_at=?'] : []].join(',')} WHERE id=? AND owner=?${same}${may ? ' AND ' + may.sql : ''} RETURNING *`)
      .bind(...sent.map(k => values[k]), at, ...anew ? [at] : [], id, owner, ...held ? [base.saved_at ?? null, base.launch_point ?? null, base.plan ?? null] : [], ...may?.values ?? []);
    const [wrote, , read] = anew && held ? await d.batch<TripRow>([write, toldNow(c.env, '? AND changes()=1', id), d.prepare('SELECT * FROM trips WHERE id=? AND owner=?').bind(id, owner)]) : [];
    const latest = read?.results[0], saved = wrote ? wrote.meta.changes ? latest : null : await write.first<TripRow>();
    if (saved) {
      const {launch_point, targets, plan, status} = publicTrip(saved);
      return json({id: saved.id, launch_point, targets, plan, status});
    }
    // Retry once on the new row, repeating safety and cover checks. Never shorten a concurrent extension.
    if (may && base === row && latest && sent.length === 1 && latest.launch_point === row.launch_point && onlyReturn(row) && onlyReturn(latest)) {
      const end = tripEnd(latest, region.timezone, now);
      if (tripEnd(row, region.timezone, now) < end && end < tripEnd(after, region.timezone, now)) return save(latest);
    }
    return may ? stays(c.env, owner, base) : held ? again() : json({error: 'Not found'}, 404);
  };
  return save(row);
});
trips.delete('/api/trips', async c => {
  const owner = c.var.owner, d = db(c.env);
  const {id, confirmed} = await body(c.req.raw); if (typeof id !== 'string' || !id || id.length > 64) throw new ClientError('trip id required');
  // Removing a trip that is still ahead stops its watch: that leaves the message the owner is told from. What stays of the trip itself: server/records.ts.
  const row = await d.prepare('SELECT * FROM trips WHERE id=? AND owner=?').bind(id, owner).first<TripRow>();
  const now = Date.now(), stopped = row ? await stoppedRecord(c.env, row, now) : null;
  const untold = await keepPendingStop(c.env, owner, now);
  return await deleteTrip(d, owner, id, stopped, confirmed === true, untold) ? json({deleted: true}) : json(RECORD_STAYS, 409);
});
trips.post('/api/events/ack', async c => {
  const owner = c.var.owner, d = db(c.env);
  // Event ids are SHA-256 hex digests; never bind an unchecked value.
  const {id, created_at: seen} = await body(c.req.raw); if (typeof id !== 'string' || !/^[0-9a-f]{64}$/.test(id)) throw new ClientError('event id required');
  if (seen !== undefined && (typeof seen !== 'string' || !seen || seen.length > 40)) throw new ClientError('invalid created_at');
  const event = await d.prepare('SELECT * FROM alert_events WHERE id=? AND owner=?').bind(id, owner).first<AlertEventRow>();
  if (!event) return json({error: 'Not found'}, 404);
  // The message was tried again since his list was read: he saw the words before these. The new ones stay unread, and are still sent.
  if (seen !== undefined && seen !== event.created_at) { await lateEvent(d, {...event, created_at: seen}, 'read', new Date().toISOString()).run(); return json({read: true}); }
  // A repeated ack writes nothing; a first ack keeps any earlier delivery time.
  if (event.status === 'read') return json({read: true});
  const at = new Date().toISOString(), read = d.prepare('UPDATE alert_events SET status=?,delivered_at=COALESCE(delivered_at,?) WHERE id=? AND owner=? AND created_at=?').bind('read', at, id, owner, event.created_at);
  const late = lateEvent(d, event, 'read', at);
  if (!['final', 'missed-final'].includes(event.kind)) await d.batch([read, late]);
  // Read is told: the next check compares with these words. Not if the message got new ones since it was read above, or was reported as missed.
  else await d.batch([read, late, d.prepare(CLOSE_FINAL + ' AND owner=?').bind(at, event.trip_id, id, event.created_at, owner)]);
  return json({read: true});
});
