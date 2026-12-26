// The later years of an annual plan (K-12, part two): the reminder, the charge, what comes of it, and cancelling. What a year covers is coverage.ts's, buying plans.ts's.
//
//   He ticked the renewal box: `renews` on the order he bought with. Every later year is a row of its own in plan_order, for the same price, made before Stripe is asked, one behind
//   each year at most (`prior` is unique). So each payment has its own days, its own refund and its own chargeback, and two runs at once make one charge.
//   The reminder    goes by email, 30 days before the charge, and names its day. A later last day (a message we missed) has a later charge, and that one a reminder of its own.
//   No reminder     accepted 15 times 24 hours before the charge: no charge. The plan ends on its last day and Graham is told.
//   The charge      is made at nine in the morning, three days before the last day, or later if something holds it up, but not on the last day itself: a second try needs a morning. Declined: he is told, one more try the next morning, then none. Whatever forbids it is asked for
//                   again right before the module is called (`take`), so a run that was held up starts none.
//   No answer       the timer looks for each of them by itself, and the module's hourly look for all. The old year covers on until then, for three days after its last day at most (`open_until`). Then it ends, Graham is told, and
//                   money that turns up later goes back whole.
//   It is over      for good with a cancel, a refund, a chargeback, the end of the service, or the account. HALTED in coverage.ts says so from the rows, and the statement that
//                   makes the charge's row, the one before the module is called and the one that takes its payment all ask it: a payment that comes after a cancel never covers and goes back whole.
//   A restore       of the database would undo a cancel and our end of the service. So both are noted outside it first (plugs.noteStop), and made again from there (`stopAgain`) before
//                   anything runs. Without such a log nobody is offered the box and nothing is charged. A year that was paid since the copy is made again from the payment (`findYears`).
// The price is the one he agreed to. If the annual plan in the setting has another one he isn't charged; while the setting has none, or can't be read, nobody is.
import {callOff,charge,look} from './billing/billing.ts';
import type {Billing} from './billing/billing.ts';
import {FREE_AFTER} from './billing/records.ts';
import {localHour} from './alert-policy.ts';
import {coverageOf,dayEnd,dayOf,HALTED,HALTED_BY,lastDayOf,REFUNDED,STATE,TAKEN_BACK,PACIFIC} from './coverage.ts';
import {db,hash} from './http.ts';
import {LINK_TOKEN} from './email-sign-in.ts';
import {MESSAGES} from './plan-copy.ts';
import {billingOf,CURRENCY,dollars,forGraham,inTime,letter,mailOn,message,PLAN_PATH,reword,sendMail,soon,WAITS,went} from './plans.ts';
import type {Now,Order,Room} from './plans.ts';
import {deployment} from './config.ts';
import {cents,saleTerms} from './sale.ts';
import {plugs} from './trip-plugs.ts';
import {nextDay} from '../web/trip-form.ts';
import type {Env} from './env.ts';

const CHARGE=3,REMIND=30,OPEN=3,HOUR=3600000,DAY=86400000,/** Between the accepted reminder and the charge: time that has passed, not days of the calendar. */REMINDED=15*DAY,/** A reminder that was refused is tried again after this. */AGAIN=6*HOUR,/** An open charge is looked for again after this: once in a quarter hour, however many runs that has. */LOOK=HOUR/6,/** Cloudflare ends a timer's run after this long, so whatever a run was about to do is done or will never be. */RUN_ENDS=HOUR/4;
/**
 * So many charges at most wait for an answer at the same time; the others have their turn in a later run, the first to end first. The module's hourly look stops where a run has no more
 * room (planTimer) and goes on in the next one, so this only keeps the charges that nobody has an answer for few.
 */
const ASKED=3;
/** The day on which the next year is charged, for a plan with this last day. */
/** Three days before the last day, as the words of the box say (`renew` in plan-copy.ts). */
export const chargeDay=(last:string):string=>nextDay(last,-CHARGE);
/** Nine by the clock in California, also on the two days a year on which it changes. */
const morning=(day:string):number=>['-08:00','-07:00'].map(zone=>Date.parse(`${day}T09:00:00${zone}`)).find(at=>localHour(at/1000,PACIFIC)===9)!;
const ISO=(ms:number)=>new Date(ms).toISOString();
/** The box is for whoever we can remind, by a confirmed address and a sender that is on, and only while a cancel can be noted where no restore undoes it. */
export const mayRenew=async(env:Env,account:string):Promise<boolean>=>plugs.noteStop!==null&&mailOn(env)&&await db(env).prepare('SELECT 1 AS x FROM account_email WHERE user_id=?').bind(account).first()!==null;

type Why='cancelled'|'declined'|'no card'|'no reminder'|'price'|'no answer'|'not charged'|'chargeback'|'refund'|'service ended'|'account closed';
/** SQL: `o` is a year that he has, the last one so far, and it is to be followed by another one. `r` is the order it began with. */
const RENEWS=`o.paid_at IS NOT NULL AND o.refused IS NULL AND r.renews=1 AND NOT ${HALTED('r')}`;
const GOES_ON=`${RENEWS} AND NOT EXISTS (SELECT 1 FROM plan_order n WHERE n.prior=o.id)`;
/** Nothing more is charged for the plan that began with this order. Once; the first reason stays. */
const over=(env:Env,first:string,why:Why,now:number,and='1=1',...values:(string|number)[])=>db(env).prepare(`UPDATE plan_order SET renew_ended_at=?,renew_ended_why=? WHERE id=? AND renews=1 AND renew_ended_at IS NULL AND ${and}`).bind(now,why,first,...values);

/** SQL: the module's rows are being read back after a restore. Until that is done nothing is decided about a renewal. */
const RESTORING='EXISTS (SELECT 1 FROM billing_stop)';
/** SQL: how many charges are under way, without the year `but`: asked for by our row, or open at the module. One that it calls unknown isn't sent any more, and costs its look nothing.
 * Nor is one that was called off, which the module only reads, as far as it has room: it keeps nobody else waiting. Bound: now. */
const UNDER_WAY=(but='NULL',now='?')=>`(SELECT COUNT(*) FROM (SELECT i.id FROM billing_item i WHERE i.kind='charge' AND i.state IN ('asking','pending') AND NOT ${OFF('i.id')} UNION SELECT w.id FROM plan_order w WHERE w.prior IS NOT NULL AND w.paid_at IS NULL AND w.ended_at IS NULL AND w.open_until>${now} AND NOT ${OFF('w.id')}
  AND NOT EXISTS (SELECT 1 FROM billing_item i WHERE i.id=w.id AND i.state IN ('unknown','paid'))) x WHERE x.id IS NOT ${but})`;

interface Next extends Order {state:string|null;attempt:number|null;tried_at:number|null;halted:number;/** callOffYears was here. */ off:number;old_until:number;/** STATE, of one that was declined. */ stands:string|null}
interface Year extends Order {root:string}
interface Said {key:string;words:string;told_at:number|null;tried_at:number|null;mail:string|null}
type Work=(()=>Promise<unknown>)|null;
/** What one run hands on: `left`, so many charges may still be opened, beside those that UNDER_WAY has counted; `looks`, it is the timer's, which looks for open ones. */
interface Run {env:Env;billing:Billing|null;said:Map<string,Said>;slots:{left:number};looks:boolean;now:number}
/** The day of the second try, for a charge that was declined at `tried`: the next morning, or the new day of the charge if the last day has moved since; today if both have passed. */
export const tryAgain=(tried:number,last:string,now:number):string=>[nextDay(dayOf(tried),1),chargeDay(last),dayOf(now)].sort()[2]!;
/** The reminder names the day of the charge: with a later last day it is another one. */
const keyOf=(o:{id:string|null;covers_until:number|null}):string=>`${o.id}:reminder:${chargeDay(dayOf(o.covers_until!-1))}`,declinedKey=(n:Next):string=>`${n.id}:declined:again`;
/** Why this year can't be charged as the setting and the plugs are now. 'price': never. Otherwise what Graham is told, once, while it waits. `until`: the end of the year before. */
function waitsFor(env:Env,{id,price:agreed}:Order,until:number):'price'|{key:string;words:string}|null{
  const price=saleTerms(env)?.plans.find(p=>p.plan==='annual'),wait=(what:string,why:string)=>({key:keysOf(id,until)[what==='price'?0:1]!,words:`A yearly plan is due for its charge of ${dollars(agreed)}, but ${why} After ${dayOf(until-1)} this plan ends.`});
  if(price&&cents(price)!==agreed)return 'price';
  return !price?wait('price','the setting has no annual plan that can be read. Nobody is charged until it has one.'):!plugs.noteStop?wait('log','there is no log outside the database that would keep a cancel. Nobody is charged until there is one.'):null;
}
const keysOf=(id:string,until:number):string[]=>[`${id}:no-price:${until}`,`${id}:no-log:${until}`];
/** Everything that is due for the renewals, for one account or for all. */
export async function renewPlans(env:Env,billing:Billing|null,account:string|null,now:number,room:Room):Promise<void>{
  const d=db(env),of='(?1 IS NULL OR o.account=?1)';
  const [,open,years,busy]=await d.batch<unknown>([
    // It is written down why it is over, when nobody cancelled: he and Graham read it.
    d.prepare(`UPDATE plan_order AS o SET renew_ended_at=?2,renew_ended_why=CASE WHEN EXISTS (SELECT 1 FROM plan_stop) THEN 'service ended' WHEN EXISTS (SELECT 1 FROM plan_order y WHERE (y.id=o.id OR y.first_order=o.id) AND (y.ended_at IS NOT NULL OR y.refused IS NULL AND ${REFUNDED('y')})) THEN 'refund' ELSE 'chargeback' END
      WHERE ${of} AND o.renews=1 AND o.renew_ended_at IS NULL AND o.paid_at IS NOT NULL AND ${HALTED('o')}`).bind(account,now),
    d.prepare(`SELECT o.*,i.state,i.attempt,i.tried_at,${HALTED('r')} AS halted,${OFF('o.id')} AS off,p.covers_until AS old_until,CASE WHEN i.state='failed' THEN ${STATE('o.account')} END AS stands FROM plan_order o JOIN plan_order p ON p.id=o.prior JOIN plan_order r ON r.id=o.first_order LEFT JOIN billing_item i ON i.id=o.id
      WHERE ${of} AND o.paid_at IS NULL AND o.ended_at IS NULL AND NOT ${RESTORING} ORDER BY p.covers_until LIMIT 1000`).bind(account),
    d.prepare(`SELECT o.*,r.id AS root FROM plan_order o JOIN plan_order r ON r.id=COALESCE(o.first_order,o.id) WHERE ${of} AND ${GOES_ON} AND o.covers_until<?2 AND NOT ${RESTORING} ORDER BY o.covers_until LIMIT 1000`).bind(account,now+(CHARGE+REMIND+2)*DAY),
    d.prepare(`SELECT ${UNDER_WAY()} AS n`).bind(now)]);
  // What was written to them so far, in one call. Most of them only wait, for a month: one that has nothing to do now takes no call, or the later ones would never have their turn.
  const waiting=years!.results as Year[],asked=open!.results as Next[],said=new Map<string,Said>();
  if(waiting.length+asked.length)for(const m of (await d.prepare('SELECT key,words,told_at,tried_at,mail FROM plan_message WHERE key IN (SELECT value FROM json_each(?))').bind(JSON.stringify([...waiting.flatMap(o=>[keyOf(o),...keysOf(o.id,o.covers_until!)]),...asked.flatMap(n=>[declinedKey(n),keyOf({id:n.prior,covers_until:n.old_until}),...keysOf(n.id,n.old_until)])])).all<Said>()).results)said.set(m.key,m);
  const run:Run={env,billing,said,slots:{left:ASKED-(busy!.results[0] as {n:number}).n},looks:account===null,now};
  // Whose cover ends first goes first.
  for(const {work} of [...asked.map(n=>({until:n.old_until,work:goOn(run,n)})),...waiting.map(o=>({until:o.covers_until!,work:due(run,o)}))].sort((a,b)=>a.until-b.until))if(work){if(!room())return;await work();}
  await renewalOver(env,account,now);
}

/** What comes before the charge of the year behind `o`: the reminder that names its day, and that day. 'now': a reminder was accepted in time, and the day has come. */
function before(run:Run,o:Year,none:(why:Why)=>Work):Work|'now'{
  const {env,said,now}=run,last=dayOf(o.covers_until!-1),day=chargeDay(last),key=keyOf(o),limit=morning(day)-REMINDED,told=said.get(key);
  if(now<morning(nextDay(day,-REMIND)))return null;
  if(told?.told_at==null||told.told_at>limit){
    if(now>limit)return none('no reminder');
    if(waitsFor(env,o,o.covers_until!)==='price')return none('price');
    return told&&(told.mail!==null||!mailOn(env)||told.tried_at!==null&&told.tried_at>now-AGAIN)?null:()=>remind(env,o,key,day,last,now);
  }
  return now<morning(day)?null:'now';
}
/** A year whose turn comes: the reminder, then its row and the charge, or the reason why there is none. */
function due(run:Run,o:Year):Work{
  const {env,said,now}=run,until=o.covers_until!,last=dayOf(until-1),key=keyOf(o),limit=morning(chargeDay(last))-REMINDED,waits=waitsFor(env,o,until);
  const none=(why:Why):Work=>()=>over(env,o.root,why,now,'EXISTS (SELECT 1 FROM plan_order y WHERE y.id=? AND y.covers_until=?)',o.id,until).run(),first=before(run,o,none);
  if(first!=='now')return first;
  // On the last day, from midnight on, it is too late for a first charge: declined, it would have no second try.
  if(dayOf(now)>=last)return none('not charged');
  if(waits==='price')return none('price');
  if(waits)return said.has(waits.key)?null:()=>forGraham(env,waits.key,waits.words,now).run();
  return run.billing&&(()=>ask(run,o,key,limit,last));
}
/** Its row first. Everything that would forbid the charge is asked in this statement. */
async function ask(run:Run,o:Year,key:string,limit:number,last:string):Promise<void>{
  if(run.slots.left<=0)return;
  const {env,now}=run,id=await yearAfter(o.id),open=dayEnd(nextDay(last,OPEN));
  const {meta}=await db(env).prepare(`INSERT INTO plan_order(id,account,plan,price,covers_months,refund_until,language,created_at,first_order,prior,open_until)
    SELECT ?,o.account,o.plan,o.price,o.covers_months,?,o.language,?,r.id,o.id,? FROM plan_order o JOIN plan_order r ON r.id=COALESCE(o.first_order,o.id)
    WHERE o.id=? AND o.covers_until=? AND ${GOES_ON} AND EXISTS (SELECT 1 FROM users u WHERE u.id=o.account) AND EXISTS (SELECT 1 FROM plan_message m WHERE m.key=? AND m.told_at<=?) AND NOT ${RESTORING} AND ${UNDER_WAY()}<${ASKED} ON CONFLICT DO NOTHING`)
    .bind(id,nextDay(dayOf(now),30),now,open,o.id,o.covers_until,key,limit,now).run();
  if(meta.changes)await take(run,{...o,id,first_order:o.root},1,open,o.covers_until!);
}
/** The id of the year behind this one is made of it. So a database that was put back from before the charge asks Stripe's module for the same row, and finds it charged. */
const yearAfter=async(prior:string):Promise<string>=>(await hash(prior+':next')).replace(/^(.{8})(.{4})(.{4})(.{4})(.{12}).*$/,'$1-$2-$3-$4-$5');
/**
 * The one place that has the module charge or send. Every stop is asked for again in the statement right before the call: this run may have been held up since it read the rows. From
 * there on it is the module's, until callOffYears: a request that is on its way goes through even if he cancels in that moment, and that money goes back whole (acceptYear). `until`: the year before still
 * ends then. If it ends later now, the charge has moved, and waits for a reminder of its own.
 */
const stillOn=async({env,now}:Run,{id}:Pick<Order,'id'>,open:number|null,until:number|null,lookedBefore=now):Promise<boolean>=>plugs.noteStop!==null&&(await db(env).prepare(`UPDATE plan_order AS n SET open_until=COALESCE(?1,n.open_until),asked_at=IIF(?1 IS NULL,n.asked_at,?2),looked_at=?2 WHERE n.id=?3 AND (n.looked_at IS NULL OR n.looked_at<=?4) AND n.paid_at IS NULL AND n.ended_at IS NULL AND NOT ${RESTORING}
  AND EXISTS (SELECT 1 FROM users u WHERE u.id=n.account) AND EXISTS (SELECT 1 FROM plan_order o JOIN plan_order r ON r.id=n.first_order WHERE o.id=n.prior AND (?5 IS NULL OR o.covers_until=?5) AND o.paid_at IS NOT NULL AND o.refused IS NULL AND r.renews=1 AND NOT ${HALTED('r')}) AND ${UNDER_WAY('n.id','?2')}<${ASKED}`)
  .bind(open,now,id,lookedBefore,until).run()).meta.changes>0;
/**
 * The module's rows and key are made of ours, so whoever calls it again for the same try charges nothing twice. `open`: so long the year before covers on while nobody knows. `counted`: it has its place already,
 * from a run that stopped before it came to the module. */
async function take(run:Run,n:Pick<Order,'id'|'first_order'|'price'|'language'>,attempt:number,open:number,until:number,counted=false):Promise<void>{
  const {env,billing,slots,now}=run;
  if(slots.left<=0&&!counted||!billing||!await stillOn(run,n,open,until))return;
  // The run may have been held up since it began, over midnight: the first try is for the days before the last one, the second for as long as he is covered. A later run ends it.
  const clock=Math.max(now,Date.now());if(attempt===1?dayOf(clock)>=dayOf(until-1):clock>=until)return;
  const got=await charge(billing,{row:n.id,order:n.first_order!,attempt,amount:n.price,currency:CURRENCY,description:MESSAGES[n.language].product.annual},now);
  if(got===null)return endYear(env,n,'no card',now);
  if(got.state==='failed'||got.state==='unsent')await db(env).prepare('UPDATE plan_order SET open_until=MIN(open_until,?) WHERE id=? AND paid_at IS NULL').bind(now,n.id).run();
  else if(got.state!=='paid'&&!counted)slots.left--;
}
/**
 * Nothing was taken for this year, and nothing will be. The payment that comes all the same finds the row ended. `read`: what this was decided from. If the last day has moved since, or
 * another run has gone to the module, nothing is ended, and the next run decides again.
 */
async function endYear(env:Env,n:Pick<Order,'id'|'first_order'>,why:Why,now:number,read:Next|null=null):Promise<void>{
  await db(env).batch([db(env).prepare('UPDATE plan_order SET ended_at=?1,ended_why=?2,open_until=MIN(open_until,?1) WHERE id=?3 AND paid_at IS NULL AND ended_at IS NULL AND NOT EXISTS (SELECT 1 FROM billing_item i WHERE i.id=plan_order.id AND i.state=\'paid\') AND (?4 IS NULL OR asked_at IS ?5 AND EXISTS (SELECT 1 FROM plan_order p WHERE p.id=plan_order.prior AND p.covers_until=?4))').bind(now,why,n.id,read?.old_until??null,read?.asked_at??null),
    over(env,n.first_order!,why,now,'EXISTS (SELECT 1 FROM plan_order y WHERE y.id=? AND y.paid_at IS NULL AND y.ended_at IS NOT NULL)',n.id)]);
}
/**
 * After a restore: the module has a paid charge, read back from Stripe, under the id of the year behind one of ours, and that year is gone, its reminder too. The money was taken, so
 * nobody asks for the reminder any more. The year is made again as it was, from the time of the payment, and covers; or it is refused, and goes back whole, if the renewal was over by
 * then. What ended it later doesn't touch a year that he had paid. Only of a chargeback nobody knows any more when it came, so any one sends the year back whole. One that was refunded since comes back with its refund.
 * Stripe gives the time in whole seconds, and a stop may have come while the payment was on its way: within RUN_ENDS after it, it counts as the earlier one, as in acceptYear.
 */
export async function findYears(env:Env,account:string|null,now:number,room:Room):Promise<void>{
  const d=db(env);
  // Behind each year that is found there may be another one.
  for(let found=true;found&&room();){
    found=false;
    const {results}=await d.prepare(`SELECT o.*,i.id AS charge,i.tried_at AS charged FROM billing_item i JOIN plan_order o ON (o.id=i.order_id OR o.first_order=i.order_id) WHERE i.kind='charge' AND i.state='paid' AND NOT ${RESTORING} AND (?1 IS NULL OR o.account=?1)
      AND o.paid_at IS NOT NULL AND o.price=i.amount AND NOT EXISTS (SELECT 1 FROM plan_order n WHERE n.id=i.id OR n.prior=o.id) ORDER BY o.covers_until LIMIT 200`).bind(account).all<Order&{charge:string;charged:number}>();
    for(const o of results){
      if(await yearAfter(o.id)!==o.charge)continue;
      if(!room())return;
      const until=o.covers_until!;
      found=(await d.prepare(`INSERT INTO plan_order(id,account,plan,price,covers_months,refund_until,language,created_at,first_order,prior,open_until,paid_at,starts_at,covers_until,refused)
        SELECT i.id,o.account,o.plan,o.price,o.covers_months,?,o.language,i.tried_at,r.id,o.id,i.tried_at,i.tried_at,o.covers_until,?,CASE WHEN NOT EXISTS (SELECT 1 FROM users u WHERE u.id=o.account) THEN 'account closed' WHEN EXISTS (SELECT 1 FROM plan_stop s WHERE s.at<=i.tried_at+${RUN_ENDS}) THEN 'stopped'
          WHEN o.refused IS NOT NULL OR r.renews=0 OR i.tried_at>=? OR ${HALTED_BY('r',`i.tried_at+${RUN_ENDS}`)} OR ${TAKEN_BACK('r')} THEN 'renewal over' END
        FROM billing_item i JOIN plan_order r ON r.id=i.order_id JOIN plan_order o ON o.id=? WHERE i.id=? AND i.state='paid' AND o.covers_until=? AND NOT ${RESTORING} ON CONFLICT DO NOTHING`)
        .bind(nextDay(dayOf(o.charged),30),dayEnd(lastDayOf({...o,starts_at:until},o.charged)),dayEnd(nextDay(dayOf(until-1),OPEN)),o.id,o.charge,until).run()).meta.changes>0||found;
    }
  }
}

/**
 * Has the module send nothing more for a later year once its renewal is over: it keeps a request that got no answer, and would send it again for 20 hours. It can't be undone, so only what is
 * written down as over counts, and that is for good. A call that is on its way at that moment can still go through, and that money goes back whole (acceptYear). `of`: an account, the order it
 * began with, or null for all. What may be sent again comes first; three such years at most are under way (ASKED), so five are enough for one run.
 */
export async function callOffYears(env:Env,of:string|null,now:number):Promise<void>{
  const billing=billingOf(env);if(!billing)return;
  const {results}=await db(env).prepare(`SELECT n.id FROM plan_order n JOIN plan_order r ON r.id=n.first_order LEFT JOIN billing_item i ON i.id=n.id WHERE (?1 IS NULL OR n.account=?1 OR n.first_order=?1) AND n.paid_at IS NULL
    AND (r.renew_ended_at IS NOT NULL OR n.ended_at IS NOT NULL) AND i.state IS NOT 'paid' AND NOT ${OFF('n.id')} ORDER BY i.state IN ('asking','unknown') DESC,n.rowid LIMIT 5`).bind(of).all<{id:string}>();
  for(const {id} of results)await callOff(billing,id,now);
}
/** SQL: the module sends nothing more for this row. */
const OFF=(id:string)=>`EXISTS (SELECT 1 FROM billing_off x WHERE x.id=${id})`;

/** A year that was asked for and isn't paid: what its charge came to, as the module has it. */
function goOn(run:Run,n:Next):Work{
  const {env,billing,said,now}=run,d=db(env),late=now>=n.old_until,last=dayOf(n.old_until-1),end=(why:Why)=>endYear(env,n,why,now,n);
  if(n.state==='paid')return ()=>acceptYear(env,n,now);
  // Nobody sends it again, and no call can be on its way any more (PAYING): it never reached Stripe.
  if(n.state==='unknown'&&n.off&&n.halted&&n.tried_at!<=now-FREE_AFTER)return ()=>end('cancelled');
  if(n.state==='asking'||n.state==='unknown'||n.state==='pending'){
    if(now>=Math.max(n.open_until!,n.old_until))return ()=>end('no answer');
    // Each is looked for by itself. The module's look for all of them stops at the first one that Stripe doesn't answer for, and the others would wait behind it.
    return run.looks&&billing&&!n.halted&&(n.looked_at??0)<=now-LOOK?async()=>{if(await stillOn(run,n,null,null,now-LOOK))await look(billing,n.id,now);}:null;
  }
  // A run has just gone to have it charged, and may be held up on the way there: nobody knows yet.
  if(n.asked_at!==null&&now-n.asked_at<RUN_ENDS&&(n.state===null||n.tried_at!<n.asked_at))return null;
  const again=n.state==='failed'?tryAgain(n.tried_at!,last,now):null;
  // On the last day it is too late for a first charge: declined, it would have no second try.
  const finished=n.halted||late||n.state==='failed'&&n.attempt!>1||n.state!=='failed'&&(n.attempt??1)===1&&dayOf(now)>=last;
  // If a message we missed has moved the last day since, the charge has moved with it: it waits for its new day, and for a reminder that names it.
  const ready=finished?'now':before(run,{...n,id:n.prior!,covers_until:n.old_until,root:n.first_order!},why=>()=>end(why));
  // Known by now: nothing was taken. So the old year ends on its own day, and its place among those under way is free.
  const known=n.open_until!>now&&(n.state===null?ready!=='now'&&d.prepare('UPDATE plan_order SET open_until=?1 WHERE id=?2 AND paid_at IS NULL AND asked_at IS ?3 AND NOT EXISTS (SELECT 1 FROM billing_item i WHERE i.id=plan_order.id)').bind(now,n.id,n.asked_at):d.prepare('UPDATE plan_order SET open_until=? WHERE id=? AND paid_at IS NULL AND EXISTS (SELECT 1 FROM billing_item i WHERE i.id=plan_order.id AND i.state=? AND i.attempt=?) AND asked_at IS ?').bind(now,n.id,n.state,n.attempt,n.asked_at));
  // It names the day of the second try. While it hasn't gone out, a day that has moved is put right in it; after that the reminder says that its day replaces the earlier one.
  const news=again===null||finished?'':MESSAGES[n.language].renewal.declined(dollars(n.price),again,last),sent=said.get(declinedKey(n));
  // Only while all that this run read of his plans is still the same, and he is covered: the second try may have been made meanwhile.
  const same=()=>[`${STATE('?')} IS ? AND EXISTS (SELECT 1 FROM plan_order p WHERE p.id=? AND p.covers_until>${soon(now)})`,n.account,n.stands,n.prior] as const;
  const tell=news!==''&&(!sent?()=>message(env,declinedKey(n),n.account,news,now,...same()):sent.words!==news&&(()=>reword(env,declinedKey(n),sent.words,news,now,...same())));
  const wait=!billing||again!==null&&now<morning(again)||n.state==='unsent'&&now<n.tried_at!+HOUR,waits=waitsFor(env,n,n.old_until),first=[tell,known&&(()=>known)].filter(q=>q!==false),write=()=>d.batch(first.map(q=>q()));
  if(ready!=='now')return first.length||ready?async()=>{if(first.length)await write();await ready?.();}:null;
  if(!finished&&!wait&&waits&&waits!=='price'&&!said.has(waits.key))first.push(()=>forGraham(env,waits.key,waits.words,now));
  if(!finished&&(wait||waits!==null&&waits!=='price'))return first.length?write:null;
  return async()=>{
    if(first.length)await write();
    if(finished)return end(n.halted?'cancelled':n.state==='failed'?'declined':'not charged');
    if(waits==='price')return end('price');
    await take(run,n,n.state==='failed'?2:n.attempt??1,dayEnd(nextDay(last,OPEN)),n.old_until,n.open_until!>now);
  };
}
/**
 * The charge went through. It covers from the end of the year before, or it is refused, by the one statement that takes it, and goes back whole (payBack in plans.ts): he had cancelled
 * before we heard of the payment, we had ended the service, or the days in which it could still have been taken were over; or the account is gone. The module dates a payment with the time at
 * which its run began, and a run lasts RUN_ENDS at most: a stop in that time counts as the earlier one, for that is when the money goes back. A cancel marks a year that is paid already
 * (`kept`, cancelRenewal), and is then no reason against it; every other one still is. What comes later doesn't touch a year that he had paid. A restore can bring our row back from before its last try: the module then
 * knows of a try that this row never asked for. Such a year is made again like one that is gone.
 */
export async function acceptYear(env:Env,n:Order,now:number):Promise<void>{
  const row=await db(env).prepare("SELECT p.covers_until,(SELECT MIN(at) FROM billing_news WHERE row_id=?1 AND what='paid') AS at,EXISTS (SELECT 1 FROM billing_item i WHERE i.id=?1 AND i.tried_at>COALESCE(?3,0)) AS older FROM plan_order p WHERE p.id=?2").bind(n.id,n.prior,n.looked_at).first<{covers_until:number;at:number|null;older:number}>();
  if(row?.at==null)return;
  if(row.older){await db(env).prepare('DELETE FROM plan_order WHERE id=? AND paid_at IS NULL AND looked_at IS ?').bind(n.id,n.looked_at).run();return findYears(env,n.account,now,()=>true);}
  await db(env).prepare(`UPDATE plan_order AS o SET paid_at=?1,starts_at=?2,covers_until=?3,refund_until=?4,open_until=MIN(o.open_until,?1),refused=CASE WHEN NOT EXISTS (SELECT 1 FROM users u WHERE u.id=o.account) THEN 'account closed' WHEN EXISTS (SELECT 1 FROM plan_stop s WHERE s.at<=?6) THEN 'stopped'
      WHEN o.ended_at IS NOT NULL OR ?1>=MAX(?2,o.open_until) OR EXISTS (SELECT 1 FROM plan_order r WHERE r.id=o.first_order AND ${HALTED_BY('r','?6','o.kept')}) THEN 'renewal over' END WHERE id=?5 AND paid_at IS NULL`)
    .bind(row.at,row.covers_until,dayEnd(lastDayOf({...n,starts_at:row.covers_until},row.at)),nextDay(dayOf(row.at),30),n.id,row.at+RUN_ENDS).run();
}

// ---- what he and Graham read --------------------------------------------------------------
/** SQL: the plan still renews after the order `id`, whose last day is still that one, and the next year is neither paid nor over. */
const AWAITS=(id:string,until:string)=>`EXISTS (SELECT 1 FROM plan_order o JOIN plan_order r ON r.id=COALESCE(o.first_order,o.id) WHERE o.id=${id} AND o.covers_until=${until} AND ${RENEWS} AND NOT EXISTS (SELECT 1 FROM plan_order n WHERE n.prior=o.id AND (n.paid_at IS NOT NULL OR n.ended_at IS NOT NULL)))`;
/** The reminder, until his mail service took it. An answer that stays open is no acceptance, and no second letter goes out. */
async function remind(env:Env,o:Year,key:string,day:string,last:string,now:number):Promise<void>{
  const d=db(env),until=lastDayOf({...o,starts_at:o.covers_until},0),copy=MESSAGES[o.language].renewal;
  // He may have a letter with an earlier day already: a message we missed has moved it since.
  await d.prepare(`INSERT OR IGNORE INTO plan_message(key,account,words,at) SELECT ?1,?2,?3||CASE WHEN EXISTS (SELECT 1 FROM plan_message m WHERE m.key LIKE ?4 AND m.key<>?1 AND m.told_at IS NOT NULL) THEN ?5 ELSE '' END,?6 WHERE EXISTS (SELECT 1 FROM users WHERE id=?2) AND ${AWAITS('?7','?8')}`)
    .bind(key,o.account,copy.reminder(dollars(o.price),day,last,until),o.id+':reminder:%',' '+copy.moved(day),now,o.id,o.covers_until).run();
  if(!mailOn(env))return;
  const mine=await d.prepare(`UPDATE plan_message SET tries=tries+1,tried_at=?1 WHERE key=?2 AND told_at IS NULL AND mail IS NULL AND (tried_at IS NULL OR tried_at<=?1-?3) AND ${AWAITS('?4','?5')} RETURNING tries,words`)
    .bind(now,key,AGAIN,o.id,o.covers_until).first<{tries:number;words:string}>();
  if(!mine)return;
  const link=await cancelLink(env,o.root,o.language,o.covers_until!);
  if((await letter(env,key,mine.tries,{owner:o.account,subject:copy.subject,body:`${mine.words}\n\n${copy.stop}\n${link}`})).status==='accepted')await d.prepare('UPDATE plan_message SET told_at=? WHERE key=?').bind(Math.max(now,Date.now()),key).run();
}
const GRAHAM:Partial<Record<Why,(price:string)=>string>>={
  'no reminder':price=>`A yearly plan does not renew: no reminder was accepted 15 days before its charge. Nothing is charged (${price}). He has been told that it ends.`,
  price:price=>`A yearly plan does not renew: he agreed to ${price}, and the setting has another price. Nothing is charged. A new price needs a new yes from him.`,
  'no answer':price=>`Stripe has not said for three days after the last day of a yearly plan whether its card was charged ${price}. The plan has ended. If the money turns up it is sent back.`,
  'no card':price=>`A yearly plan does not renew: Stripe's module has no saved card for it. Nothing is charged (${price}).`,
  'not charged':price=>`A yearly plan ended without a charge of ${price}: it could not be asked for in time. Look at why.`,
};
/** SQL: a payment for a later year of the order `o` is with the module or on its way there, and may still go through. What was called off before anything was sent, or after it was declined, can't. One that went through already is his: acceptYear is about to write it down.
 * `unknown`: Stripe was asked 20 hours after the last call and has nothing. Called off, nobody sends it again, and after FREE_AFTER no call can be on its way. The module goes on reading it. */
export const PAYING=(o:string,now:number)=>`EXISTS (SELECT 1 FROM plan_order n LEFT JOIN billing_item i ON i.id=n.id WHERE n.first_order=${o}.id AND n.paid_at IS NULL AND (i.state IN ('asking','pending') OR i.state='unknown' AND NOT (${OFF('n.id')} AND i.tried_at<=${now-FREE_AFTER}) OR n.ended_at IS NULL AND NOT ${OFF('n.id')} AND n.asked_at>${now-RUN_ENDS} AND (i.id IS NULL OR i.state<>'paid' AND i.tried_at<n.asked_at)))`;
export const isPaying=async(env:Env,order:string,now:number):Promise<boolean>=>(await db(env).prepare(`SELECT ${PAYING('o',now)} AS x FROM plan_order o WHERE o.id=?`).bind(order).first<{x:number}>())?.x===1;
/** The same for whatever plan the account has. */
export const isPayingFor=async(env:Env,account:string,now:number):Promise<boolean>=>(await db(env).prepare(`SELECT EXISTS (SELECT 1 FROM plan_order o WHERE o.account=? AND ${PAYING('o',now)}) AS x`).bind(account).first<{x:number}>())?.x===1;
/** One message when it is over, and one to Graham where he has to know. After a change for one account, one that WAITS gets the words that are true now. `key`: only this one, which is about to be sent; the answer is what it has to say now. A refund, the end of the service and a closed account have messages of their own. */
export async function renewalOver(env:Env,account:string|null,now:number,key:string|null=null):Promise<Now|null>{
  let said:Now|null=null;
  const {results}=await db(env).prepare(`SELECT o.*,${PAYING('o',now)} AS paying,${STATE('o.account')} AS state,m.key AS written,m.words AS was FROM plan_order o LEFT JOIN plan_message m ON m.key IN (o.id||':renewal',o.id||':renewal:again')
    WHERE (?1 IS NULL OR o.account=?1) AND o.renew_ended_at IS NOT NULL AND o.renew_ended_why NOT IN ('refund','service ended','account closed') AND o.account NOT LIKE 'closed-%' AND CASE WHEN ?2 IS NULL THEN m.key IS NULL OR ?1 IS NOT NULL AND ${WAITS('m',now)} ELSE o.id=substr(?2,1,36) AND m.key=?2 END LIMIT 25`).bind(account,key).all<Order&{paying:number;state:string;written:string|null;was:string|null}>();
  for(const o of results){
    const why=o.renew_ended_why as Exclude<Why,'refund'|'service ended'|'account closed'>,{covered}=await coverageOf(env,o.account,soon(now)),graham=GRAHAM[why]?.(dollars(o.price)),words=MESSAGES[o.language].renewal.over[why](covered?.last??null,o.paying===1);
    const only=[`${STATE('?')} IS ?`,o.account,o.state] as const;
    said={words,state:o.state};
    if(o.written!==null){if(o.was!==words)await reword(env,o.written,o.was!,words,now,...only).run();continue;}
    await db(env).batch([message(env,o.id+':renewal'+(why==='cancelled'||why==='chargeback'?'':':again'),o.account,words,now,...only),...graham?[forGraham(env,o.id+':renewal-over',graham,now)]:[]]);
  }
  return key===null?null:said;
}

// ---- cancelling ---------------------------------------------------------------------------
/**
 * Written down once; the cover goes on to its last day. In one step with it, a next year that the module has as paid at this moment is marked, and this cancel doesn't send it back: what is paid from here on goes back. So the
 * database comes first here, then the module, and the log outside it, which may take seconds, last. If it doesn't take the cancel, or the run stops in between, the cancel counts and the timer notes it.
 * False: there was nothing to cancel any more.
 */
export async function cancelRenewal(env:Env,order:string,now:number):Promise<boolean>{
  const d=db(env),[,done]=await d.batch([
    d.prepare(`UPDATE plan_order AS n SET kept=1 WHERE n.first_order=? AND n.paid_at IS NULL AND n.ended_at IS NULL AND EXISTS (SELECT 1 FROM billing_item i WHERE i.id=n.id AND i.state='paid') AND EXISTS (SELECT 1 FROM plan_order r WHERE r.id=n.first_order AND NOT ${HALTED('r')})`).bind(order),
    d.prepare(`UPDATE plan_order SET renew_ended_at=?,renew_ended_why='cancelled' WHERE id=? AND renews=1 AND renew_ended_at IS NULL AND paid_at IS NOT NULL AND NOT ${HALTED('plan_order')}`).bind(now,order)]);
  if(!done!.meta.changes)return false;
  // The timer does it if this fails.
  try{await callOffYears(env,order,now);}catch{console.error(JSON.stringify({event:'plan_call_off_failed'}));}
  if(await noteStop(env,'plan:'+order,now))await d.prepare('UPDATE plan_order SET renew_noted_at=? WHERE id=?').bind(now,order).run();
  return true;
}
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

// ---- what a restore must not undo ---------------------------------------------------------
/** Notes a stop outside the database, once it stands in the database: one that never happened must not come back after a restore. The timer notes what a run left (noteStops). `plan:` and our order id, or `service:` and when cover ends. Nothing else is in it. False: the log didn't take it. */
export async function noteStop(env:Env,who:string,at:number):Promise<boolean>{
  if(plugs.noteStop===null)return false;
  went(env);try{return await inTime(plugs.noteStop(env,{who,at}));}catch{return false;}
}
/** His account has closed, and a renewal ended with it. `closed`: the id under which its records stay. */
export async function noteClosed(env:Env,closed:string,now:number):Promise<void>{
  const {results}=await db(env).prepare("SELECT id,renew_ended_at AS at FROM plan_order WHERE account=? AND renew_ended_why='account closed' AND renew_noted_at IS NULL AND paid_at IS NOT NULL").bind(closed).all<{id:string;at:number}>();
  for(const {id,at} of results)if(await noteStop(env,'plan:'+id,at))await db(env).prepare('UPDATE plan_order SET renew_noted_at=? WHERE id=?').bind(now,id).run();
}
/** The timer: what the log hasn't taken yet. A refund and a chargeback come back from Stripe and need no note. In no order, and after three that failed it stops: the log may be gone, and one that it never takes holds up no other. */
export async function noteStops(env:Env,now:number,room:Room):Promise<void>{
  if(!plugs.noteStop)return;
  const {results}=await db(env).prepare(`SELECT * FROM (SELECT 'plan:'||id AS who,renew_ended_at AS at FROM plan_order WHERE renew_ended_at IS NOT NULL AND renew_noted_at IS NULL AND paid_at IS NOT NULL AND renew_ended_why NOT IN ('refund','chargeback','service ended')
    UNION ALL SELECT 'service:'||ends_at,at FROM plan_stop WHERE noted_at IS NULL) ORDER BY random() LIMIT 25`).all<{who:string;at:number}>();
  let failed=0;
  for(const {who,at} of results){
    if(failed===3||!room())return;
    if(!await noteStop(env,who,at)){failed++;await forGraham(env,'not-noted:'+who,`${who.startsWith('plan:')?'The end of a renewal':'The end of the service'} could not be noted outside the database. It counts, and we try again every quarter hour. If the database is put back before that worked, enter it again by hand: ${who}, ${ISO(at)}.`,now).run();continue;}
    await (who.startsWith('plan:')?db(env).prepare('UPDATE plan_order SET renew_noted_at=? WHERE id=?').bind(now,who.slice(5)):db(env).prepare('UPDATE plan_stop SET noted_at=? WHERE ends_at=? AND noted_at IS NULL').bind(now,Number(who.slice(8)))).run();
  }
}
/** What a note of the log is about, or null for one that isn't ours. */
export const noteOf=(who:string):{order?:string;ends?:string}|null=>{
  const order=/^plan:([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/.exec(who)?.[1],ends=/^service:(\d{12,14})$/.exec(who)?.[1];
  return order||ends?{order,ends}:null;
};
/**
 * After a restore, for each note in the log since the copy, while the module still stands still: makes that stop again, as of its own time. Safe to call twice. It throws for a note that
 * isn't ours. An order that the copy doesn't have can't renew.
 */
export async function stopAgain(env:Env,who:string,at:number):Promise<void>{
  const {order,ends}=noteOf(who)??{};
  if(order)await db(env).prepare("UPDATE plan_order SET renew_ended_at=MIN(COALESCE(renew_ended_at,?1),?1),renew_ended_why=COALESCE(renew_ended_why,'cancelled'),renew_noted_at=?1 WHERE id=?2 AND renews=1").bind(at,order).run();
  else if(ends)await db(env).prepare("INSERT INTO plan_stop(id,at,ends_at,reason,by_admin,noted_at) SELECT ?1,?2,?3,'Made again after a restore.','restore',?2 WHERE NOT EXISTS (SELECT 1 FROM plan_stop WHERE ends_at=?3)").bind(who,at,Number(ends)).run();
  else throw new Error('that is no note of a plan');
}
