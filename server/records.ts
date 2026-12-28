// What we keep of a trip, for how long, and what goes when a trip or an account is deleted (K-10, PRODUCT 13.1).
//
// A record is what we told somebody about a trip: the trip's facts, its stored assessment, its messages and their receipts. It stays four
// calendar years after the trip's date, if the trip was saved or last changed by an account that had ticked the terms (trips.terms_version,
// written with the trip) and was checked at least once. Every other trip goes 90 days after its date, as its owner was told.
//
// While its trip is in the owner's list a record stays where it is. Once the trip or the account is deleted it moves to `kept_records`, which no
// page, count or job reads: only this file, the owner's own export, and the admin's incident hold, which looks a trip id up there. The boat's
// name, notes, private spots, the trip page's id and the push address or its hash never move. The trip's own number does: a claim or a hold needs it, and
// only the person has it, from his export. An attempt at a message that is tried again is kept there at once (keepAttempt), of every trip, as long as
// that is in the list. Whether it stays longer is decided when the trip goes.
//
// EVERY NEW TABLE goes in one of these lists, or tests/test_records.mjs fails:
//   TRIP_RECORDS       alert events and receipts moved together; `at` has to be an ISO time
//   ACCOUNT_RECORDS    proof kept under the closed account's random id by the generic four-year rule
//   OWN_RULES          tables with separate handling, not inputs to the generic copy/delete loops
//   GOES_WITH_ACCOUNT  everything else that is somebody's. Its INSERT asks in the same statement whether the account is still there (THERE)
//   NOTHING_OF_AN_ACCOUNT  the rest, each with the reason
import {forgetEmail} from './email-sign-in.ts';
import {closePlans} from './plans.ts';
import {forgetNews} from './port-news.ts';
import {forgetWeekend} from './weekend.ts';
import type {Condition} from './trip-page.ts';

type Statement=D1PreparedStatement;
/**
 * `from`: the table as x, joined to what gives its trip, owner and time. `keep`: what is kept, by name, as SQL. `proves`: SQL, this row shows
 * that the trip was checked or its owner was told something.
 */
interface TripRecord {table:string;from:string;trip:string;owner:string;at:string;keep:Record<string,string>;proves?:string}
const plain=(...columns:string[]):Record<string,string>=>Object.fromEntries(columns.map(c=>[c,'x.'+c]));
/**
 * SQL: a message without the boat's name, whatever it was when the message was written. x is alert_events. The name can hold anything but a line break, also our own
 * separator, so it is everything between "Boat: " and the last " ·" of that line (server/alert-policy.ts alertMessage); a line without one goes whole.
 */
const NAMELESS=`(SELECT CASE WHEN p=0 THEN substr(w,2) ELSE substr(substr(w,1,p)||'Boat: saved boat'||CASE WHEN instr(line,' ·')=0 THEN '' ELSE ' ·'||substr(line,length(rtrim(line,replace(line,'·','')))+1) END||substr(w,p+1+length(line)),2) END`
  +` FROM (SELECT w,p,substr(w,p+1,instr(substr(w,p+1)||char(10),char(10))-1) AS line FROM (SELECT char(10)||x.message AS w,instr(char(10)||x.message,char(10)||'Boat: ') AS p)))`;
const memberTime="strftime('%Y-%m-%dT%H:%M:%fZ',x.at/1000.0,'unixepoch')";
/** In this order they are copied, and in the reverse order deleted: a row that hangs on another comes after it. */
export const TRIP_RECORDS:readonly TripRecord[]=[
  {table:'alert_events',from:'alert_events x',trip:'x.trip_id',owner:'x.owner',at:'x.created_at',keep:{...plain('id','kind'),message:NAMELESS,...plain('created_at','status','delivered_at')},proves:"x.kind<>'stopped'"},
  // Not its id and not the subscription's: both are made from the push address.
  {table:'delivery_receipts',from:'delivery_receipts x JOIN alert_events e ON e.id=x.event_id',trip:'e.trip_id',owner:'e.owner',at:'e.created_at',keep:plain('event_id','status','attempt_at','http_status')},
  // One member attempt per row. Keep its assessment and outcomes, not the routing key, provider ids or raw payload.
  {table:'trip_message',from:'trip_message x',trip:'x.trip_id',owner:'x.owner',at:memberTime,
    keep:{...plain('kind','try','push','email','text','segments'),at:memberTime,assessment:"CASE WHEN json_valid(x.found) THEN json_extract(x.found,'$.assessment') END"},
    proves:"x.kind NOT IN ('stopped','ended','missed')"},
];
/** They stay in their own table under the closed account's random id; `closed` is the day it closed. Not the time: that could lead back to the person. */
export const ACCOUNT_RECORDS:readonly {table:string;account:string;closed:string}[]=[{table:'terms_acceptance',account:'account',closed:'closed_at'}];
/** What goes four years after its account closed. What a buyer agreed to gets its random id in closePlans (plans.ts), with the order, so it isn't in the list above. */
const GO_AFTER_FOUR=[...ACCOUNT_RECORDS,{table:'plan_consent',account:'account',closed:'closed_at'}];
/** Table to its column with the account's id. Gone at once when the account is deleted. */
export const GOES_WITH_ACCOUNT:Readonly<Record<string,string>>={subscriptions:'owner',comfort_feedback:'owner',catch_log:'owner',saved_spots:'owner',
  email_links:'user_id',account_email:'user_id',passkeys:'user_id',sessions:'user_id',auth_challenges:'user_id',users:'id'};
/** SQL: the account whose id is bound is still there. In the INSERT itself: a request that began before the account was deleted may write after it. */
export const THERE='EXISTS (SELECT 1 FROM users WHERE id=?)';
/** Table to why no deletion of an account has to touch it. */
export const NOTHING_OF_AN_ACCOUNT:Readonly<Record<string,string>>={
  request_limits:'counters under a hash of caller and time; gone within two days',job_state:'the state of our own jobs',bar_reports:"the Coast Guard's public reports",
  ...Object.fromEntries(['contacts','boats','crew','messages','media','reports','report_edits','trip_outcomes'].map(name=>['advisor_'+name,'people who text or chat, without an account; FORGET ME deletes theirs'])),
  ...Object.fromEntries(['reviews','review_events','rules','posts'].map(name=>['advisor_'+name,'our own work on the advisor, with the id of the admin who decided'])),
  advisor_daily_answers:'one public answer per port and day',advisor_post_stats:'numbers of our own posts',
  ...Object.fromEntries(['operators','vessels','vessel_facts','aliases','offerings','departures','changes'].map(name=>['fleet_'+name,'charter businesses and their boats, from public sources'])),
  ...Object.fromEntries(['ais_watch','trips','segments','events','aggregates','trip_reports'].map(name=>['fleet_'+name,'charter boats as public AIS shows them; no trip of an account'])),
  ...Object.fromEntries(['reviews','outreach','segment_labels'].map(name=>['fleet_'+name,'our own work on the fleet, with the id of the admin who did it'])),
  ...Object.fromEntries(['link_clicks','runs','ais_hours'].map(name=>['fleet_'+name,'counts, nobody named'])),
  email_restore:'restore checkpoint for the mail service',email_sweep:'per-stream mail processing cursors',
  safety_stop:'operator safety stops, never deleted',safety_check:'safety evidence by trip id, never deleted',
  safety_test:'operator restart tests, not a skipper subscription',plan_stop:'service-wide stop set by an admin',
  billing_stop:'restore barrier for all billing writes',billing_turn:'worker progress across billing rounds',
  score_day:'daily costs and time',visit_total:'aggregate visits by page and device class',visit_way:'aggregate counts by referral channel',
  weekend_text:'shared weekly copy by port, not the recipients',
  truth_checks:'daily forecast checks and operator review',
};
/** Inventory only. These tables follow their domain's rules rather than a common owner-column operation. */
export const OWN_RULES:readonly string[]=[
  'trips','kept_records','incident_holds',
  // deleteAccount removes these by owner, even when the trip itself is already gone.
  'trip_remedy','free_trip','offer_answer',
  // forgetNews uses the address before forgetEmail; forgetWeekend separates consent from sends.
  'port_news','weekend_email','weekend_sent',
  // closePlans reassigns orders and consents, removes messages, lapse state and order links.
  'plan_order','plan_consent','plan_message','plan_lapse','plan_link',
  // Billing reconciles by order and charge, including refunds after closure.
  'billing_item','billing_refund','billing_dispute','billing_news','billing_off',
  // Mail delivery and suppression follow the message and address hash, not the login.
  'email','email_bounce','email_stop','email_stopped_by',
  // Vessel requests, erasures and holds have a separate lifecycle from account closure.
  'fleet_page_requests','fleet_do_not_collect','fleet_erasure_jobs','fleet_erasures','fleet_legal_holds',
];

/** SQL: an object of these columns. D1 allows 32 arguments to a function, so 16 names. */
export function object(columns:Record<string,string>):string{
  const list=Object.entries(columns);if(list.length>16)throw Error('more than 16 names in one JSON object: D1 refuses it');
  return `json_object(${list.map(([name,sql])=>`'${name}',${sql}`).join(',')})`;
}
const from=(t:string,...columns:string[]):Record<string,string>=>Object.fromEntries(columns.map(c=>[c,`${t}.${c}`]));
/** The boat's own factors are part of the limits: they made the chop limit the assessment was judged by. */
const FACTS=(t:string)=>object({...from(t,'region','point','date','start_hour','end_hour'),depart:PLAN(t,'$.window.depart'),return_by:PLAN(t,'$.window.return_by'),
  ...from(t,'wind_limit','gust_limit','sea_limit','boat_sea','boat_wind','boat_chop_period','boat_length_ft','travel_mode')});
const CHECKS=(t:string)=>object(from(t,'terms_version','enabled','status','created_at','updated_at','final_delivered_at','last_assessment','page_kept'));
const PLAN=(t:string,path:string)=>`CASE WHEN json_valid(${t}.plan) THEN json_extract(${t}.plan,'${path}') END`;

/** SQL: an incident hold stands on this trip or this account. */
const HELD=(trip:string,account:string)=>`EXISTS (SELECT 1 FROM incident_holds h WHERE h.lifted_at IS NULL AND (h.trip_id=${trip} OR h.account=${account}))`;
const CHECKED=(t:string)=>`(${[`${t}.last_assessment IS NOT NULL`,`${t}.page_kept IS NOT NULL`,`${t}.final_delivered_at IS NOT NULL`,
  ...TRIP_RECORDS.filter(r=>r.proves).map(r=>`EXISTS (SELECT 1 FROM ${r.from} WHERE ${r.owner}=${t}.owner AND ${r.trip}=${t}.id AND ${r.proves})`)].join(' OR ')})`;
const RECORD=(t:string)=>`(${t}.terms_version IS NOT NULL AND ${CHECKED(t)})`;
/** SQL: deleting this trip leaves its record. The app says so before (GET /api/trips), and the deletion wants it confirmed. */
export const STAYS=(t:string)=>`(${RECORD(t)} OR ${HELD(t+'.id',t+'.owner')})`;
/** SQL: the terms the owner of this row of `trips` had ticked, for whatever saves or changes a trip. A fact once written stays. */
export const TERMS_NOW='COALESCE((SELECT a.version FROM terms_acceptance a WHERE a.account=trips.owner ORDER BY a.accepted_at DESC LIMIT 1),terms_version)';

const NEW_ID='lower(hex(randomblob(16)))';
const KEEP_UNTIL=(t:string)=>`date(${t}.date,CASE WHEN ${RECORD(t)} THEN '+4 years' ELSE '+90 days' END)`;
const kept=(trip:string)=>`(SELECT k.keep_until FROM kept_records k WHERE k.source='trips' AND k.trip_id=${trip})`;
// A stop still owed stays live, not also in the archive. Apply the same filter to both halves of the move.
function moving(r:TripRecord,untold:boolean,trip:string|null):string{
  if(untold&&r.table==='alert_events')return " AND NOT (x.kind='stopped' AND x.status='pending')";
  // On removal, keep operational rows for retries and the monthly text cap until cleanup.
  // Legacy member history without a retained trip still goes with the account, not into the archive.
  if(trip!==null&&r.table==='trip_message')return ` AND ${kept(r.trip)} IS NOT NULL AND x.kind<>'stopped' AND x.sending IS NULL AND COALESCE(x.text,'') NOT IN ('open','accepted')`;
  return '';
}
/** Copies what stays of one trip, or of all the owner's, to kept_records under `account`. Before anything of them is deleted. */
function keepTrips(d:D1Database,owner:string,account:string,trip:string|null,untold=false,when?:Condition):Statement[]{
  const one=(id:string)=>trip===null?'':` AND ${id}=?`+(when?` AND ${when.sql}`:''),ids=trip===null?[]:[trip,...when?.values??[]];
  return [d.prepare(`INSERT INTO kept_records(id,account,trip_id,source,body,keep_until) SELECT ${NEW_ID},?,t.id,'trips',json_object('trip',json(${FACTS('t')}),'checks',json(${CHECKS('t')})),`
      +`${KEEP_UNTIL('t')} FROM trips t WHERE t.owner=?${one('t.id')} AND ${STAYS('t')}`).bind(account,owner,...ids),
    ...TRIP_RECORDS.map(r=>d.prepare(`INSERT INTO kept_records(id,account,trip_id,source,body,keep_until) SELECT ${NEW_ID},?,${r.trip},'${r.table}',${object(r.keep)},COALESCE(${kept(r.trip)},date(${r.at},'+90 days'))`
      +` FROM ${r.from} WHERE ${r.owner}=?${one(r.trip)}${moving(r,untold,trip)} AND (${kept(r.trip)} IS NOT NULL OR ${HELD(r.trip,r.owner)})`).bind(account,owner,...ids)),
    // Earlier attempts at its messages (keepAttempt) stay or go with the trip.
    d.prepare(`DELETE FROM kept_records WHERE account=?${one('trip_id')} AND EXISTS (SELECT 1 FROM trips t WHERE t.id=kept_records.trip_id AND NOT ${STAYS('t')})`).bind(owner,...ids),
    d.prepare(`UPDATE kept_records AS x SET keep_until=${kept('x.trip_id')} WHERE x.account=?${one('x.trip_id')} AND EXISTS (SELECT 1 FROM trips t WHERE t.id=x.trip_id)`).bind(owner,...ids)];
}
/** A failed message is about to be tried again with new words and a new time (server/trips.ts reopen): the message as it was and its receipts, of any trip: it may become a record yet. In the same batch, before. `when`: SQL, that will happen. */
export const keepAttempt=(d:D1Database,event:string,when:string,...bound:(string|null)[]):Statement[]=>([['alert_events','x.id'],['delivery_receipts','x.event_id']] as const).map(([table,id])=>{
  const r=TRIP_RECORDS.find(record=>record.table===table)!;
  return d.prepare(`INSERT INTO kept_records(id,account,trip_id,source,body,keep_until) SELECT ${NEW_ID},t.owner,t.id,'${table}',${object(r.keep)},${KEEP_UNTIL('t')} FROM ${r.from} JOIN trips t ON t.id=${r.trip} AND t.owner=${r.owner} WHERE ${id}=? AND ${when}`).bind(event,...bound);
});
/**
 * An answer that comes back after its trip or account was deleted, or after its message was tried again, goes into the kept record. After the write to the original or in one batch
 * with it, and only if that attempt is there no more. Nothing made from the push address: the attempt is found by its message and its time, and of two alike it doesn't matter which one.
 */
export const lateReceipt=(d:D1Database,receipt:string,event:{id:string;trip_id:string},attemptAt:string,status:string,httpStatus:number|null):Statement=>
  d.prepare("UPDATE kept_records SET body=json_set(body,'$.status',?,'$.http_status',?) WHERE rowid=(SELECT rowid FROM kept_records WHERE trip_id=? AND source='delivery_receipts' AND json_extract(body,'$.event_id')=? AND json_extract(body,'$.attempt_at')=? AND json_extract(body,'$.status')='sending' LIMIT 1) AND NOT EXISTS (SELECT 1 FROM delivery_receipts WHERE id=? AND attempt_at=?)")
    .bind(status,httpStatus,event.trip_id,event.id,attemptAt,receipt,attemptAt);
/** A message that was given up before its yes came did arrive. Not a day-before one or the report that it was missed (as DELIVERED in server/trips.ts): only the receipt says yes. */
export const lateEvent=(d:D1Database,event:{id:string;trip_id:string;created_at:string},status:'delivered'|'read',at:string):Statement=>
  d.prepare("UPDATE kept_records SET body=json_set(body,'$.status',?,'$.delivered_at',COALESCE(json_extract(body,'$.delivered_at'),?)) WHERE trip_id=? AND source='alert_events' AND json_extract(body,'$.id')=? AND json_extract(body,'$.created_at')=? AND (json_extract(body,'$.status') NOT IN ('read','delivered') AND NOT (json_extract(body,'$.status')='held' AND json_extract(body,'$.kind') IN ('final','missed-final')) OR ?='read') AND NOT EXISTS (SELECT 1 FROM alert_events WHERE id=? AND created_at=?)")
    .bind(status,at,event.trip_id,event.id,event.created_at,status,event.id,event.created_at);
/** SQL: when the push that brought this message was sent: the first one with a yes, and not one after he had it, which only says that there is news. */
const SENT=(receipts:string,at:string,until:string)=>`(SELECT MIN(${at}) FROM ${receipts} AND ${at}<=${until})`;
const IN=(t:string,name:string)=>`json_extract(${t}.body,'$.${name}')`;
/**
 * The messages of a trip in his list that reached him, also an attempt whose yes came after it was tried again. The one that was sent last comes first: that
 * one stands on his phone, whenever its answer came. `went_out`: when it was sent, or was put in the app if nobody was pushed.
 */
export const toldMessages=async(d:D1Database,owner:string,trip:string)=>(await d.prepare(`SELECT kind,message,created_at AS made,COALESCE(${SENT("delivery_receipts r WHERE r.event_id=e.id AND r.status='accepted'",'r.attempt_at','e.delivered_at')},CASE WHEN status='delivered' THEN delivered_at END,created_at) AS went_out,1 AS open,rowid AS n`
  +" FROM alert_events e WHERE owner=? AND trip_id=? AND kind<>'stopped' AND status IN ('delivered','read','in-app')"
  +` UNION ALL SELECT ${IN('k','kind')},${IN('k','message')},${IN('k','created_at')},COALESCE(${SENT(`kept_records r WHERE r.trip_id=k.trip_id AND r.source='delivery_receipts' AND ${IN('r','event_id')}=${IN('k','id')} AND ${IN('r','status')}='accepted' AND ${IN('r','attempt_at')}>=${IN('k','created_at')}`,IN('r','attempt_at'),IN('k','delivered_at'))},${IN('k','created_at')}),0,rowid`
  +` FROM kept_records k WHERE account=? AND trip_id=? AND source='alert_events' AND ${IN('k','kind')}<>'stopped' AND ${IN('k','status')} IN ('delivered','read') ORDER BY went_out DESC,made DESC,open DESC,n DESC`)
  .bind(owner,trip,owner,trip).all<{kind:string;message:string;made:string;went_out:string}>()).results;
const dropRecords=(d:D1Database,owner:string,trip:string|null,untold=false,when?:Condition):Statement[]=>[...TRIP_RECORDS].reverse().map(r=>
  d.prepare(`DELETE FROM ${r.table} WHERE rowid IN (SELECT x.rowid FROM ${r.from} WHERE ${r.owner}=?${trip===null?'':` AND ${r.trip}=?`}${moving(r,untold,trip)})`+(when?` AND ${when.sql}`:'')).bind(owner,...trip===null?[]:[trip],...when?.values??[]));

/** False, and nothing is deleted: something stays (`leaves`, SQL) and he hasn't confirmed it. The app then asks him (web/app/TripAlerts.tsx). */
async function unlessItStays(d:D1Database,confirmed:boolean,leaves:string,bound:string[],change:Statement[]):Promise<boolean>{
  if(confirmed){await d.batch(change);return true;}
  const stays=()=>d.prepare(`SELECT 1 AS x WHERE ${leaves}`).bind(...bound).first();
  if(await stays())return false;
  // Again in the transaction: the trip may be checked at this moment. json() of what isn't JSON is an error, and that undoes the batch.
  try{await d.batch([d.prepare(`SELECT CASE WHEN ${leaves} THEN json('a record stays') END`).bind(...bound),...change]);return true;}
  catch(error){if(await stays())return false;throw error;}
}
/** For replacement every write, including the supplied stop, depends on the new trip being in. */
export function tripRemoval(d:D1Database,owner:string,trip:string,stopped:Statement|null,untold:boolean,when?:Condition):Statement[]{
  const run=(sql:string)=>d.prepare(sql+(when?` AND ${when.sql}`:'')).bind(trip,owner,...when?.values??[]);
  return [...keepTrips(d,owner,owner,trip,untold,when),...dropRecords(d,owner,trip,untold,when),...stopped?[stopped]:[],
    run('UPDATE catch_log SET trip_id=NULL WHERE trip_id=? AND owner=?'),run('DELETE FROM trips WHERE id=? AND owner=?')];
}
/**
 * One trip leaves its owner's list and its watch ends. Checked: its record stays. Never checked: nothing stays. `stopped`: the message that the watch
 * ended (server/trip-page.ts). A new stop or one still owed waits in alert_events until cleanup or account closure.
 */
export const deleteTrip=(d:D1Database,owner:string,trip:string,stopped:Statement|null,confirmed:boolean,untold:boolean):Promise<boolean>=>unlessItStays(d,confirmed,`EXISTS (SELECT 1 FROM trips t WHERE t.id=? AND t.owner=? AND ${STAYS('t')})`,[trip,owner],tripRemoval(d,owner,trip,stopped,untold));

/** The account closes, in one transaction: what stays goes under one random id, the same in every table and written nowhere beside the account's own. */
export function deleteAccount(d:D1Database,owner:string,confirmed:boolean,{closed,same,now}:{closed:string;same:Statement;now:number}):Promise<boolean>{
  const day=new Date(now).toISOString().slice(0,10);
  const leaves=[`trips t WHERE t.owner=? AND ${STAYS('t')}`,'kept_records k WHERE k.account=? AND NOT EXISTS (SELECT 1 FROM trips t WHERE t.id=k.trip_id)','incident_holds WHERE account=? AND lifted_at IS NULL',...ACCOUNT_RECORDS.map(r=>`${r.table} WHERE ${r.account}=?`)];
  // Check the plan snapshot before the first write. Copy records before removing trip data or the address.
  return unlessItStays(d,confirmed,leaves.map(from=>`EXISTS (SELECT 1 FROM ${from})`).join(' OR '),leaves.map(()=>owner),[same,...keepTrips(d,owner,closed,null),d.prepare('UPDATE kept_records SET account=? WHERE account=?').bind(closed,owner),
    ...ACCOUNT_RECORDS.map(r=>d.prepare(`UPDATE ${r.table} SET ${r.account}=?,${r.closed}=? WHERE ${r.account}=?`).bind(closed,day,owner)),
    d.prepare('UPDATE incident_holds SET account=? WHERE account=?').bind(closed,owner),
    ...closePlans(d,owner,now,closed),forgetNews(d,owner),...forgetWeekend(d,owner,now),
    ...['trip_remedy','free_trip','offer_answer'].map(table=>d.prepare(`DELETE FROM ${table} WHERE owner=?`).bind(owner)),
    ...dropRecords(d,owner,null),d.prepare('DELETE FROM trips WHERE owner=?').bind(owner),
    ...forgetEmail(d,owner),...Object.entries(GOES_WITH_ACCOUNT).map(([table,column])=>d.prepare(`DELETE FROM ${table} WHERE ${column}=?`).bind(owner))]);
}

/** The part of the cleanup that is about trips and records (server/trips.ts prune). It leaves alone whatever an incident hold stands on. */
export function pruneRecords(d:D1Database,now:number):Statement[]{
  const cutoff=new Date(now-90*86400000).toISOString(),day=cutoff.slice(0,10),today=new Date(now).toISOString().slice(0,10),four=new Date(now);
  four.setUTCFullYear(four.getUTCFullYear()-4);
  const young=(t:string)=>`(${RECORD(t)} AND date(${t}.date,'+4 years')>=?)`;
  const over=(t:string)=>`${t}.date<? AND NOT ${HELD(t+'.id',t+'.owner')} AND NOT ${young(t)}`;
  // What isn't a record goes after 90 days as before: the boat's name, the private spots with their notes, the legs and the exports.
  const bare="CASE WHEN json_valid(plan) AND json_extract(plan,'$.window') IS NOT NULL THEN json_object('spots',json('[]'),'legs',json('[]'),'window',json(json_extract(plan,'$.window')),'exports',json('[]')) END";
  return [
    d.prepare(`UPDATE alert_events AS x SET message=${NAMELESS} WHERE x.trip_id IN (SELECT t.id FROM trips t WHERE t.date<? AND NOT ${HELD('t.id','t.owner')}) AND x.message<>${NAMELESS}`).bind(day),
    d.prepare(`UPDATE trips SET boat_name=NULL,plan=${bare} WHERE date<? AND (boat_name IS NOT NULL OR plan IS NOT ${bare}) AND NOT ${HELD('trips.id','trips.owner')}`).bind(day),
    // A message that came after its trip was deleted (the one that its watch ended) joins the trip's record.
    ...TRIP_RECORDS.map(r=>d.prepare(`INSERT INTO kept_records(id,account,trip_id,source,body,keep_until) SELECT ${NEW_ID},${r.owner},${r.trip},'${r.table}',${object(r.keep)},${kept(r.trip)}`
      +` FROM ${r.from} WHERE ${r.at}<? AND ${kept(r.trip)} IS NOT NULL AND NOT ${HELD(r.trip,r.owner)}`).bind(cutoff)),
    ...[...TRIP_RECORDS].reverse().map(r=>d.prepare(`DELETE FROM ${r.table} WHERE rowid IN (SELECT x.rowid FROM ${r.from} WHERE ${r.at}<? AND NOT ${HELD(r.trip,r.owner)}`
      +(r.table==='trip_message'?` AND (${kept(r.trip)} IS NOT NULL OR EXISTS (SELECT 1 FROM trips t WHERE t.id=${r.trip}))`:'')
      +` AND NOT EXISTS (SELECT 1 FROM trips t WHERE t.id=${r.trip} AND ${young('t')}))`).bind(cutoff,today)),
    d.prepare(`UPDATE catch_log SET trip_id=NULL WHERE EXISTS (SELECT 1 FROM trips WHERE trips.id=catch_log.trip_id AND trips.owner=catch_log.owner AND ${over('trips')})`).bind(day,today),
    d.prepare(`DELETE FROM trips WHERE ${over('trips')}`).bind(day,today),
    // An earlier attempt at a message stays as long as its trip is in the list.
    d.prepare(`DELETE FROM kept_records WHERE keep_until<? AND NOT ${HELD('kept_records.trip_id','kept_records.account')} AND NOT EXISTS (SELECT 1 FROM trips t WHERE t.id=kept_records.trip_id)`).bind(today),
    // Proof about a closed account also waits for a hold on one of its trips.
    ...GO_AFTER_FOUR.map(r=>d.prepare(`DELETE FROM ${r.table} WHERE ${r.closed}<? AND NOT EXISTS (SELECT 1 FROM incident_holds h WHERE h.lifted_at IS NULL AND (h.account=${r.table}.${r.account} OR h.trip_id IN (SELECT k.trip_id FROM kept_records k WHERE k.account=${r.table}.${r.account})))`).bind(four.toISOString().slice(0,10))),
    // A lifted hold goes with the last thing it was about.
    d.prepare('DELETE FROM incident_holds WHERE lifted_at IS NOT NULL AND NOT EXISTS (SELECT 1 FROM trips WHERE id=trip_id) AND NOT EXISTS (SELECT 1 FROM kept_records k WHERE k.trip_id=incident_holds.trip_id OR k.account=incident_holds.account)'
      +GO_AFTER_FOUR.map(r=>` AND NOT EXISTS (SELECT 1 FROM ${r.table} WHERE ${r.table}.${r.account}=incident_holds.account)`).join('')+' AND NOT EXISTS (SELECT 1 FROM users WHERE users.id=incident_holds.account)'),
  ];
}

/** What the owner's export adds: the receipts of the trips in his list, the records of trips he deleted, and earlier attempts at messages. */
export async function exportRecords(d:D1Database,owner:string){
  const receipts=TRIP_RECORDS.find(r=>r.table==='delivery_receipts')!;
  const attempts=TRIP_RECORDS.find(r=>r.table==='trip_message')!;
  const messages=(await d.prepare(`SELECT x.trip_id,${object(attempts.keep)} AS body FROM trip_message x WHERE x.owner=? ORDER BY x.at,x.rowid`)
    .bind(owner).all<{trip_id:string;body:string}>()).results;
  return {receipts:(await d.prepare(`SELECT ${Object.entries(receipts.keep).map(([name,sql])=>`${sql} AS ${name}`).join(',')} FROM ${receipts.from} WHERE ${receipts.owner}=? ORDER BY x.attempt_at`).bind(owner).all()).results,
    ...(messages.length?{trip_messages:messages.map(({trip_id,body})=>({trip_id,...JSON.parse(body) as object}))}:{}),
    records:(await d.prepare('SELECT trip_id,source,keep_until,body FROM kept_records WHERE account=? ORDER BY rowid').bind(owner).all<{trip_id:string;source:string;keep_until:string;body:string}>()).results
      .map(({body,...row})=>({...row,...JSON.parse(body) as object}))};
}
