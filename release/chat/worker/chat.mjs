// Opt-in wrapper for the guest Worker. No configuration, public route or
// account service is installed by importing this module.
export {ChatRoom} from './chat-room.mjs';
export {ChatInbox} from './chat-inbox.mjs';
export {ChatConsent} from './chat-consent.mjs';
import {aiEnabled,ask} from './chat-ai.mjs';
import {readerEnabled,read} from './chat-reader.mjs';
import {jsonBody,emptyBody} from './chat-body.mjs';
import {accepting,inbox,submit} from './chat-share.mjs';
import {review} from './chat-review.mjs';
import {devicePage} from './chat-device.mjs';
import {agree,agreed} from './chat-agreement.mjs';
import {maxPhoto} from './chat-jpeg.mjs';
export const chatPath='/rebuild-a/chat/';
import {widget} from './chat-widget.mjs';
const origin='https://skippercast.com';
const day=86400000;
const cookie='__Host-sc_chat';
const asked='__Host-sc_asked=1';
const cookieOptions='; Path=/; Max-Age=2592000; HttpOnly; Secure; SameSite=Strict';
import {strong,signKey,sign,verify,authorized} from './chat-sign.mjs';
export function respond(status,headers={},data){
  return new Response(data===undefined?null:JSON.stringify(data),{status,headers:{
    'Content-Type':'application/json','Cache-Control':'private, no-store','Referrer-Policy':'no-referrer',
    'Cross-Origin-Resource-Policy':'same-origin','X-Content-Type-Options':'nosniff',...headers}});
}

// The signed visit count travels with the device. No visitor history table.
// Owner status is separately authenticated and revoked by rotating its key.
async function visitor(req,env,enroll){
  const key=await signKey(env.CHAT_SIGNING_KEY);
  const ip=req.headers.get('CF-Connecting-IP');
  if(!ip || !/^[0-9a-f:.]{2,45}$/i.test(ip))throw Error('Missing edge address');
  const network=await sign(key,'network:'+ip);
  const today=Math.floor(Date.now()/day);
  const jar=(req.headers.get('Cookie')||'').split(';').map(s=>s.trim());
  const raw=jar.find(s=>s.startsWith(cookie+'='))?.slice(cookie.length+1);
  const match=raw?.match(/^([0-9a-f-]{36})\.(\d{5})\.([123])\.([og])\.([\w-]{43})$/);
  const ownerKey=strong(env.CHAT_OWNER_KEY)?await signKey(env.CHAT_OWNER_KEY):null;
  const prior=match?.[4]==='o'?ownerKey:key;
  const valid=match && prior && today>=+match[2] && today-Number(match[2])<30 &&
    await verify(prior,'visit:'+raw.slice(0,-44),match[5]);
  const owner=enroll || !!valid && match[4]==='o';
  const id=valid?match[1]:crypto.randomUUID();
  const days=valid?Math.min(3,+match[3]+Number(today>+match[2])):1;
  // A day refresh must never overwrite an invitation from another tab.
  // This separate bit can suppress a prompt but grants no permission.
  const invited=jar.includes(asked);
  const value=[id,today,days,owner?'o':'g'].join('.');
  const signed=value+'.'+await sign(owner?ownerKey:key,'visit:'+value);
  // Without a valid cookie, direct POSTs share one tight device bucket.
  const device=await sign(key,owner?'owner':valid?'device:'+id:'unknown:'+network);
  return {actor:{network,device,tier:owner?'owner':days===3?'returning':'fresh'},
    id:valid?id:null,invited,headers:signed===raw?{}:{'Set-Cookie':cookie+'='+signed+cookieOptions}};
}

export {authorized} from './chat-sign.mjs';

async function check(req,env,send,fetcher){
  const challenge=req.headers.get('X-Chat-Challenge'),token=req.headers.get('X-Chat-Proof');
  if(!/^[0-9a-f-]{36}$/.test(challenge)||!token||token.length>2048)return respond(400);
  const start=await send({op:'verify',challenge});
  if(start.status!==204)return respond(start.status);
  const res=await fetcher('https://challenges.cloudflare.com/turnstile/v0/siteverify',{
    method:'POST',redirect:'manual',signal:AbortSignal.timeout(3500),
    body:new URLSearchParams({secret:env.CHAT_TURNSTILE_SECRET,response:token})});
  const result=res.ok && await res.json();
  if(result.success!==true || result.hostname!=='skippercast.com' || result.action!=='chat' ||
    result.cdata!==challenge)return respond(403);
  return respond((await send({op:'passed',challenge})).status);
}

export function withChat(guest,fetcher=fetch,edition){
  return {...guest,async fetch(req,env,ctx){
    const url=new URL(req.url);
    if(!url.pathname.startsWith(chatPath))return guest.fetch(req,env,ctx);
    if(url.origin===origin && url.pathname===chatPath+'device')return devicePage(req,env);
    if(url.origin===origin && url.pathname.startsWith(chatPath+'review/'))return review(req,env,chatPath+'review/');
    const op=url.pathname.slice(chatPath.length);
    // Every visit asks for the status. While Chat is off or paused, an empty 200
    // keeps an error out of each visitor's console. Only a 204 that names
    // a start file opens Chat.
    const closed=url.origin===origin && !url.search && op==='status' && req.method==='GET'?200:404;
    if(url.origin!==origin || url.search || env.CHAT_ENABLED!=='1' || !env.CHAT_ROOM ||
      !strong(env.CHAT_SIGNING_KEY))return respond(closed);
    if(!['status','rules','challenge','widget','owner','pause','resume','report','ask','submit','agree','read'].includes(op))return respond(404);
    if(req.method!==(['status','widget'].includes(op)?'GET':'POST'))return respond(405);
    if((req.method==='POST' && req.headers.get('Origin')!==origin) ||
      ![null,'same-origin'].includes(req.headers.get('Sec-Fetch-Site')))return respond(403);
    try{
      if(!['ask','submit','agree','read'].includes(op) && !await emptyBody(req))return respond(400);
      const admin=['owner','pause','resume','report'].includes(op);
      if(admin && !await authorized(req,env.CHAT_OWNER_KEY))return respond(403);
      const visit=await visitor(req,env,op==='owner');
      const {actor,headers}=visit;
      const room=env.CHAT_ROOM.get(env.CHAT_ROOM.idFromName('site'));
      const send=async data=>{
        const res=await room.fetch('https://internal.invalid/limit',{method:'POST',
          body:JSON.stringify({...actor,funding:env.CHAT_AI_FUNDING,...data})});
        if(!res.ok)throw Error('Room unavailable');
        return res.json();
      };
      if(op==='owner')return respond(204,headers);
      const turnstile=!!(env.CHAT_TURNSTILE_SECRET && env.CHAT_TURNSTILE_SITE);
      if(op==='widget'){
        if(!turnstile || req.headers.get('Sec-Fetch-Dest')!=='iframe' ||
          (await send({op})).status!==204)return respond(404);
        return widget();
      }
      if(op==='challenge')return turnstile?await check(req,env,send,fetcher):respond(404);
      if(op==='agree'){
        if(!aiEnabled(env,edition,req))return respond(404);
        const input=await jsonBody(req,256);
        // One ordinary Chat action, so a script can't fill the record store.
        const admitted=await send({op:'rules',turnstile:false});
        if(admitted.wait)headers['Retry-After']=String(admitted.wait);
        const result=admitted.status===204?await agree(env,input):admitted;
        const response=respond(result.status,headers,result.data);
        if(result.cookie)response.headers.append('Set-Cookie',result.cookie);
        return response;
      }
      if(op==='read'){
        const result=await read({req,env,send});
        return respond(result.status,headers,result.data);
      }
      if(op==='submit'){
        if(!aiEnabled(env,edition,req) || !accepting(env) || !visit.invited)return respond(404);
        const result=await submit(env,visit,await jsonBody(req,maxPhoto+2048),send);
        return respond(result.status,headers,result.data);
      }
      const result=op==='ask'?await ask({req,env,ctx,guest,edition,fetcher,send,turnstile,visit}):await send({op,turnstile});
      // While paused, nobody new gets a cookie.
      if(result.status===404)return respond(closed);
      // Do not acknowledge a pause until the inbox also rejects every
      // confirmation admitted before that pause, even across a restart.
      if(op==='pause' && env.CHAT_INBOX){
        const stop=await inbox(env,{op:'pause',pauseCount:result.pauseCount});
        if(stop.status!==204)return respond(503);
      }
      // Without an approved month every question would be refused, so do
      // not ask anyone to accept the AI notice.
      if(op==='status' && result.status===204 && result.funded && aiEnabled(env,edition,req)){
        headers['X-Chat-AI']='available';
        if(await agreed(req,env))headers['X-Chat-Agreed']='1';
        if(accepting(env) && !visit.invited)headers['X-Chat-Feature']='available';
      }
      if(op==='status' && result.status===204 && readerEnabled(env,req))headers['X-Chat-Reader']='available';
      if(result.wait)headers['Retry-After']=String(result.wait);
      if(result.textWait!==undefined)headers['X-Chat-Text-Wait']=String(result.textWait);
      if(result.challenge){
        headers['X-Chat-Challenge']=result.challenge;
        headers['X-Chat-Site']=env.CHAT_TURNSTILE_SITE;
      }
      // Name the file that starts this Chat release. Guest files are cached
      // for a year, so a fixed name would keep serving the first one.
      if(op==='status' && result.status===204 && edition?.chatStart)headers['X-Chat-Start']=edition.chatStart;
      const response=respond(result.status,headers,result.data??result.counts);
      if(result.data?.offer || visit.invited && headers['Set-Cookie'])
        response.headers.append('Set-Cookie',asked+cookieOptions);
      return response;
    }catch{return respond(503);}
  }};
}
