// The visitor count's own routes (K-18, server/visits.ts), all of them silent without its setting:
//   GET  /api/visit      {count}: whether this browser's visit would count now. Not for somebody signed in, and only while something is on sale.
//   POST /api/visit      an arrival, or how he goes; 204, 409 where it doesn't count, or 410 without the setting: then the browser drops what it kept
//   GET  /plan/code.js   puts the code that this browser keeps into the consent page's hidden field (routes/plan.ts); that page has no other script
//   the home page and the pages of the ports we cover are marked with their family, so the page's script knows that it may ask
import {Hono} from 'hono';
import {portRegion} from '../advisor/links.ts';
import {watchedHere} from '../cover.ts';
import {body,json,requireOrigin} from '../http.ts';
import {rateLimit} from '../middleware/rate-limit.ts';
import {count,counting,countOn} from '../visits.ts';
import {shellFor,V2_SHELLS} from './assets.ts';
import {VISIT_KEY} from '../../web/visit-codes.ts';
import type {VisitPage} from '../../web/visit-codes.ts';
import type {AppEnv} from '../env.ts';

export const visits=new Hono<AppEnv>();
const limit=rateLimit('PUBLIC_LIMITER','visit');
visits.get('/api/visit',limit,async c=>json({count:await counting(c.env,c.req.raw,Date.now())&&!await c.var.identify()}));
// Without the setting the answer comes before the rate limit, so a browser that was counted before forgets at its first request.
visits.post('/api/visit',(c,next)=>countOn(c.env)?next():Promise.resolve(json({count:false},410)),limit,async c=>{
  requireOrigin(c.req.raw,c.var.extraOrigins);
  const now=Date.now();
  if(!await counting(c.env,c.req.raw,now))return json({count:false},409);
  const input=await body(c.req.raw,256);
  // How he goes is often said after the sign-in, by a browser that was counted before it.
  if(!('way' in input)&&await c.var.identify())return json({count:false},409);
  await count(c.env,input,now);
  return new Response(null,{status:204,headers:{'Cache-Control':'no-store'}});
});

/** The consent page works without it: then the order's code is `other`. The same opt-outs as web/opted-out.ts, read when the page opens and again at the moment it is submitted. */
export const CODE_SCRIPT=`(()=>{const fill=()=>{let code='';try{const n=navigator,d=n.doNotTrack??window.doNotTrack;
if(n.globalPrivacyControl===true||d==='1'||d==='yes')localStorage.removeItem('${VISIT_KEY}');else code=(localStorage.getItem('${VISIT_KEY}')??'').split(' ')[0]}catch{}
for(const f of document.querySelectorAll('input[name="code"]'))f.value=code};fill();document.addEventListener('submit',fill)})();
`;
visits.get('/plan/code.js',async(c,next)=>countOn(c.env)?new Response(CODE_SCRIPT,{headers:{'Content-Type':'text/javascript; charset=utf-8','Cache-Control':'no-store'}}):next());

const CHARSET=/<meta charset="utf-8"(?: \/)?>/;
/** The family of a page that runs the count, or null. Whoever comes from the offer page without a sign-in is an arrival there: its links say so (`from=offer`). */
export function pageOf(url:URL):VisitPage|null{
  const port=/^\/ports\/([a-z0-9-]+)$/.exec(url.pathname)?.[1];
  // Somebody who opens a port that we don't cover is left out.
  if(port)return watchedHere(portRegion(port)??'')?'port':null;
  return shellFor(url.pathname,url.searchParams)===V2_SHELLS.landing?url.searchParams.get('from')==='offer'?'offer':'home':null;
}
for(const path of ['/','/ports/:id'])visits.get(path,async(c,next)=>{
  await next();
  const page=countOn(c.env)?pageOf(new URL(c.req.url)):null;
  if(!page||c.req.method!=='GET'||c.res.status!==200)return;
  const old=c.res,text=await old.text(),headers=new Headers(old.headers);
  for(const name of ['Content-Length','ETag','Last-Modified'])headers.delete(name);
  c.res=undefined;   // or Hono would copy the old answer's headers onto the new one, its length too
  c.res=new Response(text.replace(CHARSET,charset=>`${charset}<meta name="skippercast-visit" content="${page}">`),{status:200,headers});
});
