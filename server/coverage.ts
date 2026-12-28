// What an account is covered by, and until when (K-12). This is the only place that works it out, from the rows, each time it is asked: nothing stores "has access".
//
//   A payment covers from the moment we heard of it (never later than its page could still be open) to the midnight, Pacific, that ends its last day. Heard late, it can be a day more, never one less.
//   It ends earlier when the refund is written down, when we end the service, or while a bank has the money back: from the day a chargeback opens, for good unless it is won.
//   A year that was renewed is a payment of its own. It covers from the end of the year before, and that one goes on for three days at most while nobody can tell whether the card
//   was charged (`open_until`, server/renewal.ts).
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
/** What the length of a payment is counted from. */
export interface Term {covers_day:string|null;covers_days:number|null;covers_months:number|null;/** Of a renewed year: the end of the one before. */ starts_at:number|null}
/** The day before the first one that counts: the day he paid, which is given on top, or the last day of the year before. */
const countsFrom=(plan:Pick<Term,'starts_at'>,paidAt:number):string=>dayOf(plan.starts_at===null?paidAt:plan.starts_at-1);
/** The same day so many months later, or the last one of a month that is too short: February 29 and a year is February 28. */
function monthsOn(day:string,months:number):string{
  const [year,month,date]=day.split('-').map(Number) as [number,number,number],to=(y:number,m:number,d:number)=>new Date(Date.UTC(y,m,d,12)).toISOString().slice(0,10);
  const last=to(year,month+months,0),same=last.slice(0,8)+String(date).padStart(2,'0');return same<last?same:last;
}
/** The last day a payment covers: the day the plan names, or so many days or months after the day he paid, or after the last day of the year before. */
export const lastDayOf=(plan:Term,paidAt:number):string=>plan.covers_day??(plan.covers_months===null?nextDay(countsFrom(plan,paidAt),plan.covers_days!):monthsOn(countsFrom(plan,paidAt),plan.covers_months));

/**
 * What we pay back when we end the service: price paid × days left ÷ days bought, rounded up to the cent.
 * A day is a calendar day, Pacific. The days bought are those after the day he paid, through the last day of the plan; of a renewed year those after the last day of the year before. A day is used once cover held to its midnight.
 * So a last day that he had in full isn't left, and one on which we stop before midnight is.
 */
export function unusedCents({price,paidAt,startsAt=null,last,endsAt}:{price:number;paidAt:number;startsAt?:number|null;last:string;endsAt:number}):number{
  const bought=daysBetween(countsFrom({starts_at:startsAt},paidAt),last),used=nextDay(dayOf(endsAt),-1),left=Math.min(bought,Math.max(0,daysBetween(used,last)));
  return bought<1?0:Math.floor((price*left+bought-1)/bought);
}

// ---- SQL ------------------------------------------------------------------------------
const NEVER='9000000000000000';
/** SQL: the module's row `i` is the payment of our order `o`: the page he paid on, or the charge of a renewed year, which has the id of our row. */
export const PAYS=(i:string,o:string)=>`(${i}.id=${o}.id OR ${i}.order_id=${o}.id AND ${i}.kind='pay')`;
/** Chargebacks of an order: [opened, won or null]. */
const DISPUTES=`(SELECT json_group_array(json_array(COALESCE((SELECT n.at FROM billing_news n WHERE n.key=d.id||':disputed'),0),CASE WHEN d.status='won' THEN COALESCE((SELECT n.at FROM billing_news n WHERE n.key=d.id||':dispute-won'),0) END))
  FROM billing_dispute d JOIN billing_item i ON i.id=d.item_id WHERE ${PAYS('i','o')} AND d.status NOT LIKE 'warning%')`;
/** Every payment that covers or covered: from `starts` to `ends`, without the time of its chargebacks. `known`: its end if nothing were open about the next year. */
const COVER=`WITH stopped AS (SELECT MIN(ends_at) AS at FROM plan_stop),
  cover AS (SELECT o.id,o.account,o.plan,COALESCE(o.starts_at,o.paid_at) AS starts,o.ended_at,o.ended_why,stopped.at AS stopped,MIN(o.covers_until,COALESCE(o.ended_at,${NEVER}),COALESCE(stopped.at,${NEVER})) AS known,
      MIN(MAX(o.covers_until,COALESCE((SELECT n.open_until FROM plan_order n WHERE n.prior=o.id),0)),COALESCE(o.ended_at,${NEVER}),COALESCE(stopped.at,${NEVER})) AS ends,${DISPUTES} AS disputes
    FROM plan_order o,stopped WHERE o.paid_at IS NOT NULL AND o.refused IS NULL)`;
/** SQL: an order `o` whose money a bank has, or has asked back and nobody has decided. */
export const DISPUTED=(o:string)=>`EXISTS (SELECT 1 FROM billing_dispute d JOIN billing_item i ON i.id=d.item_id WHERE ${PAYS('i',o)} AND d.status<>'won' AND d.status NOT LIKE 'warning%')`;
/** SQL: the time by the database's own clock, epoch ms, when the statement runs. */
export const DB_NOW="CAST(unixepoch('subsec')*1000 AS INTEGER)";
/** SQL: the account, a column or `?`, has paid cover at the time `at`, or the one bound. `but`: an order that doesn't count. */
export const HAS_COVER=(account:string,but='NULL',at='?')=>`EXISTS (${COVER} SELECT 1 FROM cover c WHERE c.account=${account} AND c.id IS NOT ${but} AND ${at} BETWEEN c.starts AND c.ends-1 AND NOT EXISTS (SELECT 1 FROM json_each(c.disputes) x WHERE json_extract(x.value,'$[1]') IS NULL))`;
/** SQL: until when (epoch ms) an order other than `but` covers the account at `now`, or null: none does, or a bank has its money. */
export const COVERED_BY_OTHER=(account:string,but:string,now:number)=>`(${COVER} SELECT MAX(IIF(${now}<c.known,c.known,c.ends)) FROM cover c WHERE c.account=${account} AND c.id IS NOT ${but} AND ${now} BETWEEN c.starts AND c.ends-1 AND NOT EXISTS (SELECT 1 FROM json_each(c.disputes) x WHERE json_extract(x.value,'$[1]') IS NULL))`;
/** SQL: a bank took the money of the order `o` back for good. */
export const LOST=(o:string)=>`EXISTS (SELECT 1 FROM billing_dispute d JOIN billing_item i ON i.id=d.item_id WHERE ${PAYS('i',o)} AND d.status='lost')`;
/** SQL: nothing brings the cover of the order `o` back, so its place can be sold again. A chargeback that is still open keeps its place: it may be won. Bound: now, now, now. */
export const FINAL=(o:string)=>`(${o}.refused IS NOT NULL OR ${o}.ended_at<=? OR ${o}.covers_until<=? OR EXISTS (SELECT 1 FROM plan_stop s WHERE s.ends_at<=?)
  OR ${LOST(o)})`;
/** SQL: the whole price of the order `o` went back, as the module has it: before `ended_at` says so too (settlePlans). `and`: which refunds count. */
export const REFUNDED=(o:string,and='1=1')=>`(SELECT COALESCE(SUM(f.amount),0) FROM billing_refund f JOIN billing_item i ON i.id=f.item_id WHERE ${PAYS('i',o)} AND f.state<>'owed' AND ${and})>=${o}.price`;
/** SQL: nothing is charged any more for the plan that began with the order `r`: that was written down, we end the service, one of its years was ended or refunded, or a bank took money of it back, won or not. */
export const HALTED=(r:string)=>`(${r}.renew_ended_at IS NOT NULL OR EXISTS (SELECT 1 FROM plan_stop) OR EXISTS (SELECT 1 FROM plan_order y WHERE (y.id=${r}.id OR y.first_order=${r}.id)
  AND (y.ended_at IS NOT NULL OR y.refused IS NULL AND ${REFUNDED('y')} OR EXISTS (SELECT 1 FROM billing_dispute d JOIN billing_item i ON i.id=d.item_id WHERE ${PAYS('i','y')} AND d.status NOT LIKE 'warning%'))))`;

/** SQL: a bank took money of the plan that began with the order `r` back at some time, won or not. `by`: what we had heard until then; the module keeps no other time of a chargeback. */
export const TAKEN_BACK=(r:string,by=NEVER)=>`EXISTS (SELECT 1 FROM plan_order y JOIN billing_item i ON ${PAYS('i','y')} JOIN billing_dispute d ON d.item_id=i.id WHERE (y.id=${r}.id OR y.first_order=${r}.id) AND d.status NOT LIKE 'warning%'
  AND COALESCE((SELECT n.at FROM billing_news n WHERE n.key=d.id||':disputed'),0)<=${by})`;
/** SQL: HALTED as it was at the time `by`; a refund has Stripe's own time, `tried_at`. A year that was paid before the renewal was over stays his. `kept`: his own cancel doesn't count, for it came after the payment. */
export const HALTED_BY=(r:string,by:string,kept='0')=>`(${r}.renew_ended_at<=${by} AND NOT (${kept}=1 AND ${r}.renew_ended_why='cancelled') OR EXISTS (SELECT 1 FROM plan_stop s WHERE s.at<=${by}) OR EXISTS (SELECT 1 FROM plan_order y WHERE (y.id=${r}.id OR y.first_order=${r}.id) AND (y.ended_at<=${by} OR y.refused IS NULL AND ${REFUNDED('y',`f.tried_at BETWEEN 1 AND ${by}`)})) OR ${TAKEN_BACK(r,by)})`;

/**
 * SQL: all that words about the plans of an account are made of: each order with its days, its end and its renewal, its payment, chargebacks and refunds, and when the service ends. Who writes such words
 * reads this first, and again in the statement that writes them: if it is another one by then, nothing is written. `account`: a column or `?`.
 */
export const STATE=(account:string)=>`((SELECT COALESCE(group_concat(z,';'),'') FROM (SELECT json_array(q.id,q.paid_at,q.starts_at,q.covers_until,q.open_until,q.asked_at,q.ended_at,q.ended_why,q.refused,q.refund_all_at,q.refund_cents,q.renew_ended_at,q.renew_ended_why,
  (SELECT group_concat(v) FROM (SELECT json_array(qi.state,qi.attempt,qi.tried_at) AS v FROM billing_item qi WHERE ${PAYS('qi','q')} ORDER BY qi.id)),
  (SELECT group_concat(v) FROM (SELECT json_array(qd.id,qd.status) AS v FROM billing_dispute qd JOIN billing_item qi ON qi.id=qd.item_id WHERE ${PAYS('qi','q')} ORDER BY qd.id)),
  (SELECT SUM(qf.amount) FROM billing_refund qf JOIN billing_item qi ON qi.id=qf.item_id WHERE ${PAYS('qi','q')} AND qf.state<>'owed')) AS z FROM plan_order q WHERE q.account=${account} ORDER BY q.id))||'|'||(SELECT COALESCE(MIN(ends_at),0) FROM plan_stop))`;

// ---- the answer -----------------------------------------------------------------------
export type EndedWhy='refund'|'refund by hand'|'account closed'|'service ended'|'chargeback'|'end of the plan'|'end of the free year';
export interface Covered {/** The payment: our order. Null: the free year. */ order:string|null; plan:string; /** Epoch ms, of this payment. */ from:number; until:number; /** Covered without a break since. */ since:number; /** The last day, Pacific. */ last:string; /** We have said that the service ends. */ stops:boolean; /** He is charged for another year before it ends. */ renews:boolean}
export interface Ended {order:string|null; plan:string; /** Epoch ms. The same for one end, however often it is asked. */ at:number; why:EndedWhy}
/** A time without cover between two of his payments' stretches. */
export interface Break {/** When cover ended, as in Ended. */ at:number; /** Covered without a break since, until then. */ since:number}
export interface Coverage {covered:Covered|null; /** The last end of cover, while he has none. */ ended:Ended|null; /** While he is covered: the breaks before, the latest one first. */ breaks:Break[]}
interface Row {id:string;plan:string;starts:number;known:number;ends:number;renews:number;ended_at:number|null;ended_why:EndedWhy|null;stopped:number|null;disputes:string}
interface Stretch {order:string|null;plan:string;from:number;to:number;why:EndedWhy}

function stretches(row:Row,now:number):Stretch[]{
  // Before his last day nobody says that he has more. After it, he is covered while the charge for the next year is open.
  const {id:order,plan,starts}=row,ends=now<row.known?row.known:row.ends,why:EndedWhy=ends===row.ended_at?row.ended_why!:ends===row.stopped?'service ended':'end of the plan',out:Stretch[]=[];
  let from=starts;
  for(const [opened,won] of (JSON.parse(row.disputes) as [number,number|null][]).sort((a,b)=>a[0]-b[0])){
    if(opened>=ends||won!==null&&won<=Math.max(from,opened))continue;
    if(opened>from)out.push({order,plan,from,to:opened,why:'chargeback'});
    from=won??Infinity;
  }
  if(from<ends)out.push({order,plan,from,to:ends,why});
  return out;
}
const asked=(env:Env,account:string):D1PreparedStatement[]=>[db(env).prepare(`SELECT * FROM (${COVER} SELECT cover.*,EXISTS (SELECT 1 FROM plan_order p JOIN plan_order r ON r.id=COALESCE(p.first_order,p.id) WHERE p.id=cover.id AND r.renews=1 AND NOT ${HALTED('r')}) AS renews FROM cover) c WHERE c.account=? ORDER BY c.starts,c.id`).bind(account),db(env).prepare('SELECT created_at FROM users WHERE id=?').bind(account)];
export const coverageOf=async(env:Env,account:string,now:number):Promise<Coverage>=>coverageFrom(await db(env).batch<unknown>(asked(env,account)),now);
/** The same for many, a hundred of them in one database call. */
export async function coveragesOf(env:Env,accounts:string[],now:number):Promise<Map<string,Coverage>>{
  const out=new Map<string,Coverage>();
  for(let from=0;from<accounts.length;from+=100){
    const some=accounts.slice(from,from+100),read=await db(env).batch<unknown>(some.flatMap(account=>asked(env,account)));
    some.forEach((account,i)=>out.set(account,coverageFrom(read.slice(2*i,2*i+2),now)));
  }
  return out;
}
function coverageFrom([rows,user]:D1Result<unknown>[],now:number):Coverage{
  const all=(rows!.results as Row[]).flatMap(row=>stretches(row,now)),created=Date.parse((user!.results[0] as {created_at:string}|undefined)?.created_at??'');
  if(created<EXEMPT_BEFORE)all.push({order:null,plan:'free year',from:created,to:EXEMPT_UNTIL,why:'end of the free year'});
  let since=0,last:Stretch|null=null;const breaks:Break[]=[];
  for(const one of all.sort((a,b)=>a.from-b.from)){
    // The next year is paid before this one ends: that is one cover.
    if(one.from>now&&(!last||last.to<=now||one.from>last.to))break;
    if(!last||one.from>last.to){if(last?.order)breaks.unshift({at:last.to,since});since=one.from;last=one;}
    else if(one.to>last.to)last=one;
  }
  if(!last)return {covered:null,ended:null,breaks:[]};
  if(last.to<=now)return {covered:null,ended:{order:last.order,plan:last.plan,at:last.to,why:last.why},breaks:[]};
  return {covered:{order:last.order,plan:last.plan,from:last.from,until:last.to,since,last:dayOf(last.to-1),stops:(rows!.results as Row[]).some(r=>r.stopped!==null),renews:(rows!.results as Row[]).some(r=>r.id===last!.order&&r.renews===1)},ended:null,breaks};
}
