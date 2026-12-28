// Buying a plan and what comes after it (K-12), pages that work without JavaScript, for the signed-in buyer and nobody else:
//   GET  /plan/join?plan=&trip=   what he agrees to, two unticked boxes and the question about an account from before 2027
//   POST /plan/pay                stores what he agreed to, holds a place and leads to Stripe's page
//   GET  /plan/done, /plan/back   where Stripe's page sends him: the first one reads the payment from Stripe, whatever the address says
//   GET  /plan                    his plan: until when, each receipt, the messages about it
//   GET  /plan/refund?order=, POST /plan/refund   the full price back, two taps
//   GET  /plan/cancel, POST /plan/cancel          the renewal of an annual plan, two taps; for somebody who isn't signed in it asks for his address
//   POST /plan/cancel/link        sends that address a link; the answer is the same for every address
//   GET, POST /plan/cancel/<token>                the page behind the link: only its button cancels
//   GET  /plan/again              where a message sends him to buy again
//   POST /plan/seat               "Full for now": an address to write to when a place is free (server/port-news.ts)
//   POST /api/stripe/webhook      Stripe's calls, checked by their signature
//   POST /api/plans/end           an admin ends the service, with a date and a reason
//   POST /api/plans/restored      an admin, after a restore of the database: first the stops noted since, then the reading of Stripe, call after call (docs/operations/runbooks/d1-restore.md)
// Nothing here believes the browser: plan, price and account come from the setting, the trip's offer and the session.
import {Hono} from 'hono';
import type {Context} from 'hono';
import {html,pageLanguage} from '../advisor/pages/render.ts';
import type {Html} from '../advisor/pages/render.ts';
import {relyingParty} from '../auth.ts';
import {origins} from '../config.ts';
import {plansOn} from '../cover.ts';
import {coverageOf,dayOf,daysBetween,lastDayOf} from '../coverage.ts';
import {ADDRESS_LIMIT,CALLER_LIMIT,cleanEmail,LINK_SECONDS} from '../email-sign-in.ts';
import {emailSender} from '../email.ts';
import {clientIP} from '../edge-cache.ts';
import {RateLimited} from '../errors.ts';
import {body,budget,db,hash,json,requireOrigin} from '../http.ts';
import {adminUser,NOT_FOUND} from '../middleware/admin.ts';
import {signInPath} from '../middleware/context.ts';
import {rateLimit} from '../middleware/rate-limit.ts';
import {answered,ownTrip,personAndOffer} from '../offer.ts';
import {OFFER_COPY} from '../offer-copy.ts';
import {buy,canBuy,lookAt,mailOn,mine,NOTES,onSale,planWebhook,refundAll,restorePlans,settlePlans,stopService} from '../plans.ts';
import type {Mine} from '../plans.ts';
import {cancelRenewal,chargeDay,isPaying,isPayingFor,linkOf,mailCancelLink,mayRenew,noteOf,renewingOf} from '../renewal.ts';
import {PLAN_COPY,VERSION} from '../plan-copy.ts';
import type {Deal,PlanCopy} from '../plan-copy.ts';
import {askNews,SEAT} from '../port-news.ts';
import type {Plan,Sale} from '../sale.ts';
import {termsAccepted} from '../terms.ts';
import {keepsCode,orderCode} from '../visits.ts';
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

// While there are no plans there is no page about one. The payment key stays set once something was sold, and so do the pages.
for(const path of ['/plan','/plan/*'])planPages.use(path,(c,next)=>{if(plansOn(c.env,Date.now()))return next();const copy=OFFER_COPY[languageOf(c)];return plain(c,copy.none,copy.noneText,'',404);});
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
planPages.post('/api/plans/restored',async c=>{
  if(!await adminUser(c))return NOT_FOUND();
  requireOrigin(c.req.raw,c.var.extraOrigins);
  const input=await body(c.req.raw,8192),now=Date.now(),to=typeof input.restored_to==='string'&&/^\d{4}-\d\d-\d\dT\d\d:\d\d(:\d\d(\.\d+)?)?Z$/.test(input.restored_to)?Date.parse(input.restored_to):NaN;
  if(!(to<now))return json({error:'send restored_to, a time in the past, in UTC with a Z at its end'},400);
  // Exactly one of the two steps.
  if((input.notes===undefined)===(input.read===undefined)||input.read!==undefined&&input.read!==true)return json({error:'send notes, a list that may be empty, or read: true'},400);
  const notes=(Array.isArray(input.notes)?input.notes:input.read?[]:[null]) as ({who?:unknown;at?:unknown}|null)[];
  if(notes.length>NOTES||!notes.every(n=>typeof n?.who==='string'&&Number.isSafeInteger(n.at)))return json({error:`notes is a list of at most ${NOTES}, each with who and at`},400);
  // Before anything is done: a cancel that is passed over would let its renewal be charged.
  const wrong=notes.findIndex(n=>!noteOf(n!.who as string));if(wrong>=0)return json({error:`note ${wrong+1} is not a note of the plans: ${(notes[wrong]!.who as string).slice(0,80)}. Nothing was done with this call.`},400);
  const done=await restorePlans(c.env,{to,notes:notes as {who:string;at:number}[],read:input.read===true},now);
  return 'error' in done?json(done,409):json(done);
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
  if(!plan)return none();
  if(!await canBuy(c.env,owner,now))return plain(c,wordsOf(c).notForYou,wordsOf(c).notForYouText,html`<p><a href="/plan${query(c)}">${wordsOf(c).manage}</a></p>`,409);
  const annual=plan.plan==='annual',last=annual?lastDayOf({covers_day:null,covers_days:null,covers_months:plan.ends as number,starts_at:null},now):null;
  return {owner,trip,plan,sale,deal:{plan:plan.plan,price:money(Math.round(plan.price*100),c),day:typeof plan.ends==='string'?plan.ends:null,days:!annual&&typeof plan.ends==='number'?plan.ends:null,refundUntil:sale.refundUntil,
    charge:last!==null&&await mayRenew(c.env,owner)?chargeDay(last):null}};
}
/** Everything he agrees to, as it stands on the page, and a mark of it: a page that was opened before the price changed can't buy at the new one. */
async function agreement(c:C,deal:Deal,ticked=false):Promise<{lines:string[];words:string;box:string|null;mark:string}>{
  const copy=wordsOf(c),lines=copy.consent(deal),box=deal.charge?copy.renew(deal.price,deal.charge):null,agreed=['[x] '+copy.agree,`${copy.before} [x] ${copy.none}`],words=(tick:string)=>[...lines,...box?[tick+box]:[],...agreed].join('\n');
  return {lines,words:words(ticked?'[x] ':'[ ] '),box,mark:(await hash(VERSION+words(''))).slice(0,24)};
}
async function consentPage(c:C,{trip,plan,deal}:Asked,problem='',status=200):Promise<Response>{
  const copy=wordsOf(c),{lines,box,mark}=await agreement(c,deal),signIn=signInPath(c.var.identityProvider);
  return show(c,copy.join[deal.plan],html`${problem?html`<p role="alert"><strong>${problem}</strong></p>`:''}
<ul>${lines.map(line=>html`<li>${line}</li>`)}</ul>
<h2>${copy.before}</h2>
<p>${copy.beforeText}${signIn?html` <a href="${signIn}">${copy.beforeLink}</a>`:''}</p>
<form method="post" action="/plan/pay${query(c)}">
<input type="hidden" name="trip" value="${trip.id}"><input type="hidden" name="plan" value="${plan.plan}"><input type="hidden" name="seen" value="${mark}">${keepsCode(c.env,c.req.raw)?html`<input type="hidden" name="code" value=""><script src="/plan/code.js" defer></script>`:''}
${box?html`<fieldset><legend>${copy.renewTitle}</legend><label class="trip-check"><input type="checkbox" name="renew" value="yes"><span>${box}</span></label></fieldset>
`:''}<label class="trip-check"><input type="checkbox" name="new" value="yes" required><span>${copy.none}</span></label>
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
  const copy=wordsOf(c),{words,box,mark}=await agreement(c,found.deal,form.renew==='yes');
  if(form.seen!==mark)return consentPage(c,found,copy.changed,409);
  if(form.agree!=='yes'||form.new!=='yes')return consentPage(c,found,copy.tick,400);
  const {origin}=relyingParty(new URL(c.req.url),new Set([...origins,...c.var.extraOrigins]));
  const got=await buy(c.env,origin,found.owner,found.plan,found.sale,{version:VERSION,words,language:languageOf(c),renew:form.renew==='yes'?box:null,source:orderCode(c.env,c.req.raw,form.code)},now);
  if(got.state==='open'){
    // A form of ours may lead nowhere else (its policy), so the last step to Stripe is a link.
    const time=new Intl.DateTimeFormat(OFFER_COPY[languageOf(c)].locale,{timeStyle:'short',timeZone:PACIFIC}).format(got.until);
    return show(c,copy.held,html`<p>${copy.heldText(time)}</p><p><a class="button" href="${got.url}" rel="noreferrer">${copy.stripe}</a></p>`);
  }
  if(got.state==='look')return new Response(null,{status:303,headers:{Location:'/plan/done'+query(c,{order:got.order}),'Cache-Control':'private, no-store'}});
  if(got.state==='full')return fullPage(c);
  if(got.state==='later')return plain(c,copy.later,copy.laterText,'',503);
  if(got.state==='sent twice')return plain(c,copy.twice,copy.twiceText,'',409);
  if(got.state==='not on sale'){const none=OFFER_COPY[languageOf(c)];return plain(c,none.none,none.noneText,'',404);}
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
function renewal(c:C,{covered,orders,endsOn,next,paying}:Mine):Html|string{
  const {renewal:copy}=wordsOf(c),his=orders.find(o=>o.id===covered?.order);
  if(!his||his.plan!=='annual'||endsOn!==null)return '';
  if(!covered!.renews)return html`<p>${copy.off(paying)}</p>`;
  return html`<p>${next?next.again?copy.triedAgain(next.again):copy.paying:copy.on(money(his.price,c),chargeDay(covered!.last))}</p><p><a class="button" href="/plan/cancel${query(c)}">${copy.cancel}</a></p>`;
}
function receipts(c:C,all:Mine):Html{
  const {covered,orders,endsOn,notes}=all;
  const copy=wordsOf(c),his=orders.find(o=>o.id===covered?.order),bought=his?lastDayOf(his,his.paid_at!):'',days=his&&covered!.last===dayOf(his.covers_until!-1)?daysBetween(bought,covered!.last):0;
  return html`<p>${covered?copy.covered(covered.last):copy.noPlan}${days>0?' '+copy.given(days):''}</p>${his&&endsOn===covered!.last?html`<p><strong>${copy.ends(endsOn,bought>endsOn)}</strong></p>`:''}${renewal(c,all)}
${orders.map(o=>html`<section class="gap"><h2>${copy.receipt}: ${copy.name[o.plan]}</h2>
<p>${o.plan==='annual'?copy.paidYear(money(o.price,c),long(o.paid_at!))+'.':`${copy.paid(money(o.price,c),long(o.paid_at!))}. ${copy.never}`}</p>${o.refunded?html`<p>${copy.returned(money(o.refunded,c))}</p>`:''}${o.disputed?html`<p>${copy.disputed}</p>`:''}
${o.refundable?html`<p><a class="button" href="/plan/refund${query(c,{order:o.id})}">${copy.refundLink(money(o.price-o.refunded,c))}</a></p><p class="small">${copy.refundUntil(o.refund_until)}</p>`:!o.refunded&&!o.refused&&!o.disputed&&!o.refund_all_at?html`<p class="small">${copy.refundLate}</p>`:''}
<p class="small">${copy.number}: ${o.id}</p></section>`)}
${notes.length?html`<h2>${copy.notes}</h2><ul>${notes.map(n=>html`<li>${new Intl.DateTimeFormat(OFFER_COPY[languageOf(c)].locale,{dateStyle:'medium',timeZone:PACIFIC}).format(n.at)}: ${n.words}</li>`)}</ul>`:''}`;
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
  const copy=wordsOf(c),{orders,covered}=await mine(c.env,owner,Date.now()),order=orders.find(o=>o.id===c.req.query('order'));
  if(!order?.refundable)return plain(c,copy.title,copy.refundLate,html`<p><a href="/plan${query(c)}">${copy.manage}</a></p>`,404);
  const price=money(order.price-order.refunded,c);
  // A year that hasn't begun: only that one goes, and the cover lasts to the end of the year before, unless a bank has the money of that one.
  const ahead=order.starts_at!==null&&order.starts_at>Date.now();
  return show(c,copy.refundTitle,html`<p>${ahead?copy.refundAhead(price,covered?dayOf(order.starts_at!-1):null):copy.refundText(price)}</p>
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

// ---- the renewal of an annual plan -------------------------------------------------------------
const manage=(c:C):Html=>html`<p><a href="/plan${query(c)}">${wordsOf(c).manage}</a></p>`;
const button=(c:C,path:string):Html=>html`<form method="post" action="${path+query(c)}"><p><button type="submit">${wordsOf(c).renewal.go}</button></p></form>`;
/** Once cancelled the page says until when he is covered. The rest follows from the rows, the message to him too. */
async function cancelled(c:C,{id,account:owner}:{id:string;account:string}):Promise<Response>{
  const now=Date.now(),{renewal:copy}=wordsOf(c);
  await cancelRenewal(c.env,id,now);await settlePlans(c.env,now,owner);
  return plain(c,copy.done,copy.doneText((await coverageOf(c.env,owner,now)).covered?.last??null,await isPaying(c.env,id,now)));
}
function lostForm(c:C,problem=''):Promise<Response>{
  const {renewal:copy,seat}=wordsOf(c),signIn=signInPath(c.var.identityProvider);
  return show(c,copy.lost,html`${signIn?html`<p><a class="button" href="${signIn}">${OFFER_COPY[languageOf(c)].signInLink}</a></p>`:''}<p>${copy.lostText}</p>${problem?html`<p role="alert" id="cancel-problem"><strong>${problem}</strong></p>`:''}
<form method="post" action="/plan/cancel/link${query(c)}"><p><label for="cancel-email">${seat.label}</label><br><input id="cancel-email" name="email" type="email" autocomplete="email" maxlength="254" required ${problem?html`aria-describedby="cancel-problem" aria-invalid="true"`:''}></p><p><button type="submit">${copy.send}</button></p></form>`,problem?400:200);
}
planPages.get('/plan/cancel',guarded(async c=>{
  const who=await c.var.identify(),{renewal:copy}=wordsOf(c);if(!who)return lostForm(c);
  const order=await renewingOf(c.env,who.id);
  return order?show(c,copy.cancelTitle,html`<p>${copy.cancelText(await isPaying(c.env,order.id,Date.now()))}</p>${button(c,'/plan/cancel')}<p><a href="/plan${query(c)}">${wordsOf(c).keep}</a></p>`):plain(c,copy.nothing,copy.nothingText(await isPayingFor(c.env,who.id,Date.now())),manage(c));
}));
planPages.post('/plan/cancel',guarded(async c=>{
  if(!fromThisSite(c.req.raw,c.var.extraOrigins))return refused(c);
  const owner=await account(c);if(typeof owner!=='string')return owner;
  const {renewal:copy}=wordsOf(c),order=await renewingOf(c.env,owner);
  return order?cancelled(c,order):plain(c,copy.nothing,copy.nothingText(await isPayingFor(c.env,owner,Date.now())),manage(c));
}));
planPages.post('/plan/cancel/link',guarded(async c=>{
  if(!fromThisSite(c.req.raw,c.var.extraOrigins))return refused(c);
  const {renewal:copy}=wordsOf(c),same=()=>plain(c,copy.sent,copy.sentText),now=Date.now();
  if(!mailOn(c.env))return plain(c,copy.lost,copy.noMail,'',503);
  let email:string;try{email=cleanEmail((await posted(c)).email);}catch{return lostForm(c,copy.wrong);}
  // The limits of the sign-in letter: for one caller, and for one address, whose own is counted apart. Past them the answer is the same.
  try{await budget(c.env,'plan-cancel:'+clientIP(c.req.raw),CALLER_LIMIT,LINK_SECONDS);await budget(c.env,'plan-cancel-to:'+email,ADDRESS_LIMIT,LINK_SECONDS);}catch(error){if(error instanceof RateLimited)return same();throw error;}
  // Behind the answer, so that its time doesn't tell either.
  const sending=mailCancelLink(c.env,email,languageOf(c),now).catch(()=>{console.error('Cancel letter could not be sent');}),context=waitUntil(c);
  if(context)context.waitUntil(sending);else await sending;
  return same();
}));
planPages.get('/plan/cancel/:token',guarded(async c=>{
  const {renewal:copy}=wordsOf(c),token=c.req.param('token')!,link=await linkOf(c.env,token,Date.now());
  if(!link)return plain(c,copy.dead,copy.deadText,html`<p><a href="/plan/cancel${query(c)}">${copy.lost}</a></p>`,404);
  return link.renews?show(c,copy.cancelTitle,html`<p>${copy.cancelText(await isPaying(c.env,link.id,Date.now()))}</p>${button(c,'/plan/cancel/'+token)}`):plain(c,copy.nothing,copy.nothingText(await isPayingFor(c.env,link.account,Date.now())));
}));
planPages.post('/plan/cancel/:token',guarded(async c=>{
  if(!fromThisSite(c.req.raw,c.var.extraOrigins))return refused(c);
  const {renewal:copy}=wordsOf(c),link=await linkOf(c.env,c.req.param('token')!,Date.now());
  if(!link)return plain(c,copy.dead,copy.deadText,html`<p><a href="/plan/cancel${query(c)}">${copy.lost}</a></p>`,404);
  return link.renews?cancelled(c,link):plain(c,copy.nothing,copy.nothingText(await isPayingFor(c.env,link.account,Date.now())));
}));
/** A plan is offered for a trip of his, and only once nothing covers him. */
planPages.get('/plan/again',guarded(async c=>{
  const owner=await account(c);if(typeof owner!=='string')return owner;
  const now=Date.now(),{renewal:copy}=wordsOf(c),{covered}=await coverageOf(c.env,owner,now);
  if(covered)return plain(c,copy.again,copy.againLater(covered.last),manage(c));
  const {results}=await db(c.env).prepare('SELECT * FROM trips WHERE owner=? AND enabled=1 AND date>=? ORDER BY date,start_hour LIMIT 20').bind(owner,dayOf(now)).all<TripRow>();
  for(const trip of results)if(await personAndOffer(c.env,trip,now))return new Response(null,{status:303,headers:{Location:'/offer'+query(c,{trip:trip.id}),'Cache-Control':'private, no-store'}});
  return plain(c,copy.again,copy.againTrip,manage(c));
}));
