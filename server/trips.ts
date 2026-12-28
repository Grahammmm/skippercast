// Saved trips, push subscriptions and alert delivery: validation, the trip
// check (per trip, per owner for the queue, paged for the manual job), and retention.
import {pruneNews} from './port-news.ts';
import {pruneWeekend} from './weekend.ts';
import {buildPushPayload} from '@block65/webcrypto-web-push';
import {advisoryApplies,advisoryWindow,assessTrip,alertDecision,openPoints,CHOP_GAPS,everyChop,saidChop,saidNumbers,saysSame,alertMessage,dateInZone,finite,localHour,planWindow as tripWindow,returnMinute,saidResult,tripHours,tripTimes,withheld} from './alert-policy.ts';
import type {Assessment,SeenHour} from './alert-policy.ts';
import {gotWorse} from './trip-call.ts';
import {tripZones} from './trip-zones.ts';
import {keep,readKept,warningsOf} from './trip-kept.ts';
import type {FeedCache,ZoneReading} from './trip-zones.ts';
import {LENGTH_RANGE,LIMIT_KEYS,LIMIT_RANGE,morningDay,TRAVEL_MODES,usesMorroBayEntrance} from '../web/trip-form.ts';
import type {LimitKey,TravelMode} from '../web/trip-form.ts';
import {memberWatch} from './trip-members.ts';
import type {Covered,Watch} from './trip-members.ts';
import {scheduled,warningsAtMost} from './cover.ts';
import {counted,RUN_QUERIES} from './trip-budget.ts';
import {emailOf} from './trip-plugs.ts';
import {NO_STOP,readingStop,safetyStop,stopOf} from './trip-safety.ts';
import {windowInstants} from './alert-policy.ts';
import {barOut,tripMessage} from './trip-message.ts';
import type {Found} from './trip-message.ts';
import {feedAgeMinutes} from './watchdog.ts';
import {tripDaily,tripForecast} from './trip-feed-read.ts';
import {refreshBarReport,storedBarState} from './bar-report-read.ts';
import type {BarState} from './bar-report.ts';
import {regions,deployment,regionById} from './config.ts';
import {db,hash} from './http.ts';
import {ClientError} from './errors.ts';
import {termsOn,TICKED,untilTicked} from './terms.ts';
import {keepAttempt,lateEvent,lateReceipt,pruneRecords} from './records.ts';
import {TRIP_TERMS} from '../web/trip-page-terms.ts';
import type {Env} from './env.ts';
import type {TripRow,AlertEventRow,SubscriptionRow,ExternalJSON,Region} from './types.ts';
export type {FeedCache} from './trip-zones.ts';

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
export interface TripInput extends TripPlan {region:string;point:string;species:string;date:string;start_hour:number;end_hour:number;/** Null: no limit, not judged. */ wind_limit:number|null;gust_limit:number|null;sea_limit:number|null;chop_limit:number|null;boat:TripBoat|null;/** Null: not asked. */ travel_mode:TravelMode|null;boat_length_ft:number|null;morning_hour:number|null}
/** A trip can be saved this many days ahead. */
export const DAYS_AHEAD=90;
export function validateTrip(input:ExternalJSON,now=Date.now()):TripInput{
  const r=regionById(input.region);if(!r||!r.forecast_points.some(p=>p.id===input.point)||!r.species.includes(input.species))throw new ClientError('unknown area or species');
  const today=dateInZone(now,r.timezone),last=plusDays(today,DAYS_AHEAD);
  if(!/^\d{4}-\d{2}-\d{2}$/.test(input.date)||!Number.isFinite(Date.parse(input.date))||new Date(input.date).toISOString().slice(0,10)!==input.date||input.date<today||input.date>last)throw new ClientError(`date must be within the next ${DAYS_AHEAD} days`);
  const mode:TravelMode|null=input.travel_mode??null;if(mode!==null&&!TRAVEL_MODES.includes(mode))throw new ClientError('invalid travel mode');
  const number=(key:string,min:number,max:number):number=>{const v=input[key];if(typeof v!=='number'||!Number.isFinite(v)||v<min||v>max)throw new ClientError('invalid '+key);return v;};
  // Without a travel mode it is a client from before the question: its window ends the same day, as it told its user.
  number('start_hour',0,mode?23:22);number('end_hour',mode?0:1,23);
  // Null is a limit the skipper left blank. One that is missing is a mistake, not a blank, except where no limit belongs.
  const limits=Object.fromEntries(LIMIT_KEYS.map(key=>[key,input[key]===null||input[key]===undefined&&(key==='chop_limit'||mode!==null&&mode!=='boat')?null:number(key,...LIMIT_RANGE[key])])) as Record<LimitKey,number|null>;
  if(!Number.isInteger(input.start_hour)||!Number.isInteger(input.end_hour)||!mode&&input.end_hour<=input.start_hour||limits.wind_limit!==null&&limits.gust_limit!==null&&limits.gust_limit<limits.wind_limit)throw new ClientError('invalid window or thresholds');
  // Refused, not dropped: whoever sent a limit would believe it is watched.
  if(mode!==null&&mode!=='boat'&&LIMIT_KEYS.some(key=>limits[key]!==null))throw new ClientError('limits are only for your own boat');
  if(mode===null&&limits.chop_limit!==null)throw new ClientError('invalid chop_limit');
  const plan=validateTripPlan(input,r,input.species),blank=(key:string)=>input[key]===undefined||input[key]===null;
  const boat_length_ft=mode==='boat'&&!blank('boat_length_ft')?number('boat_length_ft',...LENGTH_RANGE):null;
  if(mode==='boat'&&boat_length_ft===null&&usesMorroBayEntrance({travel_mode:mode,launch_point:plan.launch_point,point:input.point},r.id))throw new ClientError('boat length required at Morro Bay');
  const morning_hour=mode==='boat'&&!blank('morning_hour')?number('morning_hour',0,23):null;
  if(morning_hour!==null&&(!Number.isInteger(morning_hour)||!morningDay(morning_hour,input.start_hour)))throw new ClientError('invalid morning_hour');
  // A saved boat's factors carry a chop limit. A trip with an answer has the skipper's own, or none.
  const boat=mode===null?validateTripBoat(input.boat):null;
  return {region:input.region,point:input.point,species:input.species,date:input.date,start_hour:input.start_hour,end_hour:input.end_hour,...limits,boat,travel_mode:mode,boat_length_ft,morning_hour,...plan};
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
/** What a trip is watched for. When one of these changes the watch starts anew (`saved_at`); looking at a trip, its spots, targets or exports don't. */
const WATCHED=['point','date','start_hour','end_hour','wind_limit','gust_limit','sea_limit','chop_limit','launch_point','boat_length_ft','travel_mode'] as const;
const watchedOf=(trip:TripRow):string=>{const w=tripWindow(trip);return JSON.stringify([...WATCHED.map(key=>trip[key]??null),w.depart??null,w.return_by??null]);};
export const watchChanged=(before:TripRow,after:TripRow):boolean=>watchedOf(before)!==watchedOf(after);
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
/** The push service said that this phone is gone. One that was switched on again since then has other keys, and stays. */
export const phoneGone=(env:Env,s:SubscriptionRow):D1PreparedStatement=>db(env).prepare('DELETE FROM subscriptions WHERE '+SAME_PHONE).bind(...phoneOf(s));
export const dropPhone=(env:Env,s:SubscriptionRow)=>phoneGone(env,s).run();
/** A receipt is sent again only when push failed with 429 or 5xx and fewer than 3 attempts were used. */
export function retryable(status:string,httpStatus:number|null,attempt:number):boolean{
  return status==='failed'&&(httpStatus===429||httpStatus!==null&&httpStatus>=500&&httpStatus<=599)&&attempt<3;
}
/** The event as stored now, not as this caller read it: true once any caller delivered it, or the angler read it. */
async function reached(env:Env,id:string):Promise<boolean>{
  const event=await db(env).prepare('SELECT status FROM alert_events WHERE id=?').bind(id).first<{status:string}>();
  return event?.status==='delivered'||event?.status==='read';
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
 *   claim a push of any event also needs that no newer one is out        LATEST
 *   and that the phone, the trip and his reading are as they were read   SAME_PHONE, STILL_NEWS
 *   accepted           writes receipt, 'delivered' and the trip together recordDelivered
 *   held or in-app     needs 'pending', and no push open or accepted     NO_OPEN_ATTEMPT, NOT_ACCEPTED
 *   report it missed   needs the same, and the trip's final still open   FINAL_OPEN (also ends the final, as held)
 *   read (the angler)  always wins and is never overwritten
 * A trip that was stopped or removed while a check of it runs: making an event, opening one again and claiming a push each need the trip to be
 * switched on, in the statement that writes.
 * An event that is opened again keeps its id, and so do its receipts: its time (created_at) and a receipt's (attempt_at) tell one attempt from the
 * next. Whatever is written after a wait names that time. An answer for an attempt that was replaced goes into its kept copy (server/records.ts).
 * Only the `stopped` record (server/trip-page.ts) goes out for a trip that is off or gone.
 */
/** SQL: the trip whose id is bound is still watched, and as this check read it (its updated_at bound second). Every write about its messages asks this. */
const AS_READ='EXISTS (SELECT 1 FROM trips t WHERE t.id=? AND t.updated_at IS ? AND t.enabled=1)';
/** SQL: the same, and the trip had no final delivered, and has no missed-final report. */
const FINAL_OPEN="EXISTS (SELECT 1 FROM trips t WHERE t.id=? AND t.updated_at IS ? AND t.enabled=1 AND t.final_delivered_at IS NULL AND NOT EXISTS (SELECT 1 FROM alert_events m WHERE m.trip_id=t.id AND m.kind='missed-final'))";
/** SQL: the event whose id and time are bound may be pushed. A final reported as missed may not, even once the angler has read it. */
/** Two checks can overlap while one of them still goes from phone to phone. The newer event goes to every phone, so an older one must not follow it there. */
const LATEST="NOT EXISTS (SELECT 1 FROM alert_events o JOIN alert_events n ON n.trip_id=o.trip_id AND n.id<>o.id AND (n.created_at>o.created_at OR (n.created_at=o.created_at AND n.rowid>o.rowid)) AND n.status<>'held' WHERE o.id=?)";
const CLAIMABLE="EXISTS (SELECT 1 FROM alert_events e WHERE e.id=? AND e.created_at=? AND e.status<>'held' AND (e.kind='stopped' OR EXISTS (SELECT 1 FROM trips t WHERE t.id=e.trip_id AND t.enabled=1)) AND NOT (e.kind='final' AND EXISTS (SELECT 1 FROM alert_events m WHERE m.trip_id=e.trip_id AND m.kind='missed-final')))";
/** SQL: the phone is still registered, with the keys that were read. Bound: phoneOf. */
const SAME_PHONE='id=? AND owner=? AND p256dh=? AND auth=?',phoneOf=(s:SubscriptionRow)=>[s.id,s.owner,s.p256dh,s.auth];
/** SQL, for the first push to a phone: he has not read the event (bound first), and its trip is as this check read it (its updated_at bound second). A later try has words of its own. */
const STILL_NEWS="EXISTS (SELECT 1 FROM alert_events e JOIN trips t ON t.id=e.trip_id WHERE e.id=? AND e.status<>'read' AND t.updated_at IS ?)";
/** SQL: no push of the event whose id is bound was accepted, whatever its row says yet. */
const NOT_ACCEPTED="NOT EXISTS (SELECT 1 FROM delivery_receipts WHERE event_id=? AND status='accepted')";
// A late success never turns a held day-before message back: its trip has been reported as missed. Any other that was given up did arrive (as in lateEvent).
const DELIVERED="UPDATE alert_events SET status='delivered',delivered_at=? WHERE id=? AND created_at=? AND status NOT IN ('read','delivered') AND NOT (status='held' AND kind IN ('final','missed-final'))";
/** SQL: the words stored with a day-before message have reached someone. */
const TOLD="last_assessment=CASE WHEN json_valid(last_assessment) THEN json_remove(last_assessment,'$.unsent') ELSE last_assessment END";
/**
 * The day-before message is out, and so are the words stored with it: the one rule for every place that closes it. SQL, for the event whose id and time are bound:
 * it is still at that attempt. A final also has to be delivered or read, and not reported as missed: from then on the words are the report's, and only that brings them.
 */
export const CLOSE_FINAL='UPDATE trips SET final_delivered_at=COALESCE(final_delivered_at,?),'+TOLD+" WHERE id=? AND EXISTS (SELECT 1 FROM alert_events e WHERE e.id=? AND e.created_at=? AND e.trip_id=trips.id AND (e.kind='missed-final' OR e.status IN ('delivered','read') AND NOT EXISTS (SELECT 1 FROM alert_events m WHERE m.trip_id=e.trip_id AND m.kind='missed-final')))";
const closeFinal=(env:Env,event:AlertEventRow,now:number)=>db(env).prepare(CLOSE_FINAL).bind(new Date(now).toISOString(),event.trip_id,event.id,event.created_at);
/** SQL: the event whose id and time are bound is still at that attempt. */
const THIS_ATTEMPT='EXISTS (SELECT 1 FROM alert_events WHERE id=? AND created_at=?)';
/** What a message says of the trip, the check that sends it (the words' checked_at), and the trip's last_assessment before that. */
interface Said {words:string;sent:string;was:string|null}
/**
 * Of the messages that arrived, the one sent last stands on his phone. When an answer comes decides nothing. The words of each are kept with the time of the
 * check that sent it (checked_at), so a message that is sent again takes its place anew. SQL: the trip has no words that went out after the time bound second;
 * the first value is last_assessment as the message found it: if it is still that, nothing came in between.
 */
const LAST_SENT="(last_assessment IS ? OR CASE WHEN json_valid(last_assessment) THEN COALESCE(json_extract(last_assessment,'$.arrived.checked_at'),json_extract(last_assessment,'$.checked_at'),'')<=? ELSE 1 END)";
/**
 * The event delivered, what it said (the next check compares with that) and, for a final or its missed report, that it is out: written together, so a check that stops halfway can't say it twice.
 * Two answers can come too late for that. A message sent later has arrived: its words stay (LAST_SENT). Or this event was opened again: that attempt
 * stays open and is sent, whatever became of this one, but these words are on his phone, so they are kept beside the last ones (`arrived`).
 */
function recordDelivered(env:Env,event:AlertEventRow,now:number,said:Said|null,savedAt:string|null){
  const at=new Date().toISOString(),written=[db(env).prepare(DELIVERED).bind(at,event.id,event.created_at),lateEvent(db(env),event,'delivered',at)];
  if(event.kind==='final'||event.kind==='missed-final')written.push(closeFinal(env,event,now));
  // The provider may already have the push when a watch changes. Keep its words for a possible
  // retraction, but never show them as an assessment of the new launch or plan.
  if(said)written.push(db(env).prepare("UPDATE trips SET last_assessment=CASE WHEN saved_at IS ? THEN ? ELSE json_object('arrived',json(?)) END WHERE id=? AND "+THIS_ATTEMPT+' AND '+LAST_SENT).bind(savedAt,said.words,said.words,event.trip_id,event.id,event.created_at,said.was,said.sent),
    db(env).prepare("UPDATE trips SET last_assessment=json_set(CASE WHEN json_valid(last_assessment) THEN last_assessment ELSE '{}' END,'$.arrived',json(?)) WHERE id=? AND NOT "+THIS_ATTEMPT+' AND '+LAST_SENT).bind(said.words,event.trip_id,event.id,event.created_at,said.was,said.sent));
  return written;
}
/** A batch can be stored without an answer for each statement. Then the row says what became of it. */
const asStored=async(env:Env,event:AlertEventRow):Promise<AlertEventRow>=>await db(env).prepare('SELECT * FROM alert_events WHERE id=?').bind(event.id).first<AlertEventRow>()??event;
/** News that is still true and reached nobody is sent again from this long after the last time. */
const REOPEN_MS=30*60000;
/**
 * Its attempts failed, or had no answer (a Worker that stopped, a push service that timed out) and may have arrived. A warning that is lost is worse
 * than one that comes twice, and the phone shows it once: the notification's tag is the event (dist/sw.js). Of two callers one opens it. Never for the
 * day-before message and its missed report, which exclude each other. Every attempt is a record: the one before is kept with its words, time and receipts.
 * If that one turns out to have arrived after all, this one is sent all the same.
 */
async function reopen(env:Env,trip:TripRow,event:AlertEventRow,message:string,now:number):Promise<AlertEventRow>{
  const held="(SELECT 1 FROM alert_events e JOIN trips t ON t.id=e.trip_id AND t.enabled=1 WHERE e.id=? AND e.status='held' AND e.created_at=? AND t.updated_at IS ?)",at=new Date(now).toISOString(),version=trip.updated_at??null;
  const opened=(await db(env).batch([...keepAttempt(db(env),event.id,'EXISTS '+held,event.id,event.created_at,version),db(env).prepare('DELETE FROM delivery_receipts WHERE event_id=? AND EXISTS '+held).bind(event.id,event.id,event.created_at,version),
    db(env).prepare("UPDATE alert_events SET status='pending',message=?,created_at=? WHERE id=? AND status='held' AND created_at=? AND "+AS_READ).bind(message,at,event.id,event.created_at,trip.id,version)]))?.at(-1);
  return opened?opened.meta.changes?{...event,status:'pending',message,created_at:at}:event:asStored(env,event);
}
/**
 * A day-before message, or the report that it was missed, that is still to be pushed and no longer says how it is, or any alert that is about the trip as it was before he changed it: it gets the words of this
 * check, and its tries anew, unless a later check wrote it. One whose push had no answer may be on the phone, and the new one takes its place there. `also`: what goes with it.
 */
async function reword(env:Env,trip:TripRow,event:AlertEventRow,message:string,at:string,also:D1PreparedStatement[]):Promise<AlertEventRow>{
  const worded=(await db(env).batch([db(env).prepare("UPDATE alert_events SET status='pending',message=?,created_at=? WHERE id=? AND status IN ('pending','held') AND message=? AND created_at<=? AND "+[NO_OPEN_ATTEMPT,NOT_ACCEPTED,event.kind==='final'?FINAL_OPEN:AS_READ].join(' AND '))
      .bind(message,at,event.id,event.message,at,event.id,openSince(),event.id,trip.id,trip.updated_at??null),
    db(env).prepare("DELETE FROM delivery_receipts WHERE event_id=? AND EXISTS (SELECT 1 FROM alert_events WHERE id=? AND status='pending' AND message=? AND created_at=?)").bind(event.id,event.id,message,at),...also]))?.[0];
  return worded?worded.meta.changes?{...event,status:'pending',message,created_at:at}:event:asStored(env,event);
}
/** An alert that says "within". It never says "close". */
const promising=(message:string):boolean=>saidResult(message)?.within===true;
/** `stopped`: it says "within", the safety stop stands, and nobody was sent it. */
type Delivery='delivered'|'in-flight'|'none'|'stopped';
/** 'in-flight': another caller holds an open attempt. Its result decides the event, so nothing is written here. */
async function deliver(env:Env,trip:TripRow,event:AlertEventRow,now:number,retryOnly=false,said:Said|null=null):Promise<Delivery>{
  const subscriptions=(await db(env).prepare(`SELECT *,${TICKED('subscriptions.owner')} AS ticked FROM subscriptions WHERE owner=?`).bind(TRIP_TERMS.version,event.owner).all<SubscriptionRow&{ticked:number}>()).results;
  if(subscriptions.length&&!pushConfigured(env)){
    // No VAPID pair: claim no receipts and leave event visibility unchanged.
    console.error(JSON.stringify({event:'push_unconfigured',alert:event.id}));
    return 'none';
  }
  // `gone`: a phone was switched off or registered anew since it was read. `edited`: the trip was changed since.
  let delivered=false,recorded=false,retry=false,inFlight=false,refused=false,gone=false,edited=false,phones=subscriptions.length;
  const version=trip.updated_at??null;
  // A push of a visible event has words of its own (below), so only the first one can hold a promise. If it can't be read whether a stop stands, one does.
  const promise=!retryOnly&&promising(event.message),free=promise?' AND '+NO_STOP:'';
  /** The day-before message waits for its new words. Any other is given up: what is true now is an alert of its own. */
  const giveUp=async():Promise<Delivery>=>{
    if(event.kind!=='final'&&event.kind!=='missed-final')await db(env).prepare("UPDATE alert_events SET status='held' WHERE id=? AND status='pending' AND "+NO_OPEN_ATTEMPT+' AND '+NOT_ACCEPTED).bind(event.id,event.id,openSince(),event.id).run();
    return 'stopped';
  };
  const claiming=async<T>(ask:()=>Promise<T>):Promise<T|null>=>{try{return await ask();}catch(error){if(!promise)throw error;refused=true;return null;}};
  for(const s of subscriptions){
    // Attempt 1 keeps the original receipt id; attempts 2 and 3 add ':n'.
    const ids=await Promise.all([1,2,3].map(n=>hash(event.id+':'+s.id+(n>1?':'+n:''))));
    // None once the message was opened again: a yes to its new words is not one to these.
    const rows=(await db(env).prepare('SELECT id,status,http_status,attempt_at FROM delivery_receipts WHERE id IN (?,?,?) AND '+THIS_ATTEMPT).bind(...ids,event.id,event.created_at).all<{id:string;status:string;http_status:number|null;attempt_at:string}>()).results;
    if(rows.some(r=>r.status==='accepted')){delivered=true;continue;}
    const last=Math.max(0,...rows.map(r=>ids.indexOf(r.id)+1)),prior=rows.find(r=>r.id===ids[last-1]);
    if(prior?.status==='sending'&&Date.now()-Date.parse(prior.attempt_at)<IN_FLIGHT_MS){inFlight=true;continue;}
    if(prior?!retryable(prior.status,prior.http_status,last):retryOnly)continue;
    const id=ids[last]!,attemptAt=new Date().toISOString();
    // Never for a held event: a final another caller has just reported as missed must not go out after that report. Nor for one opened again: these are its old words.
    const claim=await claiming(()=>db(env).prepare("INSERT OR IGNORE INTO delivery_receipts(id,event_id,subscription_id,status,attempt_at) SELECT ?,?,?,?,? WHERE "+CLAIMABLE+' AND EXISTS (SELECT 1 FROM subscriptions WHERE '+SAME_PHONE+')'+(retryOnly?'':' AND '+LATEST+' AND '+STILL_NEWS)+free)
      .bind(id,event.id,s.id,'sending',attemptAt,event.id,event.created_at,...phoneOf(s),...retryOnly?[]:[event.id,event.id,version]).run());
    if(!claim)continue;
    if(!claim.meta.changes){
      // Another caller claimed it since the read above, unless there is no claim: then the event was held, or a newer one is out.
      if(await db(env).prepare('SELECT 1 AS x FROM delivery_receipts WHERE id=?').bind(id).first())inFlight=true;
      else if(promise&&await safetyStop(env))refused=true;
      else{
        const as=await db(env).prepare(`SELECT EXISTS (SELECT 1 FROM subscriptions WHERE ${SAME_PHONE}) AS phone,EXISTS (SELECT 1 FROM trips WHERE id=? AND updated_at IS NOT ?) AS trip`).bind(...phoneOf(s),event.trip_id,version).first<{phone:number;trip:number}>();
        gone||=!as?.phone;edited||=Boolean(as?.trip);
      }
      continue;
    }
    // A visible event keeps its original assessment. A delayed push points to
    // the trip without repeating a forecast that may no longer be current.
    const body=retryOnly?'There is an update for your saved trip. Open SkipperCast to recheck current conditions.':(s.ticked||!termsOn(env)?event.message:untilTicked(event.message)).slice(0,1600);
    let {status,httpStatus}=await sendPush(env,s,{title:'SkipperCast trip update',body,eventId:event.id,url:'/#forecast'});
    if(status==='expired'){try{await dropPhone(env,s);}catch{status='uncertain';}}
    // While the push was out the trip or the account may have been deleted, or the message opened again: then the answer goes into what is kept of this attempt.
    const receipt=db(env).prepare("UPDATE delivery_receipts SET status=?,http_status=? WHERE id=? AND attempt_at=? AND status='sending'").bind(status,httpStatus,id,attemptAt),late=lateReceipt(db(env),id,event,attemptAt,status,httpStatus);
    // One transaction: nobody can see an accepted push on an event that still looks undelivered.
    if(status==='accepted'&&!retryOnly&&!recorded){await db(env).batch([receipt,late,...recordDelivered(env,event,now,said,trip.saved_at??null)]);recorded=true;}
    else if(!(await receipt.run()).meta.changes)await late.run();
    if(status==='accepted')delivered=true;else if(retryable(status,httpStatus,last+1))retry=true;
  }
  const result:Delivery=delivered?'delivered':inFlight?'in-flight':'none';
  if(retryOnly)return result; // Receipt updates must not touch read state or the first delivery time.
  // Already done with the receipt above, unless an earlier attempt was accepted and its caller stopped there.
  if(delivered){if(!recorded)await db(env).batch(recordDelivered(env,event,now,said,trip.saved_at??null));}
  else if(refused)return giveUp();
  // Another caller (the manual job and the queue can overlap) may have delivered this event since it was read here.
  // A trip that he changed meanwhile, or a phone that he registered anew: nothing failed. The message waits for the next check, which reads both again.
  else if(!retry&&!inFlight&&!edited){
    if(gone&&(phones=(await db(env).prepare('SELECT COUNT(*) AS n FROM subscriptions WHERE owner=?').bind(event.owner).first<{n:number}>())!.n))return result;
    const settled=db(env).prepare("UPDATE alert_events SET status=? WHERE id=? AND created_at=? AND status='pending' AND "+NO_OPEN_ATTEMPT+' AND '+NOT_ACCEPTED+(phones?'':' AND '+AS_READ+free)).bind(phones?'held':'in-app',event.id,event.created_at,event.id,openSince(),event.id,...phones?[]:[trip.id,version]);
    // Without a phone the message is in the app, and that is where it was told.
    const shown=" WHERE id=? AND EXISTS (SELECT 1 FROM alert_events WHERE id=? AND created_at=? AND status='in-app')";
    if(phones)await settled.run();
    else{
      const put=await claiming(()=>db(env).batch([settled,said?db(env).prepare('UPDATE trips SET last_assessment=?'+shown).bind(said.words,event.trip_id,event.id,event.created_at):db(env).prepare('UPDATE trips SET '+TOLD+shown).bind(event.trip_id,event.id,event.created_at)]));
      if(promise&&!put?.[0]?.meta.changes&&(!put||await safetyStop(env)))return giveUp();
    }
  }
  return result;
}
// Retention: expired rate-limit rows, sessions, sign-in challenges and email links, 365-day feedback, and
// trips with their messages: 90 days, or four years where they are a record (server/records.ts).
// Runs from the Cloudflare cron (scheduled) and after each job page, so it never
// depends on the GitHub Actions chain alone.
export async function prune(env:Env,now=Date.now()):Promise<void>{
  await db(env).batch([db(env).prepare('DELETE FROM request_limits WHERE expires_at<?').bind(Math.floor(now/1000)),
    db(env).prepare('DELETE FROM sessions WHERE expires_at<?').bind(Math.floor(now/1000)),db(env).prepare('DELETE FROM auth_challenges WHERE expires_at<?').bind(Math.floor(now/1000)),db(env).prepare('DELETE FROM email_links WHERE expires_at<?').bind(Math.floor(now/1000)),db(env).prepare('DELETE FROM comfort_feedback WHERE observed_at<?').bind(new Date(now-365*86400000).toISOString()),
    pruneNews(db(env),now),...pruneWeekend(db(env),now),...pruneRecords(db(env),now)]);
}
export async function scheduledPrune(env:Env):Promise<'ok'|'failed'|'no-db'>{
  if(!env?.DB)return 'no-db';
  try{await prune(env);return 'ok';}catch(error){console.error('Retention prune failed',{reason:String((error as Error).message).slice(0,200)});return 'failed';}
}
export interface CheckResult {checked:number;changes:number;delivered:number;held:number;in_app:number;next_cursor:string|null}
export type TripOutcome = 'unchanged'|'skipped'|'delivered'|'held'|'in_app';
/** A trip is checked from this long before launch until it ends. Before that it is shown, never sent. */
export const WATCH_MS=72*3600000;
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
// The clock decides, not a new forecast: every trip whose date may fall between its last 72 hours and its end, in any zone. checkTrip looks at the hour.
// An overnight trip ends a day later than its date, so it stays due a day longer.
const DUE=`enabled=1 AND (date BETWEEN ? AND ? OR date=? AND end_hour<=start_hour AND travel_mode IS NOT NULL OR EXISTS (
  SELECT 1 FROM alert_events e WHERE e.owner=trips.owner AND e.trip_id=trips.id AND ${VISIBLE_RETRY}
))`;
const utcDay=(t:number)=>new Date(t).toISOString().slice(0,10);
const dueValues=(now:number)=>[utcDay(now-86400000),utcDay(now+WATCH_MS+86400000),utcDay(now-2*24*3600000),retryCutoff(now)];

/** `along`: a write that goes in the same batch, which D1 counts as one query. It holds only on top of what it was made from. */
async function visibleRetries(env:Env,trip:TripRow,now:number,along:((stored:string|null)=>D1PreparedStatement)|null):Promise<AlertEventRow[]>{
  const read=db(env).prepare(`SELECT e.* FROM alert_events e WHERE e.owner=? AND e.trip_id=? AND ${VISIBLE_RETRY} ORDER BY e.created_at,e.id LIMIT 5`)
    .bind(trip.owner,trip.id,retryCutoff(now));
  if(!along)return (await read.all<AlertEventRow>()).results;
  const [events,write]=await db(env).batch<AlertEventRow>([read,along(trip.page_kept??null)]);
  // Another check of this trip wrote in between: again, on top of what that one kept. Checks of one trip that meet are few.
  for(let changed=write!.meta.changes,left=5;!changed&&left;left--){
    const row=await db(env).prepare('SELECT page_kept FROM trips WHERE id=?').bind(trip.id).first<{page_kept:string|null}>();
    if(!row)break;
    changed=(await along(row.page_kept).run()).meta.changes;
  }
  return events!.results;
}
type SlotTrip=Pick<TripRow,'date'|'created_at'|'final_delivered_at'>;
/** Saved before its date in the region zone, so a day-before final slot existed. An unparsable created_at counts as saved before. */
export function hadFinalSlot(trip:SlotTrip,zone:string):boolean{const saved=Date.parse(trip.created_at);return !Number.isFinite(saved)||dateInZone(saved,zone)<trip.date;}
/**
 * Missed day-before assessment: the slot existed and its final event does not exist (null) or push failed ('held').
 * This is the first look; checkTrip decides again from what is stored when it writes the report.
 * `retryFailed`: the evening is over, and it was tried once more without success or may not be tried again; then 'pending' counts as missed too. Without it a 'pending' final is never missed.
 */
export function missedFinal(trip:SlotTrip,today:string,zone:string,finalStatus:string|null,retryFailed=false):boolean{
  return trip.date<=today&&!trip.final_delivered_at&&hadFinalSlot(trip,zone)&&(finalStatus===null||finalStatus==='held'||finalStatus==='pending'&&retryFailed);
}


/** What is stored of the Coast Guard's reports, read once per check run. */
function barState(env:Env,feeds:FeedCache):Promise<BarState|null>{
  if(!feeds.has('bar'))feeds.set('bar',storedBarState(env));
  return feeds.get('bar')!;
}
/** What a check of a trip reads, each once per check run. */
export const inputsOf=(env:Env,trip:TripRow,region:Region,now:number,feeds:FeedCache):Promise<[ExternalJSON,ExternalJSON,ZoneReading,BarState|null]>=>
  Promise.all([tripForecast(feeds,region,trip.point),tripDaily(feeds,region),tripZones(env,region,region.forecast_points.find(p=>p.id===trip.point),trip.travel_mode,now,feeds),region.id==='morro-bay'?barState(env,feeds):null]);
/** Launch and end, epoch ms: to the minute where the plan has one, else the first and last hour saved. Null: the date has no such hour. */
export function tripSpan(trip:TripRow,zone:string):{launch:number;end:number}|null{
  const hours=tripHours(trip),times=tripTimes(trip,zone);
  if(!times.length)return null;
  const depart=hours.depart===hours.start?Number(tripWindow(trip).depart!.slice(3)):0;
  return {launch:times[0]!*1000+depart*60000,end:times.at(-1)!*1000+returnMinute(trip)*60000};
}
/** `unsent`: the day-before message, or the report that it was missed, with these words has not reached anyone yet. */
export type Checked=Assessment&{unsent?:boolean;arrived?:Checked};
const ADVISED='Applicable marine advisory',RESTRICTED='Coast Guard entrance restriction',UNREAD='Marine advisories unavailable';
/** What a trip that carries warnings only may know of an assessment: official warnings, an entrance restriction and "could not check", of the forecast too. No number, no season, no result. */
export function warningsIn(a:Checked):Checked{
  // Without any forecast an assessment names no other issue, but says it so.
  const unread=a.alerts_unread===true||a.issues.includes(UNREAD),open=unread||unchecked(a)||barOut(a);
  return {...unread?{alerts_unread:true as const}:{},status:open?'unverified':'warnings only',legal:'',values:{wind:null,gust:null,sea:null,chop:null},issues:[...a.issues.filter(issue=>[ADVISED,RESTRICTED].includes(issue)),...unread?[UNREAD]:[]],checked_at:a.checked_at,runs:{},...a.unsent?{unsent:true}:{},
    ...a.warnings?{warnings:a.warnings}:{},...a.entrance?.blocks?{entrance:{...a.entrance,estimate:{hazardous:null,judged:true}}}:{},call:{result:null,launch:a.call?.launch??0,near:null,passing:null,unchecked:[],blocks:open?['unchecked']:[],say:[]}};
}
/** Of a trip with warnings only: something can't be checked now, and he was not told so, or not of the warnings or the entrance. */
const goneBlind=(previous:Checked,current:Checked):boolean=>unchecked(current)&&(!unchecked(previous)||current.issues.includes(UNREAD)&&!previous.issues.includes(UNREAD)||barOut(current)&&!barOut(previous));
/** The free alert of such a trip, in the words the schedule has for it (trip-message.ts), which leaves the result out of `whole` by itself. */
function warningsMessage(trip:TripRow,region:Region,whole:Checked,assessment:Checked,zones:ZoneReading,previous:Checked|null,kind:string):string{
  const fixed=kind==='final'||kind==='missed-final';
  const {full}=tripMessage(fixed?'evening':previous&&goneBlind(previous,assessment)?'could-not-check':previous&&unchecked(previous)&&!unchecked(assessment)?'resumed':'first',{assessment:whole as Found['assessment'],notices:warningsOf(zones.alerts,advisoryWindow(trip,region.timezone)).map(({event,until})=>({event,until})),alertsRead:!zones.unread,
    trip,zone:region.timezone,water:region.forecast_points.find(p=>p.id===trip.point)?.name??trip.point,link:'',warningsOnly:true,fogAt:null,stormAt:null,period:null,reviewedAt:null});
  return (kind==='missed-final'?'We missed your evening message.\n':'')+full;
}
/** A warning that is known is said also when a zone could not be read or the forecast is missing. `previous` is what was last sent. */
export function assess(trip:TripRow&{from?:number},region:Region,intel:ExternalJSON,daily:ExternalJSON,zones:ZoneReading,bar:BarState|null,previous:Checked|null,now:number,seen?:SeenHour[]):Checked{
  const checked:Checked=assessTrip(trip,region,intel,daily?.regulations,zones.unread?null:zones.alerts,now,daily,bar,seen),{entrance}=checked;
  // A restriction for this boat counts as an NWS warning does. Reports that can't be read lift nothing: a trip they hold keeps the one it was told of.
  if(entrance?.blocks&&(entrance.kind==='restricted'||previous?.issues?.includes(RESTRICTED))){
    checked.issues.push(RESTRICTED);
  }
  // The hour rule knows what the old verdict doesn't: a hazardous entrance estimate, or a bar report that is out. Held is never "within".
  if(checked.status==='within limits'&&checked.call?.result===null)checked.status='unverified';
  const times=advisoryWindow(trip,region.timezone);
  const known=zones.alerts.filter(a=>advisoryApplies(a,times.length?times[0]!*1000:null,times.length?times.at(-1)!*1000:null));
  if(!known.length)return checked;
  if(!checked.issues.includes(ADVISED))checked.issues.push(ADVISED);
  if(checked.call&&!checked.call.blocks.includes('nws'))checked.call.blocks.unshift('nws');
  return {...checked,warnings:[...new Set(known.map(a=>typeof a?.event==='string'?a.event:'Unreadable notice'))].sort()};
}
/** Once out, only the hours still ahead: a forecast built after midnight UTC no longer has the morning, and that is not a failed check. */
export function hoursAhead(trip:TripRow,now:number):TripRow&{from:number;returnMinute:number}{
  const {start,end}=tripHours(trip);
  return {...trip,start_hour:start,end_hour:end,plan:null,returnMinute:returnMinute(trip),from:Math.floor(now/3600000)*3600};
}
/** The safety stop is a check that fails too: it is told, and told again when it is over, whenever that is. */
const unchecked=(a:Assessment)=>a.call?a.call.blocks.includes('unchecked')||a.call.blocks.includes('stopped'):a.status==='unverified';
/**
 * What is worth a message. Until the day-before assessment every change is, as before. After it (`said`), and once the trip is out, only bad news:
 * a warning or entrance restriction it did not have, a check that fails or works again and, before launch, a result that got worse. `previous` is what was last sent.
 */
function news(previous:Checked|null,current:Checked,{final,missed,said,out,only}:{final:boolean;missed:boolean;said:boolean;out:boolean;only:boolean}):string|null{
  const kind=alertDecision(previous,current,{final,missed});
  if(final||missed||!previous)return kind;
  // An assessment stored before the names were kept says only that there was a warning.
  const had=previous.warnings??(previous.issues.includes(ADVISED)?current.warnings:[]);
  if(current.warnings?.some(name=>!had?.includes(name))||current.issues.includes(RESTRICTED)&&!previous.issues.includes(RESTRICTED))return kind??'update';
  // As messageFor has it: while something stays unread, only a further failure is news.
  if(only&&unchecked(current)&&(unchecked(previous)||goneBlind(previous,current)))return goneBlind(previous,current)?kind??'update':null;
  if(!said&&!out||unchecked(previous)!==unchecked(current))return kind;
  return !out&&previous.call&&current.call&&gotWorse(previous.call,current.call)?kind:null;
}
export interface TripForecast {wind:number|null;gust:number|null;sea:number|null}
/** The highest numbers of trips that are not checked yet, for the app: read when asked, never stored or sent. All null: no forecast for that day yet. Null: it can't be read now. */
export async function earlyForecasts(trips:TripRow[],now=Date.now(),feeds:FeedCache=new Map()):Promise<Map<string,TripForecast|null>>{
  const out=new Map<string,TripForecast|null>();
  for(const trip of trips){
    const region=regions[trip.region],span=trip.enabled&&region?tripSpan(trip,region.timezone):null;
    if(!region||!span||now>=span.launch-WATCH_MS)continue;
    const intel=await tripForecast(feeds,region,trip.point),{wind,gust,sea}=assessTrip(trip,region,intel,null,null,now).values;
    out.set(trip.id,[wind,gust,sea].some(finite)||feedAgeMinutes(intel,now)<=180?{wind,gust,sea}:null);
  }
  return out;
}

/** While the trip is out: the write of what its page shows afterwards (server/trip-kept.ts). Null: not out. */
async function keeping(env:Env,trip:TripRow,region:Region,now:number,feeds:FeedCache):Promise<((stored:string|null)=>D1PreparedStatement)|null>{
  const span=tripSpan(trip,region.timezone);
  if(!span||now<span.launch||now>span.end)return null;
  const [intel,zones]=await Promise.all([tripForecast(feeds,region,trip.point),tripZones(env,region,region.forecast_points.find(p=>p.id===trip.point),trip.travel_mode,now,feeds)]);
  const seen:SeenHour[]=[];assessTrip(trip,region,intel,null,null,now,null,null,seen);
  return stored=>db(env).prepare('UPDATE trips SET page_kept=? WHERE id=? AND page_kept IS ?').bind(JSON.stringify(keep(readKept(stored),seen,zones,advisoryWindow(trip,region.timezone),now)),trip.id,stored);
}
/** The same for a member's trip (server/trip-members.ts), which has no retries of these alerts to read. */
export async function keepForPage(env:Env,trip:TripRow,region:Region,now:number,feeds:FeedCache):Promise<void>{
  const along=await keeping(env,trip,region,now,feeds);if(along)await visibleRetries(env,trip,now,along);
}

/**
 * Assess one saved trip and deliver its alert when the decision changed. Safe
 * to run more than once for the same inputs (a retried queue message, the
 * manual job and the queue together): the event id is stable for a given
 * decision and both the event and each delivery are claimed with INSERT OR IGNORE.
 */
export async function checkTrip(env:Env,trip:TripRow,now:number,feeds:FeedCache,spare=()=>true,covered:Covered|null=null):Promise<{outcome:TripOutcome;created:boolean}>{
  if(covered?.cover==='unwatched')return {outcome:'skipped',created:false};
  // Read before the check, so a phone that fails in it waits for the next one. Sent after it, while the run has room: the news of now comes first.
  const region=regions[trip.region],retries=region?await visibleRetries(env,trip,now,await keeping(env,trip,region,now,feeds)):[],result=await checkNow(env,trip,now,feeds,covered);
  for(const event of retries){if(!spare())break;await deliver(env,trip,event,now,true);}
  return result;
}
/** An event that says how the trip stands now, not the day-before message, its report or the end of a watch. */
const AN_ALERT="kind IN ('initial','update','retraction')";
/** SQL: such an event is made only for the trip as this check read it. Bound: its six values, the trip's id, last_assessment and updated_at. */
const NEWS='INSERT OR IGNORE INTO alert_events(id,trip_id,owner,kind,message,created_at) SELECT ?,?,?,?,?,? WHERE EXISTS (SELECT 1 FROM trips WHERE id=? AND enabled=1 AND last_assessment IS ? AND updated_at IS ?)';
/** An open message is joined for as long as its three tries take. An older one is left, and what is true now gets its own. */
const JOIN_MS=3600000;
/** The message was made before he changed the trip. */
const outdated=(trip:TripRow,event:AlertEventRow):boolean=>Boolean(trip.updated_at)&&event.created_at<trip.updated_at!;
async function checkNow(env:Env,trip:TripRow,now:number,feeds:FeedCache,covered:Covered|null,left=2):Promise<{outcome:TripOutcome;created:boolean}>{
  const region=regions[trip.region];if(!region)return {outcome:'skipped',created:false};
  const span=tripSpan(trip,region.timezone);
  if(!span||now<span.launch-WATCH_MS||now>span.end)return {outcome:'skipped',created:false};
  const today=dateInZone(now,region.timezone),tomorrow=plusDays(today,1),only=covered!==null&&warningsAtMost(covered.cover);
  await covered?.begins();
  const hour=localHour(now/1000,region.timezone);
  const finalId=await hash(trip.id+':final');
  const reportId=await hash(trip.id+':missed-final');
  let missed=false;
  if(trip.date<=today&&!trip.final_delivered_at){
    const prior=await db(env).prepare('SELECT * FROM alert_events WHERE id=?').bind(finalId).first<AlertEventRow>();
    // A final still 'pending' (push retrying, or no VAPID pair) gets one more send within its 3 tries;
    // accepted ends the trip's alerts, anything else is reported as a missed day-before assessment.
    // One about the trip as it was before he changed it does not go out, nor one that says "within": that was so the evening before.
    // It was missed, and the report has the trip and the forecast as they are.
    const pending=prior?.status==='pending';
    const sent=pending&&!outdated(trip,prior)&&!promising(prior.message)?await deliver(env,trip,prior,now):'none';
    if(prior&&(sent==='delivered'||await reached(env,prior.id))){
      // It says what was known the evening before. What is new since goes out now: the trip may be over before the next check.
      const close=(event:AlertEventRow)=>db(env).prepare(CLOSE_FINAL+' RETURNING *').bind(new Date(now).toISOString(),trip.id,event.id,event.created_at).first<TripRow>();
      let told=await close(prior);
      // Not closed: it was reported as missed before its answer came. A report that is out closes the trip, one that waits still has to go out.
      const report=told?null:await db(env).prepare("SELECT * FROM alert_events WHERE trip_id=? AND kind='missed-final'").bind(trip.id).first<AlertEventRow>();
      if(report&&['delivered','read'].includes(report.status))told=await close(report);
      // Neither: he removed the trip, or it got new words. The next check reads it again.
      if(!told&&!report)return {outcome:'skipped',created:false};
      // Without its words (a row from before they were stored) there is nothing to compare with, and the next check tells everything.
      const since=told?.last_assessment?await checkNow(env,told,now,feeds,covered):null;
      if(told)return since&&since.outcome!=='unchanged'?since:{outcome:'delivered',created:false};
      missed=report?.status==='pending';
    }
    // Another caller is sending it now: not missed. The next check reads the result.
    if(sent==='in-flight')return {outcome:'skipped',created:false};
    // Due from 6 pm the evening before until midnight. While his cover had ended and the trip had not its turn, nothing was owed.
    const gap=covered?.gap,due=gap&&windowInstants(plusDays(trip.date,-1),region.timezone,18,18)[0]!*1000;
    missed||=!(gap&&gap.to>due!&&gap.from<due!+6*3600000)&&missedFinal(trip,today,region.timezone,prior?.status??null,pending);
  }
  // The day-before assessment, or the report that it was missed, is out; the trip is still checked until it ends.
  const said=Boolean(trip.final_delivered_at)||Boolean(await db(env).prepare("SELECT 1 AS x FROM alert_events WHERE id IN (?,?) AND (status IN ('in-app','delivered','read') OR kind='missed-final' AND status='held') AND (id=? OR NOT EXISTS (SELECT 1 FROM alert_events WHERE id=?))").bind(finalId,reportId,reportId,reportId).first());
  missed=missed&&!said;
  const out=now>=span.launch,final=!said&&trip.date===tomorrow&&hour>=18;
  const [intel,daily,zones,bar]=await inputsOf(env,trip,region,now,feeds);
  let previous:Checked|null=null;try{previous=JSON.parse(trip.last_assessment as string);}catch{}
  // The report that the day-before message was missed did not get out either: they have heard nothing, so the next check tells them everything.
  const arrived=previous?.arrived;
  if(said&&previous?.unsent||arrived&&!previous?.status)previous=null;
  const stop=await stopOf(env,feeds),judged=assess(out?hoursAhead(trip,now):trip,region,intel,daily,zones,bar,arrived??previous,now);
  const whole=stop?withheld(judged):judged,assessment=only?warningsIn(zones.unread?{...whole,alerts_unread:true}:whole):whole;
  // An unreadable stop withholds the result, but is not evidence of a change.
  const comparable=(a:Checked)=>{const safe=stop?.id===null?withheld(a):a;return only?warningsIn(safe):safe;};
  // A late acceptance can require a retraction. Otherwise the outstanding retry still stands.
  const delivered=arrived&&comparable(arrived),slot={final,missed,said,out,only};
  let kind=delivered?news(delivered,assessment,slot):null;
  // No current words, only a delivery for the old watch. Give the edited trip its own update
  // (and event id), even if the forecast is identical. Keep final and retraction priority.
  if(!kind&&delivered&&!previous&&trip.saved_at&&delivered.checked_at<=trip.saved_at)kind='update';
  if(kind&&delivered)previous=delivered;
  else {previous=previous&&comparable(previous);kind=news(previous,assessment,slot);}
  if(!kind)return {outcome:'unchanged',created:false};
  // Chop for some hours or for none is one and the same gap: a message about it that may have got out is tried again, not sent anew.
  // A number that is news by itself (over the limit, or half a foot from the last one said) still makes its own.
  const chop=assessment.values.chop,was=previous?.values?.chop,every=everyChop(assessment);
  const told=every||finite(chop)&&(finite(assessment.chop_limit)&&chop>assessment.chop_limit||finite(was)&&Math.abs(chop-was)>=.5);
  const open=[...openPoints(assessment).filter(point=>point!==CHOP_GAPS),...every?[]:[CHOP_GAPS]];
  const material={status:assessment.status,issues:assessment.issues,values:Object.fromEntries(Object.entries(assessment.values).map(([k,v])=>[k,v===null||k==='chop'&&!told?null:Math.round(v*10)/10])),...(assessment.hazards?.length?{hazards:assessment.hazards}:{}),...(assessment.rules?.length?{rules:assessment.rules}:{}),...(assessment.warnings?{warnings:assessment.warnings}:{}),...(open.length?{open}:{})};
  // Someone who was a member and has to be told everything again (toldNow in trip-members.ts): a free alert from before his last message must not pass for this one.
  const after=trip.last_assessment===null&&scheduled(env,now)?(await db(env).prepare('SELECT MAX(at) AS at FROM trip_message WHERE trip_id=?').bind(trip.id).first<{at:number|null}>())?.at:null;
  const id=await hash(trip.id+':'+(missed?'missed-final':final?'final':kind+':'+(previous?.checked_at||(after?'after '+after:'first'))+':'+JSON.stringify(material)));
  let message=only?warningsMessage(trip,region,whole,assessment,zones,previous,kind):alertMessage(trip,region,assessment,kind);
  const values=[id,trip.id,trip.owner,kind,message,new Date(now).toISOString()];
  const version=trip.updated_at??null;
  // A day-before assessment, or its missed report, may be pushed at a later check with the words it has now: what it says is recorded with it.
  const wording=()=>db(env).prepare('UPDATE trips SET last_assessment=? WHERE id=? AND updated_at IS ? AND EXISTS (SELECT 1 FROM alert_events WHERE id=? AND created_at=? AND message=?)').bind(JSON.stringify({...assessment,unsent:true}),trip.id,version,id,values[5],message);
  // "Missed" is decided here, by what is stored now, in one transaction: with no attempt at the final open or accepted, a pending final
  // is held (deliver() claims nothing for a held event) and the report is written. Otherwise neither happens, so the
  // angler never gets both, whichever caller comes first.
  const insert=missed?(await db(env).batch([
    db(env).prepare("UPDATE alert_events SET status='held' WHERE id=? AND status='pending' AND "+[NO_OPEN_ATTEMPT,NOT_ACCEPTED,FINAL_OPEN].join(' AND ')).bind(finalId,finalId,openSince(),finalId,trip.id,version),
    db(env).prepare("INSERT OR IGNORE INTO alert_events(id,trip_id,owner,kind,message,created_at) SELECT ?,?,?,?,?,? WHERE NOT EXISTS (SELECT 1 FROM alert_events WHERE id=? AND status<>'held') AND "+[NO_OPEN_ATTEMPT,NOT_ACCEPTED,FINAL_OPEN].join(' AND ')).bind(...values,finalId,finalId,openSince(),finalId,trip.id,version),wording()]))?.[1]
    :final?(await db(env).batch([db(env).prepare('INSERT OR IGNORE INTO alert_events(id,trip_id,owner,kind,message,created_at) SELECT ?,?,?,?,?,? WHERE '+FINAL_OPEN).bind(...values,trip.id,version),wording()]))?.[0]
    // Another message of this trip may still be on its way, and the trip doesn't know yet what it says: below.
    :await db(env).prepare(NEWS+" AND NOT EXISTS (SELECT 1 FROM alert_events WHERE trip_id=? AND id<>? AND status='pending' AND ("+AN_ALERT+' OR created_at>?))').bind(...values,trip.id,trip.last_assessment,version,trip.id,id,new Date(now-IN_FLIGHT_MS).toISOString()).run();
  let event=await db(env).prepare('SELECT * FROM alert_events WHERE id=?').bind(id).first<AlertEventRow>();
  let joined=false,created=insert?Boolean(insert.meta.changes):event?.created_at===values[5];
  if(!event&&!final&&!missed){
    // What is no news beside the open message joins it: it waits for its answer, or tries it again. Anything else goes out now, unless that message is the later one.
    const open=await db(env).prepare("SELECT * FROM alert_events WHERE trip_id=? AND status='pending' AND "+AN_ALERT+' ORDER BY created_at DESC,rowid DESC LIMIT 1').bind(trip.id).first<AlertEventRow>();
    if(open&&open.created_at<values[5]!){
      // While the push of the open one has no answer, it may have said already that the trip is no longer within its limits. One that failed has told nobody.
      if(!only&&kind==='retraction'&&!promising(open.message)&&await db(env).prepare("SELECT 1 AS x FROM delivery_receipts WHERE event_id=? AND status='sending'").bind(open.id).first()){kind=values[3]='update';message=values[4]=alertMessage(trip,region,assessment,kind);}
      if(!outdated(trip,open)&&saysSame(open.message,message)&&now-Date.parse(open.created_at)<JOIN_MS){event=open;joined=true;}
      else if((await db(env).prepare(NEWS).bind(...values,trip.id,trip.last_assessment,version).run()).meta.changes){created=true;event=await db(env).prepare('SELECT * FROM alert_events WHERE id=?').bind(id).first<AlertEventRow>();}
    }
  }
  // One about the trip as it was before he changed it doesn't wait for that: this one is news.
  if(event?.status==='held'&&!final&&!missed&&(now-Date.parse(event.created_at)>=REOPEN_MS||outdated(trip,event)))event=await reopen(env,trip,event,message,now);
  // Its words are from before he changed the trip, or a day-before message that no longer says how it is. One that was given up is opened again only for an all-clear that is over.
  const past=(event:AlertEventRow)=>event.message!==message&&((final||missed)&&(event.status==='pending'?!saysSame(event.message,message):promising(event.message)&&!promising(message))||outdated(trip,event));
  if(event&&!joined&&['pending','held'].includes(event.status)&&past(event))event=await reword(env,trip,event,message,values[5]!,final||missed?[wording()]:[]);
  if(!event){
    // Not missed after all: another caller delivered the final, or is sending it now and the next check reads the result.
    if(!final&&!missed){
      // Another check of this trip was faster. If it saw an older state than this one, what this one knows is compared again with what the trip says now.
      const newer=await db(env).prepare('SELECT * FROM trips WHERE id=? AND enabled=1 AND last_assessment IS NOT ? AND updated_at IS ?').bind(trip.id,trip.last_assessment,trip.updated_at??null).first<TripRow>();
      let at=NaN;try{at=Date.parse(JSON.parse(newer!.last_assessment!).checked_at);}catch{}
      return newer&&at<now&&left?checkNow(env,newer,now,feeds,covered,left-1):{outcome:'skipped',created:false};
    }
    const reachedHim=await db(env).prepare("SELECT * FROM alert_events WHERE id=? AND status IN ('delivered','read')").bind(finalId).first<AlertEventRow>();
    if(!reachedHim)return {outcome:'skipped',created:false};
    await closeFinal(env,reachedHim,now).run();
    return {outcome:'delivered',created:false};
  }
  // An older message about the same gap may be the one that goes out: then the trip keeps the chop number that message says, or the last one said before it, not the one of this check.
  const words=JSON.stringify(!joined&&(told||event.message===message)?assessment:{...assessment,values:{...assessment.values,...joined?saidNumbers(event.message):null,chop:saidChop(event.message)??was??null},notes:[...new Set([...assessment.notes??[],CHOP_GAPS])]});
  // Still those words: another caller is sending them, or a later check wrote them. The next check has the answer.
  const old=past(event);
  const sent=event.status==='pending'&&!old?await deliver(env,trip,event,now,false,final||missed?null:{words,sent:assessment.checked_at,was:trip.last_assessment}):'none';
  if(sent==='delivered')return {outcome:'delivered',created};
  if(sent==='stopped'){
    // This check had read that none stands: the trip is checked again right away. Did it know, then another one is at this message.
    const again=stop?null:await db(env).prepare('SELECT * FROM trips WHERE id=? AND enabled=1').bind(trip.id).first<TripRow>();if(!again)return {outcome:'skipped',created};
    feeds.set('stop',safetyStop(env));return checkNow(env,again,now,feeds,covered,left);
  }
  const receipt=await db(env).prepare('SELECT status FROM alert_events WHERE id=?').bind(event.id).first<{status:string}>();
  // Removed in the app, with its trip, while this ran.
  if(!receipt)return {outcome:'skipped',created};
  // Out before this check, and the trip did not record it.
  if((final||missed)&&['delivered','read'].includes(event.status))await closeFinal(env,event,now).run();
  else if(!final&&!missed&&['delivered','read','in-app'].includes(event.status))await db(env).prepare('UPDATE trips SET last_assessment=? WHERE id=? AND last_assessment IS ? AND updated_at IS ?').bind(words,trip.id,trip.last_assessment,version).run();
  if(receipt.status==='in-app')return {outcome:'in_app',created};
  // Delivered by an overlapping caller, which also saves the assessment.
  if(receipt.status==='delivered'||receipt.status==='read')return {outcome:'delivered',created};
  return {outcome:sent==='in-flight'?'skipped':'held',created};
}

function tally(trips:TripRow[],results:{outcome:TripOutcome;created:boolean}[]):Omit<CheckResult,'next_cursor'>{
  const count=(o:TripOutcome)=>results.filter(r=>r.outcome===o).length;
  return {checked:trips.length,changes:results.filter(r=>r.created).length,delivered:count('delivered'),held:count('held'),in_app:count('in_app')};
}

/** SQL: a watch that its owner stopped since the time bound, or cover that has ended, and that he has not been told of. */
const UNTOLD="status='pending' AND (kind='stopped' AND created_at>=? OR kind='ended')";
const untoldSince=(now:number)=>new Date(now-86400000).toISOString();
/** Who has some, 25 at a time in the order of `first`, his oldest one; `after`: the last `first` that is done. */
const untoldOwners=async(env:Env,after:number,now:number)=>scheduled(env,now)?(await db(env).prepare(`SELECT owner,COUNT(*) AS n,MIN(rowid) AS first FROM alert_events WHERE ${UNTOLD} GROUP BY owner HAVING MIN(rowid)>? ORDER BY first LIMIT 25`)
  .bind(untoldSince(now),after).all<{owner:string;n:number;first:number}>()).results:[];
/** What a page of the manual job may ask of the database: the rest is for the request itself and prune. */
const PAGE_QUERIES=RUN_QUERIES-5;
const STOPPED='stopped:';
/** The pages after those of the trips: members are told of a watch they stopped, also when no trip of theirs is left. Someone it fails for counts as held, and the others get theirs. */
async function checkStopped(env:Env,after:number,now:number):Promise<CheckResult>{
  const run=counted(env,PAGE_QUERIES),owners=await untoldOwners(run.env,after,now),feeds:FeedCache=new Map(),mail=!!emailOf(env);let queries=1,held=0,last=after,next=owners.length===25;
  for(const {owner,n,first} of owners){
    // Without email the page is as long as it was: who he is and his rows; then for each, five at most, the link, the row and the answers.
    // What doesn't fit goes on with him on the next page: the ones he has been told of are no longer among his, and the ones that were tried come last.
    let cut=mail?!run.owner():(queries+=2+3*Math.min(n,5))>PAGE_QUERIES&&last!==after;
    if(!cut)try{
      const watch=await memberWatch(run.env,owner,[],now,feeds),room=mail?()=>{const fits=run.notice();cut||=!fits;return fits;}:undefined;
      await watch?.ended(room);
      if(!cut)await watch?.stopped(room);
    }catch{held++;console.error(JSON.stringify({event:'trip_stopped_failed'}));}
    if(cut){next=true;break;}
    last=first;
  }
  await prune(env,now);
  return {...tally([],[]),held,next_cursor:next?STOPPED+last:null};
}



/**
 * One page of 25 due trips after `cursor` (the manual and fallback path: POST /api/jobs/check), or as many as the run has room for once there are members:
 * their trips cost more. The first page reads the bar report. Behind the last one come the watches that members have stopped.
 */
export async function checkTrips(env:Env,cursor=''):Promise<CheckResult>{
  const now=Date.now(),behind=/^stopped:(\d+)$/.exec(cursor);if(behind)return checkStopped(env,Number(behind[1]),now);
  // Member safety checks need the page budget even when no sender is active.
  const run=scheduled(env,now)||emailOf(env)?counted(env,PAGE_QUERIES):null;if(run)env=run.env;
  if(!cursor)await refreshBarReport(env,now);
  const trips=(await db(env).prepare(`SELECT *${run?',(SELECT COUNT(*) FROM subscriptions s WHERE s.owner=trips.owner) AS phones':''} FROM trips WHERE id>? AND ${DUE} ORDER BY id LIMIT 25`).bind(cursor,...dueValues(now)).all<TripRow&{phones?:number}>()).results;
  const feeds:FeedCache=new Map(),results=[],watches=new Map<string,Watch|null>();
  for(const trip of trips){
    if(run&&!watches.has(trip.owner)&&!run.owner())break;
    if(scheduled(env,now)&&!watches.has(trip.owner)){
      const his=await memberWatch(env,trip.owner,trips.filter(t=>t.owner===trip.owner),now,feeds);
      watches.set(trip.owner,his);
      await his?.ended(run?.notice);
    }
    const watch=watches.get(trip.owner),his=watch?.takes(trip)?watch:null;
    if(run&&!run.room(his?0:(trip.phones??0)*2))break;
    if(watch&&!his)await watch.look(trip);
    results.push(await (his?his.check(trip):checkTrip(env,trip,now,feeds,run?()=>run.spare(trip.phones??0):undefined,watch?.covered(trip))));
  }
  await prune(env,now);
  const done=trips.slice(0,results.length);
  return {...tally(done,results),next_cursor:done.length<trips.length||trips.length===25?done.at(-1)?.id??cursor:(await untoldOwners(env,0,now)).length?STOPPED+0:null};
}

/**
 * Where to start; `room`: does a trip of someone with that many phones still fit this run; `spare`: does one more message to them. `next`, set here, is
 * the last trip done when one did not fit.
 */
export interface OwnerPage {after?:string;room?:(phones:number)=>boolean;spare?:(phones:number)=>boolean;/** With email on: does one more "stopped watching" fit; if not, it goes on behind `next`. */ notice?:()=>boolean;next?:string}
/**
 * The due trips of one owner after `page.after` (the queue consumer's unit of work). A trip that fails does not keep the ones behind it from being
 * checked; its error is thrown at the end.
 */
export async function checkOwnerTrips(env:Env,owner:string,now=Date.now(),feeds:FeedCache=new Map(),page:OwnerPage={}):Promise<Omit<CheckResult,'next_cursor'>>{
  let last=page.after??'';
  const trips=await readingStop<TripRow&{phones:number}>(env,feeds,db(env).prepare(`SELECT *,(SELECT COUNT(*) FROM subscriptions s WHERE s.owner=trips.owner) AS phones FROM trips WHERE owner=? AND ${DUE} AND id>? ORDER BY id`)
    .bind(owner,...dueValues(now),last));
  const done:TripRow[]=[],results=[],errors:unknown[]=[],watch=scheduled(env,now)?await memberWatch(env,owner,trips,now,feeds):null;
  // Tell him his cover ended before checking his trips under the new limits.
  if(watch)try{await watch.ended(page.notice??(()=>page.room?.(0)??true));}catch(error){errors.push(error);}
  for(const trip of trips){
    // From its own day on, a day-before message that is still open is tried once more, and then reported as missed: two rounds to every phone.
    const rounds=trip.final_delivered_at||trip.date>utcDay(now)?1:2,his=watch?.takes(trip)?watch:null;
    // A member's phones are read once for all his trips, and what became of them is one write.
    if(page.room&&!page.room(his?0:trip.phones*rounds)){page.next=last;break;}
    last=trip.id;
    try{if(watch&&!his)await watch.look(trip);results.push(await (his?his.check(trip):checkTrip(env,trip,now,feeds,()=>page.spare?.(trip.phones)??true,watch?.covered(trip))));done.push(trip);}catch(error){errors.push(error);}
  }
  if(watch&&page.next===undefined)try{await watch.stopped(()=>{if(!page.notice)return page.room?.(0)??true;const fits=page.notice();if(!fits)page.next=last;return fits;});}catch(error){errors.push(error);}
  if(errors.length)throw errors[0];
  return tally(done,results);
}

/** Owners with due trips, in pages (the cron producer). */
export async function ownersWithDueTrips(env:Env,after='',limit=500,now=Date.now()):Promise<string[]>{
  // Members are told of a watch they stopped, also when no other trip of theirs is due.
  if(scheduled(env,now))return (await db(env).prepare(`SELECT owner FROM (SELECT owner FROM trips WHERE ${DUE} UNION SELECT owner FROM alert_events WHERE ${UNTOLD}) WHERE owner>? ORDER BY owner LIMIT ?`)
    .bind(...dueValues(now),untoldSince(now),after,limit).all<{owner:string}>()).results.map(r=>r.owner);
  return (await db(env).prepare(`SELECT DISTINCT owner FROM trips WHERE ${DUE} AND owner>? ORDER BY owner LIMIT ?`).bind(...dueValues(now),after,limit).all<{owner:string}>()).results.map(r=>r.owner);
}
