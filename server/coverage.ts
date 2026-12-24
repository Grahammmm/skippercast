// What an account is covered by, and until when (K-12). This is the only place that works it out, from the rows, each time it is asked: nothing stores "has access".
//
//   A payment covers from the moment we heard of it (never later than its page could still be open) to the midnight, Pacific, that ends its last day. Heard late, it can be a day more, never one less.
//   It ends earlier when the refund is written down, when we end the service, or while a bank has the money back: from the day a chargeback opens, for good unless it is won.
//   A message that we missed moves the end 30 days later (plans.ts, giveDays), each one. Those days come after the ones he bought and are no part of the price.
//   A question from a bank ("inquiry") moves no money and ends nothing. A payment that was refused (plans.ts) never covers.
//   An account from before January 1, 2027 is covered through December 31, 2027 without a payment.
//   Stretches that touch are one: `since` is the start of cover without a break.
//
// The SQL of `COVER` holds the rules once. Statements that must decide by them at the moment they write use HAS_COVER; everybody else asks coverageOf.
import {dateInZone} from './alert-policy.ts';
import {nextDay} from '../web/trip-form.ts';
import {db} from './http.ts';
import type {Env} from './env.ts';

export const PACIFIC='America/Los_Angeles';
/** Accounts from before January 1, 2027 have everything through December 31, 2027, Pacific. */
export const EXEMPT_BEFORE=Date.parse('2027-01-01T00:00:00-08:00'),EXEMPT_UNTIL=Date.parse('2028-01-01T00:00:00-08:00');
export const dayOf=(ms:number):string=>dateInZone(ms,PACIFIC);
/** The midnight that ends a day, Pacific, epoch ms. The clocks change at 2 am, so every day has one. */
export function dayEnd(day:string):number{
  const next=nextDay(day);
  return ['-08:00','-07:00'].map(zone=>Date.parse(`${next}T00:00:00${zone}`)).find(at=>dayOf(at)===next&&dayOf(at-1)===day)!;
}
const DAY=86400000;
export const daysBetween=(from:string,to:string):number=>Math.round((Date.parse(to+'T12:00:00Z')-Date.parse(from+'T12:00:00Z'))/DAY);
/** The last day a payment covers: the day the plan names, or so many days after the day he paid. The day of the payment itself is given on top. */
export const lastDayOf=(plan:{covers_day:string|null;covers_days:number|null},paidAt:number):string=>plan.covers_day??nextDay(dayOf(paidAt),plan.covers_days!);

/**
 * What we pay back when we end the service: price paid × days left ÷ days bought, rounded up to the cent.
 * A day is a calendar day, Pacific. The days bought are those after the day he paid, through the last day of the plan. A day is used once cover held to its midnight.
 * So a last day that he had in full isn't left, and one on which we stop before midnight is.
 */
export function unusedCents({price,paidAt,last,endsAt}:{price:number;paidAt:number;last:string;endsAt:number}):number{
  const bought=daysBetween(dayOf(paidAt),last),used=nextDay(dayOf(endsAt),-1),left=Math.min(bought,Math.max(0,daysBetween(used,last)));
  return bought<1?0:Math.floor((price*left+bought-1)/bought);
}

// ---- SQL ------------------------------------------------------------------------------
const NEVER='9000000000000000';
/** Chargebacks of an order: [opened, won or null]. */
const DISPUTES=`(SELECT json_group_array(json_array(COALESCE((SELECT n.at FROM billing_news n WHERE n.key=d.id||':disputed'),0),CASE WHEN d.status='won' THEN COALESCE((SELECT n.at FROM billing_news n WHERE n.key=d.id||':dispute-won'),0) END))
  FROM billing_dispute d JOIN billing_item i ON i.id=d.item_id WHERE i.order_id=o.id AND d.status NOT LIKE 'warning%')`;
/** Every payment that covers or covered: from `starts` to `ends`, without the time of its chargebacks. */
const COVER=`WITH stopped AS (SELECT MIN(ends_at) AS at FROM plan_stop),
  cover AS (SELECT o.id,o.account,o.plan,o.paid_at AS starts,o.ended_at,o.ended_why,stopped.at AS stopped,MIN(o.covers_until,COALESCE(o.ended_at,${NEVER}),COALESCE(stopped.at,${NEVER})) AS ends,${DISPUTES} AS disputes
    FROM plan_order o,stopped WHERE o.paid_at IS NOT NULL AND o.refused IS NULL)`;
/** SQL: an order `o` whose money a bank has, or has asked back and nobody has decided. */
export const DISPUTED=(o:string)=>`EXISTS (SELECT 1 FROM billing_dispute d JOIN billing_item i ON i.id=d.item_id WHERE i.order_id=${o}.id AND d.status<>'won' AND d.status NOT LIKE 'warning%')`;
/** SQL: the account, a column or `?`, has paid cover at the time bound. `but`: an order that doesn't count. */
export const HAS_COVER=(account:string,but='NULL')=>`EXISTS (${COVER} SELECT 1 FROM cover c WHERE c.account=${account} AND c.id IS NOT ${but} AND c.ends>? AND NOT EXISTS (SELECT 1 FROM json_each(c.disputes) x WHERE json_extract(x.value,'$[1]') IS NULL))`;
/** SQL: a bank took the money of the order `o` back for good. */
export const LOST=(o:string)=>`EXISTS (SELECT 1 FROM billing_dispute d JOIN billing_item i ON i.id=d.item_id WHERE i.order_id=${o}.id AND d.status='lost')`;
/** SQL: nothing brings the cover of the order `o` back, so its place can be sold again. A chargeback that is still open keeps its place: it may be won. Bound: now, now, now. */
export const FINAL=(o:string)=>`(${o}.refused IS NOT NULL OR ${o}.ended_at<=? OR ${o}.covers_until<=? OR EXISTS (SELECT 1 FROM plan_stop s WHERE s.ends_at<=?)
  OR ${LOST(o)})`;

// ---- the answer -----------------------------------------------------------------------
export type EndedWhy='refund'|'refund by hand'|'account closed'|'service ended'|'chargeback'|'end of the plan'|'end of the free year';
export interface Covered {/** The payment: our order. Null: the free year. */ order:string|null; plan:string; /** Epoch ms, of this payment. */ from:number; until:number; /** Covered without a break since. */ since:number; /** The last day, Pacific. */ last:string; /** We have said that the service ends. */ stops:boolean}
export interface Ended {order:string|null; plan:string; /** Epoch ms. The same for one end, however often it is asked. */ at:number; why:EndedWhy}
/** A time without cover between two of his payments' stretches. */
export interface Break {/** When cover ended, as in Ended. */ at:number; /** Covered without a break since, until then. */ since:number}
export interface Coverage {covered:Covered|null; /** The last end of cover, while he has none. */ ended:Ended|null; /** While he is covered: the breaks before, the latest one first. */ breaks:Break[]}
interface Row {id:string;plan:string;starts:number;ends:number;ended_at:number|null;ended_why:EndedWhy|null;stopped:number|null;disputes:string}
interface Stretch {order:string|null;plan:string;from:number;to:number;why:EndedWhy}

function stretches(row:Row):Stretch[]{
  const {id:order,plan,starts,ends}=row,why:EndedWhy=ends===row.ended_at?row.ended_why!:ends===row.stopped?'service ended':'end of the plan',out:Stretch[]=[];
  let from=starts;
  for(const [opened,won] of (JSON.parse(row.disputes) as [number,number|null][]).sort((a,b)=>a[0]-b[0])){
    if(opened>=ends||won!==null&&won<=Math.max(from,opened))continue;
    if(opened>from)out.push({order,plan,from,to:opened,why:'chargeback'});
    from=won??Infinity;
  }
  if(from<ends)out.push({order,plan,from,to:ends,why});
  return out;
}
export async function coverageOf(env:Env,account:string,now:number):Promise<Coverage>{
  const [rows,user]=await db(env).batch<unknown>([db(env).prepare(`SELECT * FROM (${COVER} SELECT * FROM cover) c WHERE c.account=? ORDER BY c.starts,c.id`).bind(account),db(env).prepare('SELECT created_at FROM users WHERE id=?').bind(account)]);
  const all=(rows!.results as Row[]).flatMap(stretches),created=Date.parse((user!.results[0] as {created_at:string}|undefined)?.created_at??'');
  if(created<EXEMPT_BEFORE)all.push({order:null,plan:'free year',from:created,to:EXEMPT_UNTIL,why:'end of the free year'});
  let since=0,last:Stretch|null=null;const breaks:Break[]=[];
  for(const one of all.sort((a,b)=>a.from-b.from)){
    if(one.from>now)break;
    if(!last||one.from>last.to){if(last?.order)breaks.unshift({at:last.to,since});since=one.from;last=one;}
    else if(one.to>last.to)last=one;
  }
  if(!last)return {covered:null,ended:null,breaks:[]};
  if(last.to<=now)return {covered:null,ended:{order:last.order,plan:last.plan,at:last.to,why:last.why},breaks:[]};
  return {covered:{order:last.order,plan:last.plan,from:last.from,until:last.to,since,last:dayOf(last.to-1),stops:(rows!.results as Row[]).some(r=>r.stopped!==null)},ended:null,breaks};
}
