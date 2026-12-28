// What a saved trip is covered by (K-11). This file decides it and nobody else does: the save, the checks, the trip page, the app and the offer all ask here.
// TRIP_LIMITS_FROM is the moment the free limits count from. Without it, before it, and for a trip saved before it, everything is as it was.
// When cover ends, later trips go unwatched and an earlier call is no longer kept up: server/cover-end.ts tells him, once for each trip. Whether he has paid cover, and until when, is server/coverage.ts's.
//
// The first free trip is one row for an account in free_trip. It is claimed in the transaction that saves the trip, by one SQL condition (MAY_HAVE_IT), so of two
// saves at once one gets it. It is used up by the first check (begin), not by the save: a trip that goes before that leaves it free for the next one.
import {outlasts} from '../web/cover-copy.ts';
import {nextDay,numbersOnly} from '../web/trip-form.ts';
import {dateInZone} from './alert-policy.ts';
import {regionById,regions} from './config.ts';
import {db} from './http.ts';
import {tripEnd} from './trip-page.ts';
import {plugs} from './trip-plugs.ts';
import {coverageOf,DB_NOW,EXEMPT_BEFORE,EXEMPT_UNTIL,HAS_COVER,PACIFIC} from './coverage.ts';
import type {Break,Ended} from './coverage.ts';
import type {TripMember} from './trip-plugs.ts';
import type {Env} from './env.ts';
import type {TripRow} from './types.ts';

/**
 * `as before`, never for someone who pays: saved before the limits, or there are none, or its region isn't active yet, so the trip keeps the free alerts it always had. A member has his schedule in every region. `free`: official warnings, entrance restrictions and "could not check", nothing else.
 * `unwatched`: saved while he had cover that has ended, and not his next trip. `numbers only`: kayak, shore, dive, charter, or no limit set, whoever saves it.
 */
export type Cover='as before'|'member'|'exempt'|'first free trip'|'free'|'unwatched'|'numbers only';
export interface Person {
  /** He pays. */ paid:TripMember|null; /** His cover has ended, and he has none now. */ ended:Ended|null; /** For his trips that were ahead then: from the end until it was their turn nothing was owed for them. Epoch ms. */ gaps:Record<string,Gap>; /** He pays, and had no cover for a time before: those breaks, the latest first, and for each trip the last end of cover that was written down for it (cover-end.ts). */ breaks:Break[]; noted:Record<string,number>; exempt:boolean; /** Null: no limits now. */ from:string|null;
  /** The trip that holds his free first one. */ first:{trip:string;began:boolean;given:boolean}|null;
  /** The next trip he saves would be watched in full, free. */ mayHaveFirst:boolean;
  /** His trips ahead that carry warnings only, the next one first. */ ahead:string[]; /** His trips since that day that are over, for the SQL below. */ over:{since:string;trips:[id:string,window:string|null][]}; /** He has an email address here. */ mail:boolean}

export interface Gap {from:number;to:number}
/** The free limits and the offer are for the regions whose own settings say `active`. */
export const watchedHere=(region:string):boolean=>regionById(region)?.status==='active';
export const EXEMPT_LAST_DAY='2027-12-31';
const MOMENT=/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?(Z|[+-]\d{2}:\d{2})$/;
/** The moment the limits count from, once it is here. A value that can't be read counts as none: nobody loses a warning by a typing mistake. */
export function limitsFrom(env:Env,now=Date.now()):string|null{
  const text=env.TRIP_LIMITS_FROM?.trim();if(!text)return null;
  const at=MOMENT.test(text)?Date.parse(text):NaN;
  if(!Number.isFinite(at)){console.error(JSON.stringify({event:'trip_limits_from_unreadable'}));return null;}
  return at<=now?new Date(at).toISOString():null;
}
/** Somebody may have a plan. Any one trace of them is enough, so that taking the offer down never takes cover from who has paid. */
export const plansOn=(env:Env,now:number):boolean=>Boolean(env.STRIPE_SECRET_KEY||env.TRIP_OFFER)||limitsFrom(env,now)!==null;
/** Somebody may be on the schedule of trip-members.ts. */
export const scheduled=(env:Env,now=Date.now()):boolean=>plugs.memberOf!==null||plansOn(env,now);

// ---- SQL ------------------------------------------------------------------------------
/**
 * The trip in `t` is watched and has not ended. When a trip ends is worked out in one place, tripSpan in trips.ts, and never here: a plan's minutes, a night and the days
 * the clocks change are its business. personOf asks it for his trips of the last days, and the SQL leaves out those that are over. One saved since then is not among them,
 * so it counts as ahead, and so does one whose plan has other hours by now than those it was over by. Bound: Person.over, the day and the trips with those hours.
 */
const AHEAD=(t:string)=>`(${t}.enabled=1 AND ${t}.date>=? AND NOT EXISTS (SELECT 1 FROM json_each(?) o WHERE json_extract(o.value,'$[0]')=${t}.id AND json_extract(o.value,'$[1]') IS ${HOURS(t)}))`;
/** The hours of a trip's plan, as stored. Nothing else that moves its end can be changed once it is saved. */
const HOURS=(t:string)=>`(CASE WHEN json_valid(${t}.plan) THEN json_extract(${t}.plan,'$.window') END)`;
const overOf=({over}:Person):[string,string]=>[over.since,JSON.stringify(over.trips)];
/** numbersOnly() of web/trip-form.ts. */
const PLAIN=(t:string)=>`(COALESCE(${t}.travel_mode,'boat')<>'boat' OR ${t}.wind_limit IS NULL AND ${t}.gust_limit IS NULL AND ${t}.sea_limit IS NULL)`;
/** The free first trip in `f` was used up, and not given again (`trip_remedy`, once for an account). */
const USED_UP=`(f.began_at IS NOT NULL AND (f.given=1 OR NOT EXISTS (SELECT 1 FROM trip_remedy r WHERE r.owner=f.owner AND r.trip_id=f.trip_id AND r.remedy='free trip given again' AND r.done_at IS NULL)))`;
/** He may have a free first trip: no trip that is still ahead holds it, and it was not used up. Bound: owner, overOf. */
const MAY_HAVE_IT=`NOT EXISTS (SELECT 1 FROM free_trip f WHERE f.owner=? AND (EXISTS (SELECT 1 FROM trips h WHERE h.id=f.trip_id AND ${AHEAD('h')}) OR ${USED_UP}))`;
/** A trip `t` of the owner bound that carries warnings only, over or not. Bound: owner, from. */
const WARNINGS_ONLY=(t:string)=>`${t}.owner=? AND ${t}.created_at>=? AND ${t}.region IN (${Object.keys(regions).filter(id=>/^[a-z0-9-]+$/.test(id)&&watchedHere(id)).map(id=>`'${id}'`).join()}) AND NOT ${PLAIN(t)} AND ${t}.id NOT IN (SELECT trip_id FROM free_trip WHERE owner=${t}.owner)`;

/** Where the limits don't count nothing of him matters but whether he pays. */
const AS_BEFORE:Person={paid:null,ended:null,gaps:{},breaks:[],noted:{},exempt:false,from:null,first:null,mayHaveFirst:false,ahead:[],over:{since:'',trips:[]},mail:false};

/** What a plug-in point throws stays there: it can carry a number or an address, and errors are logged. */
async function asked<T>(ask:()=>Promise<T>,what:string):Promise<T>{try{return await ask();}catch{throw Error(what);}}
/** The ways of someone, member or not: K-13's, or push, and email if he has an address. */
export async function waysFor(env:Env,owner:string,now:number,mail?:boolean):Promise<Pick<TripMember,'channels'|'anyHour'>>{
  if(plugs.waysOf)return asked(()=>plugs.waysOf!(env,owner,now),'The ways of a person could not be read');
  const address=mail??await db(env).prepare('SELECT 1 AS x FROM account_email WHERE user_id=?').bind(owner).first()!==null;
  return {channels:['push',...address?['email' as const]:[]],anyHour:false};
}
async function planOf(env:Env,owner:string,now:number):Promise<{paid:TripMember|null;ended:Ended|null;breaks:Break[]}>{
  if(plugs.memberOf)return {paid:await asked(async()=>await plugs.memberOf!(env,owner,now)??null,'Who is a member could not be read'),ended:null,breaks:[]};
  if(!plansOn(env,now))return {paid:null,ended:null,breaks:[]};
  const {covered,ended,breaks}=await coverageOf(env,owner,now);
  return {paid:covered?.order?{...await waysFor(env,owner,now),plan:'paying',since:covered.since,until:covered.renews?null:covered.last,stops:covered.stops}:null,ended,breaks:covered?.order?breaks:[]};
}
/**
 * From when on a trip's messages are owed to somebody who pays. That is the start of his cover, and a break before it excuses what was missed in it, but only if its end was
 * written down for this trip. A chargeback can be won before that: then nobody has told him that we had stopped, and the trip counts as watched all along.
 * `gap`: the break that excuses. What was missed before it is still owed.
 */
export function owedSince({breaks,noted}:Person,trip:TripRow,since:number):{since:number;gap:Gap|null}{
  for(const one of breaks){
    if(noted[trip.id]===one.at)return {since:one.since,gap:{from:one.at,to:since}};
    if(Date.parse(trip.created_at)>=one.at)break;
    since=one.since;
  }
  return {since,gap:null};
}
export async function personOf(env:Env,owner:string,now:number):Promise<Person>{
  const {paid,ended,breaks}=await planOf(env,owner,now),from=limitsFrom(env,now);
  const noted=breaks.length?Object.fromEntries((await db(env).prepare('SELECT trip_id,at FROM plan_lapse WHERE owner=?').bind(owner).all<{trip_id:string;at:number}>()).results.map(l=>[l.trip_id,l.at])):{};
  if(from===null)return {...AS_BEFORE,paid,ended,breaks,noted};
  // A trip of the day before yesterday is over, overnight or not, in every zone.
  const since=nextDay(dateInZone(now,PACIFIC),-2),[who,recent,lapses]=await db(env).batch<unknown>([
    db(env).prepare(`SELECT (SELECT created_at FROM users WHERE id=o.owner) AS created_at,EXISTS (SELECT 1 FROM account_email WHERE user_id=o.owner) AS mail,f.trip_id,f.began_at,f.given,${USED_UP} AS used FROM (SELECT ? AS owner) o LEFT JOIN free_trip f ON f.owner=o.owner`).bind(owner),
    db(env).prepare(`SELECT t.id,t.region,t.date,t.start_hour,t.end_hour,t.travel_mode,t.plan,${HOURS('t')} AS hours,${WARNINGS_ONLY('t')} AS warned FROM trips t WHERE t.owner=? AND t.enabled=1 AND t.date>=? ORDER BY t.date,t.start_hour,t.created_at,t.id`).bind(owner,from,owner,since),
    ...ended?[db(env).prepare('SELECT trip_id,at,seen FROM plan_lapse WHERE owner=? AND at=?').bind(owner,ended.at)]:[]]);
  const row=who!.results[0] as {created_at:string|null;mail:number;trip_id:string|null;began_at:string|null;given:number|null;used:number|null},opened=Date.parse(row.created_at??'');
  const his=recent!.results as (TripRow&{warned:number;hours:string|null})[],over=his.filter(t=>now>tripEnd(t,regionById(t.region)?.timezone??PACIFIC,now)),ahead=his.filter(t=>!over.includes(t));
  const may=!row.used&&!ahead.some(t=>t.id===row.trip_id)&&!(plugs.freeTripUsed&&await asked(()=>plugs.freeTripUsed!(env,owner),'Whether a number has had its free trip could not be read'));
  // One after the other: a trip has its turn once every one before it is over, and `seen` holds it where one before it was removed.
  const gaps:Record<string,Gap>={},lapsed=new Map((lapses?.results as {trip_id:string;at:number;seen:number}[]|undefined??[]).map(l=>[l.trip_id,l]));let turn=0;
  for(const t of his.filter(one=>one.warned)){const lapse=lapsed.get(t.id);if(lapse)gaps[t.id]={from:lapse.at,to:Math.max(lapse.seen,turn)};if(over.includes(t))turn=Math.max(turn,tripEnd(t,regionById(t.region)?.timezone??PACIFIC,now));}
  return {paid,ended,gaps,breaks,noted,exempt:now<EXEMPT_UNTIL&&opened<EXEMPT_BEFORE,from,first:row.trip_id===null?null:{trip:row.trip_id,began:row.began_at!==null,given:row.given===1},mayHaveFirst:may,
    ahead:ahead.filter(t=>t.warned).map(t=>t.id),over:{since,trips:over.map(t=>[t.id,t.hours])},mail:Boolean(row.mail)};
}
/** The same for whoever only shows or saves something. Without limits nobody has to be asked who he is there: all is as before, also while that can't be found out. */
export const personShown=async(env:Env,owner:string,now:number):Promise<Person>=>limitsFrom(env,now)===null?AS_BEFORE:personOf(env,owner,now);
type Asked=Pick<TripRow,'region'|'travel_mode'|'wind_limit'|'gust_limit'|'sea_limit'>;
/** What covers this trip now. */
export function coverOf(person:Person,trip:TripRow):Cover{
  if(!person.paid&&(person.from===null||trip.created_at<person.from||!watchedHere(trip.region)))return 'as before';
  if(numbersOnly(trip))return 'numbers only';
  if(person.paid)return 'member';
  if(person.exempt)return 'exempt';
  if(person.first?.trip===trip.id)return 'first free trip';
  return person.ahead.indexOf(trip.id)>0?'unwatched':'free';
}
/** What would cover a trip that he saves now. */
export const coverOfNew=(person:Person,trip:Asked):Cover=>!person.paid&&(person.from===null||!watchedHere(trip.region))?'as before':numbersOnly(trip)?'numbers only':person.paid?'member':person.exempt?'exempt':person.mayHaveFirst?'first free trip':'free';
/** The last day of his cover, or null: he has none, or it has no end that is known. Of two the later one counts. */
export const lastCovered=(person:Person):string|null=>person.from===null?null:person.paid?person.paid.until&&person.exempt&&person.paid.until<EXEMPT_LAST_DAY?EXEMPT_LAST_DAY:person.paid.until??null:person.exempt?EXEMPT_LAST_DAY:null;
/** He would save a trip that his cover doesn't last for: its last day, for him to know first. Not where the region isn't active: there the trip keeps the free alerts after it. */
export const endsBefore=(person:Person,trip:Asked&Pick<TripRow,'date'|'start_hour'|'end_hour'>):string|null=>{
  const last=lastCovered(person);return last&&watchedHere(trip.region)&&['member','exempt'].includes(coverOfNew(person,trip))&&outlasts(last,trip)?last:null;
};
/** It carries warnings, restrictions and "could not check" at most. */
export const warningsAtMost=(cover:Cover):boolean=>cover==='free'||cover==='unwatched';
export const coverFor=async(env:Env,trip:TripRow,now:number):Promise<Cover>=>coverOf(await personShown(env,trip.owner,now),trip);

/** He as the schedule wants him. Null: his trips all keep the free alerts. */
export async function memberFrom(env:Env,owner:string,person:Person,now:number):Promise<TripMember|null>{
  if(person.paid||person.from===null)return person.paid;
  const ways=await waysFor(env,owner,now,person.mail);
  // The plan decides here only what a missed message brings: an apology alone, unless it is the free first trip, which is given again once.
  return {...ways,since:Date.parse(person.from),plan:trip=>{const cover=coverOf(person,trip);return cover==='free'?'free':cover==='first free trip'&&!person.first?.given?'first free trip':'exempt';}};
}

/** The watch of a free first trip begins: from here on it is used up, also when the trip goes. Before anything of the check is sent. */
export async function begin(env:Env,person:Person,trip:TripRow,now:number):Promise<void>{
  if(coverOf(person,trip)!=='first free trip'||person.first!.began)return;
  await db(env).prepare('UPDATE free_trip SET began_at=? WHERE owner=? AND trip_id=? AND began_at IS NULL AND EXISTS (SELECT 1 FROM trips WHERE id=? AND enabled=1)').bind(new Date(now).toISOString(),trip.owner,trip.id,trip.id).run();
}

// ---- the save ---------------------------------------------------------------------------
/**
 * SQL: the trips that count towards the limit of watched trips, without those that go for the new one. Where somebody has the schedule of trip-members.ts, a trip is watched until it is over:
 * its evening message is not the last one. The free alerts end with that one. `today`: in the zone of the new trip.
 */
export function takesPlace(person:Person,owner:string,today:string,going:string[]):{sql:string;values:(string|number)[]}{
  if(person.from===null&&!person.paid)return {sql:'owner=? AND enabled=1 AND final_delivered_at IS NULL AND date>=?',values:[owner,today]};
  // A night trip of yesterday may still be out. Which ones are over is known by their plans, not by the day (Person.over).
  const over=JSON.stringify(person.over.trips.map(([id])=>id));
  return {sql:'owner=? AND enabled=1 AND date>=? AND id NOT IN (SELECT value FROM json_each(?)) AND id NOT IN (SELECT value FROM json_each(?))',
    values:[owner,person.from===null?today:person.over.since,over,JSON.stringify(going)]};
}
/** What must hold in the statement that inserts a member's trip: he still is one. A refund may have come in since he was looked up, or his last day may be over: the time is the one of the write. */
export const stillCovers=(owner:string):{sql:string;values:(string|number)[]}|null=>plugs.memberOf?null:{sql:HAS_COVER('?','NULL',DB_NOW),values:[owner]};
/** What must hold in the statement that inserts the trip, and its values. `knows`: he was told that it carries warnings only. `replace`: trips that go for it. */
export function mayBeSaved(person:Person,owner:string,knows:boolean,replace:string[]):{sql:string;values:(string|number)[]}{
  return {sql:`(?=1 AND ${MAY_HAVE_IT} OR ?=1 AND NOT EXISTS (SELECT 1 FROM trips w WHERE ${WARNINGS_ONLY('w')} AND ${AHEAD('w')} AND w.id NOT IN (SELECT value FROM json_each(?))))`,
    values:[Number(person.mayHaveFirst),owner,...overOf(person),Number(knows),owner,person.from!,...overOf(person),JSON.stringify(replace)]};
}
/**
 * What must hold in the statement that changes a trip's plan, `row` into `after`, and its values. Null: nothing. The only change that can bring a trip ahead again is its plan's
 * return: its day, hours, limits and way of going are fixed at the save, and a watch that was stopped stays so. One that would carry warnings only may not while another such
 * trip is ahead: that one or this would go unwatched without a word. A trip that is ahead anyway may be changed freely, as long as it is still the one that was read.
 */
export function mayComeAhead(person:Person,row:TripRow,after:TripRow,now:number):{sql:string;values:(string|number|null)[]}|null{
  const zone=regionById(row.region)?.timezone??PACIFIC;
  if(person.from===null||person.paid||person.exempt||now>tripEnd(after,zone,now))return null;
  return {sql:`(trips.enabled=0 OR NOT (${WARNINGS_ONLY('trips')}) OR ?=1 AND ${HOURS('trips')} IS (SELECT ${HOURS('r')} FROM (SELECT ? AS plan) r) OR NOT EXISTS (SELECT 1 FROM trips w WHERE ${WARNINGS_ONLY('w')} AND ${AHEAD('w')} AND w.id<>trips.id))`,
    values:[row.owner,person.from,Number(now<=tripEnd(row,zone,now)),row.plan,row.owner,person.from,...overOf(person)]};
}
/** After the trip is in, in the same transaction: it takes the free first one if he may have it, and one that was given again is settled. */
export function claimFirst(env:Env,person:Person,owner:string,trip:string,now:number):D1PreparedStatement[]{
  const at=new Date(now).toISOString();
  return [db(env).prepare(`INSERT INTO free_trip(owner,trip_id,given) SELECT ?,?,0 WHERE ?=1 AND EXISTS (SELECT 1 FROM trips WHERE id=?) AND ${MAY_HAVE_IT}
    ON CONFLICT(owner) DO UPDATE SET trip_id=excluded.trip_id,given=CASE WHEN free_trip.began_at IS NULL THEN free_trip.given ELSE 1 END,began_at=NULL`).bind(owner,trip,Number(person.mayHaveFirst),trip,owner,...overOf(person)),
  db(env).prepare("UPDATE trip_remedy SET done_at=? WHERE owner=? AND remedy='free trip given again' AND done_at IS NULL AND EXISTS (SELECT 1 FROM free_trip WHERE owner=? AND trip_id=? AND given=1)").bind(at,owner,owner,trip)];
}
