// Optional for the Chat edition only. This page owns the AI choice.
// No text, files or preferences in storage, history, links or a service worker.
import {html} from '../../public/ui.js';
import {officialLinks} from '../../worker/chat-policy.mjs';
import {shortDay,clock} from '../../public/day.js';
import {photoBytes} from '../../worker/chat-jpeg.mjs';
import {agreement} from '../../worker/chat-permission.mjs';
import {eligibility,invite,permission,matches,confirm} from './catch.js';

const time=value=>{
  const t=Date.parse(value)/1000;
  return Number.isFinite(t)?shortDay(t)+' at '+clock(t)+' PT':'unavailable';
};
const link=(href,label)=>html`<a target="_blank" rel="noreferrer" href="${href}">${label}</a>`;
const labels={marine:'NWS marine forecast',coast:'Coast Guard notices',
  fish:'Fish ID guide',limits:'CDFW size and bag limits',season:'In-season changes',areas:'Protected areas',
  report:'CalTIP',health:'California fish advisories',biotoxins:'Domoic acid advisories'};

export function notice(){
  return html`<article class="bubble buddy-notice">
    <strong>Ask with AI?</strong>
    <p>OpenAI checks your question and any photo for harmful content. It also gets your selected trip and public forecast to answer. OpenAI may keep what you send and use it to improve its models. Leave out anything you don’t want shared.</p>
    <p>We don’t save chats. We keep a photo only if you separately submit it for social review. AI can be wrong. Don’t rely on it for safety or navigation.</p>
    <div class="buddy-permission"><label><input type="checkbox" name="terms"><span>${agreement.before}${link('https://skippercast.com/terms.html','Terms of Use')}${agreement.after}</span></label></div>
    <p>${link('https://skippercast.com/privacy','Privacy Policy')} explains what AI Chat sends to OpenAI. ${link('https://openai.com/policies/privacy-policy/','OpenAI privacy')}</p>
    <div class="buddy-actions">
      <button type="button" data-buddy="agree" disabled>Agree and continue</button>
      <button type="button" data-buddy="local">Stay with rules</button>
    </div></article>`;
}

export function render({kind,text,forecast}){
  // A refusal names the place and time it speaks for in its own words.
  // The selected trip's readings could be for another port.
  const refused=kind==='safety',r=refused?null:forecast;
  const readings=r?.readings;
  // Derive the same official destinations locally. Never follow a URL
  // supplied by generated text or a modified response.
  const urls=officialLinks(kind);
  const reference=k=>urls[k] && link(urls[k],labels[k]);
  return html`<article class="buddy-answer">
    <p class="bubble">${text}</p>
    <div class="buddy-references">${[...refused?['marine','coast']:[],'fish','limits','season','areas','report','health','biotoxins'].map(reference)}</div>
    ${r && html`<div class="buddy-station">
      <strong>Selected trip only<br>${r.station} · ${time(r.start)}</strong>
      ${r.warnings.length>0 && html`<b>${r.warnings.join(' · ')}</b>`}
      ${!r.alertsChecked && html`<b>Current warnings unconfirmed. Check the marine forecast.</b>`}
      <span>${readings?'Wind up to '+readings.windKnots+' kt · Gusts '+readings.gustKnots+' kt · Seas '+readings.seasFeet+' ft':
        'No current readings for this window.'}</span>
      <span>Wind issued ${time(r.windIssued)}<br>Seas issued ${time(r.seasIssued)}</span>
      <span>Change the place or time in Trip for a different forecast. Check local closures, surf and launch conditions.</span>
      <div class="buddy-references">${reference('marine')}${reference('coast')}</div>
    </div>`}
  </article>`;
}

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
  let enabled=false,feature=false,accepted=false,until=0,photoUntil=0;
  const photoWait=()=>Date.now()<photoUntil?'Photo limit reached. Ask without a photo or use rules.':'';
  const ready=()=>enabled && globalThis.navigator?.globalPrivacyControl!==true && Date.now()>=until;
  const eligible=c=>{
    const spot=c.coastalPlan?.trip.spot;
    return feature && !spot?.protectedWater && !spot?.caution && !spot?.unconfirmed;
  };
  const failed='AI is unavailable. Rules are still here. Try This trip or Plan my day.';
  return {
    ready,notice,render,prepare,photoWait,invite,permission,
    check:c=>eligible(c)?eligibility():null,
    confirm:(form,share)=>confirm(request,form,share),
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
      return {note:reason??'Your agreement couldn’t be saved, so AI stays off. Rules are still here.',stopped:result?.status===404};
    },
    status(response){
      // A slow, older status must not undo an agreement made meanwhile.
      if(response?.headers.get('X-Chat-Agreed')==='1')accepted=true;
      if(response)enabled=response.status===204 && response.headers.get('X-Chat-AI')==='available';
      if(response)feature=enabled && response.headers.get('X-Chat-Feature')==='available';
    },
    async ask(c,text,image,checked=false){
      const trip=tripFields(c);
      if(!ready() || !trip)return {note:failed};
      if(image && photoWait())return {note:photoWait()};
      const verified=image && checked && eligible(c) && text==='What fish is this?';
      const result=await request('ask',{'Content-Type':'application/json'},
        JSON.stringify({notice:'openai-shared-adult-v1',text,trip,...image && {photo:image.jpeg},...verified && {verified}}));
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
        if(limitedPhoto)return {note:'Photo limit reached. '+timing+' You can use rules. Text questions have a separate limit.'};
        return {note:'AI limit reached. '+timing+' You can keep using rules.'};
      }
      const answer=await result?.json().catch(()=>null);
      if(result?.status===200 && answer?.text && (answer.forecast || answer.kind==='emergency')){
        const {offer,...reply}=answer;
        if(verified && reply.kind==='fish' && matches(offer)){
          feature=false;
          return {answer:reply,share:{jpeg:image.jpeg,grant:offer.grant}};
        }
        return {answer:reply};
      }
      if(result?.status===503 && answer?.fallback==='budget'){
        const now=new Date();
        until=Date.UTC(now.getUTCFullYear(),now.getUTCMonth(),now.getUTCDate()+1);
        return {note:'Today’s AI budget is full. Keep planning with rules for the rest of the day.'};
      }
      if(result?.status===403){
        accepted=false;
        return {note:'Please agree again before using AI. This question didn’t go to OpenAI. If you keep seeing this, allow cookies for this site.'};
      }
      if(result?.status===404)enabled=false;
      return {note:failed,stopped:result?.status===404};
    }
  };
}
