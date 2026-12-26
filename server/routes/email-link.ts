// Email sign-in: POST /api/email-link sends a link, GET /sign-in/{token} is the page it opens, and only the POST of that page's button signs
// in or adds the address. Mail scanners, link previews and in-app browsers open links by themselves: a GET or HEAD reads and nothing more.
import {Hono} from 'hono';
import type {Context} from 'hono';
import {relyingParty,startSession} from '../auth.ts';
import {accountEmail,addByLink,CALLER_LIMIT,cleanEmail,LINK_SECONDS,makeLink,maskEmail,openLink,signInByLink} from '../email-sign-in.ts';
import {signInPage} from '../email-sign-in-view.ts';
import type {SignInPage} from '../email-sign-in-view.ts';
import {addressStopped,emailSender,emailStatus,writeAgain} from '../email.ts';
import {pageLanguage} from '../advisor/pages/render.ts';
import {clientIP} from '../edge-cache.ts';
import {origins} from '../config.ts';
import {body,budget,db,json,requireOrigin} from '../http.ts';
import {accountsEnabled,signInPath} from '../middleware/context.ts';
import {rateLimit} from '../middleware/rate-limit.ts';
import {answer,fromThisSite,styles} from './trip-page.ts';
import {waitUntil} from './util.ts';
import {weekendAsked,weekendOn} from '../weekend.ts';
import type {AppEnv} from '../env.ts';

export const emailLink=new Hono<AppEnv>();
const sender=(c:Context<AppEnv>)=>accountsEnabled(c.var.identityProvider)?emailSender(c.env):null;

emailLink.get('/api/email-link',rateLimit('PUBLIC_LIMITER','email-link'),async c=>{
  if(!sender(c))return json({available:false});
  const who=await c.var.identify();if(!who)return json({available:true});
  const email=await accountEmail(c.env,who.id);
  // It came back or complained: he has to know, and only he is told.
  if(email===null)return json({available:true,email});
  if(await addressStopped(c.env,email))return json({available:true,email,stopped:true});
  return json({available:true,email,...weekendOn(c.env)?{weekend:await weekendAsked(c.env,who.id,email)}:{}});
});
emailLink.post('/api/email-link',async c=>{
  // Before anything is read or counted: without a sender not even a hash of the address is kept.
  const send=sender(c);
  if(!send)return json({error:'Email sign-in is not available yet',available:false},404);
  requireOrigin(c.req.raw,c.var.extraOrigins);
  const {origin}=relyingParty(new URL(c.req.url),new Set([...origins,...c.var.extraOrigins]));
  await budget(c.env,'email-link:'+clientIP(c.req.raw),CALLER_LIMIT,LINK_SECONDS);
  const input=await body(c.req.raw,1024),email=cleanEmail(input.email);
  const who=input.add===true?await c.var.identify():null;
  if(input.add===true&&!who)return json({error:'Sign in to add an email address',signIn:signInPath(c.var.identityProvider)},401);
  const letter=await makeLink(c.env,email,who?.id??null,origin,input.lang==='es'?'es':'en');
  // Sent behind the answer, and a failure is only logged: a mail service that refuses an address it knows would tell something about it.
  const sending=letter?send.send(letter).catch(()=>{console.error('Email link could not be sent');}):Promise.resolve();
  const context=waitUntil(c);
  if(context)context.waitUntil(sending);else await sending;
  return json({sent:true},202);
});

/** Times a day (UTC; the panel says to wait 24 hours, which is always enough) that an account may ask for its address to be written to again: each email that comes back counts against all our others. */
const AGAIN_LIMIT=3;
emailLink.post('/api/email-link/again',async c=>{
  if(!sender(c))return json({error:'Email sign-in is not available yet',available:false},404);
  requireOrigin(c.req.raw,c.var.extraOrigins);
  const who=await c.var.identify();
  if(!who)return json({error:'Sign in to use your email address again',signIn:signInPath(c.var.identityProvider)},401);
  await budget(c.env,'email-again:'+who.id,AGAIN_LIMIT,86400);
  const result=await writeAgain(c.env,who.id,Date.now());
  return result?json({result}):json({error:'This account has no email address'},404);
});

// Postmark's call about an email that came back. Where email is off, or has no password for it, the path is no other than before.
emailLink.post('/email/status',async(c,next)=>await emailStatus(c.env,c.req.raw,Date.now())??await next());

emailLink.use('/sign-in/*',rateLimit('PUBLIC_LIMITER','sign-in'),async(c,next)=>{
  c.set('sealed',true);   // forms to ourselves only, no referrer: the address of the page is the key
  await next();
});
const show=async(c:Context<AppEnv>,page:SignInPage,status=200):Promise<Response>=>{
  const language=pageLanguage(new URL(c.req.url),c.req.header('Accept-Language'));
  return answer(signInPage(page,{language,head:page.kind==='failed'?'':await styles(c)}),status,language);
};
/** Nothing of an error reaches the page or the log: either could carry the link or the address. */
const guarded=(handle:(c:Context<AppEnv>)=>Promise<Response>)=>async(c:Context<AppEnv>):Promise<Response>=>{
  try{return await handle(c);}catch{
    console.error('Email sign-in page failed');
    return show(c,{kind:'failed'},503);
  }
};
const done=(c:Context<AppEnv>,added:boolean):Response=>{
  const query=new URLSearchParams({...added?{added:'1'}:{},...new URL(c.req.url).searchParams.get('lang')==='es'?{lang:'es'}:{}}).toString();
  return new Response(null,{status:303,headers:{Location:'/sign-in/done'+(query&&'?'+query),'Cache-Control':'private, no-store'}});
};

emailLink.get('/sign-in/done',guarded(async c=>{
  const who=await c.var.identify();
  if(!who)return show(c,{kind:'no-cookie'});
  return show(c,{kind:new URL(c.req.url).searchParams.has('added')?'added':'done'});
}));
emailLink.get('/sign-in/:token',guarded(async c=>{
  const token=c.req.param('token')!,link=await openLink(c.env,token);
  if(!link)return show(c,{kind:'dead'},404);
  if(link.user_id!==null&&(await c.var.identify())?.id!==link.user_id)return show(c,{kind:'elsewhere'});
  return show(c,{kind:link.user_id===null?'sign-in':'add',token,address:maskEmail(link.email)});
}));
emailLink.post('/sign-in/:token',guarded(async c=>{
  if(!fromThisSite(c.req.raw,c.var.extraOrigins))return show(c,{kind:'refused'},403);
  const token=c.req.param('token')!,link=await openLink(c.env,token);
  if(!link)return show(c,{kind:'dead'},404);
  const who=await c.var.identify();
  if(link.user_id!==null){
    // Only in the browser of that account: else someone could have a stranger's address confirmed for an account of their own.
    if(who?.id!==link.user_id)return show(c,{kind:'elsewhere'},403);
    return await addByLink(c.env,token,who.id)?done(c,true):show(c,{kind:'dead'},404);
  }
  const account=await signInByLink(c.env,token);
  if(!account)return show(c,{kind:'dead'},404);
  if(who)await db(c.env).prepare('DELETE FROM sessions WHERE id=?').bind(who.sessionId).run();
  const response=done(c,false);
  response.headers.append('Set-Cookie',await startSession(db(c.env),account,c.req.raw));
  return response;
}));
