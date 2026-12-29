import {startBuddy} from './buddy.js';
import {chatGuard} from './guard.js';
import {coastalRating} from './model.mjs';
import {nowSec} from '../../public/day.js';
import {answers} from './answers.js';
import {facts} from './facts.js';
import {policy,responseFor,certainly,wantsVerdict,everyday,alarming,dangerLine,familiar} from '../../worker/chat-policy.mjs';

const path='/rebuild-a/chat/';
export async function request(op,headers={},body){
  try{
    return await fetch(path+op,{method:op==='status'?'GET':'POST',headers,body,
      credentials:'same-origin',referrerPolicy:'origin',mode:'same-origin',cache:'no-store',
      redirect:'error',signal:AbortSignal.timeout({ask:26000,read:3500}[op]??5500)});
  }catch{ /* The trip remains usable during a Chat outage. */ }
}

// Load verification only in response to an actual 429. Failure
// keeps the server's full wait. Never resubmit a question from a callback.
async function challenge(response){
  const sitekey=response.headers.get('X-Chat-Site'),id=response.headers.get('X-Chat-Challenge');
  if(response.status!==429 || !sitekey || !id)return false;
  // Never load a third-party script into the page holding a conversation.
  // The frame has an opaque origin. Only public widget parameters leave
  // this page. A dedicated, one-use port returns the proof to this call.
  const room=document.querySelector('.buddy-room');
  if(!room || document.querySelector('.buddy-verify'))return false;
  const dialog=document.createElement('dialog'),frame=document.createElement('iframe');
  const title=document.createElement('strong'),hint=document.createElement('p'),skip=document.createElement('button');
  const {port1,port2}=new MessageChannel();
  let timer,watch;
  try{
    dialog.className='buddy-verify';
    dialog.setAttribute('aria-label','Chat verification');
    title.textContent='Shorten the wait?';
    hint.textContent='Verify to skip the extra minute. Your usual Chat limit still applies.';
    skip.type='button';skip.textContent='Wait instead';
    frame.title='Chat verification';
    frame.sandbox='allow-scripts';
    frame.referrerPolicy='no-referrer';
    frame.src=path+'widget';
    const proof=await new Promise(resolve=>{
      const stop=()=>resolve(null);
      timer=setTimeout(stop,20000);
      dialog.oncancel=skip.onclick=stop;
      watch=new MutationObserver(()=>{if(!room.isConnected)stop();});
      watch.observe(document.body,{subtree:true,childList:true});
      // A managed widget can ask for a tap. A silent success, a blocked
      // script or a timeout never needs a prompt in the guest.
      port1.onmessage=({data})=>{
        if(data?.interactive!==true)return resolve(data);
        if(!room.isConnected || typeof dialog.showModal!=='function')return stop();
        if(dialog.open)return;
        clearTimeout(timer);
        timer=setTimeout(stop,60000);
        dialog.showModal();
      };
      frame.addEventListener('load',()=>frame.contentWindow.postMessage({sitekey,id},'*',[port2]),{once:true});
      dialog.append(title,hint,frame,skip);
      document.body.append(dialog);
    });
    if(typeof proof!=='string' || !proof || proof.length>2048)return false;
    return (await request('challenge',{'X-Chat-Proof':proof,'X-Chat-Challenge':id}))?.status===204;
  }catch{return false;}
  finally{
    clearTimeout(timer);watch?.disconnect();port1.close();
    if(dialog.open)dialog.close();
    dialog.remove();
  }
}

export function coastContext(plan,changes={}){
  const {trip,places,pack,offline}=plan;
  const result=plan.read(changes);
  const {target,place,area,options}=result;
  // Coastal places carry just the target names. Add the port guide's public
  // facts for the Habitat button.
  const species=options.map(s=>({...s,...facts[s.id]}));
  const rating=coastalRating(result,offline);
  const r={...rating,card:species.find(s=>s.id===rating.card?.id)??rating.card};
  return {r,target,place,area,places,pack,offline,day:trip.day,slot:trip.slot,mode:trip.mode,
    now:nowSec(),guide:{species,history:{},rules:[],access:{}},coastalPlan:plan};
}

// The danger reader (worker/chat-reader.mjs). No number means no opinion.
export function dangerReader(ask){
  let on=false,until=0;
  return {
    on:()=>on,
    status(response){
      if(response)on=response.status===204 && response.headers.get('X-Chat-Reader')==='available' &&
        globalThis.navigator?.globalPrivacyControl!==true;
    },
    async read(text){
      if(!on || Date.now()<until)return;
      const response=await ask('read',{'Content-Type':'application/json'},JSON.stringify({text}));
      const danger=response?.status===200 && (await response.json().catch(()=>null))?.danger;
      if(typeof danger==='number' && danger>=0 && danger<=1)return danger;
      // Don't make everybody wait for a reader that is down.
      until=Date.now()+60000;
    }
  };
}

export function connect(api){
  const ai=answers(request,challenge),reader=dangerReader(request);
  const guard=chatGuard(async method=>{
    if(method==='POST')return request('rules');
    const response=await request('status');
    ai.status(response);reader.status(response);
    return response;
  },challenge);
  const urgent=(text,names)=>certainly(text,names)?responseFor('emergency',text).text:null;
  const caution=text=>policy(text)==='safety'?responseFor('safety',text).text:null;
  const refuse=text=>responseFor('safety',text).text;
  // Nothing for an ordinary question. The line for everything else.
  const danger=(text,names,seen)=>everyday(text,names,seen)?null:dangerLine(text);
  const spanish=text=>dangerLine(text).startsWith('Si ');
  startBuddy({...api,guard,reader,coastContext,ai,urgent,caution,refuse,danger,spanish,alarming,wantsVerdict,familiar});
}
