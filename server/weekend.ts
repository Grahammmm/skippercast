// The Thursday weekend letter (K-19, PRODUCT 16, WORKFLOWS S9): who asked for it, what waits for Graham's yes, and the runs that send it. What it says is
// server/weekend-letter.ts; its setting is server/weekend-settings.ts. Off: no box, no row, no query.
//
// The clock is Pacific. Thursday from noon the words are laid before Graham if he hasn't approved them. From 5 pm a port's letters go, or, with something posted,
// its text waits for his yes. A forecast or warnings that can't be read are tried again every quarter hour until 9 pm. After that only a text that waits can
// still go, until Friday noon.
//
// One letter for each person and week: the row in weekend_sent, written by one conditional statement right before Postmark is asked. If the Worker stops
// after it, that person has none that week rather than two.
import {feedTimeOk,localHour,dateInZone,runTimeOk} from './alert-policy.ts';
import {limitsFrom,personShown} from './cover.ts';
import {EXEMPT_BEFORE,EXEMPT_UNTIL} from './coverage.ts';
import {STOPS} from './shared/email/status.ts';
import {planConsent} from './plans.ts';
import {addressHash,emailOn,endBulk,noteOut,sendWeekend} from './email.ts';
import type {Unnoted} from './email.ts';
import {accountEmail} from './email-sign-in.ts';
import {db,hash} from './http.ts';
import {offerTerms} from './offer.ts';
import {isCatchingUp} from './shared/email/restore.ts';
import type {Mailer} from './shared/email/postmark.ts';
import type {Apply,Kind} from './shared/removals/removals.ts';
import {plugs,tellGraham} from './trip-plugs.ts';
import {deployment} from './config.ts';
import {allWords,isPosted,lettersOf,postedNames,readNumbers,readPosted,samePosted,weekendPorts} from './weekend-letter.ts';
import type {Language,Letters,Port,Posted} from './weekend-letter.ts';
import {weekendSettings} from './weekend-settings.ts';
import type {WeekendSettings} from './weekend-settings.ts';
import {WEEKEND_COPY,WEEKEND_VERSION} from '../web/weekend-copy.ts';
import type {Env} from './env.ts';

const PACIFIC='America/Los_Angeles',HOUR=3600000,DAY=24*HOUR,iso=(at:number)=>new Date(at).toISOString();
/** Null: it is off here. Also as long as Graham can't be told (`plugs.tellGraham`): what waits for his yes, and an unsubscribe that a restore would lose, are said to him alone. */
export const weekendOn=(env:Env):WeekendSettings|null=>{const set=weekendSettings(env);return set&&plugs.tellGraham&&emailOn(env)?set:null;};

/** `week` is its Thursday. */
interface Time {week:string;phase:'words'|'letters'|'waiting'}
export function timeOf({from,until}:WeekendSettings,now:number):Time|null{
  const today=dateInZone(now,PACIFIC),weekday=new Date(today+'T12:00:00Z').getUTCDay(),hour=localHour(now/1000,PACIFIC);
  const week=weekday===5?new Date(Date.parse(today+'T12:00:00Z')-DAY).toISOString().slice(0,10):today;
  if(week<from||week>until)return null;
  if(weekday===4&&hour>=12)return {week,phase:hour<17?'words':hour<21?'letters':'waiting'};
  return weekday===5&&hour<12?{week,phase:'waiting'}:null;
}

// ---- the box ------------------------------------------------------------------------------
export type Asked={on:boolean;port:string|null;version:string;ports:{id:string;name:string}[]}|{unsubscribed:true};
const stopped=async(env:Env,email:string):Promise<boolean>=>await db(env).prepare(`SELECT 1 AS x FROM email_stop s WHERE s.address_hash=? AND ${STOPS}`).bind(await addressHash(env,email)).first()!==null;
/** What the account panel shows below a confirmed address. */
export async function weekendAsked(env:Env,account:string,email:string):Promise<Asked>{
  if(await stopped(env,email))return {unsubscribed:true};
  const row=await db(env).prepare('SELECT port FROM weekend_email WHERE account=? AND ended_at IS NULL').bind(account).first<{port:string}>();
  return {on:row!==null,port:row?.port??null,version:WEEKEND_VERSION,ports:weekendPorts().map(({id,name})=>({id,name}))};
}
/** Stores the tick with its words. Another port or language is a tick of its own. False: he has no confirmed address, or it was taken off by a link. */
export async function askWeekend(env:Env,account:string,port:string,language:Language,now:number):Promise<boolean>{
  const email=await accountEmail(env,account);if(email===null||await stopped(env,email))return false;
  const {box,note}=WEEKEND_COPY[language].panel;
  await db(env).batch([db(env).prepare('UPDATE weekend_email SET ended_at=? WHERE account=? AND ended_at IS NULL AND NOT (port=? AND language=? AND version=?)').bind(iso(now),account,port,language,WEEKEND_VERSION),
    db(env).prepare('INSERT INTO weekend_email(id,account,port,language,version,words,agreed_at) SELECT ?,user_id,?,?,?,?,? FROM account_email WHERE user_id=? AND NOT EXISTS (SELECT 1 FROM weekend_email WHERE account=? AND ended_at IS NULL)')
      .bind(crypto.randomUUID(),port,language,WEEKEND_VERSION,box+'\n'+note,iso(now),account,account)]);
  return true;
}
const NOTED='weekend-email:',/** job_state: a note that is still to be made for an account that is closed by now. Beside no proof, and gone once it is noted. */OWED='weekend.unnoted:';
/** The box is unticked. It is noted in the removal log first: if the Worker stops in between, the log has one too many and he sees that it failed, but no restore brings back a tick he took out. If the log doesn't answer, the untick counts and the row remembers it (`noteAgain`). */
export async function leaveWeekend(env:Env,account:string,now:number):Promise<void>{
  if(!await db(env).prepare('SELECT 1 AS x FROM weekend_email WHERE account=? AND ended_at IS NULL').bind(account).first())return;
  const unnoted=await noteOut(env,'person',NOTED+account,now);
  await db(env).prepare('UPDATE weekend_email SET ended_at=?,unnoted=? WHERE account=? AND ended_at IS NULL').bind(iso(now),unnoted,account).run();
}
/** The person who got a letter at this address unsubscribed by its link: his tick ends too, or the letters would go on to his next address. Noted first, as above. */
export async function leftByLink(env:Env,address:string,now:number):Promise<void>{
  const {results}=await db(env).prepare("SELECT account FROM weekend_email WHERE ended_at IS NULL AND agreed_at<=? AND account IN (SELECT w.account FROM email e JOIN weekend_email w ON w.id=e.about WHERE e.kind='weekend' AND e.address_hash=?)").bind(iso(now),address).all<{account:string}>();
  for(const {account} of results){
    const unnoted=await noteOut(env,'person',NOTED+account,now);
    await db(env).prepare('UPDATE weekend_email SET ended_at=?,unnoted=? WHERE account=? AND ended_at IS NULL AND agreed_at<=?').bind(iso(now),unnoted,account,iso(now)).run();
  }
}
/** What the removal log didn't take is tried again, with the time it happened, until it stands there; and Graham is told if he couldn't be before. */
async function noteAgain(env:Env):Promise<void>{
  const {results}=await db(env).prepare(`SELECT id,account,ended_at,unnoted FROM weekend_email WHERE unnoted IS NOT NULL
    UNION ALL SELECT NULL,substr(key,${OWED.length+1}),json_extract(value,'$.at'),json_extract(value,'$.left') FROM job_state WHERE key>='${OWED}' AND key<'${OWED.slice(0,-1)};' ORDER BY 3 LIMIT 5`).all<{id:string|null;account:string;ended_at:string;unnoted:Unnoted}>();
  for(const {id,account,ended_at,unnoted} of results){
    const left=await noteOut(env,'person',NOTED+account,Date.parse(ended_at),unnoted);
    if(left!==unnoted)await (id?db(env).prepare('UPDATE weekend_email SET unnoted=? WHERE id=?').bind(left,id)
      :left?db(env).prepare("UPDATE job_state SET value=json_set(value,'$.left',?) WHERE key=?").bind(left,OWED+account):db(env).prepare('DELETE FROM job_state WHERE key=?').bind(OWED+account)).run();
    if(left)return;
  }
}
/** For a restore, handed to `reapply` of shared/removals: every untick and unsubscribe since the copy is made again. Works also where the letter is switched off. */
export function weekendAgain(env:Env):Partial<Record<Kind,Apply>>{
  return {email:async(who,_change,at)=>{await endBulk(env,who,at);},person:async(who,change,at)=>{
    if(who.startsWith(NOTED)&&change==='out')await db(env).prepare('UPDATE weekend_email SET ended_at=? WHERE account=? AND ended_at IS NULL AND agreed_at<=?').bind(iso(at),who.slice(NOTED.length),iso(at)).run();
  }};
}
/** With the account. The ticks stay as proof under a random id that leads nowhere, as those of the terms do (PRODUCT 13.1). Their own id is new too: `email.about` holds the old one beside the address's hash. What the removal log still lacks stays to be noted. */
export const forgetWeekend=(d:D1Database,account:string,now:number):D1PreparedStatement[]=>[
  d.prepare("INSERT INTO job_state(key,value,updated_at) SELECT ?||account,json_object('at',MAX(ended_at),'left',MAX(unnoted)),? FROM weekend_email WHERE account=? AND unnoted IS NOT NULL GROUP BY account ON CONFLICT(key) DO NOTHING").bind(OWED,iso(now),account),
  d.prepare('UPDATE weekend_email SET id=lower(hex(randomblob(16))),unnoted=NULL,account=?,ended_at=COALESCE(ended_at,?),closed_at=? WHERE account=?').bind('closed-'+crypto.randomUUID(),iso(now),iso(now),account),
  d.prepare('DELETE FROM weekend_sent WHERE account=?').bind(account)];
export function pruneWeekend(d:D1Database,now:number):D1PreparedStatement[]{
  const closed=new Date(now);closed.setUTCFullYear(closed.getUTCFullYear()-4);
  return [d.prepare('DELETE FROM weekend_email WHERE closed_at<?').bind(closed.toISOString()),d.prepare('DELETE FROM weekend_sent WHERE at<?').bind(now-90*DAY)];
}
/** SQL: everything of the account `o.owner`, as one JSON text, for the export to put into a query it makes anyway. json() around each list: not every SQLite remembers that what a subquery gives is JSON already, and then it is a text in the text. */
export const WEEKEND_EXPORT=`json_object('agreed',json((SELECT json_group_array(json_object('port',port,'language',language,'version',version,'words',words,'agreed_at',agreed_at,'ended_at',ended_at)) FROM (SELECT * FROM weekend_email WHERE account=o.owner ORDER BY agreed_at))),
  'sent',json((SELECT json_group_array(json_object('week',week,'port',port,'at',at)) FROM (SELECT * FROM weekend_sent WHERE account=o.owner ORDER BY week))))`;

// ---- what waits for his yes -----------------------------------------------------------------
export interface Text {number:number;kind:'words'|'week';week:string;port:string;posted:string;forecast_at:number;oldest_run:number;letters:string;told_at:number|null;approved_at:number|null}
const page=()=>deployment.public_origin+'/admin/weekend';
async function wordsText(env:Env,now:number):Promise<Text>{
  const letters=JSON.stringify(allWords()),mark=await hash(letters),find=()=>db(env).prepare("SELECT * FROM weekend_text WHERE kind='words' AND posted=?").bind(mark).first<Text>();
  const found=await find();if(found)return found;
  await db(env).prepare("INSERT INTO weekend_text(kind,week,port,posted,forecast_at,oldest_run,letters,made_at) VALUES('words','','',?,0,0,?,?) ON CONFLICT DO NOTHING").bind(mark,letters,now).run();
  return (await find())!;
}
const latest=(env:Env,week:string,port:string)=>db(env).prepare("SELECT * FROM weekend_text WHERE kind='week' AND week=? AND port=? ORDER BY number DESC LIMIT 1").bind(week,port).first<Text>();
/** The trip checks would still take its numbers: the feed's time and each model run's. */
type Ages=Pick<Text,'forecast_at'|'oldest_run'>;
const fresh=(text:Ages,now:number):boolean=>feedTimeOk({completed_at:iso(text.forecast_at)},now)&&runTimeOk(text.oldest_run,now);
const LOOKED_AT_MS=HOUR;
/**
 * The letters of a port as they stand now: `letters` may go at once, `text` needs his yes. Null: something can't be read, or it is too late for a first try.
 * Once a text waits, the port's letters wait all week, also when the warning is lifted. A text is made anew when what is posted has changed, or when its yes came
 * and its numbers have grown too old since. One he hasn't approved is made anew when he looks at it, so that he has the time to say yes to fresh numbers.
 */
async function standing(env:Env,port:Port,{week,phase}:Time,now:number,looks=false):Promise<{letters:Letters;ages:Ages}|{text:Text}|null>{
  const text=await latest(env,week,port.id);if(!text&&phase!=='letters')return null;
  const posted=await readPosted(env,port,week,now,looks);if(!posted)return null;
  const same=text!==null&&samePosted(JSON.parse(text.posted) as Posted,posted,now);
  if(text&&same&&(text.approved_at!==null||looks?fresh(text,now)&&(text.approved_at!==null||now-text.forecast_at<=LOOKED_AT_MS):true))return {text};
  const numbers=await readNumbers(port,week,now);if(!numbers)return null;
  const letters=lettersOf(port,week,posted,numbers,now);if(!text&&!isPosted(posted))return {letters,ages:{forecast_at:numbers.forecastAt,oldest_run:numbers.oldestRun}};
  if(text&&same&&numbers.forecastAt===text.forecast_at)return {text};
  // Told already, if only its numbers are new and he hadn't answered. Of two runs at once only one writes: the other finds a newer text than the one it read, and
  // goes on with that if it says the same. What is posted can also go back to what it was: that is a new text too, and the earlier yes isn't one to it.
  await db(env).prepare("INSERT INTO weekend_text(kind,week,port,posted,forecast_at,oldest_run,letters,made_at,told_at) SELECT 'week',?,?,?,?,?,?,?,? WHERE (SELECT MAX(number) FROM weekend_text WHERE kind='week' AND week=? AND port=?) IS ?")
    .bind(week,port.id,JSON.stringify(posted),numbers.forecastAt,numbers.oldestRun,JSON.stringify(letters),now,same&&text!.approved_at===null?text!.told_at:null,week,port.id,text?.number??null).run();
  const made=await latest(env,week,port.id);return made&&samePosted(JSON.parse(made.posted) as Posted,posted,now)?{text:made}:null;
}
async function tell(env:Env,text:Text,words:string,now:number):Promise<void>{
  if(text.told_at===null&&await tellGraham(env,{at:now,words}))await db(env).prepare('UPDATE weekend_text SET told_at=? WHERE number=?').bind(now,text.number).run();
}
/** For the admin page: the words, and each port's text that waits this week. `unread`: ports with one, whose sources can't be read right now. */
export async function textsNow(env:Env,now:number):Promise<{texts:Text[];unread:string[]}>{
  const set=weekendOn(env);if(!set)return {texts:[],unread:[]};
  const texts=[await wordsText(env,now)],unread:string[]=[],time=timeOf(set,now);
  if(time&&time.phase!=='words')for(const port of weekendPorts()){if(!await latest(env,time.week,port.id))continue;const found=await standing(env,port,time,now,true);if(found&&'text' in found)texts.push(found.text);else unread.push(port.name);}
  return {texts,unread};
}
/** His yes, to exactly the text with this number. False: there is a newer one, its numbers are too old, or it is too late. */
export async function release(env:Env,number:number,now:number):Promise<boolean>{
  const set=weekendOn(env),text=set&&await db(env).prepare('SELECT * FROM weekend_text WHERE number=?').bind(number).first<Text>();if(!text)return false;
  if(text.kind==='words'){if(text.posted!==await hash(JSON.stringify(allWords())))return false;}
  else if(timeOf(set,now)?.week!==text.week||!fresh(text,now)||(await latest(env,text.week,text.port))?.number!==number)return false;
  await db(env).prepare('UPDATE weekend_text SET approved_at=COALESCE(approved_at,?) WHERE number=?').bind(now,number).run();
  return true;
}

// ---- the runs ----------------------------------------------------------------------------
/** A message of the trip queue. No port: a run that looks for the ports somebody waits at. `after`: the last person the run before had. */
export interface WeekendMessage {port?:string;after?:string}
const enqueue=(env:Env,list:WeekendMessage[])=>env.TRIP_QUEUE!.sendBatch(list.map(weekend=>({body:{weekend,slot:''},contentType:'json' as const})));
/** Every quarter hour, after the bar report has been read. Only its days and hours start a run. Switched off: one query, for what the removal log still lacks, and what noting it takes if there is something. No setting: none. */
export async function scheduleWeekend(env:Env,now:number):Promise<void>{
  const set=weekendOn(env);
  if(set&&timeOf(set,now))await enqueue(env,[{}]);
  if(set||weekendSettings(env,false))await noteAgain(env);
}

/** SQL: someone who asked for it, has a confirmed address, and had none this week. Bound: the week. */
const WAITS='weekend_email w JOIN account_email a ON a.user_id=w.account JOIN users u ON u.id=w.account WHERE w.ended_at IS NULL AND NOT EXISTS (SELECT 1 FROM weekend_sent s WHERE s.account=w.account AND s.week=?)';
interface Waiting {id:string;account:string;language:Language;email:string;created_at:string}
/** After this long a run hands on to a new one, which reads the warnings, the forecast and the clock again: they were read once, at its start. */
const RUN_MS=60000;
/** A letter is with Postmark this long after the look at the clock, or it doesn't go (HAND_OVER_MS in email.ts is less). */
const AHEAD_MS=3000;
/** The most database calls one letter takes, with and without a look at who he is; and people read at a time. */
const LETTER=7,PERSON=4,PEOPLE=25;
/** Something is on sale. K-12 has the last word on it: whoever moves the offer changes it here too. */
async function onSale(env:Env,now:number):Promise<boolean>{
  if(limitsFrom(env,now)===null)return false;
  const today=dateInZone(now,PACIFIC);
  try{
    if(!(offerTerms(env)??[]).some(p=>p.plan!=='pass'&&p.from<=today&&(p.until===null||today<=p.until)))return false;
    const page=plugs.consent??await planConsent(env,now);
    return page!==null&&await page.seats(env);
  }catch{return false;}
}
/** Whoever pays or is exempt never sees the offer (PRODUCT 11.1). If it can't be found out, he doesn't either. */
async function mayBuy(env:Env,{account,created_at}:Waiting,now:number):Promise<boolean>{
  if(now<EXEMPT_UNTIL&&Date.parse(created_at)<EXEMPT_BEFORE)return false;
  try{const person=await personShown(env,account,now);return person.from!==null&&!person.paid&&!person.exempt;}catch{return false;}
}
/** `left`: the database calls this run still has. */
export async function weekendRun(env:Env,{port:id,after=''}:WeekendMessage,now:number,left:()=>number):Promise<void>{
  const set=weekendOn(env),time=set&&timeOf(set,now);
  // After a restore nothing is claimed: a letter that can't go would be lost for the week.
  if(!time||await isCatchingUp({db:db(env)} as Mailer))return;
  const {week}=time,words=await wordsText(env,now);
  if(words.approved_at===null){await tell(env,words,`The words of the weekend letter wait for your yes, once: text ${words.number}. Until then nobody gets one. Read them here: ${page()}`,now);return;}
  if(time.phase==='words')return;
  if(id===undefined){
    const {results}=await db(env).prepare(`SELECT DISTINCT w.port FROM ${WAITS}`).bind(week).all<{port:string}>();
    if(results.length)await enqueue(env,results.map(({port})=>({port})));
    return;
  }
  const port=weekendPorts().find(one=>one.id===id),found=port&&await standing(env,port,time,now);if(!found)return;
  const text='text' in found?found.text:null,letters:Letters='text' in found?JSON.parse(found.text.letters):found.letters;
  if(text&&text.approved_at===null){
    const names=postedNames(JSON.parse(text.posted) as Posted,'en');
    await tell(env,text,`The weekend letter for ${port.name} waits for your yes: text ${text.number}. Posted: ${names||'nothing any more'}. Read it here, its numbers are made fresh when you open the page: ${page()} Without a yes by Friday noon nobody gets a letter for this port this week.`,now);
    return;
  }
  const sale=await onSale(env,now),cost=LETTER+(sale?PERSON:0),{results}=await db(env).prepare(`SELECT w.id,w.account,w.language,a.email,u.created_at FROM ${WAITS} AND w.port=? AND w.account>? ORDER BY w.account LIMIT ${PEOPLE}`).bind(week,id,after).all<Waiting>();
  /** By the clock of this moment, not of the run's start: the run's minute isn't over, the numbers aren't too old yet, and it is still the time for a letter. */
  const ages=text??(found as {ages:Ages}).ages,holds=(ahead=0):boolean=>{const then=Date.now()+ahead,at=timeOf(set,then);return then-now<=RUN_MS&&at?.week===week&&(at.phase==='letters'||text!==null&&at.phase==='waiting')&&fresh(ages,then);};
  let last=after,done=0;
  for(const person of results){
    if(left()<cost||!holds(AHEAD_MS))break;
    const which=sale&&await mayBuy(env,person,now)?'offer':'plain',address=await addressHash(env,person.email);
    if(!holds(AHEAD_MS))break;   // both can take long; from here on the hand-over has its own limit
    const {subject,text:body,html}=letters[person.language][which];
    await one(env,person,address,{week,port:id,number:text?.number??null},{subject,text:body,html},now,holds);
    last=person.account;done++;
  }
  // One that was too slow for even one letter ends here: the next quarter hour starts another.
  if(done&&(done<results.length||results.length===PEOPLE))await enqueue(env,[{port:id,after:last}]);
}
/** The text he released is still the one that counts; or none waits for this port. Bound: number, week, port. */
const STILL_GOOD="(SELECT MAX(IIF(approved_at IS NULL,-number,number)) FROM weekend_text t WHERE t.kind='week' AND t.week=? AND t.port=? AND t.number=(SELECT MAX(number) FROM weekend_text l WHERE l.kind='week' AND l.week=t.week AND l.port=t.port)) IS ?";
async function one(env:Env,{id,account,email,language}:Waiting,address:string,{week,port,number}:{week:string;port:string;number:number|null},letter:{subject:string;text:string;html:string},now:number,holds:()=>boolean):Promise<void>{
  let asked=false;
  // The last question before Postmark: he still wants it, there, and it is still the right letter at the right time. The same statement writes down that he has had it.
  const still=async():Promise<boolean>=>{asked=true;return holds()&&(await db(env).prepare(`INSERT INTO weekend_sent(account,week,port,number,at) SELECT w.account,?,w.port,?,? FROM weekend_email w JOIN account_email a ON a.user_id=w.account
    WHERE w.id=? AND w.ended_at IS NULL AND w.port=? AND a.email=? AND NOT EXISTS (SELECT 1 FROM email_stop s WHERE s.address_hash=? AND ${STOPS}) AND ${STILL_GOOD} ON CONFLICT DO NOTHING`).bind(week,number,now,id,port,email,address,week,port,number).run()).meta.changes>0;};
  const state=await sendWeekend(env,`${week}:${account}:${number??''}`,{language,about:id,to:email,...letter},still);
  // It never came to the question: the address came back once, or was taken off. He isn't tried again this week.
  if(state==='failed'&&!asked)await db(env).prepare('INSERT INTO weekend_sent(account,week,port,number,at) VALUES(?,?,?,?,?) ON CONFLICT DO NOTHING').bind(account,week,port,number,now).run();
}
