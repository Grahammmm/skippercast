// The one offer of the paid trip watch (K-11): what is on sale, to whom, and when its card shows. The page is server/routes/offer.ts.
// There is no price here. Everything comes from TRIP_OFFER, a JSON list with one entry for each plan and exactly these keys:
//   plan   "founding", "annual" or "pass"
//   price  dollars, a number with two decimals at most
//   ends   founding: the last day it covers, "YYYY-MM-DD"; annual: its months, "P12M"; pass: its days, "P90D"
//   from   the first day it is on sale, Pacific, "YYYY-MM-DD"
//   until  the last one. Founding always has one, before its cover ends. Null for the other two: on sale until further notice, their cover counts from the purchase
// If any part of it is missing or wrong there is no offer at all. The same without the consent page (plugs.consent, K-12) or without the free limits.
import {numbersOnly} from '../web/trip-form.ts';
import {lastDay,nextDay} from '../web/trip-form.ts';
import {dateInZone} from './alert-policy.ts';
import {coverOf,personShown} from './cover.ts';
import type {Person} from './cover.ts';
import {db} from './http.ts';
import {plugs} from './trip-plugs.ts';
import {tripSpan} from './trips.ts';
import {regionById} from './config.ts';
import type {Env} from './env.ts';
import type {TripRow} from './types.ts';

export type PlanName='founding'|'annual'|'pass';
export interface Plan {plan:PlanName;price:number;/** A day, or a number of months or days. */ ends:string|number;from:string;until:string|null}
const PACIFIC='America/Los_Angeles',KEYS='ends,from,plan,price,until',LENGTH={annual:/^P([1-9]\d?)M$/,pass:/^P([1-9]\d{0,2})D$/};
const isDay=(v:unknown):v is string=>typeof v==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(v)&&Number.isFinite(Date.parse(v+'T12:00:00Z'))&&new Date(v+'T12:00:00Z').toISOString().slice(0,10)===v;
function planOf(entry:unknown):Plan|null{
  if(!entry||typeof entry!=='object'||Array.isArray(entry)||Object.keys(entry).sort().join()!==KEYS)return null;
  const {plan,price,ends,from,until}=entry as Record<string,unknown>;
  if(plan!=='founding'&&plan!=='annual'&&plan!=='pass'||typeof price!=='number'||!(price>0&&price<1000)||Math.abs(price*100-Math.round(price*100))>1e-6)return null;
  if(!isDay(from)||until!==null&&(!isDay(until)||until<from))return null;
  if(plan==='founding')return isDay(ends)&&until!==null&&until<ends?{plan,price,ends,from,until}:null;
  const length=typeof ends==='string'?LENGTH[plan].exec(ends)?.[1]:undefined;
  return length?{plan,price,ends:Number(length),from,until}:null;
}
/** The plans of the setting. Null: none, or something in it is wrong. */
export function offerTerms(env:Env):Plan[]|null{
  const text=env.TRIP_OFFER?.trim();if(!text)return null;
  let list:unknown;try{list=JSON.parse(text);}catch{list=null;}
  const plans=Array.isArray(list)?list.map(planOf):[];
  if(plans.length&&plans.every(p=>p!==null)&&new Set(plans.map(p=>p.plan)).size===plans.length)return plans;
  console.error(JSON.stringify({event:'trip_offer_unreadable'}));return null;
}
/** A path of this site and nothing else. */
const consentPath=():string|null=>{const path=plugs.consent?.path;return path&&/^\/[a-z0-9][a-z0-9/-]*$/.test(path)?path:null;};

export interface Offer {/** Founding while it is on sale, else annual. */ main:Plan;/** Only for someone who said "Not now", and only while it is on sale. */ pass:Plan|null;full:boolean;consent:string}
/** What this person is offered for this trip of his, or null: he pays, he is exempt, the trip has numbers only or is from before the limits, or nothing is on sale. */
export async function offerFor(env:Env,person:Person,trip:TripRow,now:number):Promise<Offer|null>{
  const consent=consentPath();
  if(!consent||person.from===null||person.paid||person.exempt||numbersOnly(trip)||coverOf(person,trip)==='as before')return null;
  const today=dateInZone(now,PACIFIC),plans=(offerTerms(env)??[]).filter(p=>p.from<=today&&(p.until===null||today<=p.until)),of=(name:PlanName)=>plans.find(p=>p.plan===name)??null;
  const main=of('founding')??of('annual');if(!main)return null;
  try{return {main,pass:of('pass'),full:!await plugs.consent!.seats(env),consent};}catch{console.error(JSON.stringify({event:'trip_offer_seats_failed'}));return null;}
}
export const ownTrip=(env:Env,owner:string,id:string):Promise<TripRow|null>=>db(env).prepare('SELECT * FROM trips WHERE id=? AND owner=?').bind(id,owner).first<TripRow>();
export const personAndOffer=async(env:Env,trip:TripRow,now:number):Promise<Offer|null>=>offerFor(env,await personShown(env,trip.owner,now),trip,now);

/** The two later moments of its card: the evening message is out and he has not launched, or it is the day after the trip. The first one is the save itself. */
export function cardMoment(trip:TripRow,now:number):'evening'|'after'|null{
  const zone=regionById(trip.region)?.timezone??PACIFIC,span=tripSpan(trip,zone);
  if(!trip.enabled||!span)return null;
  if(now<span.launch)return trip.final_delivered_at?'evening':null;
  return dateInZone(now,zone)===nextDay(lastDay(trip))?'after':null;
}
/** The trip whose card shows now, of these, or null. None for a trip he said "Not now" to, and none while it is full. `saved`: it was saved this moment. */
export async function offerCard(env:Env,person:Person,trips:TripRow[],now:number,saved=false):Promise<string|null>{
  if(!consentPath()||person.from===null||person.paid||person.exempt)return null;
  for(const trip of trips){
    if(saved?coverOf(person,trip)!=='free':!cardMoment(trip,now))continue;
    const offer=await offerFor(env,person,trip,now);
    if(offer&&!offer.full&&!await answered(env,trip))return trip.id;
  }
  return null;
}

/** Why not, in a few words we can count. */
export const WHY=['price','few-trips','warnings-enough','not-sure','other'] as const;
export const answered=async(env:Env,trip:TripRow):Promise<boolean>=>Boolean(await db(env).prepare('SELECT 1 AS x FROM offer_answer WHERE owner=? AND trip_id=?').bind(trip.owner,trip.id).first());
/** "Not now": kept for the trip. A second one changes nothing. */
export async function notNow(env:Env,trip:TripRow,now:number):Promise<void>{
  await db(env).prepare('INSERT OR IGNORE INTO offer_answer(owner,trip_id,at) SELECT owner,id,? FROM trips WHERE id=? AND owner=?').bind(new Date(now).toISOString(),trip.id,trip.owner).run();
}
export async function sayWhy(env:Env,trip:TripRow,why:string):Promise<void>{
  if((WHY as readonly string[]).includes(why))await db(env).prepare('UPDATE offer_answer SET why=? WHERE owner=? AND trip_id=?').bind(why,trip.owner,trip.id).run();
}
