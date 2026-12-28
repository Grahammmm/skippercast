// The trips of members: what trip-schedule.ts decides is written down, sent and written down again. Everyone else keeps the free alerts (trips.ts).
//
// One row in trip_message is one try at one message. It is written, every way `open`, before anything is sent. Its id is made of the message's key and the
// number of the try, and it is only written while the trip has as many rows as this check has read: of two checks at once, one sends. Where a run can stop:
//   before the row             nothing went and nothing is written; the next check decides again
//   after the row, any time    it stands as open and `sending`; for half an hour nobody sends it again, then the next check tries once more, an apology
//     until the answers        too. What is owed for it was written with its first row, and stays one
//   after the answers          all is written in one transaction; the next check knows what arrived. An apology that is open now is never sent again
// A message that its check decides not to send after all (its minute is over) has a row without any way: no try, and the next check decides anew at once.
// A push tried again carries the same tag, so the phone shows it once.
// For its first minute a row that is `sending` belongs to the check that wrote it: no other one decides anything for that trip (leave), and after it
// that check hands nothing over any more. So an older message never follows a newer one.
import {assess,hoursAhead,inputsOf,keepForPage,phoneGone,pushConfigured,sendPush,tripSpan} from './trips.ts';
import type {FeedCache,TripOutcome} from './trips.ts';
import {advisoryWindow,dateInZone,finite,localHour,saidResult,tripTimes,withheld} from './alert-policy.ts';
import type {Assessment,SeenHour} from './alert-policy.ts';
import {tripSchedule,WATCH_MS} from './trip-schedule.ts';
import type {Channel,Check,Due,Outcome,Sent} from './trip-schedule.ts';
import type {Found,MessageKind,TripState} from './trip-message.ts';
import {buoyReading,pageAddress,tripPageLink,WENT_OUT} from './trip-page.ts';
import {warningsOf} from './trip-kept.ts';
import {begin,coverOf,memberFrom,owedSince,personOf,waysFor} from './cover.ts';
import type {Cover,Gap,Person} from './cover.ts';
import {HAS_COVER} from './coverage.ts';
import {emailOf,plugs} from './trip-plugs.ts';
import {CHECK_ROWS,NO_STOP,notMade,promised,safetyChecks,standing,stopOf,toldLast} from './trip-safety.ts';
import type {CheckRow,Stop} from './trip-safety.ts';

import type {Answer,Sender,TripMember} from './trip-plugs.ts';
import {regions} from './config.ts';
import {db,hash} from './http.ts';
import {promises} from './trip-call.ts';
import {nextDay,usesMorroBayEntrance} from '../web/trip-form.ts';
import type {Env} from './env.ts';
import type {Region,SubscriptionRow,TripRow} from './types.ts';

const TITLE='SkipperCast trip update',PACIFIC='America/Los_Angeles',DAY_MS=86400000,SLOT_MS=15*60000;
interface MessageRow {trip_id:string;key:string;kind:MessageKind;at:number;push:Outcome|null;email:Outcome|null;text:Outcome|null;segments:number;found:string|null;sending:number|null}
/** A watch that was stopped, from the record server/trip-page.ts leaves. `trip`: null when the trip was removed. */
interface StoppedRow {event:string;trip_id:string;message:string;created_at:string;trip:string|null;page_id:string|null}
type Checked={outcome:TripOutcome;created:boolean};
export interface Watch {look(trip:TripRow):Promise<boolean>}
export interface Watch {/** This trip goes by the schedule. Any other one keeps the free alerts, as `covered` says. */ takes(trip:TripRow):boolean; covered(trip:TripRow):Covered; /** One trip of his, by the schedule. */ check(trip:TripRow):Promise<Checked>; /** "We've stopped watching", for each watch he ended. */ stopped(room?:()=>boolean):Promise<void>; /** "We're no longer checking your limits", for each trip that was ahead when his cover ended (cover-end.ts). Before anything else is said of them. */ ended(room?:()=>boolean):Promise<void>}

/** What the free alerts have to know of a trip. */
export interface Covered {cover:Cover; /** His cover had ended and this trip had not its turn: what was due then was not owed. */ gap:Gap|null; /** Its first check is about to say something. */ begins():Promise<void>}

const channelsOf=({push,email,text}:Record<Channel,Outcome|null>):Sent['channels']=>({...push?{push}:{},...email?{email}:{},...text?{text}:{}});
const sentOf=(r:MessageRow):Sent=>({trip:r.trip_id,key:r.key,kind:r.kind,at:r.at,segments:r.segments,sending:r.sending,found:JSON.parse(r.found??'null') as Found,
  channels:channelsOf(r)});
const went=(state:Outcome|null|undefined)=>state==='accepted'||state==='open';
/**
 * What a member was told last (`last_assessment`) and whether the day-before message is out (`final_delivered_at`), worked out from the rows as they stand. This is
 * the only place that writes the two for a member: whoever changes a row, or the trip, runs it in the same transaction, in whatever order they come. The free
 * alerts (trips.ts) write them for everybody else and go on from here when he stops being a member.
 *
 * A message arrived when a way accepted it, or when a sender was called, could not say, and that is written down. Then
 *   told last        the newest message that arrived, made for the trip as it is now (`saved_at`), unless a free alert went out after it: then what that one wrote stays.
 *                    Words of a message that doesn't count (it failed later, or the trip was changed) never stay: he counts as not told, and is told everything again
 *                    The message that his cover has ended withdraws them too: after it he counts as told nothing
 *   day before out   since the first message that arrived and was made after 6 pm the evening before (`eve`, an apology too), or as a free alert wrote it. A trip changed
 *                    since keeps it: that was after 6 pm too, and then no day-before message can be missed
 * `trip`: SQL for the id of the trip, and its values.
 */
export const toldNow=(env:Env,trip:string,...values:(string|null)[]):D1PreparedStatement=>db(env).prepare(`WITH this AS (SELECT id,owner,date,saved_at,last_assessment AS words,final_delivered_at AS since FROM trips WHERE id=${trip}),
  his AS (SELECT m.rowid AS n,strftime('%Y-%m-%dT%H:%M:%fZ',m.at/1000.0,'unixepoch') AS at,json_extract(m.found,'$.assessment') AS words,json_extract(m.found,'$.eve') IS this.date AS eve,m.kind='ended' OR m.kind<>'missed' AND json_extract(m.found,'$.saved_at') IS this.saved_at AS counts,
    COALESCE('accepted' IN (m.push,m.email,m.text),0) OR m.sending IS NULL AND COALESCE('open' IN (m.push,m.email,m.text),0) AS arrived FROM this JOIN trip_message m ON m.trip_id=this.id AND m.kind<>'stopped'),
  newest AS (SELECT at,words FROM his WHERE arrived AND counts ORDER BY n DESC LIMIT 1),
  free AS (SELECT MAX(${WENT_OUT}) AS at FROM this JOIN alert_events e ON e.owner=this.owner AND e.trip_id=this.id AND e.kind NOT IN ('stopped','ended') AND e.status IN ('delivered','in-app','read')),
  said AS (SELECT words,arrived AND counts AS stands FROM his WHERE words IS NOT NULL)
  UPDATE trips SET last_assessment=(SELECT CASE WHEN newest.at>=COALESCE(free.at,'') AND (this.words IN (SELECT words FROM said) OR newest.at>=COALESCE(CASE WHEN json_valid(this.words) THEN json_extract(this.words,'$.checked_at') END,'')) THEN newest.words
      WHEN this.words IN (SELECT words FROM said) AND this.words NOT IN (SELECT words FROM said WHERE stands) THEN NULL ELSE this.words END FROM this,free LEFT JOIN newest),
    final_delivered_at=(SELECT COALESCE(CASE WHEN since NOT IN (SELECT at FROM his) THEN since END,(SELECT MIN(at) FROM his WHERE arrived AND eve)) FROM this)
  WHERE id=(SELECT id FROM this) AND EXISTS (SELECT 1 FROM his)`).bind(...values);
/** So long a check may hand over what it has written down. */
const SENDING_MS=60000;

/** What a plug-in point throws stays there: it can carry a number, an address or a token, and errors are logged. */
async function asked<T>(ask:()=>T|Promise<T>,what:string):Promise<T>{try{return await ask();}catch{throw Error(what);}}
/** The schedule still has something to say to him: he is on it, or his cover has ended (watchOf). It throws when that can't be found out. */
export async function mayBeOwed(env:Env,owner:string,now:number):Promise<boolean>{const person=await personOf(env,owner,now);return person.ended!==null||await memberFrom(env,owner,person,now)!==null;}

/** Without a sender the free alerts still apply, but a member's safety checks must run. */
export async function memberWatch(env:Env,owner:string,trips:TripRow[],now:number,feeds:FeedCache):Promise<Watch|null>{
  try{return await watchOf(env,owner,trips,now,feeds);}catch(error){await without(env,trips,null,now);throw error;}
}
async function watchOf(env:Env,owner:string,trips:TripRow[],now:number,feeds:FeedCache):Promise<Watch|null>{
  const person=await personOf(env,owner,now),his=await memberFrom(env,owner,person,now);if(!his&&!person.ended)return null;
  // Without the free limits he is nobody for the schedule once his cover has ended, but he still has to hear that it did.
  const member:TripMember=his??{...await waysFor(env,owner,now),since:0,plan:'exempt'};
  const covered=(trip:TripRow):Covered=>({cover:coverOf(person,trip),gap:person.gaps[trip.id]??owedSince(person,trip,person.paid?.since??0).gap,begins:()=>begin(env,person,trip,now)});
  // This month's rows of all his trips, for the caps, and every row of the trips at hand. What a message was built from is read for those only.
  const month=Date.parse(dateInZone(now,PACIFIC).slice(0,7)+'-01T00:00:00Z'),ids=JSON.stringify(trips.map(t=>t.id)),recent=new Date(now-DAY_MS).toISOString();
  const sender=emailOf(env);
  await sender?.settle?.(env,owner).catch(()=>console.error(JSON.stringify({event:'trip_message_settle_failed'})));
  const [rows,ended,phones,checks,over]=await db(env).batch<unknown>([
    db(env).prepare("SELECT trip_id,key,kind,at,push,email,text,segments,sending,CASE WHEN trip_id IN (SELECT value FROM json_each(?)) THEN found END AS found FROM trip_message WHERE owner=? AND (at>=? OR trip_id IN (SELECT value FROM json_each(?)) OR trip_id IN (SELECT trip_id FROM alert_events WHERE owner=? AND kind IN ('stopped','ended') AND status='pending')) ORDER BY at,rowid").bind(ids,owner,month,ids,owner),
    db(env).prepare("SELECT e.id AS event,e.trip_id,e.message,e.created_at,t.id AS trip,t.page_id FROM alert_events e LEFT JOIN trips t ON t.id=e.trip_id WHERE e.owner=? AND e.kind='stopped' AND e.status='pending' AND e.created_at>=? ORDER BY (SELECT MAX(m.at) FROM trip_message m WHERE m.trip_id=e.trip_id AND m.kind='stopped'),e.created_at LIMIT 5").bind(owner,recent),
    db(env).prepare('SELECT * FROM subscriptions WHERE owner=?').bind(owner),
    db(env).prepare(CHECK_ROWS).bind(ids),
    db(env).prepare("SELECT e.id AS event,e.message,e.created_at,t.* FROM alert_events e JOIN trips t ON t.id=e.trip_id WHERE e.owner=? AND e.kind='ended' AND e.status='pending' ORDER BY t.date,t.start_hour,t.id").bind(owner),
    // Until now this trip was not watched. What was due before its turn comes is not owed.
    ...person.ended&&person.ahead.length>1?[db(env).prepare('UPDATE plan_lapse SET seen=? WHERE owner=? AND at=? AND trip_id IN (SELECT value FROM json_each(?))').bind(now,owner,person.ended.at,JSON.stringify(person.ahead.slice(1)))]:[]]);
  const subscriptions=phones!.results as SubscriptionRow[],sent=(rows!.results as MessageRow[]).map(sentOf);
  const ready:Record<Channel,boolean>={push:subscriptions.length>0&&pushConfigured(env),email:sender!==null,text:plugs.text!==null},channels=member.channels.filter(c=>ready[c]);
  const ends=over!.results as EndedRow[];
  const to:Recipient={owner,subscriptions,sent,checks:checks!.results as CheckRow[],ways:member.channels.filter(c=>c!=='push'||subscriptions.length>0),made:new Set(),unwritten:new Set()};
  const caught=async(trip:TripRow)=>{if(!to.made.has(trip.id))await without(env,[trip],{member,ways:to.ways},now);};
  const watched=(trip:TripRow)=>his!==null&&!['as before','unwatched'].includes(coverOf(person,trip));
  const look=async(trip:TripRow)=>{
    if(!watched(trip))return true;
    const region=regions[trip.region],span=region?tripSpan(trip,region.timezone):null;
    if(!region||!span)return false;
    try{await looked(env,trip,region,span,member,to,now,feeds);return !to.unwritten.has(trip.id);}catch{await caught(trip);return false;}
  };
  if(!channels.length)return {look,takes:()=>false,covered,check:()=>{throw Error('Not a trip of the schedule');},stopped:async()=>{},ended:()=>inApp(env,ends,person,now)};
  return {look,takes:watched,covered,
    check:async trip=>{try{return await checkTrip(env,trip,member,channels,to,now,feeds,person);}catch(error){await caught(trip);throw error;}},
    async ended(room=()=>true){
      if(person.paid)return inApp(env,ends,person,now);
      // What doesn't fit this run goes on in the next one, at once.
      for(const row of ends){if(!room()){await checkAgain(env,owner,now,1);return;}await tellEnded(env,row,member,channels,to,now);}
    },
    async stopped(room=()=>true){for(const row of ended!.results as StoppedRow[]){if(!room())return;await tellStopped(env,row,member,channels,to,now);}}};
}
/**
 * His trip is about to get other hours or another launch. What is over by then, its launch hour or the 45 minutes of a restriction, is judged first, by the trip as it
 * was, if no check has come to it yet.
 * `changed`: it is no longer the trip that was read. `not judged`: it could not be done now, and the change has to wait, or nobody could judge that hour any more. In the
 * last minute before the launch it waits too: it could be written after it.
 */
export async function beforeChange(env:Env,read:TripRow,now:number):Promise<'judged'|'changed'|'not judged'>{
  try{
    const trip=await db(env).prepare('SELECT * FROM trips WHERE id=? AND owner=?').bind(read.id,read.owner).first<TripRow>();
    if(!trip||trip.saved_at!==read.saved_at||trip.launch_point!==read.launch_point||trip.plan!==read.plan)return 'changed';
    const region=regions[trip.region],span=region?tripSpan(trip,region.timezone):null;if(!trip.enabled||!span)return 'judged';
    if(now>=span.launch-60000&&now<span.launch)return 'not judged';
    const watch=await memberWatch(env,trip.owner,[trip],now,new Map());
    return !watch||await watch.look(trip)?'judged':'not judged';
  }catch(error){console.error('The safety checks before a change could not be made',{reason:String((error as Error)?.message).slice(0,200)});return 'not judged';}
}
interface Recipient {owner:string;subscriptions:SubscriptionRow[];/** What the safety checks have found of the trips at hand. */ checks:CheckRow[];/** The ways he has switched on: one without a sender is among them, push without a phone is not. */ ways:Channel[];/** The trips whose safety checks this run is done with. */ made:Set<string>;/** Those of them whose result could not be written down. */ unwritten:Set<string>;/** Grows with what this run sends, so the caps hold over his other trips. */ sent:Sent[];/** This run has asked for another check. */ left?:boolean}
/** Until when another check may be sending for this trip, epoch ms. */
const busyUntil=(to:Recipient,trip:string)=>Math.max(0,...to.sent.filter(r=>r.trip===trip&&r.sending).map(r=>r.sending!+SENDING_MS));
/**
 * Another check is sending for this trip: what it says is not known yet, so nothing is decided on top of it. A check of his trips is asked for, once a run,
 * for the second in which that one is surely done; Cloudflare's queue holds a message back that long. By then its row holds nobody up, so one question
 * never leads to another without a new row in between. Without a queue, or if it takes nothing, the timer's next quarter hour does it.
 */
async function leave(env:Env,to:Recipient,now:number,until:number):Promise<Checked>{
  if(!to.left){to.left=true;await checkAgain(env,to.owner,now,Math.max(1,Math.ceil((until-Date.now())/1000)));}
  return {outcome:'skipped',created:false};
}

/** The check of these trips threw. `who` null: it threw before it was known who he is. */
async function without(env:Env,trips:TripRow[],who:{member:TripMember;ways:Channel[]}|null,now:number):Promise<void>{
  await notMade(env,trips.flatMap(trip=>{
    const region=regions[trip.region],span=region?tripSpan(trip,region.timezone):null;
    return !span||now<span.launch-WATCH_MS?[]:[{id:trip.id,savedAt:since(trip,who?.member),span,entrance:usesMorroBayEntrance(trip,trip.region)&&(!who||who.ways.length>0),unsure:!who}];
  }),now);
}
/** When these dates, hours and limits were saved, or since when he is a member. */
const since=(trip:TripRow,member:TripMember|undefined)=>Math.max(Date.parse(trip.saved_at??trip.created_at)||0,member?.since||0);
/** What he was told last. The free alerts store a day-before message before it goes: until it has arrived, what counts is the last one that did. */
async function heard(env:Env,trip:TripRow):Promise<Pick<TripRow,'id'|'last_assessment'>>{
  let unsent=false;try{unsent=JSON.parse(trip.last_assessment??'null')?.unsent===true;}catch{}
  if(!unsent)return trip;
  const last=await db(env).prepare(`SELECT message FROM alert_events e WHERE trip_id=? AND kind<>'stopped' AND status IN ('delivered','read','in-app') ORDER BY ${WENT_OUT} DESC,rowid DESC LIMIT 1`).bind(trip.id).first<{message:string}>();
  return {id:trip.id,last_assessment:last&&saidResult(last.message)?.within?JSON.stringify({status:'within limits',checked_at:''}):null};
}
/** The trip as it is now, and both safety checks of it, before anything is sent. Every trip of a member comes through here, whichever way his messages go. */
async function looked(env:Env,trip:TripRow,region:Region,span:{launch:number;end:number},member:TripMember,to:Recipient,now:number,feeds:FeedCache){
  const {timezone:zone}=region,[intel,daily,zones,bar]=await inputsOf(env,trip,region,now,feeds);
  // On the water only the hours ahead are judged; once it is over, only an apology can still be owed.
  const judged:TripState['trip']=now>=span.launch&&now<=span.end?hoursAhead(trip,now):trip,seen:SeenHour[]=[];
  const mine=to.sent.filter(r=>r.trip===trip.id),last=mine.findLast(r=>r.found&&Object.values(r.channels).some(went)),judgement=assess(judged as TripRow,region,intel,daily,zones,bar,last?.found.assessment??null,now,seen) as Found['assessment'];
  const savedAt=since(trip,member);
  let stop=await stopOf(env,feeds);
  // What he has been told until now. If it can't be written down, the messages still go, and the next check makes it again.
  if(!to.made.has(trip.id)){
    // The launch is judged by all its hours, also when this check comes later. A forecast that no longer has the first ones is read for the hours ahead.
    const whole=():Assessment=>{const all=judged===trip?judgement:assess(trip,region,intel,daily,zones,bar,null,now);return Object.values(all.values).every(v=>v===null)?judgement:all;};
    try{const opened=await safetyChecks(env,{trip:await heard(env,trip),savedAt,memberSince:member.since||0,boatFt:finite(trip.boat_length_ft)?trip.boat_length_ft:null,ways:to.ways,anyHour:member.anyHour,span,now,whole,entrance:judgement.entrance!==undefined,built:Date.parse(intel?.completed_at),times:tripTimes(trip,zone),zones,bar,sent:mine,rows:to.checks});if(opened){stop=opened;feeds.set('stop',Promise.resolve(stop));}}
    catch(error){console.error('A safety check could not be written down',{reason:String((error as Error)?.message).slice(0,200)});to.unwritten.add(trip.id);await without(env,[trip],{member,ways:to.ways},now);}
    to.made.add(trip.id);
  }
  return {daily,zones,judged,seen,mine,judgement,stop};
}

async function checkTrip(env:Env,trip:TripRow,member:TripMember,channels:Channel[],to:Recipient,now:number,feeds:FeedCache,person:Person):Promise<Checked>{
  const region=regions[trip.region],span=region?tripSpan(trip,region.timezone):null;
  if(!region||!span||now<span.launch-WATCH_MS)return {outcome:'skipped',created:false};
  await keepForPage(env,trip,region,now,feeds);
  const until=busyUntil(to,trip.id);if(until>Date.now())return leave(env,to,now,until);
  const {timezone:zone}=region,point=region.forecast_points.find(p=>p.id===trip.point),plan=await asked(()=>typeof member.plan==='function'?member.plan(trip):member.plan,'The plan of a trip could not be read');
  const {daily,zones,judged,seen,mine,judgement,stop}=await looked(env,trip,region,span,member,to,now,feeds);
  await begin(env,person,trip,now);
  const assessment=stop?withheld(judgement):judgement,warningsOnly=plan==='free'||stop?.kind==='ended';
  const periods=seen.flatMap(h=>h.period===null?[]:[h.period]),reviewed=Date.parse(daily?.regulations?.reviewed_at);
  const found:Found={assessment,notices:warningsOf(zones.alerts,advisoryWindow(judged,zone)).map(({event,until})=>({event,until})),alertsRead:!zones.unread};
  const state:TripState={...found,trip:judged,zone,water:point?.name??trip.point,link:(trip.page_id?pageAddress(trip.page_id):await tripPageLink(env,trip.id)??'').replace(/^https:\/\//,''),
    warningsOnly,fogAt:seen.find(h=>h.fog)?.t??null,stormAt:seen.find(h=>h.storm)?.t??null,period:periods.length?Math.max(...periods):null,reviewedAt:finite(reviewed)?reviewed:null};
  const watched=owedSince(person,trip,member.since||0);
  // A restored membership can still owe earlier messages. Only the safety checks use its latest start.
  const check:Check={id:trip.id,savedAt:Math.max(Date.parse(trip.saved_at??trip.created_at)||0,watched.since),stop:takenBack(stop,trip,mine),cancelled:false,span,state,sent:to.sent,
    gap:person.gaps[trip.id]??watched.gap,paidUntil:watched.gap?.from??(person.ended?.order?person.ended.at:0),member:{channels,morningHour:trip.morning_hour,anyHour:member.anyHour,plan},at:now,
    // Only what is true now: without cover, or once we have said that the service ends, his end doesn't move.
    promises:{'renewal 30 days later':person.paid&&!person.paid.stops?plugs.promises?.['renewal 30 days later']??'':'','free trip given again':plugs.promises?.['free trip given again']??''}};
  let decision=tripSchedule(check);
  // The buoy is read for the morning message alone, and stands in no comparison.
  if(decision.messages.some(m=>m.kind==='morning')){state.buoy=await buoyReading(region,point,now);decision=tripSchedule(check);}
  const {messages,missed}=decision;
  if(!messages.length&&!missed.length)return {outcome:'unchanged',created:false};
  // What toldNow needs to know of the row later: which trip it was made for, and that it went after 6 pm the evening before.
  const eve=dateInZone(now,zone)>=trip.date||dateInZone(now,zone)===nextDay(trip.date,-1)&&localHour(now/1000,zone)>=18;
  // An apology that promises days, also one that is tried again, goes only to somebody who is covered in that moment, and before we have said that the service ends. Else the next check finds the words.
  const days=!plugs.memberOf&&person.paid&&!person.paid.stops&&(messages.some(m=>m.kind==='missed')||missed.some(m=>m.remedy==='renewal 30 days later'));
  const done=await send(env,to,{trip:trip.id,link:state.link,messages,found:{...found,...state.warningsOnly?{warningsOnly:true}:{},saved_at:trip.saved_at??null,...eve?{eve:trip.date}:{}},now,
    // Changed, stopped or removed since it was read: nothing goes, and the next check sees what it is now.
    // Nor does what was decided under cover that has ended since: that he has been told, or is about to be.
    still:["EXISTS (SELECT 1 FROM trips WHERE id=? AND enabled=1 AND saved_at IS ?) AND (? OR NOT EXISTS (SELECT 1 FROM alert_events e WHERE e.trip_id=? AND e.kind='ended' AND e.created_at>=?))"+(days?` AND ${HAS_COVER('?')} AND NOT EXISTS (SELECT 1 FROM plan_stop)`:''),trip.id,trip.saved_at??null,Number(!person.paid&&!person.exempt),trip.id,new Date(member.since||0).toISOString(),...days?[trip.owner,now]:[]],
    owed:await Promise.all(missed.filter(m=>m.remedy).map(async m=>({id:await hash(m.key),remedy:m.remedy!})))});
  if(!done.stop)return done;
  // The stop opened after this check had read that none stands. The trip is checked again right away, his other trips know it too, and nothing is promised from here on.
  feeds.set('stop',Promise.resolve(done.stop));
  const again=await checkTrip(env,trip,member,channels,to,now,feeds,person);
  return {...again,created:again.created||done.created};
}

/** The stop as the schedule reads it. What he was told last can't be read: then he is not known to have been told anything. */
function takenBack(stop:Stop|null,trip:TripRow,sent:Sent[]):Check['stop']{
  if(!stop)return null;
  let last=null;try{last=toldLast({trip,sent});}catch{}
  return {id:stop.id,ended:stop.kind==='ended',promised:promised(last)?last:null};
}
const NOTHING:Found={assessment:{status:'',legal:'',values:{wind:null,gust:null,sea:null,chop:null},issues:[],checked_at:'',runs:{},call:{result:null,launch:0,near:null,passing:null,unchecked:[],blocks:[],say:[]}},notices:[],alertsRead:true};
/**
 * The trip may be gone with everything of it, so the record's own sentence is what he reads. The record stays pending, and is tried by the rules of every
 * message, until a way has accepted it, or until there is no other try and a sender that was called could not say.
 */
async function tellStopped(env:Env,row:StoppedRow,member:TripMember,channels:Channel[],to:Recipient,now:number):Promise<void>{
  const until=busyUntil(to,row.trip_id);if(until>Date.now()){await leave(env,to,now,until);return;}
  const at=Date.parse(row.created_at),link=row.trip===null?null:row.page_id?pageAddress(row.page_id):await tripPageLink(env,row.trip);
  const state:TripState={...NOTHING,trip:{point:'',date:row.created_at.slice(0,10),species:'',start_hour:0,end_hour:1,wind_limit:null,gust_limit:null,sea_limit:null},zone:PACIFIC,water:'',link:(link??'').replace(/^https:\/\//,''),stopped:row.message,fogAt:null,stormAt:null,period:null,reviewedAt:null};
  const {messages,last=false}=tripSchedule({id:row.trip_id,savedAt:at,cancelled:true,span:{launch:at+DAY_MS,end:at+DAY_MS},state,sent:to.sent,member:{channels,morningHour:null,anyHour:member.anyHour,plan:'exempt'},at:now,promises:{'renewal 30 days later':'','free trip given again':''}});
  const told=()=>db(env).prepare("UPDATE alert_events SET status='delivered',delivered_at=? WHERE id=? AND status='pending' AND EXISTS (SELECT 1 FROM trip_message WHERE trip_id=? AND kind='stopped' AND ('accepted' IN (push,email,text) OR ? AND sending IS NULL AND 'open' IN (push,email,text)))")
    .bind(new Date(now).toISOString(),row.event,row.trip_id,Number(last));
  if(messages.length)await send(env,to,{trip:row.trip_id,link:state.link,messages,found:null,now,owed:[],still:["EXISTS (SELECT 1 FROM alert_events WHERE id=? AND status='pending')",row.event],told});
  // A receipt came, or there is no other try.
  else if(last||to.sent.some(r=>r.trip===row.trip_id&&r.kind==='stopped'&&Object.values(r.channels).includes('accepted')))await told().run();
}

type EndedRow=TripRow&{event:string;message:string;created_at:string};
/** Nobody has to be sent it: he has no way that can send, so the app says it, or he has cover again. */
async function inApp(env:Env,rows:EndedRow[],person:Person,now:number):Promise<void>{
  if(!rows.length)return;
  const ids=JSON.stringify(rows.map(r=>r.event)),at=new Date(now).toISOString(),shown=person.paid?'held':'in-app';
  await db(env).batch([db(env).prepare("UPDATE alert_events SET status=?,delivered_at=? WHERE id IN (SELECT value FROM json_each(?)) AND status='pending'").bind(shown,at,ids),
    ...shown==='held'?[]:[db(env).prepare("UPDATE trips SET last_assessment=NULL WHERE id IN (SELECT trip_id FROM alert_events WHERE id IN (SELECT value FROM json_each(?)) AND status='in-app')").bind(ids)]]);
}
/** His cover has ended: one message for this trip, by the rules of bad news. Its record stays pending until it has arrived and no text of it waits, or the trip is over. */
async function tellEnded(env:Env,row:EndedRow,member:TripMember,channels:Channel[],to:Recipient,now:number):Promise<void>{
  const until=busyUntil(to,row.id);if(until>Date.now()){await leave(env,to,now,until);return;}
  const region=regions[row.region],span=region?tripSpan(row,region.timezone):null,link=row.page_id?pageAddress(row.page_id):await tripPageLink(env,row.id)??'';
  const state:TripState={...NOTHING,trip:row,zone:region?.timezone??PACIFIC,water:'',link:link.replace(/^https:\/\//,''),stopped:row.message,fogAt:null,stormAt:null,period:null,reviewedAt:null};
  const {messages,last=false}=span&&row.enabled?tripSchedule({id:row.id,ended:`${row.id}:ended:${row.event}`,savedAt:0,cancelled:false,span,state,sent:to.sent,member:{channels,morningHour:null,anyHour:member.anyHour,plan:'exempt'},at:now,promises:{'renewal 30 days later':'','free trip given again':''}}):{messages:[],last:true};
  if(messages.length)await send(env,to,{trip:row.id,link:state.link,messages,found:null,now,owed:[],still:[`EXISTS (SELECT 1 FROM alert_events e JOIN trips t ON t.id=e.trip_id AND t.enabled=1 WHERE e.id=? AND e.status='pending') AND NOT ${HAS_COVER('?')}`,row.event,to.owner,now]});
  else if(last)await db(env).prepare("UPDATE alert_events SET status=CASE WHEN EXISTS (SELECT 1 FROM trip_message m WHERE m.trip_id=alert_events.trip_id AND m.kind='ended' AND 'accepted' IN (m.push,m.email,m.text)) THEN 'delivered' ELSE 'held' END,delivered_at=? WHERE id=? AND status='pending'").bind(new Date(now).toISOString(),row.event).run();
}

interface Order {trip:string;/** What its messages link to, as they print it. */ link:string;messages:Due[];found:(Found&{warningsOnly?:boolean;saved_at:string|null;eve?:string})|null;now:number;
  /** SQL that must still hold when the row is written, and its values. */ still:[string,...(string|number|null)[]];
  /** What else to write with the answers. It looks at the rows itself: only what went was told. */ told?:()=>D1PreparedStatement;
  /** What a missed message brings, for K-12 to act on. */ owed:{id:string;remedy:string}[]}
/** Its words say "within" or "close". What only takes a call back, or is sorry, says neither. */
const promising=(kind:MessageKind,says:Order['found'])=>!['missed','stopped','withdrawn','ended'].includes(kind)&&says!==null&&!says.warningsOnly&&promises(says.assessment.call);
/** `stop`: it stands, and a message with a promise was not sent because of it. */
async function send(env:Env,to:Recipient,{trip,link,messages,found,now,still:[still,...values],told,owed}:Order):Promise<Checked&{stop?:Stop}>{
  const {owner,sent}=to,rows=sent.filter(r=>r.trip===trip);
  const unseen='(SELECT COUNT(*) FROM trip_message WHERE trip_id=?)=?';
  const tries=await Promise.all(messages.map(async (due,i)=>{
    const n=rows.filter(r=>r.key===due.key).length+messages.slice(0,i).filter(m=>m.key===due.key).length+1;
    const channels:Sent['channels']={...Object.fromEntries(due.channels.map(c=>[c,'open'])),...due.textAt===null?{}:{text:'held'}};
    // One that takes a call back says nothing of the trip, so it is no day-before message: it goes without `eve`.
    const says=due.found?{...due.found,saved_at:found!.saved_at}:found;
    return {due,says,promise:promising(due.kind,says),n,id:await hash(due.key+':'+n),tag:await hash(due.key),channels};
  }));
  const phones=()=>db(env).prepare('SELECT * FROM subscriptions WHERE owner=?').bind(owner);
  const began=Date.now(),claimed=await db(env).batch<unknown>([
    ...owed.map(o=>db(env).prepare('INSERT OR IGNORE INTO trip_remedy(id,owner,trip_id,remedy,created_at) SELECT ?,?,?,?,? WHERE '+unseen+' AND '+still).bind(o.id,owner,trip,o.remedy,new Date(now).toISOString(),trip,rows.length,...values)),
    ...tries.map(({due,says,promise,n,id,channels},i)=>db(env).prepare('INSERT OR IGNORE INTO trip_message(id,owner,trip_id,key,try,kind,at,push,email,text,segments,found,sending) SELECT ?,?,?,?,?,?,?,?,?,?,?,?,? WHERE '+unseen+' AND '+still+(promise?' AND '+NO_STOP:''))
      .bind(id,owner,trip,due.key,n,due.kind,now,channels.push??null,channels.email??null,channels.text??null,due.message.segments,JSON.stringify(says),due.channels.length?began:null,trip,rows.length+i,...values)),
    // A phone that he has switched off or registered anew by now: only the ones of this moment are called.
    phones(),...tries.some(t=>t.promise)?[standing(env)]:[]]);
  to.subscriptions=claimed[owed.length+tries.length]!.results as SubscriptionRow[];
  const stop=tries.some((t,i)=>t.promise&&!claimed[owed.length+i]!.meta.changes)?claimed.at(-1)!.results[0] as Stop|undefined:undefined;
  let any=false,open=false,ours=false,late=false;
  for(const [i,{due,says,id,tag,channels}] of tries.entries()){
    // Another check has written it, or the trip is no longer the one that was read.
    if(!claimed[owed.length+i]!.meta.changes)continue;
    ours=true;
    const row:Sent={trip,key:due.key,kind:due.kind,at:now,channels,segments:due.message.segments,found:says!,sending:due.channels.length?began:null};sent.push(row);
    // Only a text that waits for the morning.
    if(!due.channels.length)continue;
    // It stood still, and its minute is over before a sender would have to answer: others may have said something newer. No sender is called, and the row says so.
    if(Date.now()-began>SENDING_MS-plugs.waitMs){
      late=true;row.channels={};row.sending=null;
      await db(env).batch([db(env).prepare('UPDATE trip_message SET push=NULL,email=NULL,text=NULL,sending=NULL WHERE id=? AND sending=?').bind(id,began),toldNow(env,'?',trip)]);
      continue;
    }
    const {full,text}=due.message,expired:SubscriptionRow[]=[],mail={owner,ref:id,subject:TITLE},out:Partial<Record<Channel,Said>>={};
    await Promise.all(due.channels.map(async c=>{out[c]=c==='push'?await pushTo(env,to.subscriptions,full,tag,link,expired):await say(env,c==='email'?emailOf(env):plugs.text,{...mail,body:c==='email'?full:text});}));
    // A receipt can be here before the answer: what it said stays, and from here on only what the row says counts.
    const answered=await db(env).batch<unknown>([db(env).prepare("UPDATE trip_message SET push=CASE WHEN push='open' THEN ? ELSE push END,email=CASE WHEN email='open' THEN ? ELSE email END,text=CASE WHEN text='open' THEN ? ELSE text END,email_id=COALESCE(email_id,?),text_id=COALESCE(text_id,?),sending=NULL WHERE id=?")
      .bind(out.push?.status??null,out.email?.status??null,out.text?.status??null,out.email?.id??null,out.text?.id??null,id),
      db(env).prepare('SELECT push,email,text FROM trip_message WHERE id=?').bind(id),toldNow(env,'?',trip),...told?[told()]:[],...expired.map(phone=>phoneGone(env,phone)),phones()]);
    to.subscriptions=answered.at(-1)!.results as SubscriptionRow[];
    // Gone with his account.
    const stands=answered[1]!.results[0] as Record<Channel,Outcome|null>|undefined;if(!stands)continue;
    row.channels=channelsOf(stands);row.sending=null;
    const {push:pushed,email:mailed,text:texted}=row.channels,arrived=[pushed,mailed,texted].some(went);any||=arrived;open||=!arrived;
    // Email and push take over within 10 minutes: the timer alone is too slow.
    if(texted==='failed'&&!went(pushed)&&!went(mailed))await checkAgain(env,owner,now);
    console.log(JSON.stringify({event:'trip_message',kind:due.kind,...row.channels}));
  }
  if(late)await leave(env,to,now,0);
  // Another check wrote between our reading and our writing, so it is sending. Or the trip was changed: then it is looked at again as it is now.
  if(tries.length&&!ours&&!stop)return leave(env,to,now,Date.now()+SENDING_MS);
  return {outcome:any?'delivered':open?'held':ours&&!late?'unchanged':'skipped',created:ours,...stop?{stop}:{}};
}
const checkSoon=async(env:Env,owner:string,now:number,delaySeconds=0)=>env.TRIP_QUEUE?.sendBatch([{body:{owners:[owner],slot:new Date(Math.floor(now/SLOT_MS)*SLOT_MS).toISOString()},contentType:'json',...delaySeconds?{delaySeconds}:{}}]);
/** The same where the timer is good enough if the queue takes nothing. */
const checkAgain=(env:Env,owner:string,now:number,delaySeconds=0)=>checkSoon(env,owner,now,delaySeconds).catch(()=>console.error(JSON.stringify({event:'trip_message_recheck_failed'})));

/** A push service takes 4,096 bytes, encrypted. */
const PUSH_MAX=3000;
export interface Said {status:'accepted'|'failed'|'open';id?:string}
/** To every phone of his: one that took it is enough. */
export async function pushTo(env:Env,subscriptions:SubscriptionRow[],full:string,tag:string,link:string,expired:SubscriptionRow[]=[]):Promise<Said>{
  // A tap opens the trip's page (dist/sw.js takes no other address), or the app when it has none.
  const url=/\/t\/[\w-]+$/.exec(link)?.[0]??'/#forecast';
  const answers=await Promise.all(subscriptions.map(async s=>{const {status}=await sendPush(env,s,{title:TITLE,body:full.slice(0,PUSH_MAX),eventId:tag,url});if(status==='expired')expired.push(s);return status;}));
  return {status:answers.includes('accepted')?'accepted':answers.includes('uncertain')?'open':'failed'};
}
/** A provider's id has a letter in it: a number or an address that a sender returns by mistake is not kept. */
export const PROVIDER_ID=/^(?=.*[A-Za-z])[A-Za-z0-9_-]{8,100}$/;
/** One message to one sender. Whatever can't be told, an error, no answer in time or an answer that is none, is open: it may have gone. Nothing of an error is kept: it can carry the number. */
export async function say(env:Env,sender:Sender|null,message:Parameters<Sender['send']>[1]):Promise<Said>{
  if(!sender)return {status:'failed'};
  let timer:ReturnType<typeof setTimeout>|null=null;
  try{
    const late=new Promise<null>(done=>{timer=setTimeout(()=>done(null),plugs.waitMs);});
    const answer:unknown=await Promise.race([sender.send(env,message),late]),{status,id}=(answer??{}) as Partial<Answer&{id:unknown}>;
    if(status==='failed')return {status};
    return (status==='accepted'||status==='open')&&typeof id==='string'&&PROVIDER_ID.test(id)?{status,id}:{status:'open'};
  }catch{return {status:'open'};}
  finally{clearTimeout(timer);}
}

/**
 * What a provider reports of a text or an email later, by its own id for it, or by our `ref` while the row has no id yet. It settles one message or none:
 * `unknown` when neither is ours, or when the two don't belong together. If it came before our answer was written the provider should ask again. An accepted
 * message can still fail; one that failed stays so. It throws when the check that has to follow a failed text can't be queued: then the provider asks again
 * too, and nothing is lost by it.
 */
export async function tripReceipt(env:Env,{channel,id,ref=null}:{channel:'text'|'email';id:string;ref?:string|null},status:'accepted'|'failed',now=Date.now()):Promise<'settled'|'unknown'>{
  if(!PROVIDER_ID.test(id))return 'unknown';
  // The only row that either of them names; its id is this one or not known yet, the ref is its own, and it went by this way.
  const which=`id=(SELECT CASE WHEN COUNT(*)=1 THEN MIN(id) END FROM trip_message WHERE ${channel}_id=? OR id=?) AND COALESCE(${channel}_id,?)=? AND id=COALESCE(?,id) AND ${channel}<>'held'`,named=[id,ref,id,id,ref];
  const [,read]=await db(env).batch<{owner:string;state:Outcome}>([
    db(env).prepare(`UPDATE trip_message SET ${channel}=?,${channel}_id=COALESCE(${channel}_id,?) WHERE ${which} AND ${channel} IN (${status==='failed'?"'open','accepted'":"'open'"})`).bind(status,id,...named),
    db(env).prepare(`SELECT owner,${channel} AS state FROM trip_message WHERE ${which}`).bind(...named),
    // Its own check may have stopped before it could write what he was told, and what failed was not told after all.
    toldNow(env,`(SELECT trip_id FROM trip_message WHERE ${which})`,...named)]);
  const row=read!.results[0];if(!row)return 'unknown';
  if(channel==='text'&&status==='failed'&&row.state==='failed')await checkSoon(env,row.owner,now);
  return 'settled';
}
