// Buying a plan and what comes after it (K-12), pages that work without JavaScript, for the signed-in buyer and nobody else:
//   GET  /plan/join?plan=&trip=   what he agrees to, two unticked boxes and the question about an account from before 2027
//   POST /plan/pay                stores what he agreed to, holds a place and leads to Stripe's page
//   GET  /plan/done, /plan/back   where Stripe's page sends him: the first one reads the payment from Stripe, whatever the address says
//   GET  /plan                    his plan: until when, each receipt, the messages about it
//   GET  /plan/refund?order=, POST /plan/refund   the full price back, two taps
//   POST /plan/seat               "Full for now": an address to write to when a place is free (server/port-news.ts)
//   POST /api/stripe/webhook      Stripe's calls, checked by their signature
//   POST /api/plans/end           an admin ends the service, with a date and a reason
// Nothing here believes the browser: plan, price and account come from the setting, the trip's offer and the session.
import {Hono} from 'hono';
import type {Context} from 'hono';
import {html,pageLanguage} from '../advisor/pages/render.ts';
import type {Html} from '../advisor/pages/render.ts';
import {relyingParty} from '../auth.ts';
import {origins} from '../config.ts';
import {dayOf,daysBetween,lastDayOf} from '../coverage.ts';
import {CALLER_LIMIT,cleanEmail,LINK_SECONDS} from '../email-sign-in.ts';
import {emailSender} from '../email.ts';
import {clientIP} from '../edge-cache.ts';
import {RateLimited} from '../errors.ts';
import {body,budget,hash,json,requireOrigin} from '../http.ts';
import {adminUser,NOT_FOUND} from '../middleware/admin.ts';
import {signInPath} from '../middleware/context.ts';
import {rateLimit} from '../middleware/rate-limit.ts';
import {answered,ownTrip,personAndOffer} from '../offer.ts';
import {OFFER_COPY} from '../offer-copy.ts';
import {buy,canBuy,lookAt,mine,onSale,planWebhook,refundAll,stopService} from '../plans.ts';
import type {Mine} from '../plans.ts';
import {PLAN_COPY,VERSION} from '../plan-copy.ts';
import type {Deal,PlanCopy} from '../plan-copy.ts';
import {askNews,SEAT} from '../port-news.ts';
import type {Plan,Sale} from '../sale.ts';
import {termsAccepted} from '../terms.ts';
import {fullPage} from './full-page.ts';
import {guarded,home,show} from './offer.ts';
import {fromThisSite} from './trip-page.ts';
import {waitUntil} from './util.ts';
import type {AppEnv} from '../env.ts';
import type {TripRow} from '../types.ts';

export const planPages=new Hono<AppEnv>();
type C=Context<AppEnv>;
const PACIFIC='America/Los_Angeles',TRIP_ID=/^[\w-]{1,64}$/;
const languageOf=(c:C)=>pageLanguage(new URL(c.req.url),c.req.header('Accept-Language'));
const wordsOf=(c:C):PlanCopy=>PLAN_COPY[languageOf(c)];
const query=(c:C,more:Record<string,string>={})=>'?'+new URLSearchParams({...more,lang:languageOf(c)}).toString();
const money=(cents:number,c:C)=>new Intl.NumberFormat(OFFER_COPY[languageOf(c)].locale,{style:'currency',currency:'USD',minimumFractionDigits:cents%100?2:0}).format(cents/100);
const plain=(c:C,title:string,text:string,more:Html|string='',status=200)=>show(c,title,html`<p>${text}</p>${more}${home(OFFER_COPY[languageOf(c)])}`,status);
const posted=async(c:C):Promise<Record<string,unknown>>=>Number(c.req.header('content-length')??0)<=2048?await c.req.parseBody().catch(()=>({})):{};
const refused=(c:C)=>{const copy=OFFER_COPY[languageOf(c)];return show(c,copy.refused,html`<p>${copy.refusedText}</p>`,403);};

planPages.post('/api/stripe/webhook',c=>planWebhook(c.env,c.req.raw,Date.now()));
planPages.post('/api/plans/end',async c=>{
  const by=await adminUser(c);if(!by)return NOT_FOUND();
  requireOrigin(c.req.raw,c.var.extraOrigins);
  const input=await body(c.req.raw,2048),text=(v:unknown)=>typeof v==='string'?v:null;
  // Exactly one of the two: a date, or at once with its case.
  if((input.last_day===undefined)===(input.at_once===undefined)||input.at_once!==undefined&&input.at_once!==true)return json({error:'send last_day, or at_once with its case'},400);
  const done=await stopService(c.env,{lastDay:input.at_once?null:text(input.last_day)??'',caseName:text(input.case),reason:text(input.reason)??'',by},Date.now());
  return 'error' in done?json(done,400):json({sales:'stopped',last_day:dayOf(done.endsAt-1),ends_at:new Date(done.endsAt).toISOString()});
});

for(const path of ['/plan','/plan/*'])planPages.use(path,rateLimit('PUBLIC_LIMITER','plan'),async(c,next)=>{
  c.set('sealed',true);   // forms to ourselves only, no referrer
  await next();
});
/** The signed-in account, or the page that asks him to sign in. */
async function account(c:C):Promise<string|Response>{
  const who=await c.var.identify();if(who)return who.id;
  const copy=OFFER_COPY[languageOf(c)],path=signInPath(c.var.identityProvider);
  return show(c,copy.signIn,html`<p>${copy.signInText}</p>${path?html`<p><a class="button" href="${path}">${copy.signInLink}</a></p>`:''}`,401);
}

// ---- the consent page -------------------------------------------------------------------
interface Asked {owner:string;trip:TripRow;plan:Plan;sale:Sale;deal:Deal}
/** Who asks for what: a trip of his that has an offer, a plan of that offer, the pass only after "Not now", and an account with its terms ticked that may buy. */
async function asked(c:C,tripId:unknown,name:unknown,now:number):Promise<Asked|Response>{
  const owner=await account(c);if(typeof owner!=='string')return owner;
  const none=()=>{const copy=OFFER_COPY[languageOf(c)];return plain(c,copy.none,copy.noneText,'',404);};
  const trip=typeof tripId==='string'&&TRIP_ID.test(tripId)?await ownTrip(c.env,owner,tripId):null,sale=await onSale(c.env,now);
  if(!trip||!sale||!await termsAccepted(c.env,owner))return none();
  const offer=await personAndOffer(c.env,trip,now);if(!offer)return none();
  const plan=name===offer.main.plan?offer.main:offer.pass&&name===offer.pass.plan&&await answered(c.env,trip)?offer.pass:null;
  if(!plan||plan.plan==='annual')return none();
  if(!await canBuy(c.env,owner,now))return plain(c,wordsOf(c).notForYou,wordsOf(c).notForYouText,html`<p><a href="/plan${query(c)}">${wordsOf(c).manage}</a></p>`,409);
  return {owner,trip,plan,sale,deal:{plan:plan.plan,price:money(Math.round(plan.price*100),c),day:typeof plan.ends==='string'?plan.ends:null,days:typeof plan.ends==='number'?plan.ends:null,refundUntil:sale.refundUntil}};
}
/** Everything he agrees to, as it stands on the page, and a mark of it: a page that was opened before the price changed can't buy at the new one. */
async function agreement(c:C,deal:Deal):Promise<{lines:string[];words:string;mark:string}>{
  const copy=wordsOf(c),lines=copy.consent(deal),words=[...lines,'[x] '+copy.agree,`${copy.before} [x] ${copy.none}`].join('\n');
  return {lines,words,mark:(await hash(VERSION+words)).slice(0,24)};
}
async function consentPage(c:C,{trip,plan,deal}:Asked,problem='',status=200):Promise<Response>{
  const copy=wordsOf(c),{lines,mark}=await agreement(c,deal),signIn=signInPath(c.var.identityProvider);
  return show(c,copy.join[deal.plan],html`${problem?html`<p role="alert"><strong>${problem}</strong></p>`:''}
<ul>${lines.map(line=>html`<li>${line}</li>`)}</ul>
<h2>${copy.before}</h2>
<p>${copy.beforeText}${signIn?html` <a href="${signIn}">${copy.beforeLink}</a>`:''}</p>
<form method="post" action="/plan/pay${query(c)}">
<input type="hidden" name="trip" value="${trip.id}"><input type="hidden" name="plan" value="${plan.plan}"><input type="hidden" name="seen" value="${mark}">
<label class="trip-check"><input type="checkbox" name="new" value="yes" required><span>${copy.none}</span></label>
<label class="trip-check"><input type="checkbox" name="agree" value="yes" required><span>${copy.agree}</span></label>
<p><button type="submit">${copy.pay}</button></p></form>
<p><a href="/offer${query(c,{trip:trip.id})}">${copy.back}</a></p>`,status);
}
planPages.get('/plan/join',guarded(async c=>{
  const now=Date.now(),found=await asked(c,c.req.query('trip'),c.req.query('plan'),now);
  return found instanceof Response?found:await freeNow(c,found,now)??consentPage(c,found);
}));
async function freeNow(c:C,{trip}:Asked,now:number):Promise<Response|null>{
  const offer=await personAndOffer(c.env,trip,now);return offer?.full?fullPage(c):null;
}
planPages.post('/plan/pay',guarded(async c=>{
  if(!fromThisSite(c.req.raw,c.var.extraOrigins))return refused(c);
  const now=Date.now(),form=await posted(c),found=await asked(c,form.trip,form.plan,now);if(found instanceof Response)return found;
  const copy=wordsOf(c),{words,mark}=await agreement(c,found.deal);
  if(form.seen!==mark)return consentPage(c,found,copy.changed,409);
  if(form.agree!=='yes'||form.new!=='yes')return consentPage(c,found,copy.tick,400);
  const {origin}=relyingParty(new URL(c.req.url),new Set([...origins,...c.var.extraOrigins]));
  const got=await buy(c.env,origin,found.owner,found.plan,found.sale,{version:VERSION,words,language:languageOf(c)},now);
  if(got.state==='open'){
    // A form of ours may lead nowhere else (its policy), so the last step to Stripe is a link.
    const time=new Intl.DateTimeFormat(OFFER_COPY[languageOf(c)].locale,{timeStyle:'short',timeZone:PACIFIC}).format(got.until);
    return show(c,copy.held,html`<p>${copy.heldText(time)}</p><p><a class="button" href="${got.url}" rel="noreferrer">${copy.stripe}</a></p>`);
  }
  if(got.state==='look')return new Response(null,{status:303,headers:{Location:'/plan/done'+query(c,{order:got.order}),'Cache-Control':'private, no-store'}});
  if(got.state==='full')return fullPage(c);
  if(got.state==='later')return plain(c,copy.later,copy.laterText,'',503);
  return plain(c,copy.notForYou,copy.notForYouText,html`<p><a href="/plan${query(c)}">${copy.manage}</a></p>`,409);
}));

// ---- "Full for now" -----------------------------------------------------------------------
planPages.post('/plan/seat',guarded(async c=>{
  if(!fromThisSite(c.req.raw,c.var.extraOrigins))return refused(c);
  const send=emailSender(c.env),{seat}=wordsOf(c);
  if(!send||!await onSale(c.env,Date.now())){const copy=OFFER_COPY[languageOf(c)];return plain(c,copy.none,copy.noneText,'',404);}
  try{await budget(c.env,'port-news:'+clientIP(c.req.raw),CALLER_LIMIT,LINK_SECONDS);}catch(error){if(error instanceof RateLimited)return plain(c,seat.sent,seat.sentText);throw error;}
  let email:string;try{email=cleanEmail((await posted(c)).email);}catch{return fullPage(c,seat.wrong);}
  const {origin}=relyingParty(new URL(c.req.url),new Set([...origins,...c.var.extraOrigins])),letter=await askNews(c.env,email,SEAT,origin,languageOf(c),Date.now());
  const sending=letter?send.send(letter).catch(()=>{console.error('Port news letter could not be sent');}):Promise.resolve(),context=waitUntil(c);
  if(context)context.waitUntil(sending);else await sending;
  return plain(c,seat.sent,seat.sentText);
}));

// ---- his plan ------------------------------------------------------------------------------
const long=(ms:number)=>dayOf(ms);
function receipts(c:C,{covered,orders,endsOn,notes}:Mine):Html{
  const copy=wordsOf(c),his=orders.find(o=>o.id===covered?.order),bought=his?lastDayOf(his,his.paid_at!):'',days=his&&covered!.last===dayOf(his.covers_until!-1)?daysBetween(bought,covered!.last):0;
  return html`<p>${covered?copy.covered(covered.last):copy.noPlan}${days>0?' '+copy.given(days):''}</p>${his&&endsOn===covered!.last?html`<p><strong>${copy.ends(endsOn,bought>endsOn)}</strong></p>`:''}
${orders.map(o=>html`<section class="gap"><h2>${copy.receipt}: ${copy.name[o.plan]}</h2>
<p>${copy.paid(money(o.price,c),long(o.paid_at!))}. ${copy.never}</p>${o.refunded?html`<p>${copy.returned(money(o.refunded,c))}</p>`:''}${o.disputed?html`<p>${copy.disputed}</p>`:''}
${o.refundable?html`<p><a class="button" href="/plan/refund${query(c,{order:o.id})}">${copy.refundLink(money(o.price-(o.ended_why==='service ended'?o.refunded:0),c))}</a></p><p class="small">${copy.refundUntil(o.refund_until)}</p>`:!o.refunded&&!o.refused&&!o.disputed&&!o.refund_all_at?html`<p class="small">${copy.refundLate}</p>`:''}
<p class="small">${copy.number}: ${o.id}</p></section>`)}
${notes.length?html`<h2>${copy.notes}</h2><ul>${notes.map(n=>html`<li>${n.words}</li>`)}</ul>`:''}`;
}
planPages.get('/plan',guarded(async c=>{
  const owner=await account(c);if(typeof owner!=='string')return owner;
  return show(c,wordsOf(c).title,html`${receipts(c,await mine(c.env,owner,Date.now()))}${home(OFFER_COPY[languageOf(c)])}`);
}));
const ORDER=/^[0-9a-f-]{36}$/;
planPages.get('/plan/done',guarded(async c=>{
  const owner=await account(c);if(typeof owner!=='string')return owner;
  const now=Date.now(),copy=wordsOf(c),id=c.req.query('order')??'',found=ORDER.test(id)?await lookAt(c.env,owner,id,now):null;
  if(!found){const words=OFFER_COPY[languageOf(c)];return plain(c,words.none,words.noneText,'',404);}
  // Not paid as far as Stripe says: still on its way, or he never paid.
  if(found.order.paid_at===null&&found.state!=='late')return found.state==='expired'||found.state==='failed'?plain(c,copy.cancelled,copy.laterText,html`<p><a href="/plan${query(c)}">${copy.manage}</a></p>`)
    :plain(c,copy.checking,copy.checkingText,html`<p><a class="button" href="/plan/done${query(c,{order:id})}">${copy.manage}</a></p>`);
  return show(c,copy.title,html`${receipts(c,await mine(c.env,owner,now))}${home(OFFER_COPY[languageOf(c)])}`);
}));
planPages.get('/plan/back',guarded(async c=>plain(c,wordsOf(c).cancelled,wordsOf(c).cancelledText,html`<p><a href="/plan${query(c)}">${wordsOf(c).manage}</a></p>`)));
planPages.get('/plan/refund',guarded(async c=>{
  const owner=await account(c);if(typeof owner!=='string')return owner;
  const copy=wordsOf(c),order=(await mine(c.env,owner,Date.now())).orders.find(o=>o.id===c.req.query('order'));
  if(!order?.refundable)return plain(c,copy.title,copy.refundLate,html`<p><a href="/plan${query(c)}">${copy.manage}</a></p>`,404);
  const price=money(order.price-order.refunded,c);
  return show(c,copy.refundTitle,html`<p>${copy.refundText(price)}</p>
<form method="post" action="/plan/refund${query(c)}"><input type="hidden" name="order" value="${order.id}"><p><button type="submit">${copy.refundGo(price)}</button></p></form>
<p><a href="/plan${query(c)}">${copy.keep}</a></p>`);
}));
planPages.post('/plan/refund',guarded(async c=>{
  if(!fromThisSite(c.req.raw,c.var.extraOrigins))return refused(c);
  const owner=await account(c);if(typeof owner!=='string')return owner;
  const id=String((await posted(c)).order??'');
  if(ORDER.test(id))await refundAll(c.env,owner,id,Date.now());
  // The same page after the first tap and after a second one: what is true now.
  return new Response(null,{status:303,headers:{Location:'/plan'+query(c),'Cache-Control':'private, no-store'}});
}));
