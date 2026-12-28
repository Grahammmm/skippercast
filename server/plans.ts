// Paid plans (K-12): buying, what a payment brings, refunds, and the end of the service. Stripe is the copied module's business (server/billing/); what an account is
// covered by is server/coverage.ts's. Nothing can be bought until this deployment has the setting (server/sale.ts), Stripe's two secrets, with a key that the module takes, and
// the free limits (cover.ts), and until every source of the paid messages is decided (UNDECIDED in sale.ts).
//
// Stripe is asked, and be it only to read, while something is on sale or somebody has a payment or an open page (asksStripe). So a missing or broken setting stops the sale and
// not the look at what was sold: those people are still owed their refunds, and we have to hear of their chargebacks. Without a sale and without a payment there is no call.
//
// Every step is one statement that decides and writes at once, and everything that follows from what is written is done by settlePlans, from the rows, as often as it is
// called: the refund that is owed, the place that goes back on sale, the messages. So a Worker that stops anywhere leaves nothing that the next run doesn't finish.
//   taking a payment   `accept`: it covers, or it is refused with its reason (an exempt account, a second plan, sales stopped, the account gone) and refunded in full
//   the button         `refundAll`: the row says so once, access ends with it, and the refund id is made of the order, so two taps are one refund
//   we end the service `stopService`: sales stop at once; at the end every plan that still covers gets its unused days back
// What Graham has to know or do is a row too, sent to plugs.tellGraham until it was taken.
import {afterRestore,ROOM_FOR_ONE,STRIPE_FOR_ONE,everyHour,everyMinute,expirePage,look,payPage,placesUsed,refund,takeEvent} from './billing/billing.ts';
import type {Billing,News} from './billing/billing.ts';
import {callStripe,mayWrite} from './billing/stripe.ts';
import {noteEnds} from './cover-end.ts';
import {limitsFrom,waysFor} from './cover.ts';
import {COVERED_BY_OTHER,coverageOf,dayEnd,dayOf,DISPUTED,EXEMPT_BEFORE,EXEMPT_UNTIL,FINAL,HALTED,HAS_COVER,lastDayOf,LOST,PACIFIC,PAYS,REFUNDED,STATE,unusedCents} from './coverage.ts';
import type {Covered,Term} from './coverage.ts';
import {acceptYear,callOffYears,chargeDay,findYears,noteClosed,noteStop,noteStops,PAYING,renewalOver,renewPlans,stopAgain,tryAgain} from './renewal.ts';
import {deployment} from './config.ts';
import {db,hash} from './http.ts';
import {localHour} from './alert-policy.ts';
import {BUTTON,MESSAGES,PAYING as PAYS_ON} from './plan-copy.ts';
import type {Stage} from './plan-copy.ts';
import {cents,saleTerms,SOLD,UNDECIDED} from './sale.ts';
import type {Plan,PlanName,Sale} from './sale.ts';
import {pushTo,say} from './trip-members.ts';
import type {Said} from './trip-members.ts';
import {emailOf,plugs} from './trip-plugs.ts';
import type {Outgoing} from './trip-plugs.ts';
import {nextDay} from '../web/trip-form.ts';
import type {Env} from './env.ts';
import type {SubscriptionRow} from './types.ts';
import {safetyStop} from './trip-safety.ts';
import {maySell} from './truth-check.ts';

export const PLAN_PATH='/plan';
/** Only tests change it: where their made-up Stripe listens. */
export const stripe:{api?:string}={};
export const CURRENCY='usd';
const PRODUCT='skippercast',MINUTE=60000,HALF_HOUR=1800000,DAY=86400000;
export interface Order extends Term {id:string;account:string;plan:PlanName;price:number;refund_until:string;language:'en'|'es';created_at:number;paid_at:number|null;covers_until:number|null;
  refused:'account closed'|'exempt'|'stopped'|'covered already'|'renewal over'|null;ended_at:number|null;ended_why:string|null;refund_cents:number|null;refund_all_at:number|null;
  /** The link he first came by (visits.ts orderCode). */ source:string|null;
  /** The annual plan (server/renewal.ts). */ renews:number;renew_ended_at:number|null;renew_ended_why:string|null;renew_noted_at:number|null;first_order:string|null;prior:string|null;open_until:number|null;looked_at:number|null;asked_at:number|null;kept:number}

/** The module as this deployment has it. Null without Stripe's secrets: then nothing is sold, and nothing can be refunded either. */
export function billingOf(env:Env,origin:string=deployment.public_origin):Billing|null{
  const {STRIPE_SECRET_KEY:key,STRIPE_WEBHOOK_SECRET:webhookSecret}=env;
  if(!key||!webhookSecret||!env.DB)return null;
  return {db:env.DB,product:PRODUCT,key,webhookSecret,back:{done:origin+PLAN_PATH+'/done',cancelled:origin+PLAN_PATH+'/back'},happened:news=>happened(env,news),room:()=>roomFor(env),
    fetch:(...given:Parameters<typeof fetch>)=>{went(env);return fetch(...given);},...env.STRIPE_LIVE==='true'?{live:true as const}:{},...stripe.api?{api:stripe.api}:{}};
}
/**
 * Whether the module takes this deployment's key. Its rule isn't repeated here: the module is asked for a write that it can never send, because it finds its own stop set and the
 * write far too old. It answers that with nothing, and a key it refuses with an error, before anything goes to Stripe.
 */
export async function takesKey(billing:Billing):Promise<boolean>{
  const db={prepare:()=>({first:async()=>({})})} as unknown as Billing['db'];
  try{return await callStripe({...billing,db},'/','',{key:'never',firstUse:-Infinity})===null;}catch{return false;}
}
const logged=(event:string)=>{console.error(JSON.stringify({event}));};
const stopSaid=async(env:Env):Promise<boolean>=>await db(env).prepare('SELECT 1 AS x FROM plan_stop').first()!==null;
/** No sale just now: we have said that the service ends, "within" is stopped (trip-safety.ts), or there is no green morning with Graham's tap (truth-check.ts). What can't be read says so too. Ask right before each use. */
const halted=async(env:Env,now:number):Promise<boolean>=>await stopSaid(env)||await safetyStop(env)!==null||!await maySell(env,now);

/** What is on sale now, or null: every reason not to sell is here. */
export async function onSale(env:Env,now:number):Promise<Sale|null>{
  const sale=saleTerms(env),billing=billingOf(env);
  if(!sale||now<sale.opens||Object.keys(UNDECIDED).length||limitsFrom(env,now)===null||!billing||!await takesKey(billing))return null;
  if(await halted(env,now))return null;
  const today=dayOf(now),plans=sale.plans.filter(p=>SOLD.has(p.plan)&&p.from<=today&&(p.until===null||today<=p.until));
  return plans.length?{...sale,plans}:null;
}
/** Something is on sale, or Stripe may still have something to say about a payment: a page that is open or closed less than a day ago, or money that came, for good, because a bank can ask for it back late. */
const asksStripe=async(env:Env,now:number,closed=now-DAY):Promise<boolean>=>await db(env).prepare("SELECT 1 AS x FROM billing_item WHERE state NOT IN ('expired','failed','unsent') OR closes_at>? LIMIT 1").bind(closed).first()!==null||await onSale(env,now)!==null;
/** The consent page and whether a place is free, as K-11's offer asks for it (trip-plugs.ts). Null: there is no offer anywhere. */
export async function planConsent(env:Env,now:number):Promise<{path:string;seats:(env:Env)=>Promise<boolean>}|null>{
  const sale=await onSale(env,now);
  return sale&&{path:PLAN_PATH+'/join',seats:()=>hasPlace(env,sale,now)};
}
/**
 * Places held too long, or of a plan that is over by now, are free: nobody is told that it is full because the timer hasn't been yet.
 * Only what frees a place: the plans that are over, then the old pages one by one until a place is free. This is somebody's own request. Refunds that wait, and the rest of the old pages, are the timer's.
 */
async function hasPlace(env:Env,{seats}:Sale,now:number):Promise<boolean>{
  const run=counting(env,8,20),billing=billingOf(env)!,free=async()=>{const {held,taken}=await placesUsed(billing);return held+taken<seats;};
  if(await free())return true;
  try{
    const mine={...billingOf(run.env)!,room:()=>false};
    await freePlaces(run.env,mine,null,now);
    if(await free())return true;
    const {results}=await db(run.env).prepare("SELECT order_id FROM billing_item WHERE kind='pay' AND state IN ('asking','open') AND hold_until<=? ORDER BY hold_until DESC LIMIT 2").bind(now).all<{order_id:string}>();
    for(const {order_id} of results){if(!run.room())break;await expirePage(mine,order_id,now);if(await free())return true;}
  }catch{logged('plan_places_not_freed');}
  return free();
}

// ---- buying ---------------------------------------------------------------------------
export type Bought={state:'open';url:string;until:number}|{state:'full'|'later'|'sent twice'|'not on sale'|'not for you'}|{state:'look';order:string};
// A tab can resume after any pause between consent and payPage. Until billing has a row,
// reuse the order id for the same terms; only forget() can release it for different terms.
const ALIVE=(o:string)=>`${o}.paid_at IS NULL AND ${o}.prior IS NULL AND (EXISTS (SELECT 1 FROM billing_item i WHERE i.order_id=${o}.id AND i.state IN ('asking','open','pending','paid')) OR NOT EXISTS (SELECT 1 FROM billing_item i WHERE i.order_id=${o}.id))`;
const ISO=(ms:number)=>new Date(ms).toISOString();
/** SQL: the account may buy a plan. Bound: account, account, now, EXEMPT_UNTIL, its ISO, account, now, account. */
const MAY_BUY=`EXISTS (SELECT 1 FROM users WHERE id=?) AND NOT EXISTS (SELECT 1 FROM users WHERE id=? AND ?<? AND created_at<?) AND NOT EXISTS (SELECT 1 FROM plan_stop) AND NOT ${HAS_COVER('?')}
  AND NOT EXISTS (SELECT 1 FROM plan_order d WHERE d.account=? AND d.refund_all_at IS NULL AND ${DISPUTED('d')} AND NOT EXISTS (SELECT 1 FROM billing_dispute x JOIN billing_item i ON i.id=x.item_id WHERE i.order_id=d.id AND x.status='lost'))`;
const mayBuy=(account:string,now:number)=>[account,account,now,EXEMPT_UNTIL,ISO(EXEMPT_BEFORE),account,now,account];
export async function canBuy(env:Env,account:string,now:number):Promise<boolean>{return await db(env).prepare('SELECT 1 AS x WHERE '+MAY_BUY).bind(...mayBuy(account,now)).first()!==null;}

export interface Consent {version:string;words:string;language:'en'|'es';/** The line of the box he ticked, or null: it ends after its year. */ renew:string|null;
  /** K-18: the code of the link he first came by; null while nothing is counted. */ source?:string|null}
/**
 * Holds a place for 30 minutes and opens Stripe's page. An account has one page at a time: the same plan again leads to the same page, another plan closes it first.
 * `sent twice`: another tab of his was faster, with other words. Its page is the one that counts.
 * `later`: Stripe can't be reached. The order stays, so the next try goes on with it and nothing is charged twice.
 */
export async function buy(env:Env,origin:string,account:string,plan:Plan,sale:Sale,{version,words,language,renew,source=null}:Consent,now:number):Promise<Bought>{
  const module=billingOf(env);if(!module||!SOLD.has(plan.plan))return {state:'not on sale'};
  // The module sends every refund that waits, whoever it is for, each time it is called and has room. Not beside somebody's own page: that is the timer's.
  // Making and closing a page needs no room. The news of a first page that was paid does, and is told by /plan/done, where he is sent then.
  const billing:Billing={...module,room:()=>false};
  const d=db(env),price=cents(plan),day=typeof plan.ends==='string'?plan.ends:null,months=plan.plan==='annual'?plan.ends as number:null,days=typeof plan.ends==='number'&&months===null?plan.ends:null,renews=Number(months!==null&&renew!==null);
  const alive=()=>d.prepare(`SELECT o.*,(SELECT c.words FROM plan_consent c WHERE c.order_id=o.id ORDER BY c.rowid DESC LIMIT 1) AS agreed FROM plan_order o WHERE o.account=? AND ${ALIVE('o')} ORDER BY o.created_at DESC LIMIT 1`).bind(account).first<Order&{agreed:string|null}>();
  // Stripe's page shows the words of the box for as long as it is open. In another language, or past midnight with another day, he gets a page of its own, or it would show other words than those he agreed to.
  const same=(o:Order&{agreed:string|null})=>(!renews||o.agreed===words)&&o.plan===plan.plan&&o.price===price&&o.covers_day===day&&o.covers_days===days&&o.covers_months===months&&o.renews===renews&&o.refund_until===sale.refundUntil;
  const before=await alive();
  if(before&&!same(before)){
    await expirePage(billing,before.id,now);
    const rows=await look(billing,before.id,now);
    if(rows.some(r=>r.state==='paid'||r.state==='pending'))return {state:'look',order:before.id};
    if(rows.some(r=>r.state==='asking'||r.state==='open'))return {state:'later'};
    if(!rows.length)await forget(env,before.id);
  }
  // Two tabs at once: one of them makes the order, the other one finds it.
  const id=crypto.randomUUID();
  const [made]=await d.batch([
    d.prepare(`INSERT INTO plan_order(id,account,plan,price,covers_day,covers_days,covers_months,renews,refund_until,language,created_at,source) SELECT ?,?,?,?,?,?,?,?,?,?,?,? WHERE ${MAY_BUY} AND NOT EXISTS (SELECT 1 FROM plan_order o WHERE o.account=? AND ${ALIVE('o')})`)
      .bind(id,account,plan.plan,price,day,days,months,renews,sale.refundUntil,language,now,source,...mayBuy(account,now),account),
    d.prepare(`INSERT INTO plan_consent(id,order_id,account,version,words,language,agreed_at) SELECT ?,o.id,o.account,?,?,?,? FROM plan_order o WHERE o.account=? AND ${ALIVE('o')} AND o.plan=? AND o.price=? AND o.renews=? AND (o.renews=0 OR NOT EXISTS (SELECT 1 FROM plan_consent c WHERE c.order_id=o.id AND c.words<>?))`)
      .bind(crypto.randomUUID(),version,words,language,ISO(now),account,plan.plan,price,renews,words)]);
  const order=made!.meta.changes?{id}:await alive();
  if(!order)return {state:'not for you'};
  if(!made!.meta.changes&&!same(order as Order&{agreed:string|null}))return {state:'sent twice'};
  const open=()=>payPage(billing,{order:order.id,currency:CURRENCY,methods:['card'],amount:price,name:MESSAGES[language].product[plan.plan],places:sale.seats,
    // With it Stripe's page shows the line of the box again and saves the card, and `charge` finds it for this order once it is paid. An order keeps its `renews`, so its page never changes between the two.
    ...renews?{permission:renew!}:{}},now);
  // Whether a place can be made free was looked at a moment ago, for the offer that led here (planConsent). Not a second time: that is too many calls for one request.
  const page=await open();
  // Another tab with other words may have taken this order for one that never got a page (forget), just before it had one. Whoever paid there would have no plan. From here on nothing removes it.
  if(page.state!=='full'&&!await d.prepare('SELECT 1 AS x FROM plan_order WHERE id=?').bind(order.id).first()){await expirePage(billing,order.id,now);return {state:'sent twice'};}
  if(page.state==='open'&&page.url){
    // Sales may have stopped since this request began. If Stripe doesn't answer now, the timer closes the page (closeOpen); he never sees where it is.
    if(await halted(env,Date.now())){await expirePage(billing,order.id,now).catch(()=>logged('plan_page_not_closed'));return {state:'not on sale'};}
    const {hold_until}=(await d.prepare('SELECT hold_until FROM billing_item WHERE id=?').bind(page.row!).first<{hold_until:number}>())!;
    return {state:'open',url:page.url,until:hold_until};
  }
  if(page.state==='full'){await forget(env,order.id);return {state:'full'};}
  return page.state==='paid'||page.state==='pending'||page.state==='late'?{state:'look',order:order.id}:{state:'later'};
}
/** An order that never had a page, and what was agreed to for it. */
const forget=(env:Env,order:string)=>{const never='NOT EXISTS (SELECT 1 FROM billing_item i WHERE i.order_id=?)';
  return db(env).batch([db(env).prepare(`DELETE FROM plan_consent WHERE order_id=? AND ${never}`).bind(order,order),db(env).prepare(`DELETE FROM plan_order WHERE id=? AND ${never}`).bind(order,order)]);};

// ---- what Stripe says -----------------------------------------------------------------
/** The order of a page, or the year of a charge: its row has the id of ours. */
const orderOf=(env:Env,{order_id,row_id}:News)=>db(env).prepare('SELECT * FROM plan_order WHERE id IN (?1,?2) ORDER BY id=?2 DESC LIMIT 1').bind(order_id,row_id).first<Order>();
/** For Graham: what happened, and what to open in Stripe. Nobody's name. */
const TELL:Partial<Record<News['what'],(n:News)=>string>>={
  'refund-failed':n=>`A refund did not go through (${n.problem??'no reason given'}). We count it as refunded and still owe the money: ${dollars(n.amount)}. Send it from Stripe. Payment or refund ${n.stripe_id}.`,
  'refund-unknown':n=>`Stripe has not said for 20 hours whether a refund of ${dollars(n.amount)} went out. Look at ${n.stripe_id} in Stripe.`,
  disputed:n=>`A bank has taken a payment of ${dollars(n.amount)} back. His plan is stopped. Stripe asks for an answer by a date: open ${n.stripe_id}.`,
  inquiry:n=>`A bank asks about a payment of ${dollars(n.amount)}. Nothing has moved and his plan goes on. Open ${n.stripe_id} in Stripe.`,
  'dispute-won':n=>`The bank decided for us: ${dollars(n.amount)} is ours again, and his plan goes on. ${n.stripe_id}.`,
  'dispute-lost':n=>`The bank decided against us: ${dollars(n.amount)} is gone. His plan has ended and the place is free. ${n.stripe_id}.`,
  unmatched:n=>`Stripe has something under our name that fits no order: ${n.stripe_id}. Nothing was done with it.`,
  unknown:n=>`Stripe has not said for 20 hours whether a yearly charge of ${dollars(n.amount)} went through. Nobody is charged twice. Look at ${n.stripe_id} in Stripe.`,
  stuck:n=>`Something in Stripe should have ended long ago (${n.problem}). Look at ${n.stripe_id}.`,
};
export const dollars=(amount:number|null)=>amount===null?'an unknown amount':`$${(amount/100).toFixed(2)}`;
export const forGraham=(env:Env,key:string,words:string,now:number)=>db(env).prepare('INSERT OR IGNORE INTO plan_message(key,account,words,at) VALUES(?,NULL,?,?)').bind(key,words,now);

/** Database calls that `happened` makes itself for one piece of news, without what follows from it. */
const NEWS_TAKES=5;
/** Calls to other services that one piece of news may bring: five phones at most (routes/subscriptions.ts), and a letter. */
const NEWS_SENDS=6;
/** Database calls that the module makes after `happened`: it notes that we were told, and where it stands. */
const NEWS_ENDS=4;
/** Told of everything that Stripe has confirmed, perhaps twice. What it throws is told again by the module. `settle`: not where settlePlans made the charge itself and goes on with the rest anyway. */
async function happened(env:Env,news:News,settle=true):Promise<void>{
  const now=Date.now(),{key,what}=news,order=await orderOf(env,news);
  const words=TELL[what]?.(news);
  if(words)await forGraham(env,'news:'+key,words,now).run();
  else if(!order&&(what==='paid'||what==='late'))await forGraham(env,'news:'+key,`Somebody paid ${dollars(news.amount)} for an order we don't know. Nothing was done with it. Payment ${news.stripe_id}.`,now).run();
  if(order&&what==='paid'&&order.id!==news.row_id&&await db(env).prepare("SELECT 1 AS x FROM billing_item WHERE id=? AND kind='charge'").bind(news.row_id).first()){
    // A charge without our row, as after a restore: its year is made again (renewal.ts). Only where it fits none a person has to say what he paid for.
    await findYears(env,order.account,now,ALWAYS);
    if(!await db(env).prepare('SELECT 1 AS x FROM plan_order WHERE id=?').bind(news.row_id).first())await forGraham(env,'news:'+key,`A yearly charge of ${dollars(news.amount)} went through, and our row for that year is missing. Look whether his plan goes on: payment ${news.stripe_id}.`,now).run();
  }else if(order&&what==='paid')await (order.prior?acceptYear(env,order,now):accept(env,order,news,now));
  if(order&&what==='late'&&!order.account.startsWith('closed-'))await message(env,key,order.account,MESSAGES[order.language].late(dollars(news.amount)),now).run();
  // The other news changes nothing of his cover, his place or what he is owed.
  if(settle&&order&&['paid','refunded-by-hand','disputed','dispute-won','dispute-lost',...order.prior?['failed']:[]].includes(what))await settlePlans(counting(env,0,callsLeft(env)-NEWS_ENDS).env,now,order.account);
}
/**
 * The one statement that takes a payment or refuses it. The time is when we heard, at the latest when its page had to close: a payment found again after a restore keeps its days.
 * The module hands over no time of the payment itself. Both of these come after it, so a payment that we hear of past midnight brings a day more, never one less.
 */
async function accept(env:Env,order:Order,{key,row_id}:News,now:number):Promise<void>{
  const heard=(await db(env).prepare('SELECT MIN((SELECT at FROM billing_news WHERE key=?),(SELECT closes_at FROM billing_item WHERE id=?)) AS at').bind(key,row_id).first<{at:number}>())!.at;
  const until=[order.refund_until,nextDay(dayOf(heard),30)].sort()[1]!;
  await db(env).prepare(`UPDATE plan_order SET paid_at=?,covers_until=?,refund_until=?,refused=CASE WHEN NOT EXISTS (SELECT 1 FROM users u WHERE u.id=plan_order.account) THEN 'account closed'
      WHEN ?<? AND EXISTS (SELECT 1 FROM users u WHERE u.id=plan_order.account AND u.created_at<?) THEN 'exempt' WHEN EXISTS (SELECT 1 FROM plan_stop) THEN 'stopped' WHEN ${HAS_COVER('plan_order.account','plan_order.id')} THEN 'covered already' END
    WHERE id=? AND paid_at IS NULL`).bind(heard,dayEnd(lastDayOf(order,heard)),until,now,EXEMPT_UNTIL,ISO(EXEMPT_BEFORE),now,order.id).run();
}
/** Database calls after which the run for a call of Stripe's begins nothing more, so that 30 are left for the news it has just begun. What doesn't fit into them the timer does. */
const EVENT_QUERIES=20;
/** POST /api/stripe/webhook. */
export async function planWebhook(env:Env,request:Request,now:number):Promise<Response>{
  // One call of Stripe's is one Worker run. What else waits, refunds and news of other people, is done as far as there is room for this one's own news; the timer does the rest.
  const run=counting(env,EVENT_QUERIES,50),billing=billingOf(run.env);if(!billing)return new Response('Not found',{status:404});
  // The other product's calls come here too, also before anything of ours was ever sold. An error would make Stripe send them for days. Once we had a page of our own, every call is looked at.
  return await asksStripe(env,now,0)?takeEvent({...billing,room:run.room},request,now):Response.json({result:'nothing sold'});
}
/** What became of an order, read from Stripe now. The return page asks. */
export async function lookAt(env:Env,account:string,id:string,now:number):Promise<{order:Order;state:string|null}|null>{
  const mine=()=>db(env).prepare('SELECT * FROM plan_order WHERE id=? AND account=?').bind(id,account).first<Order>();
  const before=await mine();if(!before)return null;
  // Once it is paid there is nothing to wait for here. The module would look for the charges of the later years too, and send one again whose renewal he has cancelled meanwhile.
  // The page that asks still needs ten calls for itself. What doesn't fit the timer does.
  const billing=billingOf(counting(env,0,40).env);let rows:Awaited<ReturnType<typeof look>>=[];
  if(billing&&before.paid_at===null)try{rows=await look(billing,id,now);}catch{logged('plan_look_failed');}
  return {order:(await mine())!,state:rows.at(-1)?.state??null};
}

// ---- refunds and ends -----------------------------------------------------------------
/** SQL: the button gives the full price back for the order `plan_order`. Bound: today. */
const IN_TIME="paid_at IS NOT NULL AND refused IS NULL AND refund_all_at IS NULL AND COALESCE(ended_why,'') NOT IN ('refund','refund by hand') AND refund_until>=?",REFUNDABLE=`${IN_TIME} AND NOT ${DISPUTED('plan_order')}`;
/** SQL: a bank has the money of the order `o` and has not decided. */
const DECIDING=(o:string)=>`EXISTS (SELECT 1 FROM billing_dispute d JOIN billing_item i ON i.id=d.item_id WHERE ${PAYS('i',o)} AND d.status NOT IN ('won','lost') AND d.status NOT LIKE 'warning%')`;
/** Written down once: two taps at once are one refund. His cover ends with this statement, whatever Stripe says afterwards. */
export async function refundAll(env:Env,account:string,id:string,now:number):Promise<boolean>{
  const {meta}=await db(env).prepare(`UPDATE plan_order SET refund_all_at=?,ended_at=COALESCE(ended_at,?),ended_why=COALESCE(ended_why,'refund') WHERE id=? AND account=? AND ${REFUNDABLE}`).bind(now,now,id,account,dayOf(now)).run();
  await settlePlans(env,now,account);
  return meta.changes>0;
}
export interface Mine {covered:Covered|null;orders:(Order&{refundable:number;refunded:number;disputed:number;deciding:number})[];/** We have said that the service ends: the last day. */ endsOn:string|null;notes:{words:string;at:number}[];/** His next year is asked for and not paid yet. `again`: declined, and tried once more on that day. */ next:{again:string|null}|null;/** A payment for a later year is with the module and may still go through, whether the plan renews or not. */ paying:boolean}
/** Everything the page of his plan shows. The message of the receipt isn't among the others: the receipt says it, and "you're covered" would stand there after a refund too. */
export async function mine(env:Env,account:string,now:number):Promise<Mine>{
  const [orders,notes,stop,next,charging]=await db(env).batch<unknown>([
    db(env).prepare(`SELECT *,${REFUNDABLE} AS refundable,${DISPUTED('plan_order')} AS disputed,${DECIDING('plan_order')} AS deciding,COALESCE((SELECT SUM(r.amount) FROM billing_refund r JOIN billing_item i ON i.id=r.item_id WHERE ${PAYS('i','plan_order')} AND r.state<>'owed'),0) AS refunded FROM plan_order WHERE account=? AND paid_at IS NOT NULL ORDER BY paid_at DESC LIMIT 20`).bind(dayOf(now),account),
    db(env).prepare("SELECT words,at FROM plan_message WHERE account=? AND key NOT LIKE '%:receipt' ORDER BY at DESC,rowid DESC LIMIT 10").bind(account),db(env).prepare('SELECT MIN(ends_at) AS at FROM plan_stop'),
    db(env).prepare("SELECT CASE WHEN i.state='failed' THEN i.tried_at END AS failed,i.state IN ('asking','pending','unknown','paid') AS asked,p.covers_until AS until FROM plan_order n JOIN plan_order p ON p.id=n.prior LEFT JOIN billing_item i ON i.id=n.id WHERE n.account=? AND n.prior IS NOT NULL AND n.paid_at IS NULL AND n.ended_at IS NULL LIMIT 1").bind(account),
    db(env).prepare(`SELECT EXISTS (SELECT 1 FROM plan_order o WHERE o.account=? AND ${PAYING('o',now)}) AS x`).bind(account)]);
  const {at}=stop!.results[0] as {at:number|null},open=next!.results[0] as {failed:number|null;asked:number|null;until:number}|undefined,last=open?dayOf(open.until-1):'';
  return {covered:(await coverageOf(env,account,now)).covered,orders:orders!.results as Mine['orders'],endsOn:at===null?null:dayOf(at-1),notes:notes!.results as Mine['notes'],// Nothing was asked for yet, and the day of the charge has moved: he reads that day, as before.
    next:open&&(open.failed!==null||open.asked||dayOf(now)>=chargeDay(last))?{again:open.failed===null?null:tryAgain(open.failed,last,now)}:null,paying:(charging!.results[0] as {x:number}).x===1};
}

/** The cases that end the service on the same day. Any other end is announced 30 days ahead. */
export const SAME_DAY=['alerts missed','insurance lapsed'] as const;
export const NOTICE_DAYS=30;
/** We end the service. `lastDay`: the last day of cover, Pacific; null: at once, in one of the two cases. Sales stop with this row. Returns what is wrong, or when cover ends. */
export async function stopService(env:Env,{lastDay,caseName,reason,by}:{lastDay:string|null;caseName:string|null;reason:string;by:string},now:number):Promise<{error:string}|{endsAt:number}>{
  if(!reason.trim())return {error:'say why'};
  if(lastDay===null?!(SAME_DAY as readonly string[]).includes(caseName??''):caseName!==null)return {error:'an end at once needs one of its two cases, and an end with a date has none'};
  if(lastDay!==null&&(!/^\d{4}-\d{2}-\d{2}$/.test(lastDay)||!Number.isFinite(Date.parse(lastDay+'T12:00:00Z'))||nextDay(lastDay,0)!==lastDay||lastDay<nextDay(dayOf(now),NOTICE_DAYS)))return {error:`the last day has to be ${NOTICE_DAYS} days ahead or more`};
  const endsAt=lastDay===null?now:dayEnd(lastDay),id=crypto.randomUUID();
  await db(env).prepare('INSERT INTO plan_stop(id,at,ends_at,reason,case_name,by_admin,noted_at) VALUES(?,?,?,?,?,?,?)').bind(id,now,endsAt,reason.trim().slice(0,500),caseName,by,null).run();
  // It has happened: now the log outside the database hears of it, or from the timer (noteStops).
  if(await noteStop(env,'service:'+endsAt,now))await db(env).prepare('UPDATE plan_stop SET noted_at=? WHERE id=?').bind(now,id).run();
  const run=counting(env,24,40);await settlePlans(run.env,now,null,run.room);
  return {endsAt};
}

export interface Closing {en:string;es:string;/** Sent back with his yes: it stands for these words, so for this day and this money. */ yes:string}
/** SQL: the later year of the account ?1 that the module has as paid, and our row not yet. There is one at most: the next one waits for it. */
const TAKEN="FROM plan_order n JOIN billing_item i ON i.id=n.id WHERE n.account=?1 AND n.prior IS NOT NULL AND n.paid_at IS NULL AND n.ended_at IS NULL AND i.state='paid'";
/**
 * What somebody with a paid plan has to say yes to before his account closes. Null: nothing that he paid for ends with it. `same` goes first in the transaction that deletes:
 * it fails, and all of it with it, when anything about his plans has changed since (STATE), as a payment that came or has gone to the module (`planChanged`). Then this has to be asked again.
 */
export async function closingOf(env:Env,account:string,now:number):Promise<{closing:Closing|null;same:D1PreparedStatement}>{
  // A payment that has just come is his first, so that it counts in what comes back.
  const read=async()=>(await db(env).prepare(`SELECT ${STATE('?1')} AS stands,EXISTS (SELECT 1 FROM plan_order WHERE account=?1) AS has,EXISTS (SELECT 1 ${TAKEN}) AS taken`).bind(account).first<{stands:string;has:number;taken:number}>())!;
  let state=await read();
  if(state.taken){const n=await db(env).prepare(`SELECT n.* ${TAKEN} LIMIT 1`).bind(account).first<Order>();if(n)await acceptYear(env,n,now);state=await read();}
  const {stands,has,taken}=state,same=db(env).prepare(`SELECT CASE WHEN ${STATE('?1')} IS NOT ?2 THEN json('changed') END AS same`).bind(account,stands);
  if(!has)return {closing:null,same};
  const {covered,orders,endsOn,paying}=await mine(env,account,now),held=orders.find(o=>o.deciding&&o.ended_at===null&&o.refused===null&&o.covers_until!>now),still=paying||taken===1;
  if(!covered?.order&&!held&&!still)return {closing:null,same};
  const ends=endsOn!==null&&orders.some(o=>o.ended_at===null&&o.refused===null&&boughtAfter(o,endsOn))?endsOn:null;
  const back=orders.reduce((sum,o)=>sum+(o.refundable?Math.max(0,o.price-o.refunded):0),0),[en,es]=(['en','es'] as const).map(language=>[...covered?.order?[MESSAGES[language].closing(covered.last,back?dollars(back):null,ends)]:[],
    ...held?[MESSAGES[language].closingHeld(dollars(held.price),held.refund_until>=dayOf(now))]:[],...still?[PAYS_ON[language]]:[]].join(' ')) as [string,string];
  return {closing:{en,es,yes:(await hash(en+'\n'+es)).slice(0,24)},same};
}
/** `same` stopped the transaction: SQLite takes its word for a broken JSON. */
export const planChanged=(error:unknown):boolean=>/malformed JSON/i.test(String((error as Error)?.message));
/**
 * The account closes. Cover ends, its place is sold again, and whoever is still in the time of the full refund gets the full price; if a bank has the
 * money, only once it has decided for us (payBack). The order and what he agreed to stay as
 * records under a random id. Goes in the transaction that deletes the account; `closePages` after it.
 */
export function closePlans(d:D1Database,account:string,now:number,/** The random id under which its records stay. */closed:string):D1PreparedStatement[]{
  return [d.prepare("UPDATE plan_order SET renew_ended_at=?1,renew_ended_why='account closed' WHERE account=?2 AND renews=1 AND renew_ended_at IS NULL").bind(now,account),d.prepare('DELETE FROM plan_link WHERE order_id IN (SELECT id FROM plan_order WHERE account=?)').bind(account),
    d.prepare(`UPDATE plan_order SET refund_all_at=?,ended_at=COALESCE(ended_at,?),ended_why=COALESCE(ended_why,'account closed') WHERE account=? AND ${IN_TIME}`).bind(now,now,account,dayOf(now)),
    d.prepare("UPDATE plan_order SET ended_at=?,ended_why='account closed' WHERE account=? AND paid_at IS NOT NULL AND refused IS NULL AND ended_at IS NULL").bind(now,account),
    d.prepare('UPDATE plan_order SET account=? WHERE account=?').bind(closed,account),d.prepare('UPDATE plan_consent SET account=?,closed_at=? WHERE account=?').bind(closed,ISO(now),account),
    d.prepare('DELETE FROM plan_message WHERE account=?').bind(account),d.prepare('DELETE FROM plan_lapse WHERE owner=?').bind(account)];
}
/** After the account has gone: the end of its renewal is noted outside the database, its open page is closed, its refund goes out. Only its own: what is due for the others is the timer's, which counts its database calls. What fails here the timer does. */
export async function closePages(env:Env,now:number,closed:string):Promise<void>{
  env=counting(env,0,36).env;const billing=billingOf(env);
  try{
    await noteClosed(env,closed,now);if(!billing)return;
    const open=(await db(env).prepare("SELECT i.order_id FROM billing_item i JOIN plan_order o ON o.id=i.order_id WHERE i.kind='pay' AND i.state IN ('asking','open') AND o.account=?").bind(closed).all<{order_id:string}>()).results;
    for(const {order_id} of open)await expirePage(billing,order_id,now);
    await settlePlans(env,now,closed);
  }catch{logged('plan_close_failed');}
}
export async function exportPlans(d:D1Database,account:string):Promise<{orders:unknown[];agreed:unknown[]}>{
  return {orders:(await d.prepare('SELECT * FROM plan_order WHERE account=? ORDER BY created_at').bind(account).all()).results,
    agreed:(await d.prepare('SELECT order_id,version,words,language,agreed_at FROM plan_consent WHERE account=? ORDER BY agreed_at').bind(account).all()).results};
}

// ---- what follows from the rows ---------------------------------------------------------
const OF='(?1 IS NULL OR o.account=?1)';
/** This Worker run has database calls left for one more piece of work. */
export type Room=()=>boolean;
const ALWAYS:Room=()=>true;
const LEFT=new WeakMap<object,()=>number>();
/** How many database calls `counting` still lets through here. Where nothing counts: all that a Worker run has. */
const callsLeft=(env:Env):number=>LEFT.get(env.DB!)?.()??50;
/** Calls to other services that this run has made: Stripe, push, email, texts, Graham and the log outside. A Worker run has 50 of them on the free plan. Counted where `counting` counts, over all that is nested in it. */
const OUT=new WeakMap<object,{made:number}>(),OUTSIDE=50;
export const went=(env:Env,calls=1):void=>{const out=OUT.get(env.DB!);if(out)out.made+=calls;};
/** What is left of them is enough for the module's longest single thing and for what one piece of news sends out here: a letter, and a push to each phone. */
const outsideRoom=(env:Env):boolean=>OUTSIDE-(OUT.get(env.DB!)?.made??0)>=STRIPE_FOR_ONE+NEWS_SENDS;
/** Room for one more thing of the module's, with the news of it. */
const roomFor=(env:Env):boolean=>callsLeft(env)>=ROOM_FOR_ONE+NEWS_TAKES&&outsideRoom(env);
/**
 * For a request, which has 50 database calls: the same database, counting them as D1 does (a batch is one). `room` while fewer than `most` are used, for work that comes in pieces. After `cap`
 * the database answers no more: the billing module sends the refunds that wait, whoever they are for, each time it is called, as far as its `room` goes. It may be stopped anywhere, as when a
 * Worker ends. So what the request does after that still has its calls, and the timer does the rest.
 * One inside another one has no more than that one has left.
 */
function counting(env:Env,most:number,cap:number):{env:Env;room:Room}{
  const DB=env.DB!,own=new WeakMap<object,D1PreparedStatement>();let used=0;cap=Math.min(cap,callsLeft(env));
  const call=async<T>(go:()=>Promise<T>):Promise<T>=>{if(used>=cap)throw new Error('This request has no database calls left.');used++;return go();};
  const wrap=(q:D1PreparedStatement):D1PreparedStatement=>{
    const w={bind:(...values:unknown[])=>wrap(q.bind(...values)),first:()=>call(()=>q.first()),all:()=>call(()=>q.all()),run:()=>call(()=>q.run())} as unknown as D1PreparedStatement;
    own.set(w,q);return w;
  };
  const counted={prepare:(query:string)=>wrap(DB.prepare(query)),batch:(list:D1PreparedStatement[])=>call(()=>DB.batch(list.map(q=>own.get(q)??q)))} as D1Database;
  LEFT.set(counted,()=>cap-used);OUT.set(counted,OUT.get(DB)??{made:0});
  const inner={...env,DB:counted};return {env:inner,room:()=>used<most&&outsideRoom(inner)};
}
/** Everything that is owed after a change, for one account or for all. Each part may fail alone; the timer comes again. True: there was no room for all of it. */
export async function settlePlans(env:Env,now:number,account:string|null=null,left:Room=ALWAYS):Promise<boolean>{
  // For one account it is a request, or an event of Stripe's. The cap has room for a full refund with its news and the letter about it, which takes the most calls: 45 where the renewal was cancelled first.
  if(account!==null)env=counting(env,0,45).env;
  const d=db(env);let more=false;
  const room:Room=()=>{const yes=left()&&outsideRoom(env);more||=!yes;return yes;},mine=billingOf(env),part=async(what:string,run:()=>Promise<unknown>)=>{if(room())try{await run();}catch{logged('plan_'+what+'_failed');}};
  // The timer is just settling for everybody. What its own refund brings to light is settled by the parts below and by the next run, not once more inside this one.
  const billing=mine&&(account===null?{...mine,room,happened:(news:News)=>happened(env,news,false)}:mine);
  await part('by_hand',()=>d.prepare(`UPDATE plan_order AS o SET ended_at=?2,ended_why='refund by hand' WHERE ${OF} AND o.paid_at IS NOT NULL AND o.refused IS NULL AND o.ended_at IS NULL AND ${REFUNDED('o')}`).bind(account,now).run());
  await part('days',async()=>{for(let round=1;await giveDays(env,account,now)&&round<100&&room();round++);});
  await part('service_end',()=>endService(env,now,account));
  if(billing&&account===null)await part('pages',()=>closeOpen(env,billing,now,room));
  await part('found',()=>findYears(env,account,now,room));
  if(account===null)await part('notes',()=>noteStops(env,now,room));
  await part('renewal',()=>renewPlans(env,billing&&{...billing,happened:news=>happened(env,news,false)},account,now,room));
  // Whatever ended a renewal, and only once that is written down (renewPlans).
  await part('call_off',()=>callOffYears(env,account,now));
  if(billing){await part('refund',()=>payBack(env,billing,account,now,room));await part('places',()=>freePlaces(env,billing,account,now));if(account===null)await part('kept',()=>keepPlaces(env,billing,now));}
  await part('ends',()=>noteEnds(env,now,account,room));
  await part('messages',async()=>{await writeMessages(env,account,now);await tellSeats(env,now);await sendMessages(env,account,now,room);});
  return more;
}
const MISSED_DAYS=30;
/**
 * Each evening or morning message that we missed while he paid moves the end of his plan 30 days later, once. It goes to the payment of his that reaches furthest, also while a
 * bank looks at it; where every one has been ended, or lost to a bank, there is nothing to move. The new end is worked out again from the day he bought to and the number of such messages, so
 * it doesn't matter how often this runs, or where it stops. A year that is paid already begins where the one before it now ends. True: there are more.
 */
async function giveDays(env:Env,account:string|null,now:number):Promise<boolean>{
  const d=db(env),open="(?1 IS NULL OR r.owner=?1) AND r.remedy='renewal 30 days later' AND r.done_at IS NULL",given=(o:string)=>`(SELECT COUNT(*) FROM trip_remedy g WHERE g.owner=${o}.account AND g.order_id=${o}.id)`;
  const {results}=(await d.batch<Order&{given:number;begins:number|null}>([
    d.prepare(`UPDATE trip_remedy AS r SET order_id=(SELECT o.id FROM plan_order o WHERE o.account=r.owner AND o.paid_at IS NOT NULL AND o.refused IS NULL AND o.ended_at IS NULL AND NOT ${LOST('o')} ORDER BY o.covers_until DESC,o.id LIMIT 1) WHERE ${open} AND r.order_id IS NULL`).bind(account),
    d.prepare(`UPDATE trip_remedy AS r SET done_at=?2 WHERE ${open} AND r.order_id IS NULL`).bind(account,ISO(now)),
    d.prepare(`SELECT o.*,${given('o')} AS given,p.covers_until AS begins FROM plan_order o LEFT JOIN plan_order p ON p.id=o.prior WHERE o.id IN (SELECT r.order_id FROM trip_remedy r WHERE ${open}) OR (?1 IS NULL OR o.account=?1) AND o.starts_at<>p.covers_until LIMIT 100`).bind(account)]))[2]!;
  if(results.length)await d.batch(results.flatMap(o=>[
    d.prepare(`UPDATE plan_order SET covers_until=?,starts_at=? WHERE id=? AND ${given('plan_order')}=? AND (SELECT p.covers_until FROM plan_order p WHERE p.id=plan_order.prior) IS ?`).bind(dayEnd(nextDay(lastDayOf({...o,starts_at:o.begins},o.paid_at!),MISSED_DAYS*o.given)),o.begins,o.id,o.given,o.begins),
    d.prepare('UPDATE trip_remedy SET done_at=? WHERE owner=? AND order_id=? AND done_at IS NULL AND (SELECT COUNT(*) FROM trip_remedy g WHERE g.owner=? AND g.order_id=?)=?').bind(ISO(now),o.account,o.id,o.account,o.id,o.given)]));
  return results.length===100;
}
/** Days that he bought are left after this one. The ones we gave him are no part of the price. */
const boughtAfter=(o:Order,day:string)=>lastDayOf(o,o.paid_at!)>day;
/**
 * Stripe's pages that are still open are closed when we have said that the service ends, and while sales are halted. One that is paid all the same after the first is refused, and refunded in full.
 * Who paid before his page was closed by the second has bought: his plan is like that of anybody who paid a minute before the stop.
 */
async function closeOpen(env:Env,billing:Billing,now:number,room:Room):Promise<void>{
  const {results}=await db(env).prepare("SELECT order_id,EXISTS (SELECT 1 FROM plan_stop) AS ends FROM billing_item WHERE kind='pay' AND state IN ('asking','open') LIMIT 50").all<{order_id:string;ends:number}>();
  if(!results.length||!results[0]!.ends&&!await halted(env,now))return;
  for(const {order_id} of results){if(!room())return;await expirePage(billing,order_id,now).catch(()=>logged('plan_page_not_closed'));}
}
/** The end of the service has come: what each plan that still covered gets back. A chargeback that is open waits for the bank; if we win it, he gets his days then. */
async function endService(env:Env,now:number,account:string|null):Promise<void>{
  const at=(await db(env).prepare('SELECT MIN(ends_at) AS at FROM plan_stop').first<{at:number|null}>())!.at;
  if(at===null||at>now)return;
  const {results}=await db(env).prepare(`SELECT o.* FROM plan_order o WHERE ${OF} AND o.paid_at IS NOT NULL AND o.refused IS NULL AND o.ended_at IS NULL AND o.covers_until>?2 AND NOT ${DISPUTED('o')} LIMIT 200`).bind(account,at).all<Order>();
  if(results.length)await db(env).batch(results.map(o=>db(env).prepare("UPDATE plan_order SET ended_at=?,ended_why='service ended',refund_cents=? WHERE id=? AND ended_at IS NULL")
    .bind(at,unusedCents({price:o.price,paidAt:o.paid_at!,startsAt:o.starts_at,last:lastDayOf(o,o.paid_at!),endsAt:at}),o.id)));
}
/** Hands each refund that is written down to the module, once: its id is made of the order. */
async function payBack(env:Env,billing:Billing,account:string|null,now:number,room:Room):Promise<void>{
  const all='(o.refused IS NOT NULL OR o.refund_all_at IS NOT NULL)';
  const {results}=await db(env).prepare(`SELECT o.id,o.refund_cents,${all} AS whole,i.id AS row,o.price-COALESCE((SELECT SUM(r.amount) FROM billing_refund r WHERE r.item_id=i.id AND r.state<>'owed'),0) AS rest
    FROM plan_order o JOIN billing_item i ON ${PAYS('i','o')} AND i.state='paid' WHERE ${OF} AND (${all} OR o.refund_cents>0) AND NOT ${DISPUTED('o')}
      AND NOT EXISTS (SELECT 1 FROM billing_refund r WHERE r.id=CASE WHEN ${all} THEN 'all-' ELSE 'part-' END||o.id) LIMIT 50`).bind(account).all<{id:string;refund_cents:number|null;whole:number;row:string;rest:number}>();
  for(const {id,refund_cents,whole,row,rest} of results)if(rest>0){if(!room())return;await refund(billing,whole?{refund:'all-'+id,row}:{refund:'part-'+id,row,amount:Math.min(rest,refund_cents!)},now);}
}
/**
 * The place of a plan goes with the order it began with, through all its years, and is free once none of them covers or can cover any more.
 * A plan that ran out can still get days: a message that we missed on its last evening is found by a later run of the timer (giveDays). So its place waits for a day after the end, and for as long as
 * such days are owed. Sold sooner, one place would have two members. One that was refunded, ended or lost to a bank gets no more days, and is free at once.
 * Days that are found still later are his all the same: then his place counts as taken again (keepPlaces), and nobody new gets one until there is room for both.
 */
const FREE_AGAIN=`o.paid_at IS NOT NULL AND ${FINAL('o')}
    AND NOT EXISTS (SELECT 1 FROM plan_order n WHERE n.first_order=o.id AND n.refused IS NULL AND CASE WHEN n.paid_at IS NULL THEN n.ended_at IS NULL AND n.open_until>? ELSE ${FINAL('n')} IS NOT 1 END)
    AND NOT EXISTS (SELECT 1 FROM trip_remedy r WHERE r.owner=o.account AND r.remedy='renewal 30 days later' AND r.done_at IS NULL)`;
const freeAgain=(now:number)=>[now,now-DAY,now,now,now,now-DAY,now];
/** Every place that was released and whose plan isn't over. The module's own count then holds. */
const keepPlaces=(env:Env,billing:Billing,now:number)=>db(env).prepare(`UPDATE billing_item SET given_back=0 WHERE kind='pay' AND state='paid' AND given_back=1 AND ${mayWrite(billing)}
  AND EXISTS (SELECT 1 FROM plan_order o WHERE o.id=billing_item.order_id AND o.paid_at IS NOT NULL AND (${FREE_AGAIN}) IS NOT 1)`).bind(...freeAgain(now)).run();
/** Decided in the write itself: days that are found for a plan while this runs keep its place. The module's giveBackPlace takes a row as it is told, so it isn't used. */
const freePlaces=(env:Env,billing:Billing,account:string|null,now:number)=>db(env).prepare(`UPDATE billing_item SET given_back=1 WHERE kind='pay' AND state='paid' AND given_back=0 AND ${mayWrite(billing)}
  AND EXISTS (SELECT 1 FROM plan_order o WHERE o.id=billing_item.order_id AND ${OF} AND ${FREE_AGAIN})`).bind(account,...freeAgain(now)).run();

// ---- messages about a plan --------------------------------------------------------------
/** `only`: SQL, what the words rest on, with its values. It may have changed since they were put together; then nothing is written, and the next run looks again. */
export const message=(env:Env,key:string,account:string,words:string,now:number,only='1',...values:unknown[])=>db(env).prepare(`INSERT OR IGNORE INTO plan_message(key,account,words,at) SELECT ?,?,?,? WHERE EXISTS (SELECT 1 FROM users WHERE id=?) AND ${only}`).bind(key,account,words,now,account,...values);
/** SQL: nobody has been given the message `m`, and nobody is just sending it (sendMessages). */
export const WAITS=(m:string,now:number)=>`${m}.told_at IS NULL AND ${m}.mail IS NULL AND (${m}.tried_at IS NULL OR ${m}.tried_at<=${now-HALF_HOUR})`;
/** The same message with other words, `was` before, while it WAITS: what it says has changed since. */
export const reword=(env:Env,key:string,was:string,words:string,now:number,only='1',...values:unknown[])=>db(env).prepare(`UPDATE plan_message SET words=?,at=? WHERE key=? AND words=? AND ${WAITS('plan_message',now)} AND ${only}`).bind(words,now,key,was,...values);
/** What a message has to say now, and the STATE it was made of. */
export interface Now {words:string;state:string}
/** What says until when he is covered is neither written nor sent in the last minute before that: a statement takes a moment to reach the database, and nothing says so afterwards. */
export const soon=(now:number):number=>Math.max(now,Date.now())+MINUTE;
/** SQL: a receipt, a renewed year or the notice of the end no longer says how long he is covered by the order `o`: it has ended, its last day is over, a bank has the money, we end the service before that day, or nothing covers him now: a year that he has paid ahead doesn't while a bank has the money of the one before. `notice`: SQL, it is the one that says so. */
const PAST=(o:string,notice:string,now:number)=>`(${o}.ended_at IS NOT NULL OR ${o}.covers_until<=${now} OR ${DISPUTED(o)} OR NOT ${HAS_COVER(o+'.account','NULL',String(now))} OR EXISTS (SELECT 1 FROM plan_stop s WHERE s.ends_at<=${now} OR NOT (${notice}) AND s.ends_at<${o}.covers_until))`;
/** One message for each thing that happened to an order: its receipt, why it was refused, its refund, the notice that the service ends, and that end. What says that he is covered waits while a bank has the money, and isn't written once it is over. A run writes a hundred at most, and the next one goes on, since a written one isn't looked at again. `key`: instead, this one, which is about to be sent. It gets new words when they have changed, while it WAITS, and the answer is what it has to say now. */
async function writeMessages(env:Env,account:string|null,now:number,key:string|null=null):Promise<Now|null>{
  // The notice comes beside a receipt that still waits, not instead of it: that one is asked for as if there were no notice.
  const paid=key!==null&&/:(receipt|renewed)$/.test(key),kind=(at:number)=>`CASE WHEN o.refused IS NOT NULL THEN 'refused' WHEN o.starts_at>o.ended_at AND o.ended_why IN ('refund','refund by hand') THEN 'renewal refunded' WHEN o.refund_all_at IS NOT NULL OR o.ended_why='refund by hand' THEN 'refund' WHEN o.ended_why='service ended' THEN 'service ended' ${paid?'':`WHEN o.ended_at IS NULL AND o.covers_until>${at} AND EXISTS (SELECT 1 FROM plan_stop) AND NOT EXISTS (SELECT 1 FROM plan_order n WHERE n.prior=o.id AND n.paid_at IS NOT NULL AND n.refused IS NULL AND n.ended_at IS NULL) THEN 'notice'`} WHEN o.prior IS NOT NULL THEN 'renewed' ELSE 'receipt' END`,stage=kind(now),holds=(at:number)=>`NOT (${kind(at)} IN ('receipt','renewed','notice') AND ${PAST('o',`${kind(at)}='notice'`,at)})`;
  const {results}=await db(env).prepare(`SELECT o.*,${stage} AS stage,(SELECT MIN(ends_at) FROM plan_stop) AS stops,EXISTS (SELECT 1 FROM plan_order r WHERE r.id=COALESCE(o.first_order,o.id) AND r.renews=1 AND r.renew_ended_at IS NULL) AS going,${COVERED_BY_OTHER('o.account','o.id',soon(now))} AS other,${STATE('o.account')} AS state,(SELECT m.words FROM plan_message m WHERE m.key=o.id||':'||${stage}) AS was
    FROM plan_order o WHERE ${OF} AND o.paid_at IS NOT NULL AND o.account NOT LIKE 'closed-%' AND CASE WHEN ?2 IS NULL THEN NOT EXISTS (SELECT 1 FROM plan_message m WHERE m.key=o.id||':'||${stage}) ELSE o.id=substr(?2,1,36) AND ?2=o.id||':'||${stage} END AND ${holds(now)} ORDER BY o.paid_at,o.id LIMIT 100`)
    .bind(account,key).all<Order&{stage:Stage;stops:number|null;going:number;other:number|null;state:string;was:string|null}>();
  let said:Now|null=null;
  const list=results.flatMap(o=>{
    const words=MESSAGES[o.language].of[o.stage]({plan:o.plan,price:dollars(o.price),last:dayOf(o.covers_until!-1),refundUntil:dayOf(soon(now))<=o.refund_until?o.refund_until:null,refused:o.refused,back:o.refund_cents===0?null:dollars(o.refund_cents),ends:o.stops===null?'':dayOf(Math.min(o.stops,o.covers_until!)-1),left:o.stops!==null&&boughtAfter(o,dayOf(o.stops-1)),
    charge:o.going?chargeDay(dayOf(o.covers_until!-1)):null,until:o.other===null?null:dayOf(o.other-1)}),own=`${o.id}:${o.stage}`;
    said={words,state:o.state};
    // Only while all that it was made of is still the same.
    const only=`${STATE('?')} IS ? AND EXISTS (SELECT 1 FROM plan_order o WHERE o.id=? AND ${holds(soon(now))})`,values=[o.account,o.state,o.id];
    return o.was===null?[message(env,own,o.account,words,now,only,...values)]:o.was===words?[]:[reword(env,own,o.was,words,now,only,...values)];
  });
  if(list.length)await db(env).batch(list);
  return key===null?null:said;
}
/** So many places are taken that Graham has to think about more: said once for each number in the setting. */
async function tellSeats(env:Env,now:number):Promise<void>{
  const sale=saleTerms(env),billing=billingOf(env);if(!sale||!billing)return;
  const {taken}=await placesUsed(billing);
  if(taken>=sale.tellAt)await forGraham(env,`seats:${sale.tellAt}:${sale.seats}`,`${taken} of ${sale.seats} places are taken. More places need your word: the number is in the setting.`,now).run();
}
/** So many tries, a day of them, half an hour apart. Then one every seven hours, for as long as it takes: he has to hear it, if late. Seven, so that they come at every time of the day, as texts have hours. */
const ABOUT_ORDER=/:(receipt|renewed|notice|refused|refund|renewal refunded|service ended)$/,TRIES=48,LATER=7*2*HALF_HOUR;
/** SQL: it is time to try the message `m`. A letter that nobody has an answer about may have reached him, so that message is given up after the first day. */
const DUE=(m:string,now:number)=>`${m}.told_at IS NULL AND (${m}.tried_at IS NULL OR ${m}.tried_at<=CASE WHEN ${m}.tries<${TRIES} THEN ${now-HALF_HOUR} ELSE ${now-LATER} END) AND (${m}.tries<${TRIES} OR ${m}.mail IS NULL)`;
/**
 * SQL: the message `m` waited for a way to him, and what it says is over: that he is covered (PAST), or that a button gives the money back; that we try his card again, once we have, or his last
 * day or the renewal is over. He isn't told it any more. What came since has a message of its own. `button`: SQL, whether the day of the button counts.
 */
const OVER=(m:string,now:number,button='1')=>`EXISTS (SELECT 1 FROM plan_order o WHERE o.id=substr(${m}.key,1,36) AND (${m}.key IN (o.id||':receipt',o.id||':renewed',o.id||':notice') AND (${PAST('o',`${m}.key=o.id||':notice'`,now)} OR ${button} AND o.refund_until<'${dayOf(now)}' AND (instr(${m}.words,'${BUTTON.en}') OR instr(${m}.words,'${BUTTON.es}')))
  OR ${m}.key=o.id||':declined:again' AND (o.paid_at IS NOT NULL OR o.ended_at IS NOT NULL OR EXISTS (SELECT 1 FROM billing_item i WHERE i.id=o.id AND i.attempt>1) OR EXISTS (SELECT 1 FROM plan_order p WHERE p.id=o.prior AND p.covers_until<=${now}) OR EXISTS (SELECT 1 FROM plan_order r WHERE r.id=o.first_order AND ${HALTED('r')}))))`;
/** Database calls of one message, from its words to the note that it was told: nine for the end of a renewal, by push and email. */
const LETTER=9;
/** Push and email, or a text in texting hours for someone who has nothing else. Tried until one way took it (DUE). The page of his plan shows it all the same. */
// As long as nobody can tell Graham anything his messages wait outside this list, or 25 of them would hold up everybody else's.
async function sendMessages(env:Env,account:string|null,now:number,room:Room):Promise<void>{
  const d=db(env),{results}=await d.prepare(`SELECT key,account,at FROM plan_message WHERE ${DUE('plan_message',now)} AND key NOT LIKE '%:reminder:%' AND (? IS NULL OR account IS NULL OR account=?) AND (account IS NOT NULL OR ?) AND NOT ${OVER('plan_message',now,'plan_message.mail IS NOT NULL')} ORDER BY tries>=${TRIES},at,rowid LIMIT 25`)
    .bind(account,account,plugs.tellGraham?1:0).all<{key:string;account:string|null;at:number}>();
  // The first one goes without room, too: what a run does before this takes most of it, and new messages must not hold up the old ones. A run that began this part has calls enough for it (trip-queue.ts).
  for(const [i,{key,account:to,at}] of results.entries()){
    // Stopped halfway, a letter counts as handed over, and no other one ever goes out. So none is begun here that these calls can't end; the timer sends it.
    if(i&&!room()||callsLeft(env)<LETTER)return;
    // What he reads about his plans is put together from what holds now, however long it waited. The others say what stays true, or OVER ends them.
    const kind=to===null?null:/:renewal(:again)?$/.test(key)?renewalOver:ABOUT_ORDER.test(key)?writeMessages:null,says=await kind?.(env,null,now,key);
    if(kind&&!says){
      // It is no longer what happened to this order: the days of the year before have moved, for one. What did happen has a message of its own, and this one is written again if it comes true again.
      await d.batch([d.prepare(`DELETE FROM plan_message WHERE key=? AND ${WAITS('plan_message',now)}`).bind(key),d.prepare(`UPDATE plan_message SET tries=${TRIES} WHERE key=? AND told_at IS NULL AND mail IS NOT NULL`).bind(key)]);
      continue;
    }
    // Whoever makes this change sends it, with the words as they are now, and only while all that they were made of is still the same.
    const mine=await d.prepare(`UPDATE plan_message SET tries=tries+1,tried_at=? WHERE key=? AND ${DUE('plan_message',now)} AND NOT ${OVER('plan_message',soon(now))}${says?` AND words=? AND ${STATE('plan_message.account')} IS ?`:''} RETURNING tries,mail,words`).bind(now,key,...says?[says.words,says.state]:[]).first<{tries:number;mail:string|null;words:string}>();
    if(!mine){
      // A letter with other words may have reached him, so it can't get these. What changed since has a message of its own.
      if(says)await d.prepare(`UPDATE plan_message SET tries=${TRIES} WHERE key=? AND told_at IS NULL AND mail IS NOT NULL AND words<>?`).bind(key,says.words).run();
      continue;
    }
    const {words}=mine;
    let told=false;
    try{told=to===null?await tell(env,{at,words}):await write(env,to,key,words,now,mine);}catch{logged('plan_message_failed');}
    if(told)await d.prepare('UPDATE plan_message SET told_at=? WHERE key=?').bind(now,key).run();
  }
}
const tell=(env:Env,what:{at:number;words:string}):Promise<boolean>=>{went(env);return inTime(plugs.tellGraham!(env,what).then(()=>true));};
/** The answer of a plug, or false after plugs.waitMs. */
export async function inTime(asked:Promise<boolean>):Promise<boolean>{
  let timer:ReturnType<typeof setTimeout>|null=null;
  try{return await Promise.race([asked,new Promise<false>(done=>{timer=setTimeout(()=>done(false),plugs.waitMs);})]);}finally{clearTimeout(timer);}
}
/**
 * Use the same deployment gate when offering renewal and delivering its messages.
 */
export const mailOn=(env:Env):boolean=>emailOf(env)!==null;
export const sendMail=(env:Env,out:Outgoing):Promise<Said>=>{went(env);return say(env,emailOf(env),out);};
/**
 * The letter of a message. Each try has a `ref` of its own, because the sender takes one only once. It counts as handed over before it is: if nobody ever hears what became of it, no
 * second one goes out. Only a plain refusal lets the next try send again.
 */
export async function letter(env:Env,key:string,tries:number,out:Omit<Outgoing,'ref'>):Promise<Said>{
  const d=db(env);
  if(!(await d.prepare("UPDATE plan_message SET mail='open' WHERE key=? AND mail IS NULL").bind(key).run()).meta.changes)return {status:'failed'};
  const said=await sendMail(env,{...out,ref:`${key}:${tries}`});
  if(said.status!=='open')await d.prepare('UPDATE plan_message SET mail=? WHERE key=?').bind(said.status==='accepted'?'accepted':null,key).run();
  return said;
}
async function write(env:Env,account:string,key:string,words:string,now:number,{tries,mail:sent}:{tries:number;mail:string|null}):Promise<boolean>{
  const {channels}=await waysFor(env,account,now),phones=channels.includes('push')?(await db(env).prepare('SELECT * FROM subscriptions WHERE owner=?').bind(account).all<SubscriptionRow>()).results:[],mail=channels.includes('email')&&mailOn(env);
  went(env,phones.length||1);   // the phones, or the text; a letter counts itself
  const link=deployment.public_origin+PLAN_PATH+(key.endsWith(':again')?'/again':''),out={owner:account,ref:key,subject:'SkipperCast: your plan',body:words+'\n'+link},hour=localHour(now/1000,PACIFIC);
  const said=await Promise.all([...phones.length?[pushTo(env,phones,words,key,link)]:[],...mail&&sent===null?[letter(env,key,tries,out)]:[],...!phones.length&&!mail&&channels.includes('text')&&plugs.text&&hour>=5&&hour<21?[say(env,plugs.text,{...out,body:`SkipperCast: ${words} ${link.replace('https://','')} Reply STOP to end`})]:[]]);
  return said.some(one=>one.status==='accepted');
}

// ---- after a restore of the database ------------------------------------------------------
const HANGS='The database was put back over an hour ago, and what Stripe holds has still not been read to its end. Until it has, nobody is charged and no refund goes out. Go on with the runbook d1-restore, "Paid plans after any restore", step 3.';
/** Notes of the log that one call takes: each is a statement. */
export const NOTES=20;
/**
 * The two steps of the runbook, asked for by an admin (POST /api/plans/restored), because nothing else may run on the restored database before. `to`: the restore point.
 * `notes`: everything stands still from the first call on, and each stop that the log outside has since that point is made again. Never the reading: a cancel that is still missing would let a renewal be charged.
 * `read`: Stripe is read, as far as one run gets, and the next call goes on there. It never begins a stop of its own, or one call too many would stop everything again.
 * Both rules are the module's condition, asked in the statement that would break them. The first step makes its own condition false with the stop it sets, or with the earlier point it moves the stop to.
 * No person hears of anything here. What follows from the news is the timer's, once the site is open again.
 */
export async function restorePlans(env:Env,{to,notes,read}:{to:number;notes:{who:string;at:number}[];read:boolean},now:number):Promise<{error:string}|{done:boolean;unmatched:string[]}>{
  env=counting(env,0,40).env;const billing=billingOf(env);if(!billing)return {error:'no payments are set up here'};
  const quiet={...billing,happened:(news:News)=>happened(env,news,false)},stands=`EXISTS (SELECT 1 FROM billing_stop WHERE stopped_at>${to} AND restored_to<=${to})`;
  if(read){
    if(!await db(env).prepare(`SELECT 1 AS x WHERE ${stands}`).first())return {error:'no restore to this point is under way: it is done, or its first step is missing'};
    const unmatched=await afterRestore(quiet,to,now,stands);return {done:unmatched!==null,unmatched:unmatched??[]};
  }
  await afterRestore(quiet,to,now,'NOT '+stands);
  for(const {who,at} of notes)await stopAgain(env,who,at);
  // The copy may hold a request that got no answer, for a year that was cancelled since. The module takes this during its stop too.
  if(notes.length)await callOffYears(env,null,now);
  return {done:false,unmatched:[]};
}

// ---- the timer --------------------------------------------------------------------------
/** What a run of the timer leaves to the next one, which then does only that. `now`: the look at Stripe goes on. `later`: first what is owed to people, then the look. `no`: only what is owed. */
export type Again='now'|'later'|'no';
interface Place {untold:number;list:number|null;after:string|number|null}
/** How far the hourly look has come, by the module's own mark, and how much of its news we haven't taken yet. */
const placeOf=async(env:Env):Promise<Place>=>(await db(env).prepare("SELECT (SELECT COUNT(*) FROM billing_news WHERE told_at IS NULL) AS untold,(SELECT list FROM billing_turn WHERE name='hour') AS list,(SELECT after FROM billing_turn WHERE name='hour') AS after").first<Place>())!;
/** It has found news or handed some over, or the mark stands further on. Behind the end of the last list it begins again at the front, and that is not further: what stays unsettled would be looked at in circles. */
const further=(from:Place,to:Place):boolean=>to.untold!==from.untold||to.list!==null&&(from.list===null||to.list>from.list||to.list===from.list&&to.after!>from.after!);
/**
 * The cron asks for this every quarter hour, in a queue message of its own (trip-queue.ts): places held too long, everything that is owed, and once an hour everything unsettled in Stripe, so a lost event costs an hour at most. Stripe only while it may have something to say (asksStripe).
 * `left`: both schedulers stop starting work once fewer than 26 calls remain, allowing for the largest step (ROOM_FOR_ONE, 16) and its news (5).
 * Without a queue the timer shares the run with other jobs. There is no immediate follow-up; the hourly look resumes from its saved place next hour.
 * The answer: something was left for lack of room, and wants another run at once. That one leaves out the part that is done, because both together don't fit one run, and the second would never have its turn. If Stripe is silent the look waits for the next hour.
 */
export async function planTimer(env:Env,now:number,left:Room=ALWAYS,again:Again|null=null):Promise<Again|null>{
  // All of the run is counted here, so whatever it calls knows what is left.
  env=counting(env,0,50).env;const billing=billingOf(env);let look=again==='later';
  try{
    if(again===null)await db(env).prepare("INSERT OR IGNORE INTO plan_message(key,account,words,at) SELECT 'restore:'||stopped_at,NULL,?1,?2 FROM billing_stop WHERE stopped_at<=?2-3600000").bind(HANGS,now).run();
    if(billing&&(again===null||again==='now')&&await asksStripe(env,now)){
      // The look sends again what got no answer.
      await callOffYears(env,null,now);
      const hour=ISO(Math.floor(now/3600000)*3600000),first=(await db(env).prepare("INSERT INTO job_state(key,value,updated_at) VALUES('plans.hour',?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at WHERE job_state.value<excluded.value").bind(hour,ISO(now)).run()).meta.changes>0;
      const from=await placeOf(env);let short=false;
      // What follows from its news is done below for everybody, not once more for each of them.
      await (first||again==='now'?everyHour:everyMinute)({...billing,room:()=>{const yes=left()&&roomFor(env);short||=!yes;return yes;},happened:news=>happened(env,news,false)},now);
      look=short&&further(from,await placeOf(env));
      if(first)await db(env).prepare('DELETE FROM plan_link WHERE expires_at<=?').bind(now).run();
    }
  }catch{logged('plan_timer_failed');}
  return await settlePlans(env,now,null,left)?look?'later':'no':look?'now':null;
}
