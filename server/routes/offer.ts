// The offer page (K-11): GET /offer?trip=<id>, for the signed-in owner of that trip and nobody else. "Not now" leads to one question and then, while it is on
// sale, to the pass. Only two forms change anything, both posted from these pages or the card: "Not now", and why. Buying is routes/plan.ts.
import {Hono} from 'hono';
import type {Context} from 'hono';
import {html,pageLanguage,raw,shortDate} from '../advisor/pages/render.ts';
import type {Html} from '../advisor/pages/render.ts';
import {rateLimit} from '../middleware/rate-limit.ts';
import {signInPath} from '../middleware/context.ts';
import {regionById} from '../config.ts';
import {answered,notNow,ownTrip,personAndOffer,sayWhy,WHY} from '../offer.ts';
import type {Offer,Plan} from '../offer.ts';
import {OFFER_COPY} from '../offer-copy.ts';
import type {OfferCopy} from '../offer-copy.ts';
import {emailOf,plugs} from '../trip-plugs.ts';
import type {Env} from '../env.ts';

import {countOn} from '../visits.ts';
import {codeOf} from '../../web/visit-codes.ts';
import {answer,fromThisSite,styles} from './trip-page.ts';
import {fullPage} from './full-page.ts';
import type {AppEnv} from '../env.ts';
import type {TripRow} from '../types.ts';

export const offerPages=new Hono<AppEnv>();
type Language='en'|'es';
const languageOf=(c:Context<AppEnv>):Language=>pageLanguage(new URL(c.req.url),c.req.header('Accept-Language'));
const TRIP_ID=/^[\w-]{1,64}$/;

for(const path of ['/offer','/offer/*'])offerPages.use(path,rateLimit('PUBLIC_LIMITER','offer'),async(c,next)=>{
  c.set('sealed',true);   // forms to ourselves only, no referrer
  await next();
});

/** K-18: this page has no script, so somebody who isn't signed in takes the code he came by along to the page that counts him. */
function onward(c:Context<AppEnv>,path:string):string{
  const s=c.req.query('s');if(!s||!countOn(c.env)||c.req.path!=='/offer')return path;
  const [page,hash]=path.split('#');return `${page}?s=${codeOf(s)}&from=offer${hash?'#'+hash:''}`;
}
export async function show(c:Context<AppEnv>,title:string,body:Html,status=200,plain=false):Promise<Response>{
  const language=languageOf(c),copy=OFFER_COPY[language],other=language==='es'?'en':'es',url=new URL(c.req.url);url.searchParams.set('lang',other);
  return answer(html`<!doctype html>
<html lang="${language}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="color-scheme" content="dark">
<meta name="robots" content="noindex,nofollow">
<meta name="referrer" content="no-referrer">
<title>${title} · SkipperCast</title>
${raw(plain?'':await styles(c))}
</head>
<body class="coast-readable trip-page">
<a class="skip-link" href="#main">${copy.skipLink}</a>
<header><a class="brand" href="${status===401?onward(c,'/'):'/'}">SkipperCast</a>${c.req.method==='GET'&&!plain?html`<a class="trip-lang" href="${url.pathname+url.search}" hreflang="${other}" lang="${other}">${other==='es'?'Español':'English'}</a>`:''}</header>
<main id="main">
<h1 id="title">${title}</h1>
${body}
</main>
</body>
</html>
`.value,status,language);
}
export const home=(copy:OfferCopy):Html=>html`<p><a class="button" href="/map">${copy.home}</a></p>`;
const none=(c:Context<AppEnv>):Promise<Response>=>{const copy=OFFER_COPY[languageOf(c)];return show(c,copy.none,html`<p>${copy.noneText}</p>${home(copy)}`,404);};

/** Nothing of an error reaches the page or the log. */
export const guarded=(handle:(c:Context<AppEnv>)=>Promise<Response>)=>async(c:Context<AppEnv>):Promise<Response>=>{
  try{return await handle(c);}catch{
    console.error('Page failed',{path:c.req.path.split('/')[1]});
    const copy=OFFER_COPY[languageOf(c)];return show(c,copy.failed,html`<p>${copy.failedText}</p>`,503,true);
  }
};
/** The trip and what its owner is offered for it, decided here at every step, whatever the request says. */
async function asked(c:Context<AppEnv>,id:unknown):Promise<{trip:TripRow;offer:Offer}|Response>{
  const who=await c.var.identify(),copy=OFFER_COPY[languageOf(c)];
  if(!who){const path=signInPath(c.var.identityProvider),signIn=path&&onward(c,path);return show(c,copy.signIn,html`<p>${copy.signInText}</p>${signIn?html`<p><a class="button" href="${signIn}">${copy.signInLink}</a></p>`:''}`,401);}
  const trip=typeof id==='string'&&TRIP_ID.test(id)?await ownTrip(c.env,who.id,id):null,offer=trip&&await personAndOffer(c.env,trip,Date.now());
  return trip&&offer?{trip,offer}:none(c);
}
const posted=async(c:Context<AppEnv>):Promise<Record<string,unknown>|null>=>Number(c.req.header('content-length')??0)<=1024?await c.req.parseBody().catch(()=>null):null;
const refused=(c:Context<AppEnv>):Promise<Response>=>{const copy=OFFER_COPY[languageOf(c)];return show(c,copy.refused,html`<p>${copy.refusedText}</p>`,403);};
const to=(path:string,trip:string,language:Language):Response=>new Response(null,{status:303,headers:{Location:`${path}?${new URLSearchParams({trip,lang:language})}`,'Cache-Control':'private, no-store'}});

const dollars=(price:number,copy:OfferCopy)=>new Intl.NumberFormat(copy.locale,{style:'currency',currency:'USD',minimumFractionDigits:Number.isInteger(price)?0:2}).format(price);
const price=(plan:Plan,copy:OfferCopy):Html=>html`<p><strong>${copy.price(dollars(plan.price,copy),plan.plan)}</strong> ${copy.covers[plan.plan](typeof plan.ends==='number'?String(plan.ends):new Intl.DateTimeFormat(copy.locale,{dateStyle:'long',timeZone:'UTC'}).format(Date.parse(plan.ends+'T12:00:00Z')))}</p>`;
/** What every offer says. */
const honest=(copy:OfferCopy,env:Env):Html=>html`<h2>${copy.know}</h2>
<ul><li>${copy.ways[plugs.text?'texts':emailOf(env)?'email':'push']}</li><li>${copy.early}</li><li>${copy.not}</li><li>${copy.aid}</li></ul>`;
const go=(offer:Offer,plan:Plan,trip:TripRow,language:Language,words:string):Html=>html`<p><a class="button" href="${offer.consent}?${new URLSearchParams({plan:plan.plan,trip:trip.id,lang:language}).toString()}">${words}</a></p>`;
const later=(trip:TripRow,language:Language,copy:OfferCopy):Html=>html`<form method="post" action="/offer/not-now?lang=${language}"><input type="hidden" name="trip" value="${trip.id}"><button type="submit">${copy.later}</button></form>`;
/** The small card on the trip's page. The app draws its own (web/app/OfferCard.tsx). */
export const offerCardOnPage=(trip:TripRow,language:Language):Html=>{const copy=OFFER_COPY[language];return html`<section class="gap offer-card"><p>${copy.card}</p><p><a class="button" href="/offer?${new URLSearchParams({trip:trip.id,lang:language}).toString()}">${copy.cardLink}</a></p>${later(trip,language,copy)}</section>`;};

offerPages.get('/offer',guarded(async c=>{
  const found=await asked(c,c.req.query('trip'));if(found instanceof Response)return found;
  const {trip,offer}=found,language=languageOf(c),copy=OFFER_COPY[language];
  if(offer.full)return fullPage(c);
  const water=regionById(trip.region)?.forecast_points.find(p=>p.id===trip.point)?.name??trip.point;
  return show(c,copy.title,html`<p>${copy.intro(`${shortDate(trip.date,language)}, ${water}`)}</p>
<h2>${copy.get}</h2>
<ul>${copy.gets.map(line=>html`<li>${line}</li>`)}</ul>
<h2>${copy.cost}</h2>
${price(offer.main,copy)}
${honest(copy,c.env)}
${go(offer,offer.main,trip,language,copy.go)}
${later(trip,language,copy)}
<p class="small">${copy.without}</p>`);
}));
offerPages.post('/offer/not-now',guarded(async c=>{
  if(!fromThisSite(c.req.raw,c.var.extraOrigins))return refused(c);
  const found=await asked(c,(await posted(c))?.trip);if(found instanceof Response)return found;
  await notNow(c.env,found.trip,Date.now());
  return to('/offer/why',found.trip.id,languageOf(c));
}));
offerPages.get('/offer/why',guarded(async c=>{
  const found=await asked(c,c.req.query('trip'));if(found instanceof Response)return found;
  const {trip}=found,language=languageOf(c),copy=OFFER_COPY[language];
  if(!await answered(c.env,trip))return to('/offer',trip.id,language);
  return show(c,copy.why,html`<p>${copy.whyText}</p>
<form method="post" action="/offer/why?lang=${language}"><input type="hidden" name="trip" value="${trip.id}">
<fieldset aria-labelledby="title">${WHY.map(why=>html`<label class="trip-check"><input type="radio" name="why" value="${why}"><span>${copy.reasons[why]}</span></label>`)}</fieldset>
<p><button type="submit">${copy.send}</button></p></form>
<p><a class="button" href="/offer/pass?${new URLSearchParams({trip:trip.id,lang:language}).toString()}">${copy.skip}</a></p>`);
}));
offerPages.post('/offer/why',guarded(async c=>{
  if(!fromThisSite(c.req.raw,c.var.extraOrigins))return refused(c);
  const form=await posted(c),found=await asked(c,form?.trip);if(found instanceof Response)return found;
  await sayWhy(c.env,found.trip,String(form?.why??''));
  return to('/offer/pass',found.trip.id,languageOf(c));
}));
offerPages.get('/offer/pass',guarded(async c=>{
  const found=await asked(c,c.req.query('trip'));if(found instanceof Response)return found;
  const {trip,offer}=found,language=languageOf(c),copy=OFFER_COPY[language];
  if(!await answered(c.env,trip))return to('/offer',trip.id,language);
  if(!offer.pass||offer.full)return show(c,copy.thanks,html`<p>${copy.thanksText}</p>${home(copy)}`);
  return show(c,copy.pass,html`<p>${copy.passText}</p>
${price(offer.pass,copy)}
${honest(copy,c.env)}
${go(offer,offer.pass,trip,language,copy.goPass)}
<p><a class="button" href="/map">${copy.later}</a></p>`);
}));
