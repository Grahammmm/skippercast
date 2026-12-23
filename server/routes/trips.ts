// Saved trips and their alert events (owner-scoped).
import {Hono} from 'hono';
import {earlyForecasts, validateTrip, validateTripPlan, PLAN_LIMITS, TOLD} from '../trips.ts';
import {stoppedRecord} from '../trip-page.ts';
import {dateInZone} from '../alert-policy.ts';
import {regions, regionById} from '../config.ts';
import {json, body, db} from '../http.ts';
import {ClientError} from '../errors.ts';
import {assessmentUntilTicked, requireTerms, termsAccepted, untilTicked} from '../terms.ts';
import {deleteTrip, lateEvent, STAYS, TERMS_NOW} from '../records.ts';
import {TRIP_TERMS} from '../../web/trip-page-terms.ts';
import type {AppEnv} from '../env.ts';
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
export const publicTrip = ({page_kept: _kept, terms_version: _terms, ...row}: TripRow) => ({...row, last_assessment: shownAssessment(row.last_assessment), targets: parse(row.targets) ?? [row.species], plan: parse(row.plan)});
// Both ways to save a trip ask for the terms first.
trips.on(['POST', 'PATCH'], '/api/trips', requireTerms);
trips.get('/api/trips', async c => {
  const owner = c.var.owner, d = db(c.env), ticked = await termsAccepted(c.env, owner);
  const rows = (await d.prepare(`SELECT *,${STAYS('trips')} AS record_stays FROM trips WHERE owner=? ORDER BY date DESC LIMIT 50`).bind(owner).all<TripRow & {record_stays: number}>()).results, early = await earlyForecasts(rows);
  // `forecast` only on a trip that is not checked yet (more than 72 hours ahead). A `stopped` event is the record K-08 sends from, not a check.
  const events = (await d.prepare("SELECT id,trip_id,kind,message,status,created_at FROM alert_events WHERE owner=? AND kind<>'stopped' ORDER BY created_at DESC LIMIT 30").bind(owner).all<Pick<AlertEventRow, 'id' | 'trip_id' | 'kind' | 'message' | 'status' | 'created_at'>>()).results;
  // `record_stays`: deleting this trip leaves its record (server/records.ts); the app says so before.
  // Until the terms are ticked: everything but a "within" or "close", and `terms_needed` for the app to ask.
  return json({trips: rows.map(row => ({...publicTrip(row), record_stays: Boolean(row.record_stays), ...(ticked ? {} : {last_assessment: assessmentUntilTicked(shownAssessment(row.last_assessment))}), ...(early.has(row.id) ? {forecast: early.get(row.id)} : {})})),
    events: ticked ? events : events.map(e => ({...e, message: untilTicked(e.message)})), ...(ticked ? {} : {terms_needed: TRIP_TERMS.version})});
});
trips.post('/api/trips', async c => {
  const owner = c.var.owner, env = c.env;
  const t = validateTrip(await body(c.req.raw, PLAN_LIMITS.body));
  const id = crypto.randomUUID(), at = new Date().toISOString();
  // The tick is read in the statement that saves: it goes with the trip, and an account deleted meanwhile gets no trip.
  const saved = await db(env).prepare('INSERT INTO trips(id,owner,region,point,species,date,start_hour,end_hour,wind_limit,gust_limit,sea_limit,enabled,created_at,boat_name,boat_sea,boat_wind,boat_chop_period,launch_point,targets,plan,status,updated_at,travel_mode,terms_version) SELECT ?,?,?,?,?,?,?,?,?,?,?,1,?,?,?,?,?,?,?,?,?,?,?,a.version FROM terms_acceptance a WHERE a.account=? AND a.version=? AND (SELECT COUNT(*) FROM trips WHERE owner=? AND enabled=1 AND final_delivered_at IS NULL AND date>=?) < ?').bind(id, owner, t.region, t.point, t.species, t.date, t.start_hour, t.end_hour, t.wind_limit, t.gust_limit, t.sea_limit, at, t.boat?.name ?? null, t.boat?.sea ?? null, t.boat?.wind ?? null, t.boat?.chop_period ?? null, t.launch_point, JSON.stringify(t.targets), t.plan ? JSON.stringify(t.plan) : null, t.status, at, t.travel_mode, owner, TRIP_TERMS.version, owner, dateInZone(Date.now(), regions[t.region]!.timezone), ACTIVE_TRIP_LIMIT).run();
  return saved.meta.changes ? json({id}, 201) : json({error: `Limit of ${ACTIVE_TRIP_LIMIT} active trips`}, 409);
});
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
  // Only the sent columns are written (names come from PLAN_COLUMNS, never from the request), so a
  // concurrent change to an omitted field survives; the answer is the row as stored after the write.
  const values = {launch_point: next.launch_point, targets: JSON.stringify(next.targets), plan: next.plan ? JSON.stringify(next.plan) : null, status: next.status};
  const saved = await d.prepare(`UPDATE trips SET ${[...sent.map(k => `${k}=?`), 'updated_at=?', `terms_version=${TERMS_NOW}`].join(',')} WHERE id=? AND owner=? RETURNING *`).bind(...sent.map(k => values[k]), new Date().toISOString(), id, owner).first<TripRow>();
  if (!saved) return json({error: 'Not found'}, 404);
  const {launch_point, targets, plan, status} = publicTrip(saved);
  return json({id: saved.id, launch_point, targets, plan, status});
});
trips.delete('/api/trips', async c => {
  const owner = c.var.owner, d = db(c.env);
  const {id, confirmed} = await body(c.req.raw); if (typeof id !== 'string' || !id || id.length > 64) throw new ClientError('trip id required');
  // Removing a trip that is still ahead stops its watch: that leaves the message the owner is told from. What stays of the trip itself: server/records.ts.
  const row = await d.prepare('SELECT * FROM trips WHERE id=? AND owner=?').bind(id, owner).first<TripRow>();
  const stopped = row ? await stoppedRecord(c.env, row, Date.now()) : null;
  return await deleteTrip(d, owner, id, stopped, confirmed === true) ? json({deleted: true}) : json(RECORD_STAYS, 409);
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
  // Read is told: the next check compares with these words. A day-before message that was later reported as missed no longer has them; the report does.
  else await d.batch([read, late, d.prepare('UPDATE trips SET final_delivered_at=COALESCE(final_delivered_at,?) WHERE id=? AND owner=?').bind(at, event.trip_id, owner),
    d.prepare('UPDATE trips SET ' + TOLD + " WHERE id=? AND owner=? AND (?='missed-final' OR NOT EXISTS (SELECT 1 FROM alert_events WHERE trip_id=trips.id AND kind='missed-final'))").bind(event.trip_id, owner, event.kind)]);
  return json({read: true});
});
