// Optional for the Chat edition only. This page owns the AI choice.
// No text, files or preferences in storage, history, links or a service worker.
import {html} from '../../public/ui.js';
import {photoBytes} from '../../worker/chat-jpeg.mjs';
import {agreement} from '../../worker/chat-permission.mjs';

const link=(href,label)=>html`<a target="_blank" rel="noreferrer" href="${href}">${label}</a>`;
// The name of the words in `notice`. The Worker refuses a question under another
// name, so change both together, whenever the words change.
const approved='anthropic-adult-v1';

export function notice(){
  return html`<article class="bubble buddy-notice">
    <strong>Ask with AI?</strong>
    <p>Your question goes to Anthropic, the company behind the AI Claude, with your last few AI messages, the trip on this page and any photo you add. Anthropic normally deletes them within 30 days, and keeps them longer if the law or its rules against misuse require it. It doesn’t train its AI on them by default.</p>
    <p>We don’t save chats or photos. AI can be wrong. Don’t rely on it for safety or navigation.</p>
    <div class="buddy-permission"><label><input type="checkbox" name="terms"><span>${agreement.before}${link('https://skippercast.com/terms.html','Terms of Use')}${agreement.after}</span></label></div>
    <p>${link('https://skippercast.com/privacy','Privacy Policy')} · ${link('https://privacy.claude.com/en/articles/7996866-how-long-do-you-store-my-organization-s-data','How long Anthropic keeps messages')} · ${link('https://privacy.claude.com/en/articles/7996868-is-my-data-used-for-model-training','Anthropic and AI training')}</p>
    <div class="buddy-actions">
      <button type="button" data-buddy="agree" disabled>Agree and continue</button>
      <button type="button" data-buddy="local">Not now</button>
    </div></article>`;
}

// The engine's words stay plain text. One address in them may be tapped, and only
// on these two sites.
const allowed=['https://skippercast.com','https://wildlife.ca.gov'];
function linked(text){
  for(const {0:found,index} of text.matchAll(/https:\/\/[^\s<>"'`\\]+/g)){
    const url=found.replace(/[^\p{L}\p{N}/_=-]+$/u,'');
    if(allowed.some(site=>url.startsWith(site+'/')))return html`${text.slice(0,index)}${link(url,url)}${text.slice(index+url.length)}`;
  }
  return text;
}

export function render({kind,text}){
  return html`<article class="buddy-answer">
    <p class="bubble">${kind==='ai'?linked(text):text}</p>
  </article>`;
}

// What the Worker accepts of an earlier message.
const brief=({role,text})=>({role,text:text.slice(0,500).replace(/[\uD800-\uDBFF]$/,'')});

// Only an entry from the public directory. A beach, private pin, route and
// device location stay on this page, even for the coastal planner.
export function tripFields(c){
  const place=c.coastalPlan?[...c.places.areas,...c.places.ports].find(p=>
    p.region===c.place.region && p.point===c.place.point):c.place;
  if(!place)return;
  return {place:place.id,mode:c.mode,day:c.day,slot:c.slot,target:c.target};
}

// Decode only a local raster. Never upload the file, its name, its metadata
// or an object URL. Preview the exact resized JPEG that will be submitted.
export async function prepare(file){
  if(!file || file.size>12*1024*1024 || !['image/jpeg','image/png','image/webp'].includes(file.type))return;
  let source;
  try{
    const bytes=new Uint8Array(await file.slice(0,12).arrayBuffer());
    const header=String.fromCharCode(...bytes);
    if(!/^(?:\xff\xd8\xff|\x89PNG\r\n\x1a\n|RIFF[\s\S]{4}WEBP)/.test(header))return;
    source=await createImageBitmap(file,{imageOrientation:'from-image'});
    const {width,height}=source;
    const canvas=document.createElement('canvas');
    const ctx=canvas.getContext('2d',{alpha:false});
    for(const limit of [1024,800,640]){
      const scale=Math.min(1,limit/Math.max(width,height));
      canvas.width=Math.round(width*scale);canvas.height=Math.round(height*scale);
      if(Math.min(canvas.width,canvas.height)<32)return;
      ctx.fillStyle='#fff';ctx.fillRect(0,0,canvas.width,canvas.height);
      ctx.drawImage(source,0,0,canvas.width,canvas.height);
      const jpeg=photoBytes(canvas.toDataURL('image/jpeg',.86).split(',')[1]);
      if(jpeg)return {jpeg};
    }
  }catch{ /* Offer a retry without revealing the file name. */ }
  finally{source?.close();}
}

export function answers(request,challenge){
  let enabled=false,accepted=false,until=0,photoUntil=0;
  const photoWait=()=>Date.now()<photoUntil?'Photo limit reached. Ask without a photo.':'';
  const ready=()=>enabled && globalThis.navigator?.globalPrivacyControl!==true && Date.now()>=until;
  const failed='AI is unavailable. Try This trip or Plan my day.';
  return {
    ready,notice,render,prepare,photoWait,
    agreed:()=>accepted,
    async agree(){
      const {version,terms,confirmed}=agreement;
      const result=await request('agree',{'Content-Type':'application/json'},JSON.stringify({agreed:true,version,terms}));
      const data=result?.status===201 && await result.json().catch(()=>null);
      if(data?.reference){
        accepted=true;
        return {on:true,note:'AI is on. Your agreement reference is '+data.reference+'. '+confirmed};
      }
      if(result?.status===404)enabled=false;
      const reason={400:'This page is out of date. Reload it to use AI.',429:'Chat limit reached. Try AI again in a few minutes.'}[result?.status];
      return {note:reason??'Your agreement couldn’t be saved, so AI stays off. The buttons still work.',stopped:result?.status===404};
    },
    status(response){
      // A slow, older status must not undo an agreement made meanwhile.
      if(response?.headers.get('X-Chat-Agreed')==='1')accepted=true;
      if(response)enabled=response.status===204 && response.headers.get('X-Chat-AI')==='available';
    },
    async ask(c,text,image,talk=[]){
      const trip=tripFields(c);
      if(!ready() || !trip)return {note:failed};
      if(image && photoWait())return {note:photoWait()};
      const result=await request('ask',{'Content-Type':'application/json'},
        JSON.stringify({notice:approved,text,trip,...talk.length && {history:talk.map(brief)},...image && {photo:image.jpeg}}));
      if(result?.status===429){
        const wait=Number(result.headers.get('Retry-After'));
        const seconds=Number.isSafeInteger(wait) && wait>0 && wait<=86460?wait:60;
        const textWait=Number(result.headers.get('X-Chat-Text-Wait'));
        const limitedPhoto=image && result.headers.has('X-Chat-Text-Wait') &&
          Number.isSafeInteger(textWait) && textWait>=0 && textWait<seconds;
        const now=Date.now(),deadline=now+seconds*1000;
        if(limitedPhoto)photoUntil=deadline;
        until=limitedPhoto?now+textWait*1000:deadline;
        const verify=result.headers.has('X-Chat-Challenge');
        if(verify)void challenge(result).then(ok=>{
          if(!ok)return;
          if(limitedPhoto && deadline===photoUntil)photoUntil-=60000;
          if(!limitedPhoto && deadline===until)until-=60000;
        });
        const minutes=Math.ceil(seconds/60),hours=Math.floor(minutes/60);
        const duration=(n,unit)=>n?n+' '+unit+(n===1?'':'s'):'';
        const delay=[duration(hours,'hour'),duration(minutes%60,'minute')].filter(Boolean).join(' ');
        const timing=verify?'Wait up to '+delay+'. A successful check cuts one minute.':'Try again in '+delay+'.';
        if(limitedPhoto)return {note:'Photo limit reached. '+timing+' Text questions have a separate limit.'};
        return {note:'AI limit reached. '+timing+' The buttons still work.'};
      }
      const answer=await result?.json().catch(()=>null);
      if(result?.status===200 && answer?.text)return {answer};
      if(result?.status===503 && answer?.fallback==='budget'){
        const now=new Date();
        until=Date.UTC(now.getUTCFullYear(),now.getUTCMonth(),now.getUTCDate()+1);
        return {note:'Today’s AI budget is full. The buttons still work.'};
      }
      if(result?.status===403){
        accepted=false;
        return {note:'Please agree again before using AI. This question didn’t go to Anthropic. If you keep seeing this, allow cookies for this site.'};
      }
      if(result?.status===404)enabled=false;
      return {note:failed,stopped:result?.status===404};
    }
  };
}
