// Saved trips, push subscriptions and alert delivery: validation, the trip
// check (per trip, per owner for the queue, paged for the manual job), and retention.
import {buildPushPayload} from '@block65/webcrypto-web-push';
import {assessTrip,alertDecision,openPoints,alertMessage,dateInZone,localHour} from './alert-policy.ts';
import type {Assessment} from './alert-policy.ts';
import {readFeed} from './feeds.ts';
import {regions,deployment,regionById} from './config.ts';
import {db,hash} from './http.ts';
import {ClientError} from './errors.ts';
import type {Env} from './env.ts';
import type {TripRow,AlertEventRow,SubscriptionRow,ExternalJSON,Region,MarineZones} from './types.ts';

export interface PushSubscriptionInput {endpoint:string;keys:{p256dh:string;auth:string}}
export function validateSubscription(s:ExternalJSON):PushSubscriptionInput{
  if(typeof s?.endpoint!=='string'||!s.keys||typeof s.keys!=='object')throw new ClientError('subscription missing');
  let u:URL;try{u=new URL(s.endpoint);}catch{throw new ClientError('push endpoint rejected');}
  const allowed=u.hostname==='fcm.googleapis.com'||u.hostname==='updates.push.services.mozilla.com'||u.hostname==='web.push.apple.com'||u.hostname.endsWith('.notify.windows.com');
  if(u.protocol!=='https:'||u.port||u.username||u.password||!allowed||u.href.length>2000)throw new ClientError('push endpoint rejected');
  if(typeof s.keys.p256dh!=='string'||typeof s.keys.auth!=='string'||!/^[\w-]{87}$/.test(s.keys.p256dh)||!/^[\w-]{22}$/.test(s.keys.auth))throw new ClientError('push keys invalid');return s;
}
// Calendar days (not 24-hour steps, which skip or repeat a day in DST weeks).
const plusDays=(date:string,n:number):string=>new Date(Date.parse(date+'T12:00:00Z')+n*86400000).toISOString().slice(0,10);
export interface TripBoat {sea:number;wind:number;chop_period:number;name:string}
export interface TripInput extends TripPlan {region:string;point:string;species:string;date:string;start_hour:number;end_hour:number;wind_limit:number;gust_limit:number;sea_limit:number;boat:TripBoat|null}
export function validateTrip(input:ExternalJSON,now=Date.now()):TripInput{
  const r=regionById(input.region);if(!r||!r.forecast_points.some(p=>p.id===input.point)||!r.species.includes(input.species))throw new ClientError('unknown area or species');
  const today=dateInZone(now,r.timezone),last=plusDays(today,7);
  if(!/^\d{4}-\d{2}-\d{2}$/.test(input.date)||!Number.isFinite(Date.parse(input.date))||new Date(input.date).toISOString().slice(0,10)!==input.date||input.date<today||input.date>last)throw new ClientError('date must be within the next seven days');
  for(const [key,min,max] of [['start_hour',0,22],['end_hour',1,23],['wind_limit',1,30],['gust_limit',1,40],['sea_limit',.5,10]] as const)if(typeof input[key]!=='number'||!Number.isFinite(input[key])||input[key]<min||input[key]>max)throw new ClientError('invalid '+key);
  if(!Number.isInteger(input.start_hour)||!Number.isInteger(input.end_hour)||input.end_hour<=input.start_hour||input.gust_limit<input.wind_limit)throw new ClientError('invalid window or thresholds');
  return {region:input.region,point:input.point,species:input.species,date:input.date,start_hour:input.start_hour,end_hour:input.end_hour,wind_limit:input.wind_limit,gust_limit:input.gust_limit,sea_limit:input.sea_limit,boat:validateTripBoat(input.boat),...validateTripPlan(input,r,input.species)};
}
// The saved boat travels with the trip (profiles live in the browser). Ranges match
// boatFactors() in dist/boat-handling.js; null means the reference boat.
export function validateTripBoat(boat:ExternalJSON):TripBoat|null{
  if(boat===undefined||boat===null)return null;
  if(typeof boat!=='object'||Array.isArray(boat))throw new ClientError('invalid boat');
  const out={} as TripBoat;
  for(const [key,min,max] of [['sea',.45,2.6],['wind',.6,1.8],['chop_period',2,15]] as const)if(typeof boat[key]!=='number'||!Number.isFinite(boat[key])||boat[key]<min||boat[key]>max)throw new ClientError('invalid boat '+key);else out[key]=Math.round(boat[key]*1000)/1000;
  out.name=typeof boat.name==='string'?boat.name.replace(/[\u0000-\u001f\u007f]/g,'').trim().slice(0,80):'';
  return out;
}
// The planned trip. Everything beyond the alert fields is optional so trips saved
// before the planner, and the Tomorrow card's one-tap save, still validate.
export type TripStatus='draft'|'planned'|'done'|'cancelled';
export const TRIP_STATUSES:readonly TripStatus[]=['draft','planned','done','cancelled'];
export const EXPORT_FORMATS=['gpx','text','garmin','lowrance','simrad','raymarine','inavx','navionics'] as const;
export interface TripSpot {id:string;name:string;lat:number;lon:number;order:number;notes:string;depth_ft:number|null}
export interface TripLeg {from:string;to:string;nm:number;minutes:number;basis?:'water'|'straight';screen?:{inside:boolean;screened:boolean;near?:true}}
export interface TripWindow {depart:string|null;return_by:string|null;hours:number[]}
export interface TripExport {format:typeof EXPORT_FORMATS[number];sha256:string;exported_at:string}
export interface TripPlanBody {spots:TripSpot[];legs:TripLeg[];window:TripWindow;exports:TripExport[]}
export interface TripPlan {launch_point:string|null;targets:string[];plan:TripPlanBody|null;status:TripStatus}
export const PLAN_LIMITS=Object.freeze({targets:3,spots:12,legs:13,exports:20,bytes:16384,/** Request body cap for POST/PATCH /api/trips: the plan plus the alert fields. */body:24576});
const SLUG=/^[a-z0-9][a-z0-9-]{0,63}$/,CLOCK=/^([01]\d|2[0-3]):[0-5]\d$/,SHA=/^[0-9a-f]{64}$/;
const cleanText=(v:unknown,max:number):string=>typeof v==='string'?v.replace(/[\u0000-\u001f\u007f]/g,'').trim().slice(0,max):'';
const num=(v:unknown,min:number,max:number,what:string):number=>{if(typeof v!=='number'||!Number.isFinite(v)||v<min||v>max)throw new ClientError('invalid '+what);return Math.round(v*1e5)/1e5;};
function validatePlanBody(plan:ExternalJSON):TripPlanBody|null{
  if(plan===undefined||plan===null)return null;
  if(typeof plan!=='object'||Array.isArray(plan))throw new ClientError('invalid plan');
  const list=(v:unknown,max:number,what:string):ExternalJSON[]=>{if(v===undefined||v===null)return[];if(!Array.isArray(v)||v.length>max)throw new ClientError(`too many ${what} (limit ${max})`);return v;};
  const spots=list(plan.spots,PLAN_LIMITS.spots,'spots').map((s,i):TripSpot=>{
    if(!s||typeof s!=='object'||typeof s.id!=='string'||!SLUG.test(s.id))throw new ClientError('invalid spot id');
    return {id:s.id,name:cleanText(s.name,80),lat:num(s.lat,-90,90,'spot latitude'),lon:num(s.lon,-180,180,'spot longitude'),order:s.order===undefined||s.order===null?i:(Number.isInteger(s.order)&&s.order>=0&&s.order<PLAN_LIMITS.spots?s.order:(()=>{throw new ClientError('invalid spot order');})()),notes:cleanText(s.notes,280),depth_ft:s.depth_ft===undefined||s.depth_ft===null?null:num(s.depth_ft,0,3000,'spot depth')};
  });
  const legs=list(plan.legs,PLAN_LIMITS.legs,'legs').map((l):TripLeg=>{
    if(!l||typeof l!=='object')throw new ClientError('invalid leg');
    const leg:TripLeg={from:cleanText(l.from,80),to:cleanText(l.to,80),nm:num(l.nm,0,300,'leg distance'),minutes:num(l.minutes,0,1440,'leg minutes')};
    const {basis,screen}=l;
    if(basis===undefined&&screen===undefined)return leg; // legacy, not assumed to be water-routed
    if(basis!=='water'&&basis!=='straight')throw new ClientError('invalid leg basis');
    if(!screen||typeof screen!=='object'||Array.isArray(screen)||typeof screen.inside!=='boolean'||typeof screen.screened!=='boolean'
      ||(screen.inside&&!screen.screened)||(screen.near!==undefined&&(screen.near!==true||!screen.screened||screen.inside)))throw new ClientError('invalid leg screen');
    // Save-time preview metadata only; never persist boundary names, offsets or geometry.
    return {...leg,basis,screen:{inside:screen.inside,screened:screen.screened,...(screen.near===true?{near:true as const}:{})}};
  });
  const w=plan.window??{};if(typeof w!=='object'||Array.isArray(w))throw new ClientError('invalid window');
  const clock=(v:unknown,what:string):string|null=>{if(v===undefined||v===null||v==='')return null;if(typeof v!=='string'||!CLOCK.test(v))throw new ClientError('invalid '+what);return v;};
  const hours=list(w.hours,24,'window hours').map(h=>{if(!Number.isInteger(h)||h<0||h>23)throw new ClientError('invalid window hours');return h as number;});
  const exports=list(plan.exports,PLAN_LIMITS.exports,'exports').map((e):TripExport=>{
    if(!e||typeof e!=='object'||!(EXPORT_FORMATS as readonly string[]).includes(e.format)||typeof e.sha256!=='string'||!SHA.test(e.sha256)||typeof e.exported_at!=='string'||!Number.isFinite(Date.parse(e.exported_at)))throw new ClientError('invalid export');
    return {format:e.format,sha256:e.sha256,exported_at:new Date(e.exported_at).toISOString()};
  });
  const body:TripPlanBody={spots,legs,window:{depart:clock(w.depart,'departure'),return_by:clock(w.return_by,'return time'),hours},exports};
  if(new TextEncoder().encode(JSON.stringify(body)).byteLength>PLAN_LIMITS.bytes)throw new ClientError('plan too large');
  return body;
}
/** The planner fields of a trip; `species` (the primary target) must already be validated for the region. */
export function validateTripPlan(input:ExternalJSON,region:Region,species:string):TripPlan{
  const launch=input.launch_point;if(launch!==undefined&&launch!==null&&(typeof launch!=='string'||!SLUG.test(launch)))throw new ClientError('invalid launch point');
  const raw=input.targets===undefined||input.targets===null?[species]:input.targets;
  if(!Array.isArray(raw)||raw.length<1||raw.length>PLAN_LIMITS.targets||raw.some(t=>typeof t!=='string'||!region.species.includes(t)))throw new ClientError(`targets must be one to ${PLAN_LIMITS.targets} species of the region`);
  if(new Set(raw).size!==raw.length)throw new ClientError('targets repeat a species');
  // The alert species is always a target and always first; it is never dropped to make room.
  const targets=[species,...raw.filter(t=>t!==species)];
  if(targets.length>PLAN_LIMITS.targets)throw new ClientError(`targets must include ${species} or leave room for it (limit ${PLAN_LIMITS.targets})`);
  const status=input.status===undefined||input.status===null?'planned':input.status;
  if(!TRIP_STATUSES.includes(status))throw new ClientError('invalid status');
  return {launch_point:launch??null,targets,plan:validatePlanBody(input.plan),status};
}
export function pushConfigured(env:Env):boolean{return Boolean(env.VAPID_PUBLIC_KEY&&env.VAPID_PRIVATE_KEY);}
/** One Web Push attempt, shared by trip delivery and device tests. No events, receipts or subscription writes. */
export async function sendPush(env:Env,s:SubscriptionRow,data:{title:string;body:string;eventId:string;url:string}):Promise<{status:'accepted'|'expired'|'failed'|'uncertain';httpStatus:number|null}>{
  try{
    const payload=await buildPushPayload({data:JSON.stringify(data),options:{ttl:3600}},
      {endpoint:s.endpoint,expirationTime:null,keys:{p256dh:s.p256dh,auth:s.auth}},{subject:deployment.public_origin,publicKey:env.VAPID_PUBLIC_KEY as string,privateKey:env.VAPID_PRIVATE_KEY as string});
    const response=await fetch(s.endpoint,{...payload,redirect:'manual',signal:AbortSignal.timeout(12000)});
    return {status:response.ok?'accepted':response.status===404||response.status===410?'expired':'failed',httpStatus:response.status};
  }catch{return {status:'uncertain',httpStatus:null};}
}
/** A receipt is sent again only when push failed with 429 or 5xx and fewer than 3 attempts were used. */
export function retryable(status:string,httpStatus:number|null,attempt:number):boolean{
  return status==='failed'&&(httpStatus===429||httpStatus!==null&&httpStatus>=500&&httpStatus<=599)&&attempt<3;
}
/** A read or delivered final closes only its own trip. Never close it on a stale reply alone. */
function closeFinal(env:Env,tripId:string,owner:string,id:string,now:number){
  return db(env).prepare(`UPDATE trips SET final_delivered_at=COALESCE(final_delivered_at,?) WHERE id=? AND owner=? AND enabled=1
    AND EXISTS (SELECT 1 FROM alert_events WHERE id=? AND trip_id=trips.id AND owner=trips.owner AND status IN ('delivered','read'))`)
    .bind(new Date(now).toISOString(),tripId,owner,id);
}
// A push is given up after 12 s, so a 'sending' receipt this recent is another caller's open attempt; an older one was left by a crash.
const IN_FLIGHT_MS=120000;
/** SQL: no caller holds an open attempt for the event whose id is bound first; the second value is openSince(). */
const NO_OPEN_ATTEMPT="NOT EXISTS (SELECT 1 FROM delivery_receipts WHERE event_id=? AND status='sending' AND attempt_at>?)";
const openSince=()=>new Date(Date.now()-IN_FLIGHT_MS).toISOString();
/*
 * The day-before final and the missed-final report exclude each other. Every step that could break that is one conditional
 * write, so of two overlapping callers one loses cleanly:
 *   create the final   needs no report on the trip                       FINAL_OPEN
 *   claim a push of it needs the same, and an event that is not held     CLAIMABLE
 *   accepted           writes receipt, 'delivered' and the trip together recordDelivered
 *   held or in-app     needs 'pending', and no push open or accepted     NO_OPEN_ATTEMPT, NOT_ACCEPTED
 *   report it missed   needs the same, and the trip's final still open   FINAL_OPEN (also ends the final, as held)
 *   read (the angler)  always wins and is never overwritten
 */
// Refresh changes the device data in place, not the endpoint id or creation time.
const SAME_DEVICE='id=? AND owner=? AND endpoint=? AND created_at=? AND p256dh=? AND auth=?';
const deviceVersion=(s:SubscriptionRow)=>[s.id,s.owner,s.endpoint,s.created_at,s.p256dh,s.auth];
const CURRENT='id=? AND owner=? AND enabled=1 AND updated_at IS ? AND last_assessment IS ? AND final_delivered_at IS NULL';
const version=(trip:TripRow)=>[trip.id,trip.owner,trip.updated_at,trip.last_assessment];
const FINAL_OPEN=`EXISTS (SELECT 1 FROM trips t WHERE ${CURRENT} AND NOT EXISTS (SELECT 1 FROM alert_events m WHERE m.trip_id=t.id AND m.kind='missed-final'))`;
// The first acceptance can mark the event delivered before fan-out to the other devices.
// Only the generic visible retry can outlive the assessment or follow an acknowledgement.
const CLAIMABLE=`EXISTS (SELECT 1 FROM alert_events e JOIN trips t ON t.id=e.trip_id AND t.owner=e.owner
  WHERE e.id=? AND e.trip_id=? AND e.owner=? AND t.enabled=1
  AND NOT (e.kind='final' AND EXISTS (SELECT 1 FROM alert_events m WHERE m.trip_id=e.trip_id AND m.kind='missed-final'))
  AND ((?=1 AND e.status IN ('read','delivered')) OR (?=0 AND e.status IN ('pending','delivered')
    AND t.updated_at IS ? AND t.last_assessment IS ?
    AND (t.final_delivered_at IS NULL OR (e.kind IN ('final','missed-final') AND e.status='delivered')))))
  AND EXISTS (SELECT 1 FROM subscriptions WHERE ${SAME_DEVICE})
  AND (SELECT COUNT(*) FROM delivery_receipts WHERE event_id=? AND subscription_id=?
    AND status='failed' AND (http_status=429 OR http_status BETWEEN 500 AND 599))=?`;
/** SQL: no push of the event whose id is bound was accepted, whatever its row says yet. */
const NOT_ACCEPTED="NOT EXISTS (SELECT 1 FROM delivery_receipts WHERE event_id=? AND status='accepted')";
// A late success never turns a held event back: its trip has been reported as missed.
const DELIVERED="UPDATE alert_events SET status='delivered',delivered_at=? WHERE id=? AND owner=? AND trip_id=? AND status='pending'";
/** The event delivered and, for a final or its missed report, the trip's alerts ended: written together. */
function recordDelivered(env:Env,event:AlertEventRow,now:number){
  const written=[db(env).prepare(DELIVERED).bind(new Date().toISOString(),event.id,event.owner,event.trip_id)];
  if(event.kind==='final'||event.kind==='missed-final')written.push(closeFinal(env,event.trip_id,event.owner,event.id,now));
  return written;
}
type Delivery='delivered'|'in-flight'|'none';
/** 'in-flight': another caller holds an open attempt. Its result decides the event, so nothing is written here. */
async function deliver(env:Env,trip:TripRow,event:AlertEventRow,now:number,retryOnly=false):Promise<Delivery>{
  const subscriptions=(await db(env).prepare('SELECT * FROM subscriptions WHERE owner=?').bind(event.owner).all<SubscriptionRow>()).results;
  if(subscriptions.length&&!pushConfigured(env)){
    // No VAPID pair: claim no receipts and leave event visibility unchanged.
    console.error(JSON.stringify({event:'push_unconfigured',alert:event.id}));
    return 'none';
  }
  let delivered=false,retry=false,inFlight=false,obsolete=false;
  for(const s of subscriptions){
    // Attempt 1 keeps the original receipt id; attempts 2 and 3 add ':n'.
    const ids=await Promise.all([1,2,3].map(n=>hash(event.id+':'+s.id+(n>1?':'+n:''))));
    const rows=(await db(env).prepare('SELECT id,status,http_status,attempt_at FROM delivery_receipts WHERE id IN (?,?,?)').bind(...ids).all<{id:string;status:string;http_status:number|null;attempt_at:string}>()).results;
    if(rows.some(r=>r.status==='accepted')){delivered=true;continue;}
    const last=Math.max(0,...rows.map(r=>ids.indexOf(r.id)+1)),prior=rows.find(r=>r.id===ids[last-1]);
    if(prior?.status==='sending'&&Date.now()-Date.parse(prior.attempt_at)<IN_FLIGHT_MS){inFlight=true;continue;}
    if(prior?!retryable(prior.status,prior.http_status,last):retryOnly)continue;
    const id=ids[last];
    // Never for a held event: a final another caller has just reported as missed must not go out after that report.
    const claim=await db(env).prepare("INSERT OR IGNORE INTO delivery_receipts(id,event_id,subscription_id,status,attempt_at) SELECT ?,?,?,?,? WHERE "+CLAIMABLE)
      .bind(id,event.id,s.id,'sending',new Date().toISOString(),event.id,trip.id,trip.owner,Number(retryOnly),Number(retryOnly),
        trip.updated_at,trip.last_assessment,...deviceVersion(s),event.id,s.id,last).run();
    if(!claim.meta.changes){
      // Another caller claimed it, or this event, trip or device is no longer eligible.
      if(await db(env).prepare('SELECT 1 AS x FROM delivery_receipts WHERE id=?').bind(id).first())inFlight=true;
      else obsolete=true;
      continue;
    }
    // A visible event keeps its original assessment. A delayed push points to
    // the trip without repeating a forecast that may no longer be current.
    const body=retryOnly?'There is an update for your saved trip. Open SkipperCast to recheck current conditions.':event.message.slice(0,1600);
    let {status,httpStatus}=await sendPush(env,s,{title:'SkipperCast trip update',body,eventId:event.id,url:'/#forecast'});
    if(status==='expired'){try{await db(env).prepare('DELETE FROM subscriptions WHERE '+SAME_DEVICE).bind(...deviceVersion(s)).run();}catch{status='uncertain';}}
    const receipt=db(env).prepare("UPDATE delivery_receipts SET status=?,http_status=? WHERE id=? AND status='sending'").bind(status,httpStatus,id);
    // One transaction: nobody can see an accepted push on an event that still looks undelivered.
    if(status==='accepted'&&!retryOnly)await db(env).batch([receipt,...recordDelivered(env,event,now)]);
    else await receipt.run();
    if(status==='accepted')delivered=true;else if(retryable(status,httpStatus,last+1))retry=true;
  }
  const result:Delivery=delivered?'delivered':inFlight?'in-flight':'none';
  if(retryOnly)return result; // Receipt updates must not touch read state or the first delivery time.
  // Already done with the receipt above, unless an earlier attempt was accepted and its caller stopped there.
  if(delivered)await db(env).batch(recordDelivered(env,event,now));
  // Another caller (the manual job and the queue can overlap) may have delivered this event since it was read here.
  // Losing a device race isn't a failed delivery. Leave a replacement pending
  // for a fresh check, or show the alert in-app if the last device stopped.
  else if(!retry&&!inFlight)await db(env).prepare(`UPDATE alert_events SET status=? WHERE id=? AND owner=? AND trip_id=? AND status='pending'
    AND (?=0 OR NOT EXISTS (SELECT 1 FROM subscriptions WHERE owner=alert_events.owner))
    AND EXISTS (SELECT 1 FROM trips WHERE ${CURRENT}) AND ${NO_OPEN_ATTEMPT} AND ${NOT_ACCEPTED}`)
    .bind(subscriptions.length&&!obsolete?'held':'in-app',event.id,trip.owner,trip.id,Number(obsolete||!subscriptions.length),...version(trip),event.id,openSince(),event.id).run();
  return result;
}
// Retention: expired rate-limit rows, sessions and sign-in challenges, 90-day
// trips/events/receipts, 365-day feedback.
// Runs from the Cloudflare cron (scheduled) and after each job page, so it never
// depends on the GitHub Actions chain alone.
export async function prune(env:Env,now=Date.now()):Promise<void>{
  const cutoff=new Date(now-90*86400000).toISOString();
  await db(env).batch([db(env).prepare('DELETE FROM request_limits WHERE expires_at<?').bind(Math.floor(now/1000)),
    db(env).prepare('DELETE FROM sessions WHERE expires_at<?').bind(Math.floor(now/1000)),db(env).prepare('DELETE FROM auth_challenges WHERE expires_at<?').bind(Math.floor(now/1000)),db(env).prepare('DELETE FROM comfort_feedback WHERE observed_at<?').bind(new Date(now-365*86400000).toISOString()),
    db(env).prepare('DELETE FROM delivery_receipts WHERE event_id IN (SELECT id FROM alert_events WHERE created_at<?)').bind(cutoff),db(env).prepare('DELETE FROM alert_events WHERE created_at<?').bind(cutoff),db(env).prepare('UPDATE catch_log SET trip_id=NULL WHERE EXISTS (SELECT 1 FROM trips WHERE trips.id=catch_log.trip_id AND trips.owner=catch_log.owner AND trips.date<?)').bind(cutoff.slice(0,10)),db(env).prepare('DELETE FROM trips WHERE date<?').bind(cutoff.slice(0,10))]);
}
export async function scheduledPrune(env:Env):Promise<'ok'|'failed'|'no-db'>{
  if(!env?.DB)return 'no-db';
  try{await prune(env);return 'ok';}catch(error){console.error('Retention prune failed',{reason:String((error as Error).message).slice(0,200)});return 'failed';}
}
export interface CheckResult {checked:number;changes:number;delivered:number;held:number;in_app:number;next_cursor:string|null}
export type TripOutcome = 'unchanged'|'skipped'|'delivered'|'held'|'in_app';
/** Parsed public inputs, shared by the trips of one check run (or queue batch). */
export type FeedCache = Map<string,Promise<ExternalJSON[]>>;
// Only devices with a known transient failure and attempts left make a visible
// event due. All receipts for such a device must be transient: a later accepted,
// uncertain or in-flight receipt closes it, even if an earlier attempt failed.
const VISIBLE_RETRY=`e.status IN ('delivered','read') AND e.created_at>=? AND EXISTS (
  SELECT 1 FROM delivery_receipts r JOIN subscriptions s ON s.id=r.subscription_id AND s.owner=e.owner
  WHERE r.event_id=e.id GROUP BY r.subscription_id
  HAVING COUNT(*)<3 AND COUNT(CASE WHEN r.status='failed' AND (r.http_status=429 OR r.http_status BETWEEN 500 AND 599) THEN 1 END)=COUNT(*)
)`;
// Follow up recent alerts, not the historical ledger. Limit each trip's work per check.
const retryCutoff=(now:number)=>new Date(now-86400000).toISOString();
const DUE=`enabled=1 AND (final_delivered_at IS NULL OR EXISTS (
  SELECT 1 FROM alert_events e WHERE e.owner=trips.owner AND e.trip_id=trips.id AND ${VISIBLE_RETRY}
))`;

async function retryVisibleAlerts(env:Env,trip:TripRow,now:number):Promise<void>{
  const events=(await db(env).prepare(`SELECT e.* FROM alert_events e WHERE e.owner=? AND e.trip_id=? AND ${VISIBLE_RETRY} ORDER BY e.created_at,e.id LIMIT 5`)
    .bind(trip.owner,trip.id,retryCutoff(now)).all<AlertEventRow>()).results;
  for(const event of events)await deliver(env,trip,event,now,true);
}
type SlotTrip=Pick<TripRow,'date'|'created_at'|'final_delivered_at'>;
/** Saved before its date in the region zone, so a day-before final slot existed. An unparsable created_at counts as saved before. */
export function hadFinalSlot(trip:SlotTrip,zone:string):boolean{const saved=Date.parse(trip.created_at);return !Number.isFinite(saved)||dateInZone(saved,zone)<trip.date;}
/**
 * Missed day-before assessment: the slot existed and its final event does not exist (null) or push failed ('held').
 * This is the first look; checkTrip decides again from what is stored when it writes the report.
 * `retryFailed` is true only when the caller re-sent a 'pending' final on or after the trip date and it was not
 * accepted; then 'pending' counts as missed too. Without it a 'pending' final is never missed.
 */
export function missedFinal(trip:SlotTrip,today:string,zone:string,finalStatus:string|null,retryFailed=false):boolean{
  return trip.date<=today&&!trip.final_delivered_at&&hadFinalSlot(trip,zone)&&(finalStatus===null||finalStatus==='held'||finalStatus==='pending'&&retryFailed);
}

async function tripInputs(feeds:FeedCache,feedKey:string,region:Region,zones:MarineZones):Promise<ExternalJSON[]>{
  if(!feeds.has(feedKey))feeds.set(feedKey,Promise.allSettled([readFeed(region.intelligence_feed),readFeed(region.daily_feed),...['coastal','offshore'].map(k=>readFeed('https://api.weather.gov/alerts/active?zone='+zones[k]))])
    .then(loaded=>loaded.map(x=>x.status==='fulfilled'?x.value:null)));
  return feeds.get(feedKey)!;
}

/**
 * Assess one saved trip and deliver its alert when the decision changed. Safe
 * to run more than once for the same inputs (a retried queue message, the
 * manual job and the queue together): the event id is stable for a given
 * decision and both the event and each delivery are claimed with INSERT OR IGNORE.
 */
export async function checkTrip(env:Env,trip:TripRow,now:number,feeds:FeedCache):Promise<{outcome:TripOutcome;created:boolean}>{
  const region=regions[trip.region];if(!region)return {outcome:'skipped',created:false};
  await retryVisibleAlerts(env,trip,now);
  if(trip.final_delivered_at)return {outcome:'skipped',created:false};
  const today=dateInZone(now,region.timezone),tomorrow=plusDays(today,1);
  const hour=localHour(now/1000,region.timezone);
  const finalId=await hash(trip.id+':final');
  let missed=false;
  if(trip.date<=today&&!trip.final_delivered_at){
    // A trip saved on its own date never had a day-before slot; once that date has passed there is nothing left to assess.
    if(trip.date<today&&!hadFinalSlot(trip,region.timezone))return {outcome:'skipped',created:false};
    const prior=await db(env).prepare('SELECT * FROM alert_events WHERE id=? AND owner=? AND trip_id=?').bind(finalId,trip.owner,trip.id).first<AlertEventRow>();
    // A final still 'pending' (push retrying, or no VAPID pair) gets one more send within its 3 tries;
    // accepted ends the trip's alerts, anything else is reported as a missed day-before assessment.
    const pending=prior?.status==='pending';
    const sent=pending?await deliver(env,trip,prior,now):'none';
    if(prior&&(await closeFinal(env,trip.id,trip.owner,prior.id,now).run()).meta.changes)return {outcome:'delivered',created:false};
    // Another caller is sending it now: not missed. The next check reads the result.
    if(sent==='in-flight')return {outcome:'skipped',created:false};
    missed=missedFinal(trip,today,region.timezone,prior?.status??null,pending);
  }
  const pointConfig=region.forecast_points.find(p=>p.id===trip.point), zones=region.contexts?.[pointConfig?.context??'']?.marine_zones||region.marine_zones;
  const inputs=await tripInputs(feeds,trip.region+':'+(pointConfig?.context||'default'),region,zones);
  const intel=inputs[0],rules=inputs[1]?.regulations;
  const offshore=pointConfig?.offshore,features=inputs[offshore?3:2]?.features,alerts=Array.isArray(features)?features.map((f:ExternalJSON)=>f&&typeof f==='object'&&!Array.isArray(f)?f.properties??null:null):undefined;
  const assessment=assessTrip(trip,region,intel,rules,alerts,now,inputs[1]);
  const final=trip.date===tomorrow&&hour>=18;
  if(!final&&!missed)return ordinaryAlert(env,trip,region,assessment,now);
  const kind=missed?'missed-final':'final',id=missed?await hash(trip.id+':missed-final'):finalId;
  const message=alertMessage(trip,region,assessment,kind);
  const values=[id,trip.id,trip.owner,kind,message,new Date(now).toISOString()];
  // "Missed" is decided here, by what is stored now, in one transaction: with no attempt at the final open or accepted, a pending final
  // is held (deliver() claims nothing for a held event) and the report is written. Otherwise neither happens, so the
  // angler never gets both, whichever caller comes first.
  const insert=missed?(await db(env).batch([
    db(env).prepare("UPDATE alert_events SET status='held' WHERE id=? AND status='pending' AND "+[NO_OPEN_ATTEMPT,NOT_ACCEPTED,FINAL_OPEN].join(' AND ')).bind(finalId,finalId,openSince(),finalId,...version(trip)),
    db(env).prepare("INSERT OR IGNORE INTO alert_events(id,trip_id,owner,kind,message,created_at) SELECT ?,?,?,?,?,? WHERE NOT EXISTS (SELECT 1 FROM alert_events WHERE id=? AND status<>'held') AND "+[NO_OPEN_ATTEMPT,NOT_ACCEPTED,FINAL_OPEN].join(' AND ')).bind(...values,finalId,finalId,openSince(),finalId,...version(trip))]))?.[1]
    :await db(env).prepare('INSERT OR IGNORE INTO alert_events(id,trip_id,owner,kind,message,created_at) SELECT ?,?,?,?,?,? WHERE '+FINAL_OPEN).bind(...values,...version(trip)).run();
  const event=await db(env).prepare('SELECT * FROM alert_events WHERE id=? AND trip_id=? AND owner=?').bind(id,trip.id,trip.owner).first<AlertEventRow>();
  if(!event){
    // Not missed after all: another caller delivered the final, or is sending it now and the next check reads the result.
    const closed=await closeFinal(env,trip.id,trip.owner,finalId,now).run();
    return {outcome:closed.meta.changes?'delivered':'skipped',created:false};
  }
  const created=insert?Boolean(insert.meta.changes):event.created_at===assessment.checked_at;
  return finishAlert(env,trip,event,assessment,now,created);
}

// While a push is open keep the last visible assessment at the top level. The
// candidate belongs to this trip (so DELETE removes it too), not to a worker.
// A competing check can use the real policy even before the first reply arrives.
type Candidate={id:string;assessment:Assessment};
function baseline(raw:string|null){
  let stored:(Assessment & {pending?:Candidate})|null=null;
  try{stored=JSON.parse(raw??'null');}catch{} // older, unreadable assessment
  const pending=stored?.pending;
  if(stored)delete stored.pending;
  return {visible:stored?.status?stored:null,pending};
}

async function ordinaryAlert(env:Env,trip:TripRow,region:Region,assessment:Assessment,now:number):Promise<{outcome:TripOutcome;created:boolean}>{
  const d=db(env);
  const material={status:assessment.status,issues:assessment.issues,values:Object.fromEntries(Object.entries(assessment.values).map(([k,v])=>[k,v===null?null:Math.round(v*10)/10])),...(assessment.hazards?.length?{hazards:assessment.hazards}:{}),...(assessment.rules?.length?{rules:assessment.rules}:{}),...(openPoints(assessment).length?{open:openPoints(assessment)}:{})};
  // A feed read can outlast a whole other check. On contention only repeat the
  // decision, not the feed read, visible retries or any provider call.
  for(let attempt=0;attempt<3;attempt++){
    const row=await d.prepare('SELECT last_assessment FROM trips WHERE id=? AND owner=? AND enabled=1 AND updated_at IS ? AND final_delivered_at IS NULL')
      .bind(trip.id,trip.owner,trip.updated_at).first<Pick<TripRow,'last_assessment'>>();
    if(!row)break;
    const {visible,pending}=baseline(row.last_assessment),previous=pending?.assessment??visible;
    if(previous&&Date.parse(previous.checked_at)>now)break;
    const kind=alertDecision(previous,assessment,{});

    // Equivalent checks join the existing attempt (including recovery after a
    // crash). Distinct news gets its own identity, even during that attempt.
    let candidate=pending,created:boolean|undefined=false;
    const fallback=kind?row.last_assessment:visible?JSON.stringify(visible):null;
    if(kind){
      const id=await hash(trip.id+':'+kind+':'+(previous?.checked_at||'first')+':'+JSON.stringify(material));
      candidate={id,assessment};
      const reserved=JSON.stringify({...visible,pending:candidate});
      const args=version({...trip,...row});
      const result=await d.batch([
        d.prepare(`INSERT OR IGNORE INTO alert_events(id,trip_id,owner,kind,message,created_at)
          SELECT ?,id,owner,?,?,? FROM trips WHERE ${CURRENT}`)
          .bind(id,kind,alertMessage(trip,region,assessment,kind),assessment.checked_at,...args),
        d.prepare(`UPDATE trips SET last_assessment=? WHERE ${CURRENT}`).bind(reserved,...args),
      ]);
      // A batch can commit without returning statement counts. Confirm the
      // exact reservation instead of retrying it as someone else's event.
      if(result?.[1]){
        if(!result[1].meta.changes)continue;
        created=Boolean(result[0]!.meta.changes);
      }else{
        if(!await d.prepare(`SELECT 1 FROM trips WHERE ${CURRENT}`).bind(trip.id,trip.owner,trip.updated_at,reserved).first())continue;
        created=undefined;
      }
      row.last_assessment=reserved;
    }
    if(!candidate)return {outcome:'unchanged',created:false};
    const event=await d.prepare('SELECT * FROM alert_events WHERE id=? AND owner=? AND trip_id=?')
      .bind(candidate.id,trip.owner,trip.id).first<AlertEventRow>();
    if(!event)break;
    return finishAlert(env,{...trip,...row},event,candidate.assessment,now,created??event.created_at===assessment.checked_at,fallback);
  }
  return {outcome:'skipped',created:false};
}

async function finishAlert(env:Env,trip:TripRow,event:AlertEventRow,assessment:Assessment,now:number,created:boolean,fallback?:string|null):Promise<{outcome:TripOutcome;created:boolean}>{
  const sent=event.status==='pending'?await deliver(env,trip,event,now):'none';
  const receipt=await db(env).prepare('SELECT status FROM alert_events WHERE id=? AND owner=? AND trip_id=?')
    .bind(event.id,trip.owner,trip.id).first<{status:string}>();
  if(!receipt)return {outcome:'skipped',created:false};
  const accepted=receipt.status==='delivered'||receipt.status==='read',inApp=receipt.status==='in-app';
  // Only the check still holding this version can promote or release it. A
  // failed attempt leaves the previous visible baseline and stable retry id.
  if(accepted||inApp){
    const final=event.kind==='final'||event.kind==='missed-final';
    await db(env).prepare(`UPDATE trips SET last_assessment=?,final_delivered_at=COALESCE(final_delivered_at,?)
      WHERE id=? AND owner=? AND enabled=1 AND updated_at IS ? AND last_assessment IS ? AND (final_delivered_at IS NULL OR ?=1)
      AND EXISTS (SELECT 1 FROM alert_events WHERE id=? AND trip_id=trips.id AND owner=trips.owner AND status IN ('delivered','read','in-app'))`)
      .bind(JSON.stringify(assessment),final&&accepted?new Date(now).toISOString():null,...version(trip),Number(final),event.id).run();
    return {outcome:accepted?'delivered':'in_app',created};
  }
  if(fallback!==undefined&&sent!=='in-flight'){
    // A different warning may have been accepted while this attempt failed.
    // Restore its open claim or promote it if its caller already finished.
    const {pending}=baseline(fallback);
    await db(env).prepare(`UPDATE trips SET last_assessment=CASE WHEN EXISTS (
      SELECT 1 FROM alert_events WHERE id=? AND trip_id=trips.id AND owner=trips.owner AND status IN ('delivered','read','in-app'))
      THEN ? ELSE ? END WHERE ${CURRENT}
      AND EXISTS (SELECT 1 FROM alert_events WHERE id=? AND trip_id=trips.id AND owner=trips.owner AND status IN ('pending','held'))
      AND ${NO_OPEN_ATTEMPT} AND ${NOT_ACCEPTED}`)
      .bind(pending?.id??null,pending?JSON.stringify(pending.assessment):null,fallback,...version(trip),event.id,event.id,openSince(),event.id).run();
  }
  return {outcome:sent==='in-flight'?'skipped':'held',created};
}

function tally(trips:TripRow[],results:{outcome:TripOutcome;created:boolean}[]):Omit<CheckResult,'next_cursor'>{
  const count=(o:TripOutcome)=>results.filter(r=>r.outcome===o).length;
  return {checked:trips.length,changes:results.filter(r=>r.created).length,delivered:count('delivered'),held:count('held'),in_app:count('in_app')};
}

/** One page of 25 due trips after `cursor` (the manual and fallback path: POST /api/jobs/check). */
export async function checkTrips(env:Env,cursor=''):Promise<CheckResult>{
  const now=Date.now(),trips=(await db(env).prepare(`SELECT * FROM trips WHERE id>? AND ${DUE} ORDER BY id LIMIT 25`).bind(cursor,retryCutoff(now)).all<TripRow>()).results;
  const feeds:FeedCache=new Map(),results=[];
  for(const trip of trips)results.push(await checkTrip(env,trip,now,feeds));
  await prune(env,now);
  return {...tally(trips,results),next_cursor:trips.length===25?trips.at(-1)!.id:null};
}

/** Every due trip of one owner (the queue consumer's unit of work). */
export async function checkOwnerTrips(env:Env,owner:string,now=Date.now(),feeds:FeedCache=new Map()):Promise<Omit<CheckResult,'next_cursor'>>{
  const trips=(await db(env).prepare(`SELECT * FROM trips WHERE owner=? AND ${DUE} ORDER BY id`).bind(owner,retryCutoff(now)).all<TripRow>()).results;
  const results=[];
  for(const trip of trips)results.push(await checkTrip(env,trip,now,feeds));
  return tally(trips,results);
}

/** Owners with due trips, in pages (the cron producer). */
export async function ownersWithDueTrips(env:Env,after='',limit=500):Promise<string[]>{
  return (await db(env).prepare(`SELECT DISTINCT owner FROM trips WHERE ${DUE} AND owner>? ORDER BY owner LIMIT ?`).bind(retryCutoff(Date.now()),after,limit).all<{owner:string}>()).results.map(r=>r.owner);
}
