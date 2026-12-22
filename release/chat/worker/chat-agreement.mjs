// The guest's one agreement before a first AI message or photo. The record is
// saved before the browser gets a cookie, and AI stays shut without one.
// Neither holds a name, address, device, visit count or question.
import {agreement} from './chat-permission.mjs';
import {signKey,sign,verify} from './chat-sign.mjs';
import {call} from './chat-consent.mjs';

const cookie='__Host-sc_terms';
// It opens AI on one browser for a year, then it is asked again.
export const term=365*86400000;
// The signature covers both versions, so changing either asks everyone again.
const purpose=value=>['agreed',agreement.terms,agreement.version,value].join(':');

export async function agreed(req,env){
  const raw=(req.headers.get('Cookie')||'').split(';').map(s=>s.trim()).find(s=>s.startsWith(cookie+'='))?.slice(cookie.length+1);
  const match=raw?.match(/^[0-9a-f-]{36}\.(\d{13})\.([\w-]{43})$/);
  const age=Date.now()-Number(match?.[1]);
  return !!match && age>=0 && age<term &&
    verify(await signKey(env.CHAT_SIGNING_KEY),purpose(raw.slice(0,-44)),match[2]);
}

export async function agree(env,body){
  const {version,terms}=agreement;
  if(!body || Object.keys(body).length!==3 || body.agreed!==true || body.version!==version || body.terms!==terms)
    return {status:400};
  const id=crypto.randomUUID(),at=Date.now(),value=id+'.'+at;
  if((await call(env.CHAT_CONSENT,{op:'agree',id,at,version,terms})).status!==201)return {status:503};
  const tag=await sign(await signKey(env.CHAT_SIGNING_KEY),purpose(value));
  return {status:201,data:{reference:id},
    cookie:cookie+'='+value+'.'+tag+'; Path=/; Max-Age='+term/1000+'; HttpOnly; Secure; SameSite=Strict'};
}
