// The trips of members: what trip-schedule.ts decides is written down, sent and written down again. Everyone else keeps the free alerts (trips.ts).
//
// One row in trip_message is one try at one message. It is written, every way `open`, before anything is sent. Its id is made of the message's key and the
// number of the try, and it is only written while the trip has as many rows as this check has read: of two checks at once, one sends. Where a run can stop:
//   before the row             nothing went and nothing is written; the next check decides again
//   after the row, any time    it stands as open; for half an hour nobody sends it again, then the next check tries once more. An apology is never sent
//     until the answers        twice: its row and what is owed for it stay
//   after the answers          all is written in one transaction; the next check knows what arrived
// A push tried again carries the same tag, so the phone shows it once.
import {assess,hoursAhead,inputsOf,keepForPage,pushConfigured,sendPush,tripSpan} from './trips.ts';
import type {FeedCache,TripOutcome} from './trips.ts';
import {dateInZone,finite,localHour,tripTimes} from './alert-policy.ts';
import type {SeenHour} from './alert-policy.ts';
import {tripSchedule,WATCH_MS} from './trip-schedule.ts';
import type {Channel,Check,Due,Outcome,Sent} from './trip-schedule.ts';
import type {Found,MessageKind,TripState} from './trip-message.ts';
import {buoyReading,pageAddress,tripPageLink} from './trip-page.ts';
import {warningsOf} from './trip-kept.ts';
import {plugs} from './trip-plugs.ts';
import type {Answer,Sender,TripMember} from './trip-plugs.ts';
import {regions} from './config.ts';
import {db,hash} from './http.ts';
import {nextDay} from '../web/trip-form.ts';
import type {Env} from './env.ts';
import type {SubscriptionRow,TripRow} from './types.ts';

const TITLE='SkipperCast trip update',PACIFIC='America/Los_Angeles',DAY_MS=86400000,SLOT_MS=15*60000;
interface MessageRow {trip_id:string;key:string;kind:MessageKind;at:number;push:Outcome|null;email:Outcome|null;text:Outcome|null;segments:number;found:string|null}
/** A watch that was stopped, from the record server/trip-page.ts leaves. `trip`: null when the trip was removed. */
interface StoppedRow {event:string;trip_id:string;message:string;created_at:string;trip:string|null;page_id:string|null}
type Checked={outcome:TripOutcome;created:boolean};
export interface Watch {/** One trip of his, by the schedule. */ check(trip:TripRow):Promise<Checked>; /** "We've stopped watching", for each watch he ended. */ stopped(room?:()=>boolean):Promise<void>}

const sentOf=(r:MessageRow):Sent=>({trip:r.trip_id,key:r.key,kind:r.kind,at:r.at,segments:r.segments,found:JSON.parse(r.found??'null') as Found,
  channels:{...r.push?{push:r.push}:{},...r.email?{email:r.email}:{},...r.text?{text:r.text}:{}}});
const went=(state:Outcome|undefined)=>state==='accepted'||state==='open';

/** The schedule for one owner. Null: he is no member, or has no way switched on that can send; then the free alerts are his, and the app shows them. */
export async function memberWatch(env:Env,owner:string,trips:TripRow[],now:number,feeds:FeedCache):Promise<Watch|null>{
  const member=await plugs.memberOf?.(env,owner,now);if(!member)return null;
  // This month's rows of all his trips, for the caps, and every row of the trips at hand. What a message was built from is read for those only.
  const month=Date.parse(dateInZone(now,PACIFIC).slice(0,7)+'-01T00:00:00Z'),ids=JSON.stringify(trips.map(t=>t.id)),recent=new Date(now-DAY_MS).toISOString();
  const [rows,ended,phones]=await db(env).batch<unknown>([
    db(env).prepare("SELECT trip_id,key,kind,at,push,email,text,segments,CASE WHEN trip_id IN (SELECT value FROM json_each(?)) THEN found END AS found FROM trip_message WHERE owner=? AND (at>=? OR trip_id IN (SELECT value FROM json_each(?)) OR trip_id IN (SELECT trip_id FROM alert_events WHERE owner=? AND kind='stopped' AND status='pending')) ORDER BY at,rowid").bind(ids,owner,month,ids,owner),
    db(env).prepare("SELECT e.id AS event,e.trip_id,e.message,e.created_at,t.id AS trip,t.page_id FROM alert_events e LEFT JOIN trips t ON t.id=e.trip_id WHERE e.owner=? AND e.kind='stopped' AND e.status='pending' AND e.created_at>=? ORDER BY e.created_at LIMIT 5").bind(owner,recent),
    db(env).prepare('SELECT * FROM subscriptions WHERE owner=?').bind(owner)]);
  const subscriptions=phones!.results as SubscriptionRow[],sent=(rows!.results as MessageRow[]).map(sentOf);
  const ready:Record<Channel,boolean>={push:subscriptions.length>0&&pushConfigured(env),email:plugs.email!==null,text:plugs.text!==null},channels=member.channels.filter(c=>ready[c]);
  if(!channels.length)return null;
  const to:Recipient={owner,subscriptions,sent};
  return {check:trip=>checkTrip(env,trip,member,channels,to,now,feeds),
    async stopped(room=()=>true){for(const row of ended!.results as StoppedRow[]){if(!room())return;await tellStopped(env,row,member,channels,to,now);}}};
}
interface Recipient {owner:string;subscriptions:SubscriptionRow[];/** Grows with what this run sends, so the caps hold over his other trips. */ sent:Sent[]}

async function checkTrip(env:Env,trip:TripRow,member:TripMember,channels:Channel[],to:Recipient,now:number,feeds:FeedCache):Promise<Checked>{
  const region=regions[trip.region],span=region?tripSpan(trip,region.timezone):null;
  if(!region||!span||now<span.launch-WATCH_MS)return {outcome:'skipped',created:false};
  await keepForPage(env,trip,region,now,feeds);
  const {timezone:zone}=region,point=region.forecast_points.find(p=>p.id===trip.point),plan=typeof member.plan==='function'?member.plan(trip):member.plan;
  const [intel,daily,zones,bar]=await inputsOf(env,trip,region,now,feeds);
  // On the water only the hours ahead are judged; once it is over, only an apology can still be owed.
  const judged:TripState['trip']=now>=span.launch&&now<=span.end?hoursAhead(trip,now):trip,seen:SeenHour[]=[];
  const last=to.sent.findLast(r=>r.trip===trip.id&&r.found&&Object.values(r.channels).some(went)),assessment=assess(judged as TripRow,region,intel,daily,zones,bar,last?.found.assessment??null,now,seen) as Found['assessment'];
  const periods=seen.flatMap(h=>h.period===null?[]:[h.period]),reviewed=Date.parse(daily?.regulations?.reviewed_at);
  const found:Found={assessment,notices:warningsOf(zones.alerts,tripTimes(judged,zone)).map(({event,until})=>({event,until})),alertsRead:!zones.unread};
  const state:TripState={...found,trip:judged,zone,water:point?.name??trip.point,link:(trip.page_id?pageAddress(trip.page_id):await tripPageLink(env,trip.id)??'').replace(/^https:\/\//,''),
    warningsOnly:plan==='free',fogAt:seen.find(h=>h.fog)?.t??null,stormAt:seen.find(h=>h.storm)?.t??null,period:periods.length?Math.max(...periods):null,reviewedAt:finite(reviewed)?reviewed:null};
  const check:Check={id:trip.id,savedAt:Math.max(Date.parse(trip.saved_at??trip.created_at)||0,member.since||0),cancelled:false,span,state,sent:to.sent,
    member:{channels,morningHour:trip.morning_hour,anyHour:member.anyHour,plan},at:now,promises:plugs.promises??{'renewal 30 days later':'','free trip given again':''}};
  let decision=tripSchedule(check);
  // The buoy is read for the morning message alone, and stands in no comparison.
  if(decision.messages.some(m=>m.kind==='morning')){state.buoy=await buoyReading(region,point,now);decision=tripSchedule(check);}
  const {messages,missed}=decision;
  if(!messages.length&&!missed.length)return {outcome:'unchanged',created:false};
  // Someone who stops being a member goes on with the free alerts from what he was told here (trips.ts): never again, and no day-before message is missed that he got.
  const eve=dateInZone(now,zone)>=trip.date||dateInZone(now,zone)===nextDay(trip.date,-1)&&localHour(now/1000,zone)>=18,at=new Date(now).toISOString();
  const told=(kind:MessageKind)=>[...kind==='missed'?[]:[db(env).prepare('UPDATE trips SET last_assessment=? WHERE id=?').bind(JSON.stringify(assessment),trip.id)],
    ...eve?[db(env).prepare('UPDATE trips SET final_delivered_at=COALESCE(final_delivered_at,?) WHERE id=?').bind(at,trip.id)]:[]];
  return send(env,to,{trip:trip.id,messages,found:{...found,...state.warningsOnly?{warningsOnly:true}:{}},now,told,
    // Changed, stopped or removed since it was read: nothing goes, and the next check sees what it is now.
    still:['EXISTS (SELECT 1 FROM trips WHERE id=? AND enabled=1 AND saved_at IS ?)',trip.id,trip.saved_at??null],
    owed:await Promise.all(missed.filter(m=>m.remedy).map(async m=>({id:await hash(m.key),remedy:m.remedy!})))});
}

const NOTHING:Found={assessment:{status:'',legal:'',values:{wind:null,gust:null,sea:null,chop:null},issues:[],checked_at:'',runs:{},call:{result:null,launch:0,near:null,passing:null,unchecked:[],blocks:[],say:[]}},notices:[],alertsRead:true};
/** The trip may be gone with everything of it, so the record's own sentence is what he reads. */
async function tellStopped(env:Env,row:StoppedRow,member:TripMember,channels:Channel[],to:Recipient,now:number):Promise<void>{
  const at=Date.parse(row.created_at),link=row.trip===null?null:row.page_id?pageAddress(row.page_id):await tripPageLink(env,row.trip);
  const state:TripState={...NOTHING,trip:{point:'',date:row.created_at.slice(0,10),species:'',start_hour:0,end_hour:1,wind_limit:null,gust_limit:null,sea_limit:null},zone:PACIFIC,water:'',link:(link??'').replace(/^https:\/\//,''),stopped:row.message,fogAt:null,stormAt:null,period:null,reviewedAt:null};
  const {messages}=tripSchedule({id:row.trip_id,savedAt:at,cancelled:true,span:{launch:at+DAY_MS,end:at+DAY_MS},state,sent:to.sent,member:{channels,morningHour:null,anyHour:member.anyHour,plan:'exempt'},at:now,promises:{'renewal 30 days later':'','free trip given again':''}});
  if(messages.length)await send(env,to,{trip:row.trip_id,messages,found:null,now,owed:[],still:["EXISTS (SELECT 1 FROM alert_events WHERE id=? AND status='pending')",row.event],
    told:()=>[db(env).prepare("UPDATE alert_events SET status='delivered',delivered_at=? WHERE id=? AND status='pending'").bind(new Date(now).toISOString(),row.event)]});
}

interface Order {trip:string;messages:Due[];found:(Found&{warningsOnly?:boolean})|null;now:number;
  /** SQL that must still hold when the row is written, and its values. */ still:[string,...(string|null)[]];
  /** What to write with a message that went. */ told:(kind:MessageKind)=>D1PreparedStatement[];
  /** What a missed message brings, for K-12 to act on. */ owed:{id:string;remedy:string}[]}
async function send(env:Env,to:Recipient,{trip,messages,found,now,still:[still,...values],told,owed}:Order):Promise<Checked>{
  const {owner,sent}=to,rows=sent.filter(r=>r.trip===trip),words=JSON.stringify(found);
  const unseen='(SELECT COUNT(*) FROM trip_message WHERE trip_id=?)=?';
  const tries=await Promise.all(messages.map(async (due,i)=>{
    const n=rows.filter(r=>r.key===due.key).length+messages.slice(0,i).filter(m=>m.key===due.key).length+1;
    const channels:Sent['channels']={...Object.fromEntries(due.channels.map(c=>[c,'open'])),...due.textAt===null?{}:{text:'held'}};
    return {due,n,id:await hash(due.key+':'+n),tag:await hash(due.key),channels};
  }));
  const claimed=await db(env).batch([
    ...owed.map(o=>db(env).prepare('INSERT OR IGNORE INTO trip_remedy(id,owner,trip_id,remedy,created_at) SELECT ?,?,?,?,? WHERE '+unseen+' AND '+still).bind(o.id,owner,trip,o.remedy,new Date(now).toISOString(),trip,rows.length,...values)),
    ...tries.map(({due,n,id,channels},i)=>db(env).prepare('INSERT OR IGNORE INTO trip_message(id,owner,trip_id,key,try,kind,at,push,email,text,segments,found) SELECT ?,?,?,?,?,?,?,?,?,?,?,? WHERE '+unseen+' AND '+still)
      .bind(id,owner,trip,due.key,n,due.kind,now,channels.push??null,channels.email??null,channels.text??null,due.message.segments,words,trip,rows.length+i,...values))]);
  let any=false,open=false,ours=false;
  for(const [i,{due,id,tag,channels}] of tries.entries()){
    // Another check has written it, or the trip is no longer the one that was read.
    if(!claimed[owed.length+i]!.meta.changes)continue;
    ours=true;
    const row={trip,key:due.key,kind:due.kind,at:now,channels,segments:due.message.segments,found:found!};sent.push(row);
    // Only a text that waits for the morning.
    if(!due.channels.length)continue;
    const {full,text}=due.message,expired:string[]=[],mail={owner,ref:id,subject:TITLE},out:Partial<Record<Channel,Said>>={};
    await Promise.all(due.channels.map(async c=>{out[c]=c==='push'?await push(env,to.subscriptions,full,tag,expired):await say(env,c==='email'?plugs.email:plugs.text,{...mail,body:c==='email'?full:text});}));
    for(const c of due.channels)channels[c]=out[c]!.status;
    const arrived=Object.values(channels).some(went);
    // A receipt can be here before the answer: what it said stays.
    await db(env).batch([db(env).prepare("UPDATE trip_message SET push=CASE WHEN push='open' THEN ? ELSE push END,email=CASE WHEN email='open' THEN ? ELSE email END,text=CASE WHEN text='open' THEN ? ELSE text END,email_id=COALESCE(email_id,?),text_id=COALESCE(text_id,?) WHERE id=?")
      .bind(out.push?.status??null,out.email?.status??null,out.text?.status??null,out.email?.id??null,out.text?.id??null,id),
      ...arrived?told(due.kind):[],...expired.map(phone=>db(env).prepare('DELETE FROM subscriptions WHERE id=?').bind(phone))]);
    to.subscriptions=to.subscriptions.filter(s=>!expired.includes(s.id));
    any||=arrived;open||=!arrived;
    // Email and push take over within 10 minutes: the timer alone is too slow.
    if(channels.text==='failed'&&!went(channels.push)&&!went(channels.email))await checkSoon(env,owner,now).catch(()=>console.error(JSON.stringify({event:'trip_message_recheck_failed'})));
    console.log(JSON.stringify({event:'trip_message',kind:due.kind,...channels}));
  }
  return {outcome:any?'delivered':open?'held':ours?'unchanged':'skipped',created:ours};
}
const checkSoon=async(env:Env,owner:string,now:number)=>env.TRIP_QUEUE?.sendBatch([{body:{owners:[owner],slot:new Date(Math.floor(now/SLOT_MS)*SLOT_MS).toISOString()},contentType:'json'}]);

/** A push service takes 4,096 bytes, encrypted. */
const PUSH_MAX=3000;
interface Said {status:'accepted'|'failed'|'open';id?:string}
/** To every phone of his: one that took it is enough. */
async function push(env:Env,subscriptions:SubscriptionRow[],full:string,tag:string,expired:string[]):Promise<Said>{
  const answers=await Promise.all(subscriptions.map(async s=>{const {status}=await sendPush(env,s,{title:TITLE,body:full.slice(0,PUSH_MAX),eventId:tag,url:'/#forecast'});if(status==='expired')expired.push(s.id);return status;}));
  return {status:answers.includes('accepted')?'accepted':answers.includes('uncertain')?'open':'failed'};
}
/** A provider's id has a letter in it: a number or an address that a sender returns by mistake is not kept. */
const PROVIDER_ID=/^(?=.*[A-Za-z])[A-Za-z0-9_-]{8,100}$/;
/** One message to one sender. Whatever can't be told, an error, no answer in time or an answer that is none, is open: it may have gone. Nothing of an error is kept: it can carry the number. */
async function say(env:Env,sender:Sender|null,message:Parameters<Sender['send']>[1]):Promise<Said>{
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
 * What a provider reports of a text or an email later, by its own id for it or by our `ref`. `unknown`: neither is ours; if it came before our answer was
 * written the provider should ask again. An accepted message can still fail; one that failed stays so. It throws when the check that has to follow a failed
 * text can't be queued: then the provider asks again too, and nothing is lost by it.
 */
export async function tripReceipt(env:Env,{channel,id,ref=null}:{channel:'text'|'email';id:string;ref?:string|null},status:'accepted'|'failed',now=Date.now()):Promise<'settled'|'unknown'>{
  if(!PROVIDER_ID.test(id))return 'unknown';
  const which=`(${channel}_id=? OR id=?)`;
  const [,read]=await db(env).batch<{owner:string;state:Outcome}>([
    db(env).prepare(`UPDATE trip_message SET ${channel}=?,${channel}_id=COALESCE(${channel}_id,?) WHERE ${which} AND ${channel} IN (${status==='failed'?"'open','accepted'":"'open'"})`).bind(status,id,id,ref),
    db(env).prepare(`SELECT owner,${channel} AS state FROM trip_message WHERE ${which} LIMIT 1`).bind(id,ref)]);
  const row=read!.results[0];if(!row)return 'unknown';
  if(channel==='text'&&status==='failed'&&row.state==='failed')await checkSoon(env,row.owner,now);
  return 'settled';
}
