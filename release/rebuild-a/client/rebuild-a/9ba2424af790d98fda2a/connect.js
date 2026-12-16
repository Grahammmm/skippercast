import {answer} from './friend.js';
import {guestOnly} from './ui.js';

export const tripFor=({place,mode,target,day,slot})=>({place:place.id,mode,target,day,slot});
const key='rebuild-a-sync-v1';
const hint=()=>{try {return !guestOnly && localStorage.getItem(key)==='1';}catch{return false;}};

// One guest check per browser. Keep a digest for matching, never the plan
// itself. No account, chat, map position or private request is involved.
const lookKey='rebuild-a-look-v1';
let visit;
function validCheck(s){
  return s && Number.isSafeInteger(s.at) && Number.isSafeInteger(s.file) &&
    s.file>0 && s.file<=s.at && [s.wind,s.sea].every(t=>t===null || (Number.isSafeInteger(t) && t>0)) &&
    [s.checked,s.recent,s.offline,s.gap].every(t=>typeof t==='boolean') &&
    Number.isFinite(s.score) && s.score>=0 && s.score<=10 && Number.isInteger(s.score*10);
}
export async function lastLook(ctx,node){
  if(!node || !ctx.pack || ctx.member || hint() || document.hidden)return;
  const {r,now}=ctx;
  const check={at:now,file:ctx.pack.saved,wind:r.point?.windAt??null,sea:r.point?.seaAt??null,
    checked:r.checked,recent:r.recent,offline:ctx.offline,gap:r.forecastGap,score:r.fishing.score};
  if(!validCheck(check))return;
  try{
    const bytes=new TextEncoder().encode(JSON.stringify(tripFor(ctx)));
    const match=Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',bytes))).join('.');
    return await navigator.locks.request(lookKey,()=>{
      if(!node.isConnected || document.hidden || ctx.member || hint())return;
      const raw=localStorage.getItem(lookKey);
      let prior;
      try{prior=JSON.parse(raw || 'null');}catch{ /* Ignore malformed local state. */ }
      if(!validCheck(prior))prior=null;
      // File times can break an observation tie only for the same trip.
      // Different regions can have different forecast schedules.
      const sameTrip=prior?.match===match;
      if(prior?.at>now || (sameTrip && prior.at===now && prior.file>check.file))return;
      // Keep the previous visit fixed through a retry or a redraw. Do not
      // let the retry compare the current reading to itself.
      if(visit?.match!==match){
        const before=sameTrip && now-prior.at<=7*86400 ? prior : null;
        visit={match,before,first:check};
      }
      localStorage.setItem(lookKey,JSON.stringify({match,...check}));
      const before=visit.before || visit.first;
      if(before.at>now || now-before.at>7*86400 || (before.at===now && before.file===check.file))return;
      if(!visit.before && before.file===check.file && now-before.at<60)return;
      return {before,check};
    });
  }catch{ /* The decision and its timestamp stand alone without local storage. */ }
}

// The browser can signal online before the service worker reaches the
// network. Retry a saved response once. Never promote it to a new reading.
export async function freshForecast(region,previous,read,active) {
  for(let attempt=0;attempt<2;attempt++){
    if(attempt)await new Promise(resolve=>setTimeout(resolve,1500));
    if(!active() || !navigator.onLine)return;
    let saved=false;
    const pack=await read(()=>{saved=true;}).catch(()=>null);
    if(!active() || !navigator.onLine)return;
    if(!pack || saved)continue;
    if(pack.id===region && Number.isSafeInteger(pack.saved) &&
      pack.saved>0 && pack.saved>=(previous?.saved ?? 0))return pack;
    return;
  }
}

// Signed-in data stays in memory. A visit without a sign-in hint needs no
// private request, even for a local chat. The service worker ignores all POSTs.
export function features({state,changed,feedback,go,visible}) {
  let session;
  function load() {
    session??=import('./member.js').then(({session})=>session({
      feedback,go,places:()=>state.places,
      update:(member,op)=>{
        if(!member || !state.member || op==='confirm')state.messages=[];
        state.member=member;
        changed(op);
      }
    }));
    return session;
  }
  async function sync() {
    if(navigator.onLine && !document.hidden && (hint()||state.member))await (await load()).run('sync');
  }
  document.addEventListener('visibilitychange',()=>{void sync();});
  window.addEventListener('online',()=>{void sync();});
  window.addEventListener('pageshow',e=>{if(e.persisted)void sync();});
  window.addEventListener('storage',e=>{if(e.key===key && !session && hint())void sync();});
  setInterval(()=>{if(state.member && (visible()||document.querySelector('#membership[open]')))void sync();},30000);

  async function change(op,ctx,params={}) {
    if(!navigator.onLine)return feedback('Reconnect to sync this change.');
    const client=await load();
    const trip=tripFor(ctx);
    const run=async()=>{
      const result=await client.run(op,{trip,...params});
      if(op==='save' && result?.signedIn)feedback('Trip saved. Find it under My SkipperCast.');
      return result;
    };
    if(state.member)return run();
    client.open(op==='watch'?'Turn on an in-app watch for this place and fishing style. Only Boat trips can match.':'Save this trip.',run);
  }
  async function ask(question,ctx) {
    const typed=question instanceof HTMLInputElement;
    const text=(typed?question.value:question).trim().slice(0,320);
    if(!text || !ctx?.place)return;
    const list=state.messages;
    if(typed)question.value='';
    if(state.member && !ctx.offline) {
      const sent=await (await load()).run('ask',{text,trip:tripFor(ctx)});
      // A failed submission may return after a new draft, port or sign-in.
      if(!sent && typed && state.messages===list) {
        const field=document.getElementById('question');
        if(field instanceof HTMLInputElement && !field.value)field.value=text;
      }
      return sent;
    }
    // Remember where this local answer belongs without sending or saving it.
    const remote=state.member?.messages;
    const after=remote && {at:remote.at(-1)?.at,count:remote.length};
    list.push({side:'me',text,after},{side:'them',...answer(text,ctx),after});
    if(list.length>24)list.splice(0,2);
    changed('guest');
  }
  return {sync,change,ask,hasAccountHint:hint,open:async()=>{(await load()).open();}};
}
