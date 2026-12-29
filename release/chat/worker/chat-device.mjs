import {strong} from './chat-sign.mjs';

// An unlinked, separately enabled control page for an attended browser.
// No service credentials, links carrying access, or persistent form values.
// The existing POST handlers independently authorize every operation.
const script=String.raw`
const form=document.querySelector('form');
const action=document.querySelector('select');
const pass=document.querySelector('input');
const result=document.querySelector('output');
const button=document.querySelector('button');
const clear=()=>{form.reset();pass.value='';result.textContent='';};
window.addEventListener('pageshow',clear);
window.addEventListener('pagehide',clear);
action.onchange=()=>{pass.value='';result.textContent='';};
const money=n=>'$'+(n/1000000).toFixed(6).replace(/0{1,4}$/,'');
function totals({day,actions,limited,challenges,ai,reader}){
  const lines=[day+' UTC','Rules actions '+actions+' · Limit hits '+limited,'Challenges '+challenges];
  if(reader)lines.push('Danger reader checks '+reader.checks+' · No answer '+reader.unanswered+' · Free amount used up '+reader.stopped);
  const month=ai.monthCapMicros?'Month '+ai.month+' '+money(ai.monthMicros)+' of '+money(ai.monthCapMicros):
    'No AI budget approved for '+ai.month+'. AI stays off.';
  if(ai.messages || ai.limited || ai.capped)lines.push('AI messages '+ai.messages+' · Photos '+ai.photos,
    'AI limit hits '+ai.limited+' · Budget stops '+ai.capped,
    'Today including holds '+money(ai.ceilingMicros)+' of '+money(ai.capMicros),
    'Gross '+money(ai.grossMicros)+' · Credited '+money(ai.freeMicros)+' · Held '+money(ai.reservedMicros),
    month,ai.unpriced?'AI stopped. Check the project price and usage.':'');
  else lines.push('No AI activity recorded today.',month);
  return lines.join('\n');
}
form.onsubmit=async event=>{
  event.preventDefault();
  const op=action.value;
  if(button.disabled || !['owner','report','pause','resume','review/session'].includes(op))return;
  const h=new Headers();
  try{
    button.disabled=action.disabled=pass.disabled=true;
    h.set('Authorization','Bearer '+pass.value);
    pass.value='';
    result.textContent='Checking…';
    const response=await fetch('./'+op,{method:'POST',credentials:'same-origin',redirect:'error',
      cache:'no-store',headers:h,signal:AbortSignal.timeout(8000)});
    if(op==='report' && response.status===200)result.textContent=totals(await response.json());
    else if(response.status!==204)throw Error();
    else if(op==='review/session')location.replace('./review/');
    else result.textContent={
      owner:'Owner setting accepted. Allow cookies on this device for higher limits.',
      pause:'Chat paused for everyone. New actions have stopped.',
      resume:'Chat resumed. Guests can open it again.'
    }[op];
  }catch{result.textContent='Couldn’t confirm the action. Check your access and the current status.';}
  finally{
    h.delete('Authorization');
    pass.value='';
    button.disabled=action.disabled=pass.disabled=false;
  }
};`;

export async function devicePage(req,env){
  const owner=env.CHAT_ENABLED==='1' && env.CHAT_ROOM && strong(env.CHAT_OWNER_KEY) && strong(env.CHAT_SIGNING_KEY);
  const review=env.CHAT_INBOX && (strong(env.CHAT_REVIEW_OWNER) || strong(env.CHAT_REVIEW_PARTNER));
  if(env.CHAT_DEVICE_TOOLS!=='1' || !owner && !review || req.method!=='GET' || new URL(req.url).search ||
    ![null,'same-origin','none'].includes(req.headers.get('Sec-Fetch-Site')) ||
    ![null,'document'].includes(req.headers.get('Sec-Fetch-Dest')))
    return new Response(null,{status:404,headers:{'Cache-Control':'no-store'}});
  const digest=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(script));
  const hash=btoa(String.fromCharCode(...new Uint8Array(digest)));
  const policy="default-src 'none'; script-src 'sha256-"+hash+"'; connect-src 'self'; style-src 'unsafe-inline'; "+
    "form-action 'none'; base-uri 'none'; frame-ancestors 'none'";
  return new Response(`<!doctype html><html lang="en"><head><meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1"><title>SkipperCast · Chat controls</title>
  <style>*{box-sizing:border-box}body{margin:auto;padding:20px;max-width:540px;color:#10373d;background:#f4f5f0;font:16px/1.5 system-ui}
  main{background:white;padding:20px;border-radius:18px;margin-top:5vh}h1{font-size:26px;line-height:1.2;margin:4px 0 16px}
  small{color:#075b59;font-weight:700}label{display:block;margin:16px 0 4px;font-weight:600}
  select,input,button{font:inherit;display:block;width:100%;padding:11px;border:1px solid #7c9694;border-radius:12px}
  button{margin-top:18px;background:#075b59;color:white;font-weight:650;cursor:pointer;border:0;border-radius:28px}
  output{display:block;margin-top:16px;white-space:pre-line;overflow-wrap:anywhere}</style></head>
  <body><main><small>SkipperCast · Private</small><h1>Chat controls</h1>
  <p>Use your dedicated owner or reviewer passphrase on your own device. Never use a provider key here.</p>
  <form autocomplete="off"><label for="op">Action</label>
  <select id="op" required><option value="">Choose an action</option>
  ${owner?'<option value="owner">Use owner limits here</option><option value="report">Show today’s counts</option><option value="pause">Pause Chat for everyone</option><option value="resume">Resume Chat for everyone</option>':''}
  ${review?'<option value="review/session">Review catches for 15 minutes</option>':''}</select>
  <label for="entry">Passphrase</label><input id="entry" type="password" autocomplete="off" required minlength="32" maxlength="505">
  <button type="submit">Confirm action</button></form><output role="status"></output>
  </main><script>${script}</script></body></html>`,{headers:{
    'Content-Type':'text/html; charset=utf-8','Cache-Control':'private, no-store, no-transform',
    'Content-Security-Policy':policy,'Referrer-Policy':'same-origin','X-Robots-Tag':'noindex, noarchive',
    'Cross-Origin-Resource-Policy':'same-origin','X-Content-Type-Options':'nosniff'}});
}
