// POST /api/port-news asks for news about a port that isn't covered yet; GET /port-news/{token} is the page behind the letter's link, and only the buttons of
// that page confirm or remove: mail scanners and previews open links by themselves. Without a sender, or while the free limits don't count, nobody can ask and nothing is stored.
// The links that were sent go on working: to remove an address always, to confirm it while there is a sender. Whatever is stored was asked for while the limits counted.
import {Hono} from 'hono';
import type {Context} from 'hono';
import {relyingParty} from '../auth.ts';
import {CALLER_LIMIT,cleanEmail,LINK_SECONDS,maskEmail} from '../email-sign-in.ts';
import {limitsFrom} from '../cover.ts';
import {emailSender} from '../email.ts';
import {html,pageLanguage} from '../advisor/pages/render.ts';
import {clientIP} from '../edge-cache.ts';
import {origins} from '../config.ts';
import {body,budget,json,requireOrigin} from '../http.ts';
import {accountsEnabled} from '../middleware/context.ts';
import {rateLimit} from '../middleware/rate-limit.ts';
import {askNews,confirmNews,readNews,removeNews,SEAT,uncovered} from '../port-news.ts';
import {PLAN_COPY} from '../plan-copy.ts';
import {NEWS_COPY} from '../port-news-copy.ts';
import {guarded,home,show} from './offer.ts';
import {fromThisSite} from './trip-page.ts';
import {OFFER_COPY} from '../offer-copy.ts';
import {waitUntil} from './util.ts';
import type {AppEnv} from '../env.ts';

export const portNews=new Hono<AppEnv>();
const sender=(c:Context<AppEnv>)=>accountsEnabled(c.var.identityProvider)?emailSender(c.env):null;

portNews.post('/api/port-news',async c=>{
  const send=limitsFrom(c.env)===null?null:sender(c);
  if(!send)return json({error:'Not available yet',available:false},404);
  requireOrigin(c.req.raw,c.var.extraOrigins);
  const {origin}=relyingParty(new URL(c.req.url),new Set([...origins,...c.var.extraOrigins]));
  await budget(c.env,'port-news:'+clientIP(c.req.raw),CALLER_LIMIT,LINK_SECONDS);
  const input=await body(c.req.raw,1024),email=cleanEmail(input.email),port=input.port;
  if(typeof port!=='string'||!uncovered(port))return json({error:'choose a port that is not covered yet'},400);
  const letter=await askNews(c.env,email,port,origin,input.lang==='es'?'es':'en',Date.now());
  // Sent behind the answer, which is the same whether or not the address was on the list.
  const sending=letter?send.send(letter).catch(()=>{console.error('Port news letter could not be sent');}):Promise.resolve();
  const context=waitUntil(c);
  if(context)context.waitUntil(sending);else await sending;
  return json({sent:true},202);
});

portNews.use('/port-news/*',rateLimit('PUBLIC_LIMITER','port-news'),async(c,next)=>{c.set('sealed',true);await next();});
const language=(c:Context<AppEnv>)=>pageLanguage(new URL(c.req.url),c.req.header('Accept-Language'));
const dead=(c:Context<AppEnv>)=>{const copy=NEWS_COPY[language(c)];return show(c,copy.dead,html`<p>${copy.deadText}</p>${home(OFFER_COPY[language(c)])}`,404);};
portNews.get('/port-news/:token',guarded(async c=>{
  const token=c.req.param('token')!,row=await readNews(c.env,token,Date.now());
  if(!row)return dead(c);
  const lang=language(c),name=uncovered(row.port)??row.port,{seat}=PLAN_COPY[lang],copy={...NEWS_COPY[lang],...row.port===SEAT?{title:()=>seat.title,ask:(_:string,to:string)=>seat.ask(to),off:(_:string,to:string)=>seat.off(to),on:(_:string,to:string)=>seat.on(to)}:{}},address=maskEmail(row.email),query=lang==='es'?'?lang=es':'',ask=Boolean(row.waits)&&sender(c)!==null;
  return show(c,copy.title(name),html`<p>${row.confirmed_at?copy.on(name,address):ask?copy.ask(name,address):copy.off(name,address)}</p>
${!ask?'':html`<form method="post" action="/port-news/${token}/confirm${query}"><button type="submit">${copy.confirm}</button></form>
`}<form method="post" action="/port-news/${token}/remove${query}"><button type="submit">${copy.remove}</button></form>`);
}));
for(const step of ['confirm','remove'] as const)portNews.post(`/port-news/:token/${step}`,guarded(async c=>{
  const lang=language(c),copy=NEWS_COPY[lang],words=OFFER_COPY[lang];
  if(!fromThisSite(c.req.raw,c.var.extraOrigins))return show(c,words.refused,html`<p>${words.refusedText}</p>`,403);
  const token=c.req.param('token')!;
  // Taking an address off works even where the sender has been taken away again.
  if(step==='remove'){await removeNews(c.env,token);return show(c,copy.gone,html`<p>${copy.goneText}</p>${home(words)}`);}
  if(!sender(c)||!await confirmNews(c.env,token,Date.now()))return dead(c);
  return new Response(null,{status:303,headers:{Location:`/port-news/${token}${lang==='es'?'?lang=es':''}`,'Cache-Control':'private, no-store'}});
}));
