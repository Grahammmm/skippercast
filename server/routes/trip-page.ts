// GET /t/{id}, the page every trip message opens (PRODUCT 15.1, 6.3). Anyone with the link reads it. Only two requests change anything,
// both a form posted from the page itself: the terms tick (on the account of someone signed in, else a cookie on that device) and the signed-in owner's cancel. A GET, a HEAD,
// a link preview or a prefetch changes nothing.
import {Hono} from 'hono';
import type {Context} from 'hono';
import {lastOpenDay,pageData,pageTrip,stopWatching} from '../trip-page.ts';
import {cancelPage,plainPage,tripPage} from '../trip-page-view.ts';
import type {PageView} from '../trip-page-view.ts';
import {finite} from '../alert-policy.ts';
import {pageLanguage} from '../advisor/pages/render.ts';
import {origins} from '../config.ts';
import {rateLimit} from '../middleware/rate-limit.ts';
import {signInPath} from '../middleware/context.ts';
import {shellResponse} from './assets.ts';
import {acceptTerms,termsAccepted,termsOn} from '../terms.ts';
import {TRIP_TERMS} from '../../web/trip-page-terms.ts';
import {personShown} from '../cover.ts';
import {offerCard} from '../offer.ts';
import {offerCardOnPage} from './offer.ts';
import type {AppEnv} from '../env.ts';

export const tripPages=new Hono<AppEnv>();
const TERMS_COOKIE='__Host-sc_terms';

tripPages.use('/t/*',rateLimit('PUBLIC_LIMITER','trip-page'),async(c,next)=>{
  // Its own policy (forms to ourselves, no referrer): server/middleware/security-headers.ts applies it.
  c.set('sealed',true);
  // The page shows a result only behind the terms. While they don't count it is not there, for any address.
  if(!termsOn(c.env))return gone(c);
  await next();
});

/** Never indexed, never kept by a shared cache. */
export const answer=(body:string,status:number,language:string,headers:Record<string,string>={}):Response=>new Response(body,{status,headers:{
  'Content-Type':'text/html; charset=utf-8','Content-Language':language,'Cache-Control':'private, no-store','X-Robots-Tag':'noindex, nofollow',Vary:'Cookie, Accept-Language',...headers}});

/** The stylesheet and icon of the site's readable pages. Without the shell the page still says everything, unstyled. */
export async function styles(c:Context<AppEnv>):Promise<string>{
  try{
    const shell=await shellResponse(c,'/coast-readable.html');
    if(!shell.ok)return '';
    const base=new URL('/coast-readable',c.req.url);
    // The build adds attributes (crossorigin), so read each tag's own rel and href.
    return [...(await shell.text()).matchAll(/<link\s[^>]*>/g)].flatMap(([tag])=>{
      const rel=/\srel="(stylesheet|icon)"/.exec(tag)?.[1],href=/\shref="([^"]+)"/.exec(tag)?.[1];
      return rel&&href?[`<link rel="${rel}" href="${new URL(href,base).pathname}">`]:[];
    }).join('\n');
  }catch{return '';}
}
async function view(c:Context<AppEnv>):Promise<PageView>{
  const url=new URL(c.req.url),asked=url.searchParams.get('lang');
  return {language:pageLanguage(url,c.req.header('Accept-Language')),head:await styles(c),origin:url.origin,id:c.req.param('id')??'',query:asked==='es'||asked==='en'?`?lang=${asked}`:''};
}
const gone=async(c:Context<AppEnv>):Promise<Response>=>{const v=await view(c);return answer(plainPage(v,'gone'),404,v.language);};
const refused=async(c:Context<AppEnv>):Promise<Response>=>{const v=await view(c);return answer(plainPage(v,'refused'),403,v.language);};
const back=(v:PageView,headers:Record<string,string>={},extra=''):Response=>new Response(null,{status:303,headers:{Location:`/t/${v.id}${extra||v.query}`,'Cache-Control':'private, no-store',...headers}});

/**
 * A form posted from our own page. With no referrer a browser sends `Origin: null`, so its own word on where the request came from is
 * what counts; a browser that sends neither is refused.
 */
export function fromThisSite(request:Request,extra:Set<string>):boolean{
  const site=request.headers.get('Sec-Fetch-Site');
  if(site!==null)return site==='same-origin';
  const origin=request.headers.get('Origin');
  return !!origin&&(origins.has(origin)||extra.has(origin));
}
const ticked=(request:Request):boolean=>(request.headers.get('Cookie')??'').split(';').some(part=>part.trim()===`${TERMS_COOKIE}=${TRIP_TERMS.version}`);

/** Nothing of an error reaches the page or the log: either could carry the trip. */
const guarded=(handle:(c:Context<AppEnv>)=>Promise<Response>)=>async(c:Context<AppEnv>):Promise<Response>=>{
  try{return await handle(c);}catch{
    console.error('Trip page failed');
    const language=pageLanguage(new URL(c.req.url),c.req.header('Accept-Language'));
    return answer(plainPage({language,head:'',origin:new URL(c.req.url).origin},'failed'),503,language);
  }
};

tripPages.get('/t/:id',guarded(async c=>{
  const now=Date.now(),found=await pageTrip(c.env,c.req.param('id')!,now);
  if(!found)return gone(c);
  const {trip,region}=found,v=await view(c),data=await pageData(c.env,trip,region,now),who=await c.var.identify();
  const offer=who?.id===trip.owner&&await offerCard(c.env,await personShown(c.env,trip.owner,now),[trip],now)?offerCardOnPage(trip,v.language):null;
  return answer(tripPage(data,v,{now,offer,closes:lastOpenDay(trip),viewer:!who?'signed-out':who.id===trip.owner?'owner':'signed-in',signIn:signInPath(c.var.identityProvider),
    gate:{ticked:who?await termsAccepted(c.env,who.id):ticked(c.req.raw),asked:new URL(c.req.url).searchParams.has('tick'),blank:{wind:!finite(trip.wind_limit),gust:!finite(trip.gust_limit),sea:!finite(trip.sea_limit),
      // A trip from before the form has its boat's own chop limit (alert-policy.ts), and was never asked for one.
      chop:!!trip.travel_mode&&!finite(trip.chop_limit)}}}),200,v.language);
}));

tripPages.post('/t/:id/terms',guarded(async c=>{
  if(!fromThisSite(c.req.raw,c.var.extraOrigins))return refused(c);
  if(!await pageTrip(c.env,c.req.param('id')!,Date.now()))return gone(c);
  const v=await view(c);
  const form=Number(c.req.header('content-length')??0)<=1024?await c.req.parseBody().catch(()=>null):null;
  if(form?.terms!==TRIP_TERMS.version)return back(v,{},`${v.query?v.query+'&':'?'}tick=1#result`);
  const who=await c.var.identify();
  if(who){await acceptTerms(c.env,who.id,v.language);return back(v,{},`${v.query}#result`);}
  return back(v,{'Set-Cookie':`${TERMS_COOKIE}=${TRIP_TERMS.version}; Max-Age=${365*86400}; Path=/; Secure; HttpOnly; SameSite=Lax`},`${v.query}#result`);
}));

tripPages.get('/t/:id/cancel',guarded(async c=>{
  const now=Date.now(),found=await pageTrip(c.env,c.req.param('id')!,now);
  if(!found)return gone(c);
  const v=await view(c),who=await c.var.identify();
  if(who?.id!==found.trip.owner)return back(v);
  const data=await pageData(c.env,found.trip,found.region,now);
  if(data.state!=='early'&&data.state!=='watching')return back(v);
  return answer(cancelPage(data,v),200,v.language);
}));

tripPages.post('/t/:id/cancel',guarded(async c=>{
  if(!fromThisSite(c.req.raw,c.var.extraOrigins))return refused(c);
  const now=Date.now(),found=await pageTrip(c.env,c.req.param('id')!,now);
  if(!found)return gone(c);
  if((await c.var.identify())?.id!==found.trip.owner)return refused(c);
  await stopWatching(c.env,found.trip,now);
  return back(await view(c));
}));
