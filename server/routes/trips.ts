// Saved trips and their alert events (owner-scoped).
import {Hono} from 'hono';
import {earlyForecasts, validateTrip, validateTripPlan, watchChanged, PLAN_LIMITS, TOLD} from '../trips.ts';
import {stoppedRecord} from '../trip-page.ts';
import {beforeChange, membership, toldNow} from '../trip-members.ts';
import {plugs} from '../trip-plugs.ts';
import {safetyStop} from '../trip-safety.ts';
import {CALL_WITHDRAWN, dateInZone, saidResult, withheld} from '../alert-policy.ts';
import type {Assessment} from '../alert-policy.ts';
import {regions, regionById} from '../config.ts';
import {json, body, db} from '../http.ts';
import {ClientError} from '../errors.ts';
import {usesMorroBayEntrance} from '../../web/trip-form.ts';
import type {AppEnv} from '../env.ts';
import type {AlertEventRow, TripRow} from '../types.ts';

export const trips = new Hono<AppEnv>();
const ACTIVE_TRIP_LIMIT = 20;
export const RETIRED_AREA = "This trip's area is no longer offered; its plan cannot be changed. Save a new trip.";
// Rows store the planner fields as JSON text; clients get them parsed.
const parse = (text: string | null): unknown => { if (!text) return null; try { return JSON.parse(text); } catch { return null; } };
// What is kept for the trip's page and the watch stays there.
export const publicTrip = ({page_kept: _kept, saved_at: _saved, ...row}: TripRow) => ({...row, targets: parse(row.targets) ?? [row.species], plan: parse(row.plan)});
// While the safety stop stands the app shows no "within" and no "close" either: not the stored result, and not an alert from before. What speaks against the trip in that alert, its season and its hazards, stays.
const heldTrip = <T extends {last_assessment: string | null}>(trip: T): T => { const said = parse(trip.last_assessment); return said && typeof said === 'object' ? {...trip, last_assessment: JSON.stringify(withheld(said as Assessment))} : {...trip, last_assessment: null}; };
const heldEvent = <T extends {message: string}>(event: T): T => saidResult(event.message)?.within ? {...event, message: (([first, ...lines]) => [first, ...Object.values(CALL_WITHDRAWN), ...lines.filter(line => /^(?:Season |Hazard note: )/.test(line))])(event.message.split('\n')).join('\n')} : event;
trips.get('/api/trips', async c => {
  const owner = c.var.owner, d = db(c.env);
  const rows = (await d.prepare('SELECT * FROM trips WHERE owner=? ORDER BY date DESC LIMIT 50').bind(owner).all<TripRow>()).results, early = await earlyForecasts(rows);
  // `forecast` only on a trip that is not checked yet (more than 72 hours ahead). A `stopped` event is the record K-08 sends from, not a check.
  const events = (await d.prepare("SELECT id,trip_id,kind,message,status,created_at FROM alert_events WHERE owner=? AND kind<>'stopped' ORDER BY created_at DESC LIMIT 30").bind(owner).all<{message: string}>()).results, halted = await safetyStop(c.env) !== null;
  return json({trips: rows.map(row => ({...publicTrip(halted ? heldTrip(row) : row), ...(early.has(row.id) ? {forecast: early.get(row.id)} : {})})), events: halted ? events.map(heldEvent) : events});
});
trips.post('/api/trips', async c => {
  const owner = c.var.owner, env = c.env;
  const t = validateTrip(await body(c.req.raw, PLAN_LIMITS.body));
  const id = crypto.randomUUID(), at = new Date().toISOString();
  const saved = await db(env).prepare('INSERT INTO trips(id,owner,region,point,species,date,start_hour,end_hour,wind_limit,gust_limit,sea_limit,enabled,created_at,boat_name,boat_sea,boat_wind,boat_chop_period,launch_point,targets,plan,status,updated_at,travel_mode,chop_limit,boat_length_ft,morning_hour) SELECT ?,?,?,?,?,?,?,?,?,?,?,1,?,?,?,?,?,?,?,?,?,?,?,?,?,? WHERE (SELECT COUNT(*) FROM trips WHERE owner=? AND enabled=1 AND final_delivered_at IS NULL AND date>=?) < ?').bind(id, owner, t.region, t.point, t.species, t.date, t.start_hour, t.end_hour, t.wind_limit, t.gust_limit, t.sea_limit, at, t.boat?.name ?? null, t.boat?.sea ?? null, t.boat?.wind ?? null, t.boat?.chop_period ?? null, t.launch_point, JSON.stringify(t.targets), t.plan ? JSON.stringify(t.plan) : null, t.status, at, t.travel_mode, t.chop_limit, t.boat_length_ft, t.morning_hour, owner, dateInZone(Date.now(), regions[t.region]!.timezone), ACTIVE_TRIP_LIMIT).run();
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
  // A new launch can't go around the question for the boat's length.
  if (row.travel_mode === 'boat' && row.boat_length_ft === null && usesMorroBayEntrance({travel_mode: row.travel_mode, launch_point: next.launch_point, point: row.point}, row.region)) throw new ClientError('boat length required at Morro Bay');
  // Only the sent columns are written (names come from PLAN_COLUMNS, never from the request), so a
  // concurrent change to an omitted field survives; the answer is the row as stored after the write.
  const values = {launch_point: next.launch_point, targets: JSON.stringify(next.targets), plan: next.plan ? JSON.stringify(next.plan) : null, status: next.status};
  // Another launch or other hours: the watch starts anew, and what was said of the old ones is not compared with.
  const at = new Date().toISOString(), anew = watchChanged(row, {...row, ...Object.fromEntries(sent.map(k => [k, values[k]]))} as TripRow);
  // Both were decided on the row as it was read. A member's change holds only on top of that one: another request may have moved the launch meanwhile.
  const held = plugs.memberOf !== null && (sent.includes('launch_point') || sent.includes('plan')), again = () => json({error: 'This trip was changed meanwhile, so nothing was changed now. Reload and try again.'}, 409);
  if (anew && held) {
    const before = await beforeChange(c.env, row, Date.parse(at)); if (before === 'changed') return again();
    if (before === 'not judged') return json({error: "This trip can't be changed right now. Try again in a minute."}, 503);
  }
  const write = d.prepare(`UPDATE trips SET ${[...sent.map(k => `${k}=?`), 'updated_at=?', ...anew ? ['saved_at=?'] : []].join(',')} WHERE id=? AND owner=?${held ? ' AND saved_at IS ? AND launch_point IS ? AND plan IS ?' : ''} RETURNING *`).bind(...sent.map(k => values[k]), at, ...anew ? [at] : [], id, owner, ...held ? [row.saved_at ?? null, row.launch_point ?? null, row.plan ?? null] : []);
  // What a member was told of the old ones doesn't count for the new ones, also when he is no member at the next check.
  const done = anew && plugs.memberOf ? await d.batch<TripRow>([write, toldNow(c.env, '?', id), d.prepare('SELECT * FROM trips WHERE id=? AND owner=?').bind(id, owner)]) : null, saved = done ? done[0]!.meta.changes ? done[2]!.results[0] : null : await write.first<TripRow>();
  if (!saved && held) return again();
  if (!saved) return json({error: 'Not found'}, 404);
  const {launch_point, targets, plan, status} = publicTrip(saved);
  return json({id: saved.id, launch_point, targets, plan, status});
});
trips.delete('/api/trips', async c => {
  const owner = c.var.owner, d = db(c.env);
  const {id} = await body(c.req.raw); if (typeof id !== 'string' || !id || id.length > 64) throw new ClientError('trip id required');
  // Removing a trip that is still ahead stops its watch: that leaves the record the owner is told from, written after the trip's older events go.
  const row = await d.prepare('SELECT * FROM trips WHERE id=? AND owner=?').bind(id, owner).first<TripRow>();
  // One that a member has not been told of yet stays too: he stopped the watch and removed the trip right after. If nobody can say whether he is one, it stays: that harms nobody.
  const now = Date.now(), stopped = row ? await stoppedRecord(c.env, row, now) : null, untold = await membership(c.env, owner, now).then(Boolean, () => true);
  await d.batch([d.prepare('DELETE FROM delivery_receipts WHERE event_id IN (SELECT id FROM alert_events WHERE trip_id=? AND owner=?)').bind(id, owner), d.prepare('DELETE FROM alert_events WHERE trip_id=? AND owner=?' + (untold ? " AND NOT (kind='stopped' AND status='pending')" : '')).bind(id, owner), ...stopped ? [stopped] : [], d.prepare('UPDATE catch_log SET trip_id=NULL WHERE trip_id=? AND owner=?').bind(id, owner), d.prepare('DELETE FROM trips WHERE id=? AND owner=?').bind(id, owner)]); return json({deleted: true});
});
trips.post('/api/events/ack', async c => {
  const owner = c.var.owner, d = db(c.env);
  // Event ids are SHA-256 hex digests; never bind an unchecked value.
  const {id} = await body(c.req.raw); if (typeof id !== 'string' || !/^[0-9a-f]{64}$/.test(id)) throw new ClientError('event id required');
  const event = await d.prepare('SELECT * FROM alert_events WHERE id=? AND owner=?').bind(id, owner).first<AlertEventRow>();
  if (!event) return json({error: 'Not found'}, 404);
  // A repeated ack writes nothing; a first ack keeps any earlier delivery time.
  if (event.status === 'read') return json({read: true});
  const at = new Date().toISOString(), read = d.prepare('UPDATE alert_events SET status=?,delivered_at=COALESCE(delivered_at,?) WHERE id=? AND owner=?').bind('read', at, id, owner);
  if (!['final', 'missed-final'].includes(event.kind)) await read.run();
  // Read is told: the next check compares with these words. A day-before message that was later reported as missed no longer has them; the report does.
  else await d.batch([read, d.prepare('UPDATE trips SET final_delivered_at=COALESCE(final_delivered_at,?) WHERE id=? AND owner=?').bind(at, event.trip_id, owner),
    d.prepare('UPDATE trips SET ' + TOLD + " WHERE id=? AND owner=? AND (?='missed-final' OR NOT EXISTS (SELECT 1 FROM alert_events WHERE trip_id=trips.id AND kind='missed-final'))").bind(event.trip_id, owner, event.kind)]);
  return json({read: true});
});
