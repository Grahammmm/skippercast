// The Thursday weekend letter's pages (K-19). POST /api/weekend-email: the box of the account panel. /email/unsubscribe/<language>/<token>: the page behind the
// link in every letter; opening it shows a button, and the button and the mail program's own one both POST to it (server/shared/email/unsubscribe.ts).
// /admin/weekend: what waits for Graham's yes. Off (server/weekend.ts, weekendOn): 404 as before, but a link that was sent goes on working.
import {Hono} from 'hono';
import type {Context} from 'hono';
import {html} from '../advisor/pages/render.ts';
import {unsubscribe} from '../email.ts';
import {body,json} from '../http.ts';
import {isAdminUser} from '../middleware/admin.ts';
import {askWeekend,leaveWeekend,leftByLink,release,textsNow,weekendOn} from '../weekend.ts';
import {asRead,LANGUAGES,weekendPorts} from '../weekend-letter.ts';
import type {Language,Letters} from '../weekend-letter.ts';
import {WEEKEND_COPY,WEEKEND_VERSION} from '../../web/weekend-copy.ts';
import {show} from './offer.ts';
import {answer,fromThisSite} from './trip-page.ts';
import type {AppEnv} from '../env.ts';

/** Without a session: mounted before the private routes. */
export const weekendPages=new Hono<AppEnv>();
/** After requireUser. */
export const weekendBox=new Hono<AppEnv>();

weekendBox.post('/api/weekend-email',async c=>{
  if(!weekendOn(c.env))return json({error:'Not available yet',available:false},404);
  const {on,port,version,lang}=await body(c.req.raw,1024),now=Date.now();
  if(typeof on!=='boolean')return json({error:'on must be true or false'},400);
  if(!on){await leaveWeekend(c.env,c.var.owner,now);return json({on:false});}
  if(version!==WEEKEND_VERSION)return json({error:'the words have changed',changed:true},409);
  if(!weekendPorts().some(one=>one.id===port))return json({error:'choose a port'},400);
  return await askWeekend(c.env,c.var.owner,port,lang==='es'?'es':'en',now)?json({on:true,port}):json({error:'no confirmed address that this can go to'},409);
});

weekendPages.on(['GET','POST'],'/email/unsubscribe/:language/:token',async(c,next)=>{
  const language=c.req.param('language') as Language;if(!LANGUAGES.includes(language))return next();
  // Without a limit for each caller: one mail service may ask for many people at once, and a link that isn't ours costs no query.
  c.set('sealed',true);
  try{
    const done=await unsubscribe(c.env,c.req.param('token')!,c.req.raw,language,Date.now(),leftByLink);
    return done??await next();
  }catch{
    // Nothing of the error is said: it could carry the address's hash. A mail program tries again.
    console.error('An unsubscribe could not be stored');const {heading,failed}=WEEKEND_COPY[language].leave;
    return answer(html`<!doctype html><html lang="${language}"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${heading}</title><h1>${heading}</h1><p>${failed}</p></html>`.value,503,language);
  }
});

/** Only for an admin, and only where the letter is on; for everybody else the path is no other than before. */
const forAdmin=(handle:(c:Context<AppEnv>)=>Promise<Response>)=>async(c:Context<AppEnv>,next:()=>Promise<void>):Promise<Response|void>=>{
  if(!weekendOn(c.env)||!await isAdminUser(c.env.DB,(await c.var.identify())?.id))return next();
  c.set('sealed',true);return handle(c);
};
const NAMES:Record<Language,string>={en:'English',es:'Spanish'},PRE='white-space:pre-wrap;overflow-wrap:anywhere';
/** What the letter with the offer has and the plain one hasn't. */
const offerOnly=({plain,offer}:Letters[Language]):string=>{const all=plain.text.split('\n\n');return offer.text.split('\n\n').filter(part=>!all.includes(part)).join('\n\n');};
weekendPages.get('/admin/weekend',forAdmin(async c=>{
  const {texts,unread}=await textsNow(c.env,Date.now());
  return show(c,'Weekend letters',html`<p>Your yes sends exactly the text you read here. If a warning changes, the text is a new one and asks again.</p>
${unread.map(name=>html`<p role="alert">The text for ${name} can't be shown right now: its warnings or its forecast couldn't be read. Nothing goes out until they can. Open this page again in a few minutes.</p>`)}
${texts.map(text=>{
    const all=JSON.parse(text.letters) as Record<Language,string>|Letters,name=text.kind==='words'?'The words, once for all letters':weekendPorts().find(p=>p.id===text.port)?.name??text.port;
    return html`<section><h2>Text ${text.number}: ${name}</h2>
${LANGUAGES.map(language=>{const one=all[language];return html`<h3>${NAMES[language]}</h3><pre lang="${language}" style="${PRE}">${typeof one==='string'?one:asRead(one.plain)}</pre>${typeof one==='string'?'':html`<p>While something is on sale, whoever can buy it reads this as well, after the link to the NWS forecast:</p><pre lang="${language}" style="${PRE}">${offerOnly(one)}</pre>`}`;})}
${text.approved_at!==null?html`<p><strong>You said yes to this text.</strong></p>`:html`<form method="post" action="/admin/weekend/${text.number}"><button type="submit">Yes, send text ${text.number}</button></form>`}</section>`;})}`);
}));
weekendPages.post('/admin/weekend/:number',forAdmin(async c=>{
  if(!fromThisSite(c.req.raw,c.var.extraOrigins))return show(c,'Nothing changed',html`<p>This has to come from the page itself.</p>`,403);
  const number=c.req.param('number')!;
  if(!/^\d{1,9}$/.test(number)||!await release(c.env,Number(number),Date.now()))return show(c,'Not sent',html`<p>This text no longer counts: there is a newer one, its numbers are too old, or it is past Friday noon.</p><p><a class="button" href="/admin/weekend">See what waits now</a></p>`,409);
  return new Response(null,{status:303,headers:{Location:'/admin/weekend','Cache-Control':'private, no-store'}});
}));
