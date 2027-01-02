// The shared engine writes every AI answer. The site's own program hands it to
// withChat as {hold, ready(env), answer(input)}. Nothing from a question, photo
// or answer is stored or logged here.
import {selection} from './chat-forecast.mjs';
import {question,emergency,callForHelp,dangerLine} from './chat-policy.mjs';
import {photoBytes,maxPhoto} from './chat-jpeg.mjs';
import {agreed} from './chat-agreement.mjs';
import {jsonBody} from './chat-body.mjs';

// The owner approves these exact words, so the setting has to name them. The
// page shows them and sends the same name with every question.
const notice='anthropic-adult-v1';
// The engine stops by itself after 30 seconds. This is for one that doesn't, and
// still ends before the page's 40.
const patience=35000;

export function aiEnabled(env,edition,req,engine){
  if(req.headers.has('Sec-GPC') || env.CHAT_AI_ENABLED!=='1' || env.CHAT_PRIVACY_APPROVED!==notice ||
    !edition?.directory?.targets || !env.CHAT_CONSENT || !(Number.isSafeInteger(engine?.hold) && engine.hold>0))return false;
  // A broken engine must not take the rest of Chat down.
  try{return engine.ready(env)===true;}catch{return false;}
}

// At most six earlier messages, as the page keeps them.
const earlier=rows=>Array.isArray(rows) && rows.length<=6 && rows.every(row=>row && Object.keys(row).length===2 &&
  ['user','assistant'].includes(row.role) && typeof row.text==='string' && row.text.trim() && row.text.length<=500);

// "¿y mañana?" says enough, but "Avila" or "ok" doesn't.
const inSpanish=text=>dangerLine(text).startsWith('Si ');
function languageOf(text,history){
  const before=history.findLast(row=>row.role==='user')?.text;
  return inSpanish(text) || text.split(' ').length<=3 && before && inSpanish(before)?'es':'en';
}

const fallback=reason=>({status:503,data:{fallback:reason}});

export async function ask({req,env,edition,engine,send,turnstile}){
  if(!aiEnabled(env,edition,req,engine))return {status:404};
  if(!await agreed(req,env))return {status:403};
  const input=await jsonBody(req,16384+maxPhoto);
  const text=question(input?.text);
  const trip=selection(input?.trip,edition.directory,Math.floor(Date.now()/1000));
  if(!text || !trip || input.notice!==notice)return {status:400};
  const photo=Object.hasOwn(input,'photo'),talked=Object.hasOwn(input,'history');
  if(Object.keys(input).length!==3+Number(photo)+Number(talked) || talked && !earlier(input.history))return {status:400};
  const jpeg=photo?photoBytes(input.photo):undefined;
  if(photo && !jpeg)return {status:400};
  const history=input.history??[];
  const admitted=await send({op:'ai',photo,hold:engine.hold,turnstile});
  if(admitted.status===402)return fallback('budget');
  if(admitted.status!==204)return admitted;
  const settle=costMicros=>send({op:'settle',receipt:admitted.receipt,costMicros});
  if(emergency(input.text)){
    // A failed booking must not cost anyone the call for help.
    await settle(0).catch(()=>{});
    return {status:200,data:callForHelp(text)};
  }
  try{
    const {place,day,slot,mode,target}=trip;
    const {text:words,costMicros}=await engine.answer({env,question:text,photo:jpeg,history,language:languageOf(text,history),
      place:{id:place.id,region:place.region},trip:{day,hour:slot,mode,target},signal:AbortSignal.timeout(patience)});
    // Without a known cost the whole hold stays booked.
    if(Number.isSafeInteger(costMicros) && costMicros>=0 && (await settle(costMicros)).status!==204)return fallback('unavailable');
    // Someone may have paused Chat while the engine was at work.
    if((await send({op:'status'})).status!==204)return {status:404};
    return typeof words==='string' && words.trim()?{status:200,data:{kind:'ai',text:words}}:fallback('unavailable');
  }catch{return fallback('unavailable');}
}
