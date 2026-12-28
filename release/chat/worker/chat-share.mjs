import {photoBytes} from './chat-jpeg.mjs';
import {lifetime} from './chat-inbox.mjs';
import {call} from './chat-consent.mjs';
import {strong,signKey,sign,verify,fingerprint} from './chat-sign.mjs';
import {wording,validCredit} from './chat-permission.mjs';

export function accepting(env){
  return env.CHAT_FEATURE_CATCH==='1' && !!env.CHAT_INBOX && strong(env.CHAT_REVIEW_OWNER);
}

export async function inbox(env,body){
  const queue=env.CHAT_INBOX.get(env.CHAT_INBOX.idFromName('private'));
  const res=await queue.fetch('https://internal.invalid/submissions',{method:'POST',body:JSON.stringify(body)});
  if(!res.ok)throw Error('Inbox unavailable');
  return res.json();
}

const purpose=async(id,form,photo)=>
  ['one-photo',wording.version,id,form,await fingerprint(photo)].join(':');

// No image, hash, user or invitation is written to the inbox. A separate
// final confirmation must return this same cleaned image from this device.
export async function invitation(env,visit,photo,analysis,send){
  if(!accepting(env) || !visit.id || visit.invited || analysis.people!=='none' ||
    analysis.confidence!=='high' || analysis.size!=='notable' || analysis.concerns!=='none visible' ||
    /\bor\b|quillback|yelloweye/i.test(analysis.species))return;
  if((await send({op:'invite'})).status!==204)return;
  const form=crypto.randomUUID()+'.'+(Date.now()+lifetime);
  const key=await signKey(env.CHAT_SIGNING_KEY);
  const tag=await sign(key,await purpose(visit.id,form,photo));
  return {grant:form+'.'+tag,version:wording.version};
}

export async function submit(env,visit,body,send){
  if(!visit.id || !visit.invited || !accepting(env))return {status:404};
  if(!body || Object.keys(body).length!==7 || body.version!==wording.version ||
    body.own!==true || body.adult!==true || body.agreed!==true || !validCredit(body.credit) ||
    typeof body.grant!=='string')return {status:400};
  const match=body.grant.match(/^([0-9a-f-]{36})\.(\d{13})\.([\w-]{43})$/);
  if(!match)return {status:403};
  const [,id,deadline,tag]=match,expires=Number(deadline);
  if(expires<=Date.now() || expires>Date.now()+lifetime)return {status:410};
  const photo=photoBytes(body.photo);
  if(!photo || photo!==body.photo)return {status:400};
  const key=await signKey(env.CHAT_SIGNING_KEY);
  if(!await verify(key,await purpose(visit.id,id+'.'+deadline,photo),tag))return {status:403};
  const {status,pauseCount}=await send({op:'status'});
  if(status!==204)return {status:404};
  const {version,own,adult,agreed,credit}=body;
  const result=await inbox(env,{op:'save',id,expires,version,credit,photo,own,adult,agreed,pauseCount});
  return result.status===201?{status:201,data:{id}}:{status:result.status};
}
