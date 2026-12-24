// The one offer of the paid trip watch (K-11): what is on sale, to whom, and when its card shows. The page is server/routes/offer.ts.
// There is no price here. Everything comes from TRIP_OFFER, whose form is server/sale.ts. If any part of it is missing or wrong there is no offer at all. The same without a
// consent page (server/plans.ts, or plugs.consent in its place) or without the free limits. A plan that can't be bought yet (SOLD) is never offered.
import {numbersOnly} from '../web/trip-form.ts';
import {lastDay,nextDay} from '../web/trip-form.ts';
import {dateInZone} from './alert-policy.ts';
import {coverOf,personShown} from './cover.ts';
import type {Person} from './cover.ts';
import {db} from './http.ts';
import {plugs} from './trip-plugs.ts';
import {planConsent} from './plans.ts';
import {saleTerms,SOLD} from './sale.ts';
import type {Plan,PlanName} from './sale.ts';
import {tripSpan} from './trips.ts';
import {regionById} from './config.ts';
import type {Env} from './env.ts';
import type {TripRow} from './types.ts';

export type {Plan,PlanName} from './sale.ts';
const PACIFIC='America/Los_Angeles';
/** The plans of the setting. Null: none, or something in it is wrong. */
export const offerTerms=(env:Env):Plan[]|null=>saleTerms(env)?.plans??null;
/** A path of this site and nothing else. */
async function consentOf(env:Env,now:number):Promise<{path:string;seats(env:Env):Promise<boolean>}|null>{const page=plugs.consent??await planConsent(env,now);return page&&/^\/[a-z0-9][a-z0-9/-]*$/.test(page.path)?page:null;}

export interface Offer {/** Founding while it is on sale, else annual. */ main:Plan;/** Only for someone who said "Not now", and only while it is on sale. */ pass:Plan|null;full:boolean;consent:string}
/** What this person is offered for this trip of his, or null: he pays, he is exempt, the trip has numbers only or is from before the limits, or nothing is on sale. */
export async function offerFor(env:Env,person:Person,trip:TripRow,now:number):Promise<Offer|null>{
  if(person.from===null||person.paid||person.exempt||numbersOnly(trip)||coverOf(person,trip)==='as before')return null;
  const consent=await consentOf(env,now);if(!consent)return null;
  const today=dateInZone(now,PACIFIC),plans=(offerTerms(env)??[]).filter(p=>SOLD.has(p.plan)&&p.from<=today&&(p.until===null||today<=p.until)),of=(name:PlanName)=>plans.find(p=>p.plan===name)??null;
  const main=of('founding')??of('annual');if(!main)return null;
  try{return {main,pass:of('pass'),full:!await consent.seats(env),consent:consent.path};}catch{console.error(JSON.stringify({event:'trip_offer_seats_failed'}));return null;}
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
  if(person.from===null||person.paid||person.exempt||!trips.length||!await consentOf(env,now))return null;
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
