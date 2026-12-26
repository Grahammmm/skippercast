// The way out by email (K-08): sign-in links, trip messages and the letters for other ports go through the company's email module (server/shared/email,
// a copy nobody edits here) to Postmark. It is off, and then no address is stored and no query is made, until every setting below is there and right.
//
// No kind keeps its words: an email that Postmark was too busy for has failed. What goes to a member then is trip-schedule.ts's to decide, from what is
// true at that moment, so an old "within" can't leave late. What the module still finds out by itself (an email without an answer, a bounce) runs on our
// timer of a quarter hour, emailTimer, though it is made for every minute: Postmark's own call (emailStatus) is what tells of a bounce at once,
// unless more than MOST_AT_A_CALL are waiting to be told.
//
// Nothing here logs or throws an address, a link or a word of an email.
import {accountEmail,cleanEmail} from './email-sign-in.ts';
import {db} from './http.ts';
import {everyMinute,send} from './shared/email/send.ts';
import {hashAddress,idOf} from './shared/email/postmark.ts';
import type {KindRules,Mailer,Store,Undelivered} from './shared/email/postmark.ts';
import {liftStop,STOPS,takeStatus} from './shared/email/status.ts';
import {PROVIDER_ID,toldNow,tripReceipt} from './trip-members.ts';
import {plugs,tellGraham} from './trip-plugs.ts';
import {unsubscribeAgain,unsubscribePage} from './shared/email/unsubscribe.ts';
import {noteRemoval} from './shared/removals/removals.ts';
import type {Kind as RemovalKind} from './shared/removals/removals.ts';
import {deployment} from './config.ts';
import {weekendSettings} from './weekend-settings.ts';
import {WEEKEND_COPY} from '../web/weekend-copy.ts';
import type {Env} from './env.ts';

const KINDS={'sign-in':{neverKept:true},trip:{neverKept:true},'port-news':{neverKept:true},weekend:{neverKept:true,bulk:true}} satisfies Record<string,KindRules>;
type Kind=keyof typeof KINDS;
/** `key` stands for this one letter for ever: the same one twice sends one. It may not hold an address or a link's token. */
export interface EmailMessage {to:string;subject:string;text:string;html:string;key:string;kind:Exclude<Kind,'trip'|'weekend'>}
/** Resolves once the mail service has taken the message. An error may name the address: it is never logged or shown. */
export interface EmailSender {send(message:EmailMessage):Promise<void>}

interface Settings {token:string;from:string;replyTo:string;hashKey:string;linkKey:string}
const TOKEN=/^[A-Za-z0-9_-]{16,100}$/,KEY=/^[\x21-\x7e]{32,200}$/;
const isAddress=(value:unknown):value is string=>{try{return typeof value==='string'&&cleanEmail(value)===value.toLowerCase();}catch{return false;}};
/** Every setting, or null: one that is missing or can't be right leaves email off. EMAIL_NOTICE_LIVE says that the privacy notice about addresses is live. */
function settings(env:Env):Settings|null{
  const {EMAIL_NOTICE_LIVE:live,POSTMARK_SERVER_TOKEN:token='',EMAIL_FROM:from,EMAIL_REPLY_TO:replyTo,EMAIL_HASH_KEY:hashKey='',EMAIL_LINK_KEY:linkKey=''}=env;
  return live==='true'&&env.DB&&TOKEN.test(token)&&isAddress(from)&&isAddress(replyTo)&&KEY.test(hashKey)&&KEY.test(linkKey)&&hashKey!==linkKey?{token,from,replyTo,hashKey,linkKey}:null;
}
/** So many emails, and so many bounces, a step of the timer takes in one run: with the rest of the cron they stay below the 50 database calls of a run (tests/test_email_sender.mjs counts them). What is left waits a quarter hour. */
const MOST=4;
/** Postmark's call about one bounce is a run of its own, with nothing else in it. It tells what else waits too, three database calls for each, and the module picks by chance. */
const MOST_AT_A_CALL=12;
const NOTHING_KEPT:Store={keep:async()=>{throw Error('The words of an email are not kept');},read:async()=>null,remove:async()=>{}};
/** Bulk email, which is the weekend letter's alone: its stream is there once it has a setting and Graham can be told. With the switch at false too: letters that went out before still have an outcome and bounces to be read. */
function bulkOf(env:Env,language:'en'|'es'):Pick<Mailer,'bulk'>{
  const weekend=plugs.tellGraham&&(weekendSettings(env)??weekendSettings(env,false));return weekend?{bulk:bulk(env,language,weekend.stream,weekend.address)}:{};
}
const WHERE='skippercast',NO_BUCKET={put:async()=>{throw Error('no bucket');}} as unknown as R2Bucket;
const bulk=(env:Env,language:'en'|'es',stream:string,postalAddress:string):NonNullable<Mailer['bulk']>=>({stream,postalAddress,page:`${deployment.public_origin}/email/unsubscribe/${language}`,removals:{bucket:env.REMOVALS??NO_BUCKET,where:WHERE},notNoted:async()=>{await notNoted(env);},words:WEEKEND_COPY[language].leave});
/** It counts, but a restore would lose it: a person has to know. True once he was told. */
async function notNoted(env:Env):Promise<boolean>{
  console.error(JSON.stringify({event:'removal_not_noted'}));
  return tellGraham(env,{at:Date.now(),words:'Somebody unsubscribed from the weekend letter. It counts, but it could not be written into the removal log. It is tried again every quarter hour. Don\'t put this database back to an earlier day before the log answers again.'});
}
/** What is left to do about a note for the removal log: nothing; the note, and Graham knows; or the note, and he couldn't be told either. */
export type Unnoted=null|'told'|'untold';
/** Notes that somebody took something back, for a restore. It never throws. `before`: what an earlier try left. */
export async function noteOut(env:Env,kind:RemovalKind,who:string,at:number,before:Unnoted=null):Promise<Unnoted>{
  if(await noteRemoval(env.REMOVALS??NO_BUCKET,{where:WHERE,kind,who,change:'out',at})==='noted')return null;
  return before==='told'||await notNoted(env)?'told':'untold';
}
const mailer=(env:Env,{token,from,replyTo,hashKey,linkKey}:Settings,database:D1Database=db(env),language:'en'|'es'='en',most=MOST):Mailer<Kind>=>({...bulkOf(env,language),db:database,token,kinds:KINDS,from:{name:'SkipperCast',address:from},replyTo,hashKey,linkKey,
  store:NOTHING_KEPT,most,undelivered:problem=>undelivered(env,problem),
  bouncesUnread:async(stream,since)=>{console.error(JSON.stringify({event:'email_bounces_unread',stream,since:new Date(since).toISOString()}));}});

/** The module waits 10 seconds for Postmark. So no email is handed over later than this after we were asked, and none leaves after the 12 seconds of trip-plugs.ts. */
const HAND_OVER_MS=1500;
class NotHanded extends Error{}
type Posted={state:'taken';id:string}|{state:'failed'}|{state:'unknown'};
/** What the trip message keeps of an email: Postmark's id. Where there is none, or one that no receipt would be taken with, it is ours, with a letter in it for certain. */
const receiptId=(id:string,given:string|null|undefined):string=>given&&PROVIDER_ID.test(given)?given:'email-'+id;
/** One email, once for its key. `failed`: it didn't go, or came back. `unknown`: it may have gone. `still`: asked last, once the email is claimed; false, and nothing is handed over. */
async function post(env:Env,set:Settings,key:string,letter:()=>Promise<Omit<Parameters<typeof send<Kind>>[1],'key'>|null>,still:()=>Promise<boolean>=async()=>true,language:'en'|'es'='en'):Promise<Posted>{
  const began=Date.now(),d=db(env);
  // The module's batch is its last step before Postmark: a database that stood still ends it there. Only for the call that claimed the email: another one asks Postmark
  // nothing, and what it reads is what became of the first.
  const inTime={prepare:(query:string)=>d.prepare(query),batch:async<T>(list:D1PreparedStatement[])=>{const done=await d.batch<T>(list);if(done.at(-1)!.results.length&&(!await still()||Date.now()-began>HAND_OVER_MS))throw new NotHanded();return done;}} as D1Database;
  let email;try{email=await letter();}catch{return {state:'failed'};}
  if(!email)return {state:'failed'};
  try{
    await send(mailer(env,set,inTime,language),{...email,key},began);
    const row=await d.prepare('SELECT state,problem,message_id FROM email WHERE id=?').bind(await idOf(key)).first<{state:string;problem:string|null;message_id:string|null}>();
    // One that Postmark took can have come back before this line, or before a second call.
    if(row?.state==='sent'&&row.message_id&&(row.problem===null||row.problem==='unknown'))return {state:'taken',id:receiptId(await idOf(key),row.message_id)};
    return {state:row&&['sent','failed','stopped'].includes(row.state)?'failed':'unknown'};
  }catch(error){return {state:error instanceof NotHanded?'failed':'unknown'};}
}

/** The sender of this deployment for sign-in links and the letters for other ports, or null. */
export function emailSender(env:Env):EmailSender|null{
  if(plugs.letters)return plugs.letters;
  const set=settings(env);
  return set&&{async send({key,...letter}){if((await post(env,set,`${letter.kind}:${key}`,async()=>letter)).state!=='taken')throw Error('The letter was not taken');}};
}
/** The key of a trip message's email. */
const tripKey=(ref:string)=>'trip:'+ref;
/** Trip messages: the address is looked up now, and only one that its owner has confirmed is there. It is looked up again right before Postmark is asked: he may have changed it, or gone. */
plugs.email={on:env=>settings(env)!==null,async send(env,{owner,ref,subject,body}){
  const set=settings(env);if(!set)return {status:'failed'};
  let to:string|null=null;
  const posted=await post(env,set,tripKey(ref),async()=>{to=await accountEmail(env,owner);return to===null?null:{kind:'trip',about:ref,to,subject,text:body};},async()=>await accountEmail(env,owner)===to);
  // Without an id say() keeps none.
  return posted.state==='taken'?{status:'accepted',id:posted.id}:posted.state==='failed'?{status:'failed'}:{status:'open',id:''};
},async settle(env,owner){
  await tellTaken(env,(await db(env).prepare(`SELECT id,trip_id FROM trip_message WHERE owner=? AND ${UNANSWERED}`).bind(owner).all<Unanswered>()).results);
}};
/** SQL: nobody has written yet what became of this message's email. */
const UNANSWERED="email='open' AND email_id IS NULL";
interface Unanswered {id:string;trip_id:string}
/** Tells those of these messages whose email Postmark has taken: two database calls, however many there are, because a trip check has to go on after it. */
async function tellTaken(env:Env,open:Unanswered[],limit=-1):Promise<void>{
  if(!open.length)return;
  const {results}=await db(env).prepare("SELECT about AS ref,id AS own,message_id AS id FROM email WHERE id IN (SELECT value FROM json_each(?)) AND state='sent' AND (problem IS NULL OR problem='unknown') ORDER BY sent_at LIMIT ?")
    .bind(JSON.stringify(await Promise.all(open.map(({id})=>idOf(tripKey(id))))),limit).all<{ref:string;own:string;id:string}>();
  if(!results.length)return;
  const taken=new Map(results.map(({ref,own,id})=>[ref,receiptId(own,id)])),trips=new Set(open.filter(m=>taken.has(m.id)).map(m=>m.trip_id));
  await db(env).batch([db(env).prepare(`UPDATE trip_message SET email='accepted',email_id=(SELECT value FROM json_each(?1) WHERE key=trip_message.id) WHERE id IN (SELECT key FROM json_each(?1)) AND ${UNANSWERED}`)
    .bind(JSON.stringify(Object.fromEntries(taken))),...[...trips].map(trip=>toldNow(env,'?',trip))]);
}

/** An email that didn't arrive. A trip message then counts as failed, and the schedule takes the other ways. Whoever asked for a link asks again. */
async function undelivered(env:Env,{id,kind,about,problem}:Undelivered):Promise<void>{
  console.warn(JSON.stringify({event:'email_undelivered',kind,problem}));
  // Unknown is what the message is already: open.
  if(kind!=='trip'||about===null||problem==='unknown')return;
  const sent=await db(env).prepare('SELECT message_id FROM email WHERE id=?').bind(id).first<{message_id:string|null}>();
  // `about` is the row's own id and was there before the email, so "unknown" means that the row went with its account.
  await tripReceipt(env,{channel:'email',id:receiptId(id,sent?.message_id),ref:about},'failed');
}

/** Postmark's call about a bounce or a complaint. Null: this deployment takes none. */
export async function emailStatus(env:Env,request:Request,now:number):Promise<Response|null>{
  const set=settings(env),password=env.EMAIL_STATUS_PASSWORD??'';if(!set||!KEY.test(password))return null;
  // Postmark calls again after an error.
  try{return await takeStatus(mailer(env,set,db(env),'en',MOST_AT_A_CALL),password,request,now);}catch{console.error('An email status call could not be stored');return new Response('Try again',{status:503});}
}
/** This address came back or complained, so nothing is sent to it any more. */
export async function addressStopped(env:Env,address:string):Promise<boolean>{
  const set=settings(env);
  return set!==null&&await db(env).prepare(`SELECT 1 FROM email_stop s WHERE s.address_hash=? AND s.scope='all' AND ${STOPS}`).bind(await hashAddress(mailer(env,set),address)).first()!==null;
}

/**
 * The person who is signed in wants our emails at the address of this account again, after one came back. That it is his was shown by the link he once used, and who he is by his session: no
 * email is needed for either. Postmark decides. `kept`: a complaint, or something new stopped it meanwhile. `unclear`: ask again later. Null: there is no address, or email is off.
 * The address may leave the account while we ask (he deletes it, or adds another). So it is looked up again right before the call, and once more with the lift.
 */
export async function writeAgain(env:Env,account:string,now:number):Promise<'lifted'|'kept'|'unclear'|null>{
  const set=settings(env),email=set&&await accountEmail(env,account);if(!set||!email)return null;
  const stopped=await addressStopped(env,email);
  if(await accountEmail(env,account)!==email)return null;
  if(!stopped)return 'lifted';
  // The module writes once, the lift, and only if `news` is what it was before the call. One transaction with it, and before it: `news` rises if the address is no longer this account's.
  const d=db(env),hash=await hashAddress(mailer(env,set),email);let gone=false;
  const whileHis={prepare:(query:string)=>({bind:(...values:unknown[])=>{
    const one=d.prepare(query).bind(...values);
    return {first:(column:string)=>one.first(column),run:async()=>{
      const [moved,lift]=await d.batch([d.prepare("UPDATE email_stop SET news=news+1 WHERE address_hash=? AND scope='all' AND NOT EXISTS (SELECT 1 FROM account_email WHERE user_id=? AND email=?)").bind(hash,account,email),one]);
      gone=moved!.meta.changes>0;return lift;
    }};
  }})} as unknown as D1Database;
  try{
    const result=await liftStop(mailer(env,set,whileHis),email,now);
    return gone?null:result;
  }catch{console.error('An address could not be freed');return 'unclear';}
}

/** Email is on in this deployment. */
export const emailOn=(env:Env):boolean=>settings(env)!==null;
/** The keyed hash an address is known by here. Only where email is on. */
export const addressHash=async(env:Env,address:string):Promise<string>=>hashAddress(mailer(env,settings(env)!),address);
/** One weekend letter (server/weekend.ts), in the bulk stream and with the unsubscribe headers. `still` is asked right before Postmark. */
export async function sendWeekend(env:Env,key:string,{language,...letter}:{language:'en'|'es';about:string;to:string;subject:string;text:string;html:string},still:()=>Promise<boolean>):Promise<Posted['state']>{
  const set=settings(env);return set?(await post(env,set,'weekend:'+key,async()=>({kind:'weekend',...letter}),still,language)).state:'failed';
}
/** What unsubscribing needs, and no more: a link that was sent works also after the letters, or all email, were switched off. */
const leaving=(env:Env,language:'en'|'es'='en'):Mailer|null=>{
  const {EMAIL_HASH_KEY:hashKey='',EMAIL_LINK_KEY:linkKey=''}=env;
  return env.DB&&KEY.test(hashKey)&&KEY.test(linkKey)?{...mailer(env,{token:'',from:'',replyTo:'',hashKey,linkKey}),bulk:bulk(env,language,'','')} as Mailer:null;
};
/** The page behind the link. `left` hears the hash of an address that is being taken off, before the address is: if the Worker stops in between, the person gets no letter at any address. Null: this deployment never sent one. */
export async function unsubscribe(env:Env,token:string,request:Request,language:'en'|'es',now:number,left:(env:Env,address:string,now:number)=>Promise<void>):Promise<Response|null>{
  const mail=leaving(env,language);if(!mail)return null;
  // Opened and not pressed, the module's page only says whether the link is good.
  if(request.method==='POST'&&(await unsubscribePage(mail,token,new Request(request.url),now)).status===200)await left(env,token.split('.')[0]!,now);
  const answer=await unsubscribePage(mail,token,request,now);
  // The module writes its page in one language's frame.
  return new Response((await answer.text()).replace('<html lang="en">',`<html lang="${language}">`),answer);
}
/** For a restore: this address was taken off. */
export async function endBulk(env:Env,address:string,at:number):Promise<void>{const mail=leaving(env);if(!mail)throw Error('The keys of email are missing');await unsubscribeAgain(mail)(address,'out',at);}

const DAY_MS=86400000,FOUND_AT_ONCE=20;
/** Every quarter hour: asks Postmark about the emails that had no answer, and reads the bounces whose call never came. */
export async function emailTimer(env:Env,now:number):Promise<void>{
  const set=settings(env);if(!set)return;
  await everyMinute(mailer(env,set),now);
  // Postmark had it after all: the message is told so, however long ago we heard of it. Before a message is tried again its owner's are settled anyway (settle, above); this is for the
  // ones whose owner isn't looked at now: of a trip that can still be checked (DUE in trips.ts goes back two days), and "we've stopped watching", whose trip may be gone.
  await tellTaken(env,(await db(env).prepare(`SELECT id,trip_id FROM trip_message WHERE trip_id IN (SELECT id FROM trips WHERE enabled IN (0,1) AND date>=? UNION SELECT trip_id FROM alert_events WHERE kind='stopped' AND status='pending') AND ${UNANSWERED}`)
    .bind(new Date(now-2*DAY_MS).toISOString().slice(0,10)).all<Unanswered>()).results,FOUND_AT_ONCE);
}
