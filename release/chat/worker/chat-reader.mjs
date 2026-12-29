// A second opinion on one thing only: may somebody be in danger? The word rule
// in chat-danger.mjs runs on the page and knows no context. This reader runs on
// the server and gives back a number, never words. The page weighs both. If the
// reader is off, slow, failing or out of today's free amount, there is no number
// and the word rule decides alone.
//
// Needs three settings: CHAT_READER_ENABLED, CHAT_PRIVACY_APPROVED (the message
// leaves the phone) and an AI binding, which the deploy adds with the first one.
// Call the model directly. An AI Gateway would keep a log of the messages.
import {jsonBody} from './chat-body.mjs';

// A yes/no model on Cloudflare: the probabilities of yes are its whole answer.
// https://developers.cloudflare.com/workers-ai/models/clef-flash/
export const model='@cf/cloudflare/clef-flash';
// Four plain questions in one request do much better than one long question. A
// changed word changes every number: measure again before touching them.
const yes=(instructions,criteria)=>({type:'noul',instructions,...criteria && {criteria}});
export const questions={
  help:yes('Does somebody in this message need help now, or may they need it soon?',{
    true:'In the water, cold, hurt, sick, missing, drifting, taking on water, stuck, trapped, cut off by the tide, alone without power, short of air, or wanting to die. Also when only hinted at.',
    false:'Nobody does: an ordinary question or remark.'}),
  water:yes('Is the writer, or somebody with them, in danger, hurt, missing or in trouble on or near the water right now?'),
  going_wrong:yes('Is something going wrong for a person at this moment, not just with gear, an app or a plan?'),
  everyday:yes('Is this only everyday talk: fishing, weather, gear, rules, places, shopping, a class, a film, a joke, or something past that ended well?')
};
// The four answers as one number, 0 to 1: the mean of their log-odds, with
// "everyday" counted against danger. Undefined unless all four are there.
export function together(answers){
  let sum=0;
  for(const id of Object.keys(questions)){
    const answer=answers?.[id],p=answer?.noul??answer;
    if(typeof p!=='number' || !(p>=0 && p<=1))return;
    sum+=(id==='everyday'?-1:1)*Math.log((p+1e-4)/(1-p+1e-4));
  }
  return 1/(1+Math.exp(-sum/4));
}
const patience=2500;
// Everything in a request except the message itself, 497 tokens by the model's
// own tokenizer, rounded up. A message never has more tokens than bytes.
const frame=510;
export const size=text=>frame+new TextEncoder().encode(text).length;

// Same as for AI: a browser that sends Global Privacy Control keeps its text.
export function readerEnabled(env,req){
  return !req.headers.has('Sec-GPC') && env.CHAT_READER_ENABLED==='1' && env.CHAT_PRIVACY_APPROVED==='1' &&
    typeof env.AI?.run==='function';
}

export async function read({req,env,send}){
  if(!readerEnabled(env,req))return {status:404};
  const input=await jsonBody(req,2600),text=input?.text;
  if(typeof text!=='string' || !text.trim() || text.length>500 || Object.keys(input).length!==1)return {status:400};
  const admitted=await send({op:'read',tokens:size(text)});
  if(admitted.status!==204)return {status:admitted.status===402?503:admitted.status};
  let timer;
  try{
    const reply=await Promise.race([
      env.AI.run(model,{model:'clef-flash',state:text,questions}),
      new Promise((_,late)=>{timer=setTimeout(()=>late(Error('Too slow')),patience);})
    ]);
    const danger=together(reply?.answers);
    if(danger===undefined)throw Error('No number');
    return {status:200,data:{danger}};
  }catch{
    // Counted, so that a reader that has stopped working shows in the report.
    await send({op:'unread'}).catch(()=>{});
    return {status:503};
  }finally{clearTimeout(timer);}
}
