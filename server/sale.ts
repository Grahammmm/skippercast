// The one setting that everything on sale comes from: TRIP_OFFER, JSON with exactly these keys. There is no price, date or number of places in the code.
//   opens              the moment sales open, ISO with its offset
//   seats              places in all; each paid plan takes one while it covers
//   tell_at            so many places taken: Graham is told, once
//   full_refund_until  the last day, Pacific, "YYYY-MM-DD", on which everybody may have the full price back. Whoever paid later has 30 days
//   plans              a list with one entry for each plan and exactly these keys:
//     plan   "founding", "annual" or "pass"
//     price  dollars, a number with two decimals at most
//     ends   founding: the last day it covers, "YYYY-MM-DD"; annual: "P12M"; pass: "P90D"; no other length
//     from   the first day it is on sale, Pacific, "YYYY-MM-DD"
//     until  the last one. Founding always has one, before its cover ends. Null for the other two: on sale until further notice, their cover counts from the purchase
// If any part of it is missing or wrong nothing is on sale anywhere, and nothing else changes: whoever has paid stays covered and can be refunded.
import type {Env} from './env.ts';

export type PlanName='founding'|'annual'|'pass';
export interface Plan {plan:PlanName;price:number;/** A day, or a number of months or days. */ ends:string|number;from:string;until:string|null}
export interface Sale {/** Epoch ms. */ opens:number;seats:number;tellAt:number;refundUntil:string;plans:Plan[]}
/** What can be bought. The annual plan has its place in the setting and nowhere else: it needs a saved card, a renewal box, a reminder and a way to cancel. */
export const SOLD:ReadonlySet<PlanName>=new Set(['founding','pass']);
/**
 * Sources that a paid message reads and that are neither in the public domain nor openly licensed, by their id in catalog/sources.json. While one is here nothing is on sale
 * (onSale in plans.ts). It leaves the list with a decision, in the change that brings it about: the register says that we may, or the messages stop reading it.
 * tests/test_paid_sources.mjs fails for any other such source. Only tests change it at run time.
 */
export const UNDECIDED:Record<string,{licence:string;why:string;until:string}>={'cdfw-rules':{licence:'facts-only',why:'State fishing rules are facts, which nobody owns, but no licence says so.',until:'to be decided before anything is sold'}};

const KEYS='ends,from,plan,price,until',SALE_KEYS='full_refund_until,opens,plans,seats,tell_at',LENGTH={annual:{P12M:12},pass:{P90D:90}} as const;
const MOMENT=/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?(Z|[+-]\d{2}:\d{2})$/;
const isDay=(v:unknown):v is string=>typeof v==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(v)&&Number.isFinite(Date.parse(v+'T12:00:00Z'))&&new Date(v+'T12:00:00Z').toISOString().slice(0,10)===v;
const isCount=(v:unknown,max:number):v is number=>Number.isInteger(v)&&(v as number)>=1&&(v as number)<=max;
const hasKeys=(v:unknown,keys:string):v is Record<string,unknown>=>!!v&&typeof v==='object'&&!Array.isArray(v)&&Object.keys(v).sort().join()===keys;
function planOf(entry:unknown):Plan|null{
  if(!hasKeys(entry,KEYS))return null;
  const {plan,price,ends,from,until}=entry;
  if(plan!=='founding'&&plan!=='annual'&&plan!=='pass'||typeof price!=='number'||!(price>0&&price<1000)||Math.abs(price*100-Math.round(price*100))>1e-6)return null;
  if(!isDay(from)||until!==null&&(!isDay(until)||until<from))return null;
  if(plan==='founding')return isDay(ends)&&until!==null&&until<ends?{plan,price,ends,from,until}:null;
  const length=typeof ends==='string'?new Map<string,number>(Object.entries(LENGTH[plan])).get(ends):undefined;
  return length?{plan,price,ends:length,from,until}:null;
}
/** The setting as it stands. Null: there is none, or something in it is wrong. */
export function saleTerms(env:Env):Sale|null{
  const text=env.TRIP_OFFER?.trim();if(!text)return null;
  let all:unknown;try{all=JSON.parse(text);}catch{all=null;}
  if(hasKeys(all,SALE_KEYS)&&Array.isArray(all.plans)){
    const {opens,seats,tell_at,full_refund_until}=all,plans=all.plans.map(planOf),at=typeof opens==='string'&&MOMENT.test(opens)?Date.parse(opens):NaN;
    if(Number.isFinite(at)&&isCount(seats,1000)&&isCount(tell_at,seats)&&isDay(full_refund_until)&&plans.length&&plans.every(p=>p!==null)&&new Set(plans.map(p=>p.plan)).size===plans.length)
      return {opens:at,seats,tellAt:tell_at,refundUntil:full_refund_until,plans};
  }
  console.error(JSON.stringify({event:'trip_offer_unreadable'}));return null;
}
/** The price in cents. */
export const cents=(plan:Plan):number=>Math.round(plan.price*100);
