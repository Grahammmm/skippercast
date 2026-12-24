// The later years of an annual plan (K-12, part two): the reminder, the charge, what comes of it, and cancelling. What a year covers is coverage.ts's, buying plans.ts's.
//
//   He ticked the renewal box: `renews` on the order he bought with. Every later year is a row of its own in plan_order, for the same price, made before Stripe is asked, one behind
//   each year at most (`prior` is unique). So each payment has its own days, its own refund and its own chargeback, and two runs at once make one charge.
//   The reminder    goes by email, 30 days before the charge, and names its day. A later last day (a message we missed) has a later charge, and that one a reminder of its own.
//   No reminder     accepted 15 days before: no charge. The plan ends on its last day and Graham is told.
//   The charge      is made at nine in the morning, three days before the last day. Declined: he is told, one more try the next morning, then none.
//   No answer       the module's hourly look settles it. The old year covers on until then, for three days after its last day at most (`open_until`). Then it ends, Graham is told, and
//                   money that turns up later goes back whole.
//   It is over      for good with a cancel, a refund, a chargeback, the end of the service, or the account. HALTED in coverage.ts says so from the rows, and the statement that
//                   makes the charge's row and the one that takes its payment both ask it: a payment that comes after a cancel never covers and goes back whole.
// The price is the one he agreed to. If the annual plan in the setting has another one he isn't charged; while the setting has none, or can't be read, nobody is.
import {charge} from './billing/billing.ts';
import type {Billing} from './billing/billing.ts';
import {coverageOf,dayEnd,dayOf,HALTED,lastDayOf} from './coverage.ts';
import {db,hash} from './http.ts';
import {LINK_TOKEN} from './email-sign-in.ts';
import {MESSAGES} from './plan-copy.ts';
import {CURRENCY,dollars,forGraham,letter,mailOn,message,PLAN_PATH,sendMail} from './plans.ts';
import type {Order,Room} from './plans.ts';
import {deployment} from './config.ts';
import {cents,saleTerms} from './sale.ts';
import {nextDay} from '../web/trip-form.ts';
import type {Env} from './env.ts';

const CHARGE=3,REMIND=30,REMINDED=15,OPEN=3,HOUR=3600000,DAY=86400000,/** A reminder that was refused is tried again after this. */AGAIN=6*HOUR;
/**
 * Whether Stripe's page saves the card with the payment. The copied module can't yet: its payPage would have to take `permission`. Until it does nobody is asked whether his plan
 * shall renew, so none does. With the new copy this and its one reader below go. Only tests change it.
 */
export const page={savesCard:false};
/** The day on which the next year is charged, for a plan with this last day. */
export const chargeDay=(last:string):string=>nextDay(last,-CHARGE);
const morning=(day:string):number=>dayEnd(nextDay(day,-1))+9*HOUR;
const ISO=(ms:number)=>new Date(ms).toISOString();
/** The box is for whoever we can remind: a confirmed address, and a sender that is on. */
export const mayRenew=async(env:Env,account:string):Promise<boolean>=>page.savesCard&&mailOn(env)&&await db(env).prepare('SELECT 1 AS x FROM account_email WHERE user_id=?').bind(account).first()!==null;

type Why='cancelled'|'declined'|'no card'|'no reminder'|'price'|'no answer'|'not charged'|'chargeback'|'refund'|'service ended'|'account closed';
/** SQL: `o` is a year that he has, the last one so far, and it is to be followed by another one. `r` is the order it began with. */
const GOES_ON=`o.paid_at IS NOT NULL AND o.refused IS NULL AND r.renews=1 AND NOT ${HALTED('r')} AND NOT EXISTS (SELECT 1 FROM plan_order n WHERE n.prior=o.id)`;
/** Nothing more is charged for the plan that began with this order. Once; the first reason stays. */
const over=(env:Env,first:string,why:Why,now:number,and='1=1',...values:(string|number)[])=>db(env).prepare(`UPDATE plan_order SET renew_ended_at=?,renew_ended_why=? WHERE id=? AND renews=1 AND renew_ended_at IS NULL AND ${and}`).bind(now,why,first,...values);

interface Next extends Order {state:string|null;attempt:number|null;tried_at:number|null;halted:number;old_until:number}
interface Year extends Order {root:string}
interface Said {key:string;told_at:number|null;tried_at:number|null;mail:string|null}
type Work=(()=>Promise<unknown>)|null;
/** The reminder names the day of the charge: with a later last day it is another one. */
const keyOf=(o:Year):string=>`${o.id}:reminder:${chargeDay(dayOf(o.covers_until!-1))}`,noPriceKey=(o:Year):string=>`${o.id}:no-price:${o.covers_until}`,declinedKey=(n:Next):string=>`${n.id}:declined:again`;
/** Everything that is due for the renewals, for one account or for all. */
export async function renewPlans(env:Env,billing:Billing|null,account:string|null,now:number,room:Room):Promise<void>{
  const d=db(env),of='(?1 IS NULL OR o.account=?1)';
  const [,open,years]=await d.batch<unknown>([
    // It is written down why it is over, when nobody cancelled: he and Graham read it.
    d.prepare(`UPDATE plan_order AS o SET renew_ended_at=?2,renew_ended_why=CASE WHEN EXISTS (SELECT 1 FROM plan_stop) THEN 'service ended' WHEN EXISTS (SELECT 1 FROM plan_order y WHERE (y.id=o.id OR y.first_order=o.id) AND y.ended_at IS NOT NULL) THEN 'refund' ELSE 'chargeback' END
      WHERE ${of} AND o.renews=1 AND o.renew_ended_at IS NULL AND o.paid_at IS NOT NULL AND ${HALTED('o')}`).bind(account,now),
    d.prepare(`SELECT o.*,i.state,i.attempt,i.tried_at,${HALTED('r')} AS halted,p.covers_until AS old_until FROM plan_order o JOIN plan_order p ON p.id=o.prior JOIN plan_order r ON r.id=o.first_order LEFT JOIN billing_item i ON i.id=o.id
      WHERE ${of} AND o.paid_at IS NULL AND o.ended_at IS NULL ORDER BY o.created_at LIMIT 1000`).bind(account),
    d.prepare(`SELECT o.*,r.id AS root FROM plan_order o JOIN plan_order r ON r.id=COALESCE(o.first_order,o.id) WHERE ${of} AND ${GOES_ON} AND o.covers_until<?2 ORDER BY o.covers_until LIMIT 1000`).bind(account,now+(CHARGE+REMIND+2)*DAY)]);
  // What was written to them so far, in one call. Most of them only wait, for a month: one that has nothing to do now takes no call, or the later ones would never have their turn.
  const waiting=years!.results as Year[],asked=open!.results as Next[],said=new Map<string,Said>();
  if(waiting.length+asked.length)for(const m of (await d.prepare('SELECT key,told_at,tried_at,mail FROM plan_message WHERE key IN (SELECT value FROM json_each(?))').bind(JSON.stringify([...waiting.flatMap(o=>[keyOf(o),noPriceKey(o)]),...asked.map(declinedKey)])).all<Said>()).results)said.set(m.key,m);
  for(const work of [...asked.map(n=>goOn(env,billing,n,said,now)),...waiting.map(o=>due(env,billing,o,said,now))])if(work){if(!room())return;await work();}
  await say(env,account,now);
}

/** A year whose turn comes: the reminder, then its row and the charge, or the reason why there is none. */
function due(env:Env,billing:Billing|null,o:Year,said:Map<string,Said>,now:number):Work{
  const until=o.covers_until!,last=dayOf(until-1),day=chargeDay(last),key=keyOf(o),limit=dayEnd(nextDay(day,-REMINDED));
  if(now<morning(nextDay(day,-REMIND)))return null;
  const same=['EXISTS (SELECT 1 FROM plan_order y WHERE y.id=? AND y.covers_until=?)',o.id,until] as const;
  const price=saleTerms(env)?.plans.find(p=>p.plan==='annual'),other=price!==undefined&&cents(price)!==o.price;
  const none=(why:Why):Work=>()=>over(env,o.root,why,now,...same).run(),told=said.get(key);
  if(told?.told_at==null||told.told_at>=limit){
    if(now>=limit)return none('no reminder');
    if(other)return none('price');
    return told&&(told.mail!==null||!mailOn(env)||told.tried_at!==null&&told.tried_at>now-AGAIN)?null:()=>remind(env,o,key,day,last,now);
  }
  if(now>=until)return none('not charged');
  if(now<morning(day))return null;
  if(other)return none('price');
  if(!price)return said.has(noPriceKey(o))?null:()=>forGraham(env,noPriceKey(o),`A yearly plan is due for its charge of ${dollars(o.price)}, but the setting has no annual plan that can be read. Nobody is charged until it has one. After ${last} this plan ends.`,now).run();
  return billing&&(()=>ask(env,billing,o,key,limit,last,now));
}
/** Its row first. Everything that would forbid the charge is asked in this statement. */
async function ask(env:Env,billing:Billing,o:Year,key:string,limit:number,last:string,now:number):Promise<void>{
  const id=await yearAfter(o.id);
  const {meta}=await db(env).prepare(`INSERT INTO plan_order(id,account,plan,price,covers_months,refund_until,language,created_at,first_order,prior,open_until)
    SELECT ?,o.account,o.plan,o.price,o.covers_months,?,o.language,?,r.id,o.id,? FROM plan_order o JOIN plan_order r ON r.id=COALESCE(o.first_order,o.id)
    WHERE o.id=? AND o.covers_until=? AND ${GOES_ON} AND EXISTS (SELECT 1 FROM users u WHERE u.id=o.account) AND EXISTS (SELECT 1 FROM plan_message m WHERE m.key=? AND m.told_at<?) ON CONFLICT DO NOTHING`)
    .bind(id,nextDay(dayOf(now),30),now,dayEnd(nextDay(last,OPEN)),o.id,o.covers_until,key,limit).run();
  if(meta.changes)await take(billing,{...o,id,first_order:o.root},1,now);
}
/** The id of the year behind this one is made of it. So a database that was put back from before the charge asks Stripe's module for the same row, and finds it charged. */
const yearAfter=async(prior:string):Promise<string>=>(await hash(prior+':next')).replace(/^(.{8})(.{4})(.{4})(.{4})(.{12}).*$/,'$1-$2-$3-$4-$5');
/** The module's rows and key are made of ours, so whoever calls it again for the same try charges nothing twice. */
const take=(billing:Billing,o:Pick<Order,'id'|'first_order'|'price'|'language'>,attempt:number,now:number)=>
  charge(billing,{row:o.id,order:o.first_order!,attempt,amount:o.price,currency:CURRENCY,description:MESSAGES[o.language].product.annual},now);

/** A year that was asked for and isn't paid: what its charge came to, as the module has it. */
function goOn(env:Env,billing:Billing|null,n:Next,said:Map<string,Said>,now:number):Work{
  const d=db(env),late=now>=n.old_until,last=dayOf(n.old_until-1);
  /** Nothing was taken, and nothing will be. The payment that comes all the same finds the row ended. */
  const end=async(why:Why)=>{await d.batch([d.prepare('UPDATE plan_order SET ended_at=?,ended_why=?,open_until=MIN(open_until,?) WHERE id=? AND paid_at IS NULL AND ended_at IS NULL').bind(now,why,now,n.id),
    over(env,n.first_order!,why,now,'EXISTS (SELECT 1 FROM plan_order y WHERE y.id=? AND y.paid_at IS NULL AND y.ended_at IS NOT NULL)',n.id)]);};
  if(n.state==='paid')return ()=>acceptYear(env,n,now);
  if(n.state==='asking'||n.state==='unknown'||n.state==='pending')return now>=Math.max(n.open_until!,n.old_until)?()=>end('no answer'):null;
  // Known by now: nothing was taken. So the old year ends on its own day.
  const known=n.state!==null&&n.open_until!>now&&d.prepare('UPDATE plan_order SET open_until=? WHERE id=? AND paid_at IS NULL AND EXISTS (SELECT 1 FROM billing_item i WHERE i.id=plan_order.id AND i.state=? AND i.attempt=?)').bind(now,n.id,n.state,n.attempt);
  const tell=n.state==='failed'&&n.attempt===1&&!n.halted&&!said.has(declinedKey(n))&&message(env,declinedKey(n),n.account,MESSAGES[n.language].renewal.declined(dollars(n.price),nextDay(dayOf(n.tried_at!)),last),now);
  const finished=n.halted||late||n.state==='failed'&&n.attempt!>1,wait=!billing||n.state==='failed'&&now<morning(nextDay(dayOf(n.tried_at!)))||n.state==='unsent'&&now<n.tried_at!+HOUR,first=[known,tell].filter(q=>q!==false);
  if(!finished&&wait)return first.length?()=>d.batch(first):null;
  return async()=>{
    if(first.length)await d.batch(first);
    if(finished)return end(n.halted?'cancelled':n.state==='failed'?'declined':'not charged');
    const attempt=n.state==='failed'?2:n.attempt??1;
    if(n.state!==null)await d.prepare('UPDATE plan_order SET open_until=? WHERE id=? AND paid_at IS NULL AND ended_at IS NULL').bind(dayEnd(nextDay(last,OPEN)),n.id).run();
    if(await take(billing!,n,attempt,now)===null)await end('no card');
  };
}
/**
 * The charge went through. It covers from the end of the year before, or it is refused, by the one statement that takes it, and goes back whole (payBack in plans.ts): he cancelled
 * meanwhile, the account is gone, the service ends, or the days in which it could still have been taken are over.
 */
export async function acceptYear(env:Env,n:Order,now:number):Promise<void>{
  const row=await db(env).prepare("SELECT p.covers_until,(SELECT MIN(at) FROM billing_news WHERE row_id=? AND what='paid') AS at FROM plan_order p WHERE p.id=?").bind(n.id,n.prior).first<{covers_until:number;at:number|null}>();
  if(row?.at==null)return;
  await db(env).prepare(`UPDATE plan_order AS o SET paid_at=?1,starts_at=?2,covers_until=?3,refund_until=?4,open_until=MIN(o.open_until,?1),refused=CASE WHEN NOT EXISTS (SELECT 1 FROM users u WHERE u.id=o.account) THEN 'account closed' WHEN EXISTS (SELECT 1 FROM plan_stop) THEN 'stopped'
      WHEN ?5>=MAX(?2,o.open_until) OR EXISTS (SELECT 1 FROM plan_order r WHERE r.id=o.first_order AND ${HALTED('r')}) THEN 'renewal over' END WHERE id=?6 AND paid_at IS NULL`)
    .bind(row.at,row.covers_until,dayEnd(lastDayOf({...n,starts_at:row.covers_until},row.at)),nextDay(dayOf(row.at),30),now,n.id).run();
}

// ---- what he and Graham read --------------------------------------------------------------
/** The reminder, until his mail service took it. An answer that stays open is no acceptance, and no second letter goes out. */
async function remind(env:Env,o:Year,key:string,day:string,last:string,now:number):Promise<void>{
  const d=db(env),until=lastDayOf({...o,starts_at:o.covers_until},0),copy=MESSAGES[o.language].renewal;
  await message(env,key,o.account,copy.reminder(dollars(o.price),day,last,until),now).run();
  if(!mailOn(env))return;
  const mine=await d.prepare(`UPDATE plan_message SET tries=tries+1,tried_at=?1 WHERE key=?2 AND told_at IS NULL AND mail IS NULL AND (tried_at IS NULL OR tried_at<=?1-?3) AND EXISTS (SELECT 1 FROM plan_order o JOIN plan_order r ON r.id=COALESCE(o.first_order,o.id) WHERE o.id=?4 AND o.covers_until=?5 AND ${GOES_ON}) RETURNING tries,words`)
    .bind(now,key,AGAIN,o.id,o.covers_until).first<{tries:number;words:string}>();
  if(!mine)return;
  const link=await cancelLink(env,o.root,o.language,o.covers_until!);
  if((await letter(env,key,mine.tries,{owner:o.account,subject:copy.subject,body:`${mine.words}\n\n${copy.stop}\n${link}`})).status==='accepted')await d.prepare('UPDATE plan_message SET told_at=? WHERE key=?').bind(now,key).run();
}
const GRAHAM:Partial<Record<Why,(price:string)=>string>>={
  'no reminder':price=>`A yearly plan does not renew: no reminder was accepted 15 days before its charge. Nothing is charged (${price}). He has been told that it ends.`,
  price:price=>`A yearly plan does not renew: he agreed to ${price}, and the setting has another price. Nothing is charged. A new price needs a new yes from him.`,
  'no answer':price=>`Stripe has not said for three days after the last day of a yearly plan whether its card was charged ${price}. The plan has ended. If the money turns up it is sent back.`,
  'no card':price=>`A yearly plan does not renew: Stripe's module has no saved card for it. Nothing is charged (${price}).`,
  'not charged':price=>`A yearly plan ended without a charge of ${price}: it could not be asked for in time. Look at why.`,
};
/** One message when it is over, and one to Graham where he has to know. A refund, the end of the service and a closed account have messages of their own. */
async function say(env:Env,account:string|null,now:number):Promise<void>{
  const {results}=await db(env).prepare(`SELECT o.*,EXISTS (SELECT 1 FROM plan_order n JOIN billing_item i ON i.id=n.id WHERE n.first_order=o.id AND n.paid_at IS NULL AND i.state IN ('asking','unknown','pending','paid')) AS paying FROM plan_order o
    WHERE (?1 IS NULL OR o.account=?1) AND o.renew_ended_at IS NOT NULL AND o.renew_ended_why NOT IN ('refund','service ended','account closed') AND o.account NOT LIKE 'closed-%' AND NOT EXISTS (SELECT 1 FROM plan_message m WHERE m.key IN (o.id||':renewal',o.id||':renewal:again')) LIMIT 25`).bind(account).all<Order&{paying:number}>();
  for(const o of results){
    const why=o.renew_ended_why as Exclude<Why,'refund'|'service ended'|'account closed'>,{covered}=await coverageOf(env,o.account,now),words=GRAHAM[why]?.(dollars(o.price));
    await db(env).batch([message(env,o.id+':renewal'+(why==='cancelled'||why==='chargeback'?'':':again'),o.account,MESSAGES[o.language].renewal.over[why](covered?.last??null,o.paying===1),now),...words?[forGraham(env,o.id+':renewal-over',words,now)]:[]]);
  }
}

// ---- cancelling ---------------------------------------------------------------------------
/** Written down once; the cover goes on to its last day. False: there was nothing to cancel any more. */
export const cancelRenewal=async(env:Env,order:string,now:number):Promise<boolean>=>(await over(env,order,'cancelled',now,`paid_at IS NOT NULL AND NOT ${HALTED('plan_order')}`).run()).meta.changes>0;
/** The order whose renewal an account can cancel, or null. */
export const renewingOf=async(env:Env,account:string):Promise<{id:string;account:string}|null>=>
  db(env).prepare(`SELECT r.id,r.account FROM plan_order r WHERE r.account=? AND r.paid_at IS NOT NULL AND r.refused IS NULL AND r.renews=1 AND NOT ${HALTED('r')} ORDER BY r.paid_at DESC LIMIT 1`).bind(account).first<{id:string;account:string}>();
/** A link whose page has the button. Only the letter has the token. */
async function cancelLink(env:Env,order:string,language:'en'|'es',until:number):Promise<string>{
  const token=Array.from(crypto.getRandomValues(new Uint8Array(32)),b=>b.toString(16).padStart(2,'0')).join('');
  await db(env).prepare('INSERT INTO plan_link(id,order_id,expires_at) VALUES(?,?,?)').bind(await hash(token),order,until).run();
  return `${deployment.public_origin}${PLAN_PATH}/cancel/${token}${language==='es'?'?lang=es':''}`;
}
/** Somebody who can't sign in gave this address. A letter only where it belongs to a plan that renews; nobody is told whether it did. */
export async function mailCancelLink(env:Env,email:string,language:'en'|'es',now:number):Promise<void>{
  const owner=(await db(env).prepare('SELECT user_id FROM account_email WHERE email=?').bind(email).first<{user_id:string}>())?.user_id,order=owner?await renewingOf(env,owner):null;
  if(!order)return;
  const {linkSubject,linkText}=MESSAGES[language].renewal;
  await sendMail(env,{owner:order.account,ref:'cancel-'+crypto.randomUUID(),subject:linkSubject,body:`${linkText}\n\n${await cancelLink(env,order.id,language,now+DAY)}`});
}
/** What a link is for, while it is good. Reads only. `renews`: there is still something to cancel. */
export const linkOf=async(env:Env,token:string,now:number):Promise<{id:string;account:string;renews:number}|null>=>LINK_TOKEN.test(token)
  ?db(env).prepare(`SELECT r.id,r.account,NOT ${HALTED('r')} AS renews FROM plan_link l JOIN plan_order r ON r.id=l.order_id WHERE l.id=? AND l.expires_at>? AND r.account NOT LIKE 'closed-%'`).bind(await hash(token),now).first<{id:string;account:string;renews:number}>():null;
