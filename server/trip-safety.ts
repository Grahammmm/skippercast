// The safety stop: when a message to a member was wrong or never came, nobody is told "within" or "close" any more and nothing is sold, until an admin starts again.
//
// Two checks run with every check of a member's trip (trip-members.ts), before anything is sent:
//   launch        at the launch hour a warning, a restriction for his boat or our hazardous reading is in force, and what he was told last says "within" or "close"
//   restriction   45 minutes after a restriction for his boat was issued it is in force, and no way has accepted a message that names it; for whoever has a way switched on
// A check comes up to a quarter hour after its moment, or later, and judges that moment all the same. What was in force then is told by the bar report, which keeps
// the restrictions that are over (`past`), and by the log of each NWS zone. What was so of him then, by the row of a restriction: it is written when the restriction
// is first seen for his trip, and follows his ways and his trip until the 45 minutes are over.
// What each found is one row in safety_check, and a failure opens the one row in safety_stop, in the same transaction. A check that can't be made is neither: it
// is written down, made again with the next check of the trip, and is a failure after an hour.
//
// A check of a trip that throws before the two are made leaves a third row, `check` (notMade): the same hour counts for it.
//
// Who asks: the messages and the free alerts (stopOf), the trip page, the app, and whatever sells (safetyStop). `withheld` in alert-policy.ts takes the words out.
import {advisoryApplies} from './alert-policy.ts';
import type {Assessment} from './alert-policy.ts';
import {promises} from './trip-call.ts';
import {restriction} from './trip-message.ts';
import type {Found} from './trip-message.ts';
import {entranceLine} from './bar-report.ts';
import {nextTexts,texting} from './trip-schedule.ts';
import type {Channel,Sent} from './trip-schedule.ts';
import {plugs} from './trip-plugs.ts';
import {db, hash} from './http.ts';
import type {BarState,PastRestriction} from './bar-report.ts';
import {ZONE_MEMORY_MS} from './trip-zones.ts';
import type {FeedCache, ZoneReading} from './trip-zones.ts';
import type {Env} from './env.ts';

const MINUTE=60000, HOUR=60*MINUTE, ZONE='America/Los_Angeles';
/** So long a message has to reach him. */
export const IN_TIME_MS=45*MINUTE;
/** A check that can't be made for this long has failed. */
const CANNOT_MS=HOUR;
/** A trip that is over is still looked at for this long: what was issued in its last minutes has its 45, and a check that can't be made its hour. */
const AFTER_MS=2*HOUR;
/** The file is read every quarter hour. A restriction that we first read later than this after its own time came to us late. */
const READ_EVERY_MS=15*MINUTE,SOURCE_LATE_MS=READ_EVERY_MS;

/** `ended`: we stop judging limits for good. `id` null: it can't be read whether a stop stands, and then one does. */
export interface Stop {id:string|null; kind:'stopped'|'ended'; at:number; seen:string; told_at:number|null; told:number;
  /** The last failure under it, epoch ms. */ last:number}
const UNREAD:Stop={id:null,kind:'stopped',at:0,seen:'',told_at:null,told:1,last:0};
const STANDS='SELECT id,kind,at,seen,told_at,told,COALESCE((SELECT MAX(at) FROM safety_check WHERE stop_id=safety_stop.id),at) AS last FROM safety_stop WHERE open IS NOT NULL ORDER BY kind LIMIT 1';
/** SQL: no stop stands. It is part of the statement that claims a send whose words hold a promise, so of a stop and a send one comes first. */
export const NO_STOP='NOT EXISTS (SELECT 1 FROM safety_stop WHERE open IS NOT NULL)';
/** Whether it stands, to go along in a batch. */
export const standing=(env:Env):D1PreparedStatement=>db(env).prepare(STANDS);
const failed=(what:string,error:unknown)=>console.error(what,{reason:String((error as Error)?.message).slice(0,200)});

/** Does the stop stand? Null: no. Ask right before each use and keep no answer. It never throws: what can't be read says "stopped". */
export async function safetyStop(env:Env):Promise<Stop|null>{
  try{return await db(env).prepare(STANDS).first<Stop>()??null;}catch(error){failed('The safety stop could not be read, so it stands',error);return UNREAD;}
}
/** The same within one run of checks, once for each owner: `readingStop` puts it there. */
export function stopOf(env:Env,feeds:FeedCache):Promise<Stop|null>{
  if(!feeds.has('stop'))feeds.set('stop',safetyStop(env));
  return feeds.get('stop')!;
}
/** A read of trips that brings the stop along in the same call, so it costs no query. If the two can't be read together the trips are read alone, and the stop stands. */
export async function readingStop<T>(env:Env,feeds:FeedCache,trips:D1PreparedStatement):Promise<T[]>{
  let rows:T[],stop:Stop|null;
  try{const [list,stands]=await db(env).batch([trips,db(env).prepare(STANDS)]);rows=list!.results as T[];stop=(stands!.results[0] as Stop|undefined)??null;}
  catch(error){rows=(await trips.all<T>()).results;failed('The safety stop could not be read, so it stands',error);stop=UNREAD;}
  feeds.set('stop',Promise.resolve(stop));
  if(stop)await tell(env,stop);
  return rows;
}

// ---- the two checks ---------------------------------------------------------------------------

export interface CheckRow {id:string; trip_id:string; which:'launch'|'restriction'|'check'; state:'fine'|'again'|'cannot'|'failed'; first_at:number; seen:string;
  /** Of a launch, what was in force and its time of issue. Of a restriction, `Watched`. */ issued:string|null}
export const CHECK_ROWS='SELECT id,trip_id,which,state,first_at,seen,issued FROM safety_check WHERE trip_id IN (SELECT value FROM json_each(?))';
export interface Looked {
  trip:{id:string; /** What toldNow (trip-members.ts) wrote: the one word on what reached him last. */ last_assessment:string|null}; /** Trip saved, or member since, epoch ms. */ savedAt:number; memberSince:number;
  /** Null: no length held. */ boatFt:number|null; /** The trip goes through the Morro Bay entrance. */ entrance:boolean;
  /** The ways he has switched on, also one that has no sender here. */ ways:readonly Channel[]; /** Bad news by text at any hour. */ anyHour:boolean;
  span:{launch:number;end:number}; now:number; /** All its hours judged by what is known now, nothing withheld. */ whole:()=>Assessment; /** When that forecast was built, epoch ms. */ built:number; /** All its hours, Unix seconds. */ times:number[]; zones:ZoneReading; bar:BarState|null;
  /** Every try at a message about this trip, oldest first. */ sent:readonly Sent[]; rows:readonly CheckRow[]}
/**
 * A restriction for his boat, as the last check before his 45 minutes were over saw him. Its row stays `again` while nothing is wrong. `due`: when they are over; null while there is
 * no way or no trip that it could be for. `saved`: the trip it was seen for. `ways`: since when each counts, 0 for one that was there when the restriction was first seen.
 */
interface Watched {since:number; words:string; due:number|null; saved:number; ways:Record<string,number>}
type Verdict={state:'fine'}|{state:'again';issued:Record<string,number>|Watched}|{state:'cannot';why:string;issued?:Watched}|{state:'failed';seen:string;late?:number|null};
/** The messages that say something of the trip as a check found it. */
const tellsOf=(sent:readonly Sent[])=>sent.filter(r=>!['missed','stopped','withdrawn','ended'].includes(r.kind));
interface Finding {id:string; which:'launch'|'restriction'; first:number; verdict:Verdict}

const said=(at:number)=>new Intl.DateTimeFormat('en-US',{timeZone:ZONE,weekday:'short',month:'short',day:'numeric',hour:'numeric',minute:'2-digit'}).format(at);
/** What he was told last. Null: nothing. It throws when that can't be read. */
export function toldLast({trip,sent}:Pick<Looked,'trip'|'sent'>):Assessment|null{
  const last=JSON.parse(trip.last_assessment??'null') as Assessment|null;
  // A message on a trip without a judgement of the limits keeps the numbers, but said nothing of them.
  return last&&sent.some(r=>(r.found as Found|null)?.warningsOnly&&r.found.assessment.checked_at===last.checked_at)?null:last;
}
/** It said "within" or "close". A free alert says "within limits" by its status, and never "close". */
export const promised=(a:Assessment|null):boolean=>a!==null&&(promises(a.call)||a.status==='within limits');
/** The same at an earlier moment. When something reached him after it, or his trip was changed, the messages tell; without one from before it isn't known, and that throws. */
function toldBy(look:Looked,by:number):Assessment|null{
  const last=toldLast(look);if(look.savedAt<=by&&!(Date.parse(last?.checked_at??'')>by))return last;
  const before=look.sent.filter(r=>r.kind!=='missed'&&r.kind!=='stopped'&&r.at<=by&&Object.values(r.channels).some(s=>s==='accepted'||s==='open'&&!r.sending)).at(-1);
  if(!before)throw Error('What he was told then is not known');
  return (before.found as Found&{warningsOnly?:boolean}).warningsOnly?null:before.found.assessment;
}
/** His trip was there at the launch hour. One that was changed since had a promise before it. */
function wasWatched(look:Looked):boolean{
  if(look.savedAt<=look.span.launch)return true;
  try{return promised(toldBy(look,look.span.launch));}catch{return false;}
}

/** A reading that comes this soon after the launch hour is the one of the launch hour. */
const AT_ONCE_MS=MINUTE;
const NWS='NWS ',label=(a:Notice)=>NWS+(typeof a?.event==='string'?a.event:'notice we could not read');
type Notice=ZoneReading['alerts'][number];
/** The NWS notices on this trip in force at `at`, each to its time of issue, and whether that can be told: `sure`. */
function noticesAt({zones,times}:Looked,at:number):{force:[string,number][];sure:boolean}{
  const applies=(a:Notice)=>advisoryApplies(a,times.length?times[0]!*1000:null,times.length?times.at(-1)!*1000:null),force:[string,number][]=[];let sure=zones.logs!==undefined||!zones.unread;
  // Known now, and issued by then.
  for(const a of zones.alerts)if(applies(a)&&!(Date.parse(a?.sent)>at))force.push([label(a),Date.parse(a?.sent)]);
  for(const log of zones.logs??[]){
    const i=log.findLastIndex(r=>r.from<=at+AT_ONCE_MS),was=log[i],next=log[i+1];
    // Not read in the hour before.
    if(!was||at-was.to>=ZONE_MEMORY_MS){sure=false;if(!was)continue;}
    for(const a of was.alerts){
      const name=label(a),ends=Date.parse(a?.ends??a?.expires);if(!applies(a)||Date.parse(a?.sent)>at||ends<=at)continue;
      // Gone at the first reading after the launch: it ran out by itself since, or nobody knows when it was taken back.
      if(was.to<at&&next&&!next.alerts.some(b=>label(b)===name)&&!(ends<=next.from)){if(!force.some(([other])=>other===name))sure=false;continue;}
      // NWS issues the same warning anew: it counts from its first time.
      for(let j=i;j>=0;j--){const same=log[j]!.alerts.filter(b=>label(b)===name);if(!same.length||j<i&&log[j+1]!.from-log[j]!.to>=ZONE_MEMORY_MS)break;for(const b of same)force.push([name,Date.parse(b?.sent)]);}
    }
  }
  return {force,sure};
}
/** The restrictions of the last two days, oldest first; the one in force has no end. */
const restrictionsOf=(bar:BarState|null):PastRestriction[]=>bar?[...bar.past??[],...bar.restriction?[{report:bar.restriction,since:bar.since??bar.restriction.at,seen:bar.seen??null,until:Infinity}]:[]]:[];
/** What a restriction says to his boat, without its hour. Null: it isn't for him. */
function wordsOf(r:PastRestriction,{entrance,boatFt,now}:Looked):string|null{
  return entrance?restriction({entrance:entranceLine({report:r.report,restriction:r.report,missing:false,readAt:now},boatFt,now)} as Found['assessment']):null;
}

const GUARD='the Coast Guard\'s report';
/** Judged is what was in force at the launch hour. What was issued less than 45 minutes before it is looked at again when they are over: `prior` holds what it was. */
function atLaunch(look:Looked,prior:CheckRow|undefined):Verdict{
  const {span:{launch},now,bar,sent}=look,force:Record<string,number>={},add=(name:string,at:number)=>{force[name]=name in force?Math.min(force[name]!,at):at;};let why:string|null=null;
  try{
    if(prior?.state==='again')Object.assign(force,JSON.parse(prior.issued!));
    else{
      if(!promised(toldBy(look,launch)))return {state:'fine'};
      const nws=noticesAt(look,launch),{entrance,call,values}=look.whole();
      for(const [name,at] of nws.force)add(name,at);
      if(!nws.sure)why='the NWS alerts';
      for(const r of restrictionsOf(bar))if(r.since<=launch&&r.until>launch&&wordsOf(r,look)!==null)add('Coast Guard restriction at Morro Bay',r.since);
      if(entrance){
        // Our own reading has no time of issue. The first message we made with it has, since the last one without: it is made at the check that first reads it.
        const hazard='hazardous reading of our entrance estimate',rough=(r:Sent|undefined)=>(r?.found.assessment.entrance?.estimate.hazardous??null)!==null;
        const tells=tellsOf(sent),first=tells[tells.findLastIndex(r=>!rough(r))+1]?.at??Infinity,later=look.built>launch+AT_ONCE_MS;
        if(entrance.estimate.hazardous!==null){if(!later||first<=launch)add(hazard,Math.min(first,launch));else if(!tells.length)why??='our entrance estimate';}
        // The forecast of now came after the launch, and the one before it was hazardous.
        else if(later&&rough(tells.findLast(r=>r.at<=launch)))why??='our entrance estimate';
        // It was out at the launch hour, and what is there now is from after it.
        if(entrance.kind==='not-checked'&&entrance.blocks||prior?.seen===GUARD&&!(bar?.report&&bar.report.at<=launch))why??=GUARD;
        if(!call||Object.values(values).every(v=>v===null))why??='the forecast, for our entrance estimate';
      }
    }
    const broken=Object.entries(force).filter(([,at])=>now-at>=IN_TIME_MS&&promised(toldBy(look,Math.max(launch,at+IN_TIME_MS)))).map(([name])=>name);
    if(broken.length)return {state:'failed',seen:`A trip began on ${said(launch)}, with this in force: ${broken.join(', ')}. Our last message to the member said "within" or "close".`};
  }catch{return {state:'cannot',why:'what the member was told last'};}
  if(Object.values(force).some(at=>!Number.isFinite(at)))return {state:'cannot',why:'when a notice was issued'};
  if(why)return {state:'cannot',why};
  const wait=Object.entries(force).filter(([,at])=>now-at<IN_TIME_MS);
  return wait.length?{state:'again',issued:Object.fromEntries(wait)}:{state:'fine'};
}

/** Accepted by `due` and naming it: since it was issued, or by the last message before. Reported again in the same words it is no news. */
function heardOf({sent}:Looked,words:string,since:number,due:number):boolean{
  const accepted=tellsOf(sent).filter(r=>r.at<=due&&Object.values(r.channels).includes('accepted')),names=(r:Sent)=>restriction(r.found.assessment)===words;
  return accepted.some(r=>r.at>=since&&names(r))||accepted.length>0&&names(accepted.at(-1)!);
}
/** One restriction, 45 minutes after it was issued. Null: there is nothing to write down. What came after those 45 minutes, to it, to his ways or to his trip, changes nothing. */
function named(look:Looked,r:PastRestriction,prior:CheckRow|undefined):Verdict|null{
  const {bar,span,savedAt,ways,anyHour,now}=look,was=prior?.issued?JSON.parse(prior.issued) as Watched:null;
  let w=was;
  if(!was||was.due===null||now<was.due||savedAt!==was.saved&&savedAt<was.due){
    // His time isn't over, or no check has seen him in it: he is taken as he is now.
    const words=r.since>span.end?null:wordsOf(r,look);if(words===null)return was&&{state:'again',issued:{...was,due:null,saved:savedAt}};
    // A trip saved later, or not watched yet, has its 45 minutes from then. So has a way that he switched on since the restriction was first seen.
    const from=Math.max(r.since,savedAt,span.launch-72*HOUR),on:Record<string,number>={};let due=Infinity;
    for(const c of ways){
      const night=c==='text'&&!anyHour,key=night?'text by day':c,start=Math.max(from,on[key]=was?was.ways[key]??now:0);
      // Text, and he wants none at night: when the 45 minutes meet the night they count from 5 am. A trip that is over by then has no text to come.
      const five=night&&!(texting(start)&&texting(start+IN_TIME_MS-1))?nextTexts(start):null;
      due=Math.min(due,five===null?start+IN_TIME_MS:five>span.end?Infinity:five+IN_TIME_MS);
    }
    w={since:r.since,words,due:Number.isFinite(due)?due:null,saved:savedAt,ways:on};
  }
  const {words,due}=w!,again:Verdict={state:'again',issued:w!};
  // Over before his time was.
  if(r.until<(due??Infinity)||r.until===due)return was&&{state:'fine'};
  if(due===null)return again;
  if(heardOf(look,words,r.since,due))return was&&again;
  if(now<due)return again;
  // The file was not read since: it may have been lifted before. The next quarter hour reads it.
  if(r.until===Infinity&&bar!.readAt<due)return now-bar!.readAt<=READ_EVERY_MS?again:{state:'cannot',why:'whether the restriction was still in force',issued:w!};
  const late=r.seen!==null&&r.seen-r.since>SOURCE_LATE_MS?Math.round((r.seen-r.since)/MINUTE):null;
  return {state:'failed',late,seen:`The Coast Guard restricted the Morro Bay entrance on ${said(r.since)}, for a member's boat too, and 45 minutes later none of his ways had accepted a message that names it.${r.until===Infinity?'':` It was lifted or replaced on ${said(r.until)}, after that.`}${late===null?'':` The source was late: we first read that report on ${said(r.seen!)}, ${late} minutes after its own time.`}`};
}

/** Both checks of one trip. It writes only what is new, and returns the stop that a failure has opened or found open. */
export async function safetyChecks(env:Env,look:Looked):Promise<Stop|null>{
  const {trip,span,now,bar}=look,found:Finding[]=[],rows=look.rows.filter(r=>r.trip_id===trip.id);
  if(now>span.end+AFTER_MS)return null;
  const add=(which:Finding['which'],id:string,prior:CheckRow|undefined,verdict:Verdict)=>found.push({id,which,first:prior?.state===verdict.state||prior?.state==='cannot'?prior.first_at:now,verdict});
  if(now>=span.launch&&look.memberSince<=span.launch){
    const id=await hash(`${trip.id}:launch:${span.launch}`),prior=rows.find(r=>r.id===id);
    if(prior?.state!=='fine'&&prior?.state!=='failed'&&(prior||wasWatched(look)))add('launch',id,prior,atLaunch(look,prior));
  }
  const known=new Set<string>();
  for(const r of restrictionsOf(bar)){
    const id=await hash(`${trip.id}:restriction:${r.since}`),prior=rows.find(p=>p.id===id);known.add(id);
    const verdict=prior?.state==='fine'||prior?.state==='failed'?null:named(look,r,prior);if(verdict)add('restriction',id,prior,verdict);
  }
  // One that he was watched for, and nothing can be read of it now: whether it was in force when his time was over isn't known.
  for(const prior of rows)if(prior.which==='restriction'&&prior.state!=='fine'&&prior.state!=='failed'&&!known.has(prior.id)){
    const w=JSON.parse(prior.issued!) as Watched;if(w.due!==null&&now>=w.due&&!heardOf(look,w.words,w.since,w.due))add('restriction',prior.id,prior,{state:'cannot',why:'whether the restriction was still in force',issued:w});
  }
  const writes:D1PreparedStatement[]=[];
  for(const f of found){
    if(f.verdict.state==='cannot'&&now-f.first>=CANNOT_MS)f.verdict={state:'failed',seen:`A safety check of a member's trip could not be made for an hour. What could not be read: ${f.verdict.why}.`};
    const v=f.verdict,failure=v.state==='failed',seen=v.state==='failed'?v.seen:v.state==='cannot'?v.why:'';
    // The same as before.
    const issued=v.state!=='fine'&&v.state!=='failed'&&v.issued?JSON.stringify(v.issued):null;
    if(!failure&&rows.some(r=>r.id===f.id&&r.state===v.state&&r.issued===issued))continue;
    // One transaction: no failure without its stop, and no stop for a check that another run has finished meanwhile. While one stands, a further failure is written under it.
    if(failure)writes.push(db(env).prepare("INSERT OR IGNORE INTO safety_stop(id,kind,open,at,seen,trip_id) SELECT ?,'stopped','stopped',?,?,? WHERE NOT EXISTS (SELECT 1 FROM safety_stop WHERE open IS NOT NULL) AND NOT EXISTS (SELECT 1 FROM safety_check WHERE id=? AND state IN ('failed','fine'))")
      .bind(crypto.randomUUID(),now,seen,trip.id,f.id));
    writes.push(db(env).prepare(`INSERT INTO safety_check(id,trip_id,which,state,first_at,at,seen,issued,source_late,stop_id) VALUES(?,?,?,?,?,?,?,?,?,${failure?'(SELECT id FROM safety_stop WHERE open IS NOT NULL ORDER BY kind LIMIT 1)':'NULL'})
      ON CONFLICT(id) DO UPDATE SET state=excluded.state,first_at=excluded.first_at,at=excluded.at,seen=excluded.seen,issued=excluded.issued,source_late=excluded.source_late,stop_id=excluded.stop_id WHERE safety_check.state NOT IN ('failed','fine')`)
      .bind(f.id,trip.id,f.which,v.state,f.first,now,seen,issued,v.state==='failed'?v.late??null:null));
  }
  // Both could be made again.
  if(rows.some(r=>r.trip_id===trip.id&&r.which==='check'&&r.state==='cannot'))writes.push(db(env).prepare("UPDATE safety_check SET state='fine',at=? WHERE trip_id=? AND which='check' AND state='cannot'").bind(now,trip.id));
  if(!writes.length)return null;
  const done=await db(env).batch([...writes,db(env).prepare(STANDS)]);
  if(!found.some(f=>f.verdict.state==='failed'))return null;
  const stop=(done.at(-1)!.results[0] as Stop|undefined)??null;
  console.error(JSON.stringify({event:'safety_check_failed',which:found.filter(f=>f.verdict.state==='failed').map(f=>f.which),stands:stop?.kind??null}));
  if(stop)await tell(env,stop);
  return stop;
}

export interface NotMade {id:string; savedAt:number; span:{launch:number;end:number}; /** A restriction at Morro Bay would be his. */ entrance:boolean; /** It could not be read whether he is a member. */ unsure:boolean}
/**
 * The check of these trips threw before the two were made. One row for each trip, from the first time on; an hour later it is a failure. It counts only while
 * there is something to check: the restriction all the time, the launch from its hour on until it was made. Of someone who may be no member, only a trip that has
 * a member's message. It never throws: if the database doesn't answer either, nothing is written down.
 */
export async function notMade(env:Env,trips:readonly NotMade[],now:number):Promise<void>{
  const writes:D1PreparedStatement[]=[],why='A safety check of a member\'s trip could not be made for an hour: the check of the trip failed each time.';
  for(const {id,savedAt,span,entrance,unsure} of trips){
    if(now>span.end+AFTER_MS||!entrance&&(now<span.launch||savedAt>span.launch))continue;
    writes.push(db(env).prepare(`INSERT INTO safety_check(id,trip_id,which,state,first_at,at,seen) SELECT ?||':'||(SELECT COUNT(*) FROM safety_check WHERE trip_id=? AND which='check' AND state='failed'),?,'check','cannot',?,?,'the trip itself'
      WHERE (? OR NOT EXISTS (SELECT 1 FROM safety_check WHERE id=? AND state IN ('fine','failed'))) AND (? OR EXISTS (SELECT 1 FROM trip_message WHERE trip_id=?))
        AND NOT EXISTS (SELECT 1 FROM safety_check c JOIN safety_stop s ON s.id=c.stop_id WHERE c.trip_id=? AND c.which='check' AND s.open IS NOT NULL)
      ON CONFLICT(id) DO UPDATE SET first_at=CASE WHEN safety_check.state='cannot' THEN safety_check.first_at ELSE excluded.first_at END,state='cannot',at=excluded.at,seen=excluded.seen`)
      .bind(await hash(id+':check'),id,id,now,now,Number(entrance),await hash(`${id}:launch:${span.launch}`),Number(!unsure),id,id));
    const over="trip_id=? AND which='check' AND state='cannot' AND at=? AND first_at<=?",mine=[id,now,now-CANNOT_MS];
    writes.push(db(env).prepare(`INSERT OR IGNORE INTO safety_stop(id,kind,open,at,seen,trip_id) SELECT ?,'stopped','stopped',?,?,? WHERE ${NO_STOP} AND EXISTS (SELECT 1 FROM safety_check WHERE ${over})`).bind(crypto.randomUUID(),now,why,id,...mine),
      db(env).prepare(`UPDATE safety_check SET state='failed',seen=?,stop_id=(SELECT id FROM safety_stop WHERE open IS NOT NULL ORDER BY kind LIMIT 1) WHERE ${over}`).bind(why,...mine));
  }
  if(!writes.length)return;
  try{const stop=(await db(env).batch([...writes,standing(env)])).at(-1)!.results[0] as Stop|undefined;if(stop)await tell(env,stop);}
  catch(error){failed('A check that could not be made could not be written down',error);}
}

// ---- telling Graham ---------------------------------------------------------------------------

/** A call that has not come back for this long was cut off: it is made again. */
const TELL_AGAIN_MS=10*MINUTE;
/** Once for each stop, by whichever check comes first. One that fails or is cut off is made again; it never throws. */
async function tell(env:Env,stop:Stop):Promise<void>{
  const {tellGraham}=plugs,now=Date.now();if(!tellGraham||stop.id===null||stop.told||stop.told_at!==null&&now-stop.told_at<TELL_AGAIN_MS)return;
  let timer:ReturnType<typeof setTimeout>|null=null;
  try{
    const mine=await db(env).prepare('UPDATE safety_stop SET told_at=? WHERE id=? AND told=0 AND told_at IS ?').bind(now,stop.id,stop.told_at).run();if(!mine.meta.changes)return;
    const late=new Promise<never>((_,no)=>{timer=setTimeout(()=>no(Error('late')),plugs.waitMs);});
    await Promise.race([late,tellGraham(env,{at:stop.at,words:stop.kind==='ended'
      ?`Since ${said(stop.at)} SkipperCast no longer judges limits, for good, and nothing is sold. Reason: ${stop.seen}`
      :`SkipperCast stopped on ${said(stop.at)}: nobody is told "within" or "close", and nothing is sold. What we saw: ${stop.seen} Members who had such a message are told not to use it. Warnings still go out. To start again, open Safety in the admin.`})]);
    await db(env).prepare('UPDATE safety_stop SET told=1 WHERE id=?').bind(stop.id).run();
  }catch{console.error(JSON.stringify({event:'safety_stop_tell_failed'}));}
  finally{clearTimeout(timer);}
}

// ---- the admin --------------------------------------------------------------------------------

/** The staged tests, each on a real phone. A result holds the moment each message arrived. */
export const STAGED={evening:'The forecast gets worse at 9 pm',night:'The forecast gets worse at 3 am',feed:'The forecast stops',recovery:'The forecast is back',surf:'A surf notice on a kayak trip',before:'A Coast Guard restriction before launch',
  after:'A Coast Guard restriction after launch',all:'A restriction on all boats, for a 26 ft boat'} as const;
export type Outcome={ok:true}|{ok:false;error:string};
const no=(error:string):Outcome=>({ok:false,error}),written=(v:unknown):string|null=>{const text=typeof v==='string'?v.trim():'';return text.length>=10&&text.length<=1000?text:null;};
interface TestRow {id:string; at:number; passed:number; arrived:string}
const NEWEST='SELECT id,at,passed,arrived FROM safety_test ORDER BY at DESC,rowid DESC LIMIT 1';
/** Do the tests that ran last let us start again? Every message must have arrived after the stop and after the last failure under it. */
const after=(test:TestRow|null|undefined,{last}:Stop):boolean=>Boolean(test?.passed)&&Object.values(JSON.parse(test!.arrived) as Record<string,number>).every(t=>t>last);

export async function safetyReport(env:Env){
  const [stands,stops,checks,tests]=await db(env).batch([db(env).prepare(STANDS),
    db(env).prepare('SELECT id,kind,open,at,seen,trip_id,cause,restarted_at FROM safety_stop ORDER BY at DESC,rowid DESC LIMIT 20'),
    db(env).prepare("SELECT which,state,trip_id,at,seen,source_late FROM safety_check WHERE state IN ('failed','cannot') ORDER BY at DESC LIMIT 50"),db(env).prepare(NEWEST)]);
  const stop=(stands!.results[0] as Stop|undefined)??null,test=(tests!.results[0] as TestRow|undefined)??null;
  return {stop:stop&&{id:stop.id,kind:stop.kind,at:stop.at,seen:stop.seen},may_restart:stop?.kind==='stopped'&&after(test,stop),stops:stops!.results,checks:checks!.results,
    test:test&&{at:test.at,passed:Boolean(test.passed),arrived:JSON.parse(test.arrived) as Record<string,number>},staged:STAGED};
}
/** A run of the staged tests: test to the time its message arrived. One that is missing did not arrive, and the run is kept as failed. */
export async function recordTests(env:Env,by:string,given:unknown,now=Date.now()):Promise<Outcome>{
  const times=given&&typeof given==='object'&&!Array.isArray(given)?given as Record<string,unknown>:{},arrived:Record<string,number>={};
  for(const [name,value] of Object.entries(times)){
    if(value===null||value==='')continue;
    const at=typeof value==='string'?Date.parse(value):NaN;
    if(!Object.hasOwn(STAGED,name)||!Number.isFinite(at)||at>now)return no('Each test needs the time its message arrived, and that can\'t be ahead.');
    arrived[name]=at;
  }
  if(!Object.keys(arrived).length)return no('Write down when the messages arrived.');
  await db(env).prepare('INSERT INTO safety_test(id,at,set_by,passed,arrived) VALUES(?,?,?,?,?)').bind(crypto.randomUUID(),now,by,Number(Object.keys(STAGED).every(name=>name in arrived)),JSON.stringify(arrived)).run();
  return {ok:true};
}
/** An admin starts again: the stop he was looking at, with its cause. The next check judges each trip anew. */
export async function restart(env:Env,by:string,id:unknown,why:unknown,now=Date.now()):Promise<Outcome>{
  const cause=written(why);if(!cause)return no('Write down the cause, in 10 to 1,000 characters.');
  const [stands,tests]=await db(env).batch([db(env).prepare(STANDS),db(env).prepare(NEWEST)]),stop=stands!.results[0] as Stop|undefined,test=tests!.results[0] as TestRow|undefined;
  if(!stop||stop.id!==id)return no('That stop no longer stands. Reload to see how it is now.');
  if(stop.kind==='ended')return no('We have stopped judging limits for good. That can\'t be started again.');
  if(!after(test,stop))return no('The staged tests have not passed since the stop, or since the last failure under it.');
  const done=await db(env).prepare("UPDATE safety_stop SET open=NULL,cause=?,restarted_at=?,restarted_by=?,test_id=? WHERE id=? AND open='stopped' AND NOT EXISTS (SELECT 1 FROM safety_stop WHERE open='ended') AND NOT EXISTS (SELECT 1 FROM safety_check WHERE stop_id=? AND at>?)").bind(cause,now,by,test!.id,stop.id,stop.id,stop.last).run();
  return done.meta.changes?{ok:true}:no('That stop no longer stands. Reload to see how it is now.');
}
/** What an admin types to confirm it. */
export const END_WORD='END';
/** We stop judging limits for good. There is no way back in the app. */
export async function endJudging(env:Env,by:string,why:unknown,confirm:unknown,now=Date.now()):Promise<Outcome>{
  const reason=written(why);if(!reason)return no('Write down the reason, in 10 to 1,000 characters.');
  if(confirm!==END_WORD)return no(`Type ${END_WORD} to confirm.`);
  const done=await db(env).prepare("INSERT OR IGNORE INTO safety_stop(id,kind,open,at,seen,set_by) VALUES(?,'ended','ended',?,?,?)").bind(crypto.randomUUID(),now,reason,by).run();
  if(!done.meta.changes)return no('That was set already.');
  const stop=await safetyStop(env);if(stop)await tell(env,stop);
  return {ok:true};
}
