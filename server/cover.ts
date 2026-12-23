// What a saved trip is covered by (K-11). This file decides it and nobody else does: the save, the checks, the trip page, the app and the offer all ask here.
// TRIP_LIMITS_FROM is the moment the free limits count from. Without it, before it, and for a trip saved before it, everything is as it was.
// Don't set it without K-12: when cover ends, later trips go unwatched and an earlier call is no longer kept up, and the message that says so is K-12's.
//
// The first free trip is one row for an account in free_trip. It is claimed in the transaction that saves the trip, by one SQL condition (MAY_HAVE_IT), so of two
// saves at once one gets it. It is used up by the first check (begin), not by the save: a trip that goes before that leaves it free for the next one.
import {outlasts} from '../web/cover-copy.ts';
import {numbersOnly} from '../web/trip-form.ts';
import {dateInZone} from './alert-policy.ts';
import {regionById,regions} from './config.ts';
import {db} from './http.ts';
import {plugs} from './trip-plugs.ts';
import type {TripMember} from './trip-plugs.ts';
import type {Env} from './env.ts';
import type {TripRow} from './types.ts';

/**
 * `as before`: saved before the limits, or there are none, or its region isn't active yet: the paid watch isn't there, so a trip keeps the free alerts it always had. `free`: official warnings, entrance restrictions and "could not check", nothing else.
 * `unwatched`: saved while he had cover that has ended, and not his next trip. `numbers only`: kayak, shore, dive, charter, or no limit set, whoever saves it.
 */
export type Cover='as before'|'member'|'exempt'|'first free trip'|'free'|'unwatched'|'numbers only';
export interface Person {
  /** He pays (K-12). */ paid:TripMember|null; exempt:boolean; /** Null: no limits now. */ from:string|null;
  /** The trip that holds his free first one. */ first:{trip:string;began:boolean;given:boolean}|null;
  /** The next trip he saves would be watched in full, free. */ mayHaveFirst:boolean;
  /** His trips ahead that carry warnings only, the next one first. */ ahead:string[]; /** He has an email address here. */ mail:boolean}

/** The watch is for the regions whose own settings say `active`. */
const watchedHere=(region:string)=>regionById(region)?.status==='active';
const PACIFIC='America/Los_Angeles';
/** Accounts from before January 1, 2027 have everything through December 31, 2027, Pacific. */
export const EXEMPT_BEFORE=Date.parse('2027-01-01T00:00:00-08:00'),EXEMPT_UNTIL=Date.parse('2028-01-01T00:00:00-08:00');
export const EXEMPT_LAST_DAY='2027-12-31';
const MOMENT=/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?(Z|[+-]\d{2}:\d{2})$/;
/** The moment the limits count from, once it is here. A value that can't be read counts as none: nobody loses a warning by a typing mistake. */
export function limitsFrom(env:Env,now=Date.now()):string|null{
  const text=env.TRIP_LIMITS_FROM?.trim();if(!text)return null;
  const at=MOMENT.test(text)?Date.parse(text):NaN;
  if(!Number.isFinite(at)){console.error(JSON.stringify({event:'trip_limits_from_unreadable'}));return null;}
  return at<=now?new Date(at).toISOString():null;
}
/** Somebody may be on the schedule of trip-members.ts. */
export const scheduled=(env:Env,now=Date.now()):boolean=>plugs.memberOf!==null||limitsFrom(env,now)!==null;

// ---- SQL ------------------------------------------------------------------------------
/** The trip in `t` is watched and has not ended; bound: the minute it is now, Pacific, as every region is. The plan's return hour counts as in tripHours. */
const AHEAD=(t:string)=>`(${t}.enabled=1 AND CASE WHEN ${t}.travel_mode IS NOT NULL AND ${t}.end_hour<=${t}.start_hour THEN date(${t}.date,'+1 day')||printf('T%02d:00',${t}.end_hour)
  ELSE ${t}.date||printf('T%02d:00',MAX(${t}.end_hour,COALESCE(CASE WHEN json_valid(${t}.plan) THEN CAST(substr(json_extract(${t}.plan,'$.window.return_by'),1,2) AS INTEGER) END,0))) END>=?)`;
const minuteNow=(now:number)=>dateInZone(now,PACIFIC)+'T'+new Intl.DateTimeFormat('en-GB',{timeZone:PACIFIC,hour:'2-digit',minute:'2-digit',hourCycle:'h23'}).format(now);
/** numbersOnly() of web/trip-form.ts. */
const PLAIN=(t:string)=>`(COALESCE(${t}.travel_mode,'boat')<>'boat' OR ${t}.wind_limit IS NULL AND ${t}.gust_limit IS NULL AND ${t}.sea_limit IS NULL)`;
/** He may have a free first trip: no trip that is still ahead holds it, and it was not used up, or it was given again (`trip_remedy`, once for an account). Bound: owner, minute. */
const MAY_HAVE_IT=`NOT EXISTS (SELECT 1 FROM free_trip f WHERE f.owner=? AND (EXISTS (SELECT 1 FROM trips h WHERE h.id=f.trip_id AND ${AHEAD('h')})
  OR f.began_at IS NOT NULL AND (f.given=1 OR NOT EXISTS (SELECT 1 FROM trip_remedy r WHERE r.owner=f.owner AND r.trip_id=f.trip_id AND r.remedy='free trip given again' AND r.done_at IS NULL))))`;
/** A trip `t` of the owner bound that is ahead and carries warnings only. Bound: owner, from, minute. */
const WARNINGS_ONLY=(t:string)=>`${t}.owner=? AND ${t}.created_at>=? AND ${t}.region IN (${Object.keys(regions).filter(id=>/^[a-z0-9-]+$/.test(id)&&watchedHere(id)).map(id=>`'${id}'`).join()}) AND ${AHEAD(t)} AND NOT ${PLAIN(t)} AND ${t}.id NOT IN (SELECT trip_id FROM free_trip WHERE owner=${t}.owner)`;

/** What a plug-in point throws stays there: it can carry a number or an address, and errors are logged. */
async function asked<T>(ask:()=>Promise<T>,what:string):Promise<T>{try{return await ask();}catch{throw Error(what);}}
export async function personOf(env:Env,owner:string,now:number):Promise<Person>{
  const paid=plugs.memberOf?await asked(async()=>await plugs.memberOf!(env,owner,now)??null,'Who is a member could not be read'):null,from=limitsFrom(env,now);
  if(from===null)return {paid,exempt:false,from,first:null,mayHaveFirst:false,ahead:[],mail:false};
  const minute=minuteNow(now),[who,ahead]=await db(env).batch<unknown>([
    db(env).prepare(`SELECT (SELECT created_at FROM users WHERE id=o.owner) AS created_at,EXISTS (SELECT 1 FROM account_email WHERE user_id=o.owner) AS mail,f.trip_id,f.began_at,f.given,${MAY_HAVE_IT} AS may FROM (SELECT ? AS owner) o LEFT JOIN free_trip f ON f.owner=o.owner`).bind(owner,minute,owner),
    db(env).prepare(`SELECT t.id FROM trips t WHERE ${WARNINGS_ONLY('t')} ORDER BY t.date,t.start_hour,t.created_at,t.id`).bind(owner,from,minute)]);
  const row=who!.results[0] as {created_at:string|null;mail:number;trip_id:string|null;began_at:string|null;given:number|null;may:number},opened=Date.parse(row.created_at??'');
  const may=Boolean(row.may)&&!(plugs.freeTripUsed&&await asked(()=>plugs.freeTripUsed!(env,owner),'Whether a number has had its free trip could not be read'));
  return {paid,exempt:now<EXEMPT_UNTIL&&opened<EXEMPT_BEFORE,from,first:row.trip_id===null?null:{trip:row.trip_id,began:row.began_at!==null,given:row.given===1},mayHaveFirst:may,
    ahead:(ahead!.results as {id:string}[]).map(r=>r.id),mail:Boolean(row.mail)};
}
type Asked=Pick<TripRow,'region'|'travel_mode'|'wind_limit'|'gust_limit'|'sea_limit'>;
/** What covers this trip now. */
export function coverOf(person:Person,trip:TripRow):Cover{
  if(!watchedHere(trip.region)||!person.paid&&(person.from===null||trip.created_at<person.from))return 'as before';
  if(numbersOnly(trip))return 'numbers only';
  if(person.paid)return 'member';
  if(person.exempt)return 'exempt';
  if(person.first?.trip===trip.id)return 'first free trip';
  return person.ahead.indexOf(trip.id)>0?'unwatched':'free';
}
/** What would cover a trip that he saves now. */
export const coverOfNew=(person:Person,trip:Asked):Cover=>!watchedHere(trip.region)||!person.paid&&person.from===null?'as before':numbersOnly(trip)?'numbers only':person.paid?'member':person.exempt?'exempt':person.mayHaveFirst?'first free trip':'free';
/** The last day of his cover, or null: he has none, or it has no end that is known. Of two the later one counts. */
export const lastCovered=(person:Person):string|null=>person.from===null?null:person.paid?person.paid.until&&person.exempt&&person.paid.until<EXEMPT_LAST_DAY?EXEMPT_LAST_DAY:person.paid.until??null:person.exempt?EXEMPT_LAST_DAY:null;
/** He would save a trip that his cover doesn't last for: its last day, for him to know first. */
export const endsBefore=(person:Person,trip:Asked&Pick<TripRow,'date'|'start_hour'|'end_hour'>):string|null=>{
  const last=lastCovered(person);return last&&['member','exempt'].includes(coverOfNew(person,trip))&&outlasts(last,trip)?last:null;
};
/** It carries warnings, restrictions and "could not check" at most. */
export const warningsAtMost=(cover:Cover):boolean=>cover==='free'||cover==='unwatched';
export const coverFor=async(env:Env,trip:TripRow,now:number):Promise<Cover>=>coverOf(await personOf(env,trip.owner,now),trip);

/** He as the schedule wants him. Null: his trips all keep the free alerts. */
export async function memberFrom(env:Env,owner:string,person:Person,now:number):Promise<TripMember|null>{
  if(person.paid||person.from===null)return person.paid;
  const ways=plugs.waysOf?await asked(()=>plugs.waysOf!(env,owner,now),'The ways of a person could not be read'):{channels:['push' as const,...person.mail?['email' as const]:[]],anyHour:false};
  // The plan decides here only what a missed message brings: an apology alone, unless it is the free first trip, which is given again once.
  return {...ways,since:Date.parse(person.from),plan:trip=>{const cover=coverOf(person,trip);return cover==='free'?'free':cover==='first free trip'&&!person.first?.given?'first free trip':'exempt';}};
}

/** The watch of a free first trip begins: from here on it is used up, also when the trip goes. Before anything of the check is sent. */
export async function begin(env:Env,person:Person,trip:TripRow,now:number):Promise<void>{
  if(coverOf(person,trip)!=='first free trip'||person.first!.began)return;
  await db(env).prepare('UPDATE free_trip SET began_at=? WHERE owner=? AND trip_id=? AND began_at IS NULL AND EXISTS (SELECT 1 FROM trips WHERE id=? AND enabled=1)').bind(new Date(now).toISOString(),trip.owner,trip.id,trip.id).run();
}

// ---- the save ---------------------------------------------------------------------------
/** What must hold in the statement that inserts the trip, and its values. `knows`: he was told that it carries warnings only. `replace`: trips that go for it. */
export function mayBeSaved(person:Person,owner:string,now:number,knows:boolean,replace:string[]):{sql:string;values:(string|number)[]}{
  const minute=minuteNow(now);
  return {sql:`(?=1 AND ${MAY_HAVE_IT} OR ?=1 AND NOT EXISTS (SELECT 1 FROM trips w WHERE ${WARNINGS_ONLY('w')} AND w.id NOT IN (SELECT value FROM json_each(?))))`,
    values:[Number(person.mayHaveFirst),owner,minute,Number(knows),owner,person.from!,minute,JSON.stringify(replace)]};
}
/** After the trip is in, in the same transaction: it takes the free first one if he may have it, and one that was given again is settled. */
export function claimFirst(env:Env,person:Person,owner:string,trip:string,now:number):D1PreparedStatement[]{
  const at=new Date(now).toISOString();
  return [db(env).prepare(`INSERT INTO free_trip(owner,trip_id,given) SELECT ?,?,0 WHERE ?=1 AND EXISTS (SELECT 1 FROM trips WHERE id=?) AND ${MAY_HAVE_IT}
    ON CONFLICT(owner) DO UPDATE SET trip_id=excluded.trip_id,given=CASE WHEN free_trip.began_at IS NULL THEN free_trip.given ELSE 1 END,began_at=NULL`).bind(owner,trip,Number(person.mayHaveFirst),trip,owner,minuteNow(now)),
  db(env).prepare("UPDATE trip_remedy SET done_at=? WHERE owner=? AND remedy='free trip given again' AND done_at IS NULL AND EXISTS (SELECT 1 FROM free_trip WHERE owner=? AND trip_id=? AND given=1)").bind(at,owner,owner,trip)];
}
