import {html} from '../public/ui.js';
import {inbox} from './chat-share.mjs';
import {keep} from './chat-inbox.mjs';
import {call,dayOf} from './chat-consent.mjs';
import {bodyText,emptyBody} from './chat-body.mjs';
import {authorized,strong,signKey,sign,verify} from './chat-sign.mjs';

const cookie='__Secure-sc_review';
const duration=15*60000;
const fields=(value,path,seconds)=>cookie+'='+value+'; Path='+path+'; Max-Age='+seconds+'; Secure; HttpOnly; SameSite=Strict';
const reply=(status,body=null,headers={})=>new Response(body,{status,headers:{
  'Cache-Control':'private, no-store','Content-Type':'text/html; charset=utf-8',
  'Content-Security-Policy':"default-src 'none'; style-src 'unsafe-inline'; img-src data:; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
  'Referrer-Policy':'same-origin','X-Robots-Tag':'noindex, noarchive','X-Content-Type-Options':'nosniff',
  'Cross-Origin-Resource-Policy':'same-origin',...headers}});
const hidden=()=>reply(404);

async function session(req,env,path){
  if(!await emptyBody(req))return hidden();
  for(const [role,secret] of [['g',env.CHAT_REVIEW_OWNER],['m',env.CHAT_REVIEW_PARTNER]]){
    if(!await authorized(req,secret))continue;
    const value=[role,Date.now()+duration,crypto.randomUUID()].join('.');
    const tag=await sign(await signKey(secret),'catch-review:'+value);
    return reply(204,null,{'Set-Cookie':fields(value+'.'+tag,path,duration/1000)});
  }
  return hidden();
}

async function reviewer(req,env){
  const raw=req.headers.get('Cookie')?.split(';').map(s=>s.trim()).find(s=>s.startsWith(cookie+'='))?.slice(cookie.length+1);
  const match=raw?.match(/^([gm])\.(\d{13})\.[0-9a-f-]{36}\.([\w-]{43})$/);
  if(!match || +match[2]<=Date.now() || +match[2]>Date.now()+duration)return false;
  const secret=match[1]==='g'?env.CHAT_REVIEW_OWNER:env.CHAT_REVIEW_PARTNER;
  return strong(secret) && await verify(await signKey(secret),'catch-review:'+raw.slice(0,-44),match[3]);
}

function page(path,body,status=200){
  return reply(status,String(html`<!doctype html><html lang="en"><head><meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1"><title>SkipperCast · Catch review</title>
    <style>
    *{box-sizing:border-box}body{color:#10373d;background:#f4f5f0;font:16px/1.5 system-ui;margin:auto;padding:20px;max-width:760px}
    header,article{display:flex;justify-content:space-between;align-items:center;gap:10px}
    h1{font-size:26px;line-height:1.2}small{color:#42666c}article,section{background:white;border-radius:16px;padding:16px;margin:12px 0}
    button,a{border:0;font:inherit;font-weight:650;border-radius:28px;padding:10px 16px;background:#075b59;color:white;cursor:pointer}
    .remove{background:#963415;display:block;margin-top:12px}label{display:block;margin-top:24px}
    form{flex-shrink:0}input{width:18px;height:18px;vertical-align:middle}div,p,small,li{overflow-wrap:anywhere}
    [type=text],[type=date]{display:block;width:100%;height:auto;margin:6px 0 10px;padding:10px;font:inherit}
    img{width:100%;height:auto;max-height:45vh;object-fit:contain;background:#f4f5f0;border-radius:12px}
    a{display:inline-block;margin-top:12px;text-decoration:none}
    </style></head><body><header><h1>Catch review</h1>
    <form action="${path}logout" method="post"><button>Sign out</button></form></header>
    <p>Private submissions · Nothing posts automatically.</p>${body}</body></html>`));
}
const date=t=>new Date(t).toUTCString().slice(0,16);
const info=item=>html`<div><strong>${item.credit || 'No credit requested'}</strong><br>
  <small>${new Date(item.created).toUTCString()}<br>${item.id}<br>
  ${item.posted?'Posted '+date(item.posted):'Deletes itself on '+date(item.created+keep)}</small></div>`;
const idField=id=>html`<input type="hidden" name="id" value="${id}">`;
const unchecked=path=>page(path,html`<section>Consent records can’t be checked right now, so photos stay hidden. Nothing was changed. Try again in a few minutes.</section>`,503);
// Done here, but a restore could still undo it. Check shows the photo again
// if that happened, or the finished record.
const unfinished=(path,id,op)=>page(path,html`<section>${op==='remove'?'The photo is deleted.':'The post is recorded here.'}
  The consent record can’t be reached, so this isn’t final yet. We try again every five minutes.
  <p>Check this number later${op==='remove' && ', before you tell the guest it’s done'}.<br><small>${id}</small></p>
  <form action="${path}view" method="post">${idField(id)}<button>Check</button></form></section>`,202);
const outcomes={posted:'Posted',withdrawn:'Removed at the guest’s request',declined:'Removed by SkipperCast'};

// The photo is gone, so show only what the guest agreed to and when.
async function consent(env,path,id,conflict){
  const {status,record,events,agreement}=await call(env.CHAT_CONSENT,{op:'view',id});
  if(agreement)return page(path,html`${conflict && html`<section role="alert"><strong>Your entry wasn’t saved.</strong>
    The saved day changed after that form was opened. Check it below, and correct it if it’s wrong.</section>`}
    <section><strong>AI Chat agreement</strong><br><small>${id}</small>
    <p>Agreed ${date(agreement.at)} to being 18 or older and to the Terms. Terms ${agreement.terms}. Wording ${agreement.version}. This record has no end date yet.</p>
    ${agreement.optout && html`<p>Arbitration opt-out sent ${date(agreement.optout)}.</p>`}
    <form action="${path}optout" method="post">${idField(id)}<input type="hidden" name="edits" value="${agreement.edits}">
      <label>The day this guest emailed or mailed an arbitration opt-out
      <input type="date" name="sent" required min="${dayOf(agreement.at-86400000)}" max="${dayOf(Date.now())}" value="${agreement.optout||''}"></label>
      <button>${agreement.optout?'Correct the day':'Record the opt-out'}</button></form><a href="${path}">Back to list</a></section>`,conflict?409:200);
  if(status!==200)return page(path,html`<section>No submission, consent record or agreement has that number.<br><a href="${path}">Back to list</a></section>`,404);
  return page(path,html`<section><strong>${record.credit || 'No credit requested'}</strong><br><small>${record.id}</small>
    <p>The photo is no longer here. This is the consent record. It deletes itself on ${date(record.until)}.</p>
    <ul><li>Submitted ${date(record.created)}. Owner confirmed age 18+, photo ownership and social permission. Wording ${record.version}.</li>
    ${events.map(e=>html`<li>${outcomes[e.kind]} ${date(e.at)}</li>`)}</ul><a href="${path}">Back to list</a></section>`);
}

async function list(env,path,before){
  const result=await inbox(env,{op:'list',before});
  if(result.status===503)return unchecked(path);
  if(result.status!==200)return reply(result.status);
  return page(path,html`${before && html`<a href="${path}">Newest submissions</a>`}
    ${!result.items.length && html`<section>No submissions.</section>`}
    ${result.items.map(item=>html`<article>${info(item)}
      <form method="post" action="${path}view">${idField(item.id)}<button>Review</button></form></article>`)}
    ${result.next && html`<form method="post" action="${path}list">
      <input type="hidden" name="before" value="${result.next}"><button>Older submissions</button></form>`}
    <section><form method="post" action="${path}view"><label>Find a submission or agreement number
      <input type="text" name="id" required autocomplete="off"></label><button>Find</button></form></section>`);
}

// A review-only session is issued by an authenticated POST on the operator's
// device. Neither a Chat owner cookie nor a URL can open this list. Keep
// takedown available when new AI requests or submissions are paused.
export async function review(req,env,path){
  const url=new URL(req.url),op=url.pathname.slice(path.length);
  const site=req.headers.get('Sec-Fetch-Site');
  if(!env.CHAT_INBOX || url.search || ![null,'same-origin','none'].includes(site))return hidden();
  try{
    if(req.method==='GET' && !op && await reviewer(req,env))return await list(env,path);
    if(req.method!=='POST' || req.headers.get('Origin')!==url.origin || site==='none')return hidden();
    if(op==='session')return await session(req,env,path);
    if(!await reviewer(req,env))return hidden();
    if(op==='logout')return reply(200,'Signed out.',{'Set-Cookie':fields('',path,0)});
    const text=await bodyText(req,'application/x-www-form-urlencoded',256);
    if(!text)return reply(400);
    const data=new URLSearchParams(text);
    if(op==='list' && data.size===1 && data.has('before'))return await list(env,path,Number(data.get('before')));
    const id=data.get('id')?.trim();
    if(op==='view' && id && data.size===1){
      const {status,entry}=await inbox(env,{op,id});
      if(status===503)return unchecked(path);
      if(!entry)return await consent(env,path,id);
      return page(path,html`<section>
        <img src="data:image/jpeg;base64,${entry.photo}" alt="Submitted catch">${info(entry)}
        <p>Owner confirmed age 18+, photo ownership and social permission. Wording ${entry.version}.</p>
        <p>Check the photo, catch and credit before any manual use. For a takedown, also remove any posts or copies you control.</p>
        <form action="${path}posted" method="post">${idField(id)}
          <label><input type="checkbox" name="shared" value="yes" required> I posted this photo${entry.posted?' again today':'. Keep it past 90 days'}. This button doesn’t post anything.</label>
          <button>Record the post</button></form>
        <form action="${path}remove" method="post">${idField(id)}
          <label><input type="radio" name="confirm" value="withdrawn" required> The guest asked us to take it down.</label>
          <label><input type="radio" name="confirm" value="declined"> We decided to remove it.</label>
          <p>This deletes the photo now. The consent record, without the photo, stays for four years.</p>
          <button class="remove">Remove submission</button>
        </form><a href="${path}">Back to list</a></section>`);
    }
    if(op==='optout' && id && data.size===3 && data.has('sent') && /^\d{1,6}$/.test(data.get('edits'))){
      const result=await call(env.CHAT_CONSENT,{op,id,sent:data.get('sent'),edits:Number(data.get('edits'))});
      return [204,409].includes(result.status)?await consent(env,path,id,result.status===409):reply(result.status);
    }
    const kind=data.get('confirm');
    if(id && data.size===2 && (op==='posted' && data.get('shared')==='yes' ||
      op==='remove' && ['withdrawn','declined'].includes(kind))){
      const result=await inbox(env,{op,id,kind});
      if(result.status===503)return unchecked(path);
      if(result.status===202)return unfinished(path,id,op);
      return result.status===204?reply(303,null,{Location:path}):reply(result.status);
    }
    return reply(400);
  }catch{return reply(503);}
}
