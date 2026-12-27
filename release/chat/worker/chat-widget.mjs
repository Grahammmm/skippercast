// The guest only runs first-party scripts. An isolated frame is returned
// only after a limit hit. Never include a trip, transcript or form in it.
// https://developers.cloudflare.com/turnstile/reference/content-security-policy/
const script=String.raw`
addEventListener('message',event=>{
  if(event.origin!=='https://skippercast.com' || event.source!==parent || event.ports.length!==1)return;
  const {id,sitekey}=event.data??{};
  if(!/^[a-f0-9-]{36}$/.test(id) || !/^[a-zA-Z0-9_-]{1,128}$/.test(sitekey))return;
  const finish=proof=>event.ports[0].postMessage(proof);
  const api=document.createElement('script');
  api.src='https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
  api.referrerPolicy='no-referrer';
  api.onerror=()=>finish(null);
  api.onload=()=>{
    try{
      window.turnstile.render(document.querySelector('div'),{sitekey,action:'chat',cData:id,
        appearance:'interaction-only',size:'compact',callback:finish,
        'before-interactive-callback':()=>finish({interactive:true}),
        'error-callback':()=>finish(null),'timeout-callback':()=>finish(null),
        'expired-callback':()=>finish(null)});
    }catch{finish(null);}
  };
  document.head.append(api);
},{once:true});`;

export async function widget(){
  const digest=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(script));
  const hash=btoa(String.fromCharCode(...new Uint8Array(digest)));
  const cf='https://challenges.cloudflare.com';
  const policy="sandbox allow-scripts; default-src 'none'; script-src 'sha256-"+hash+"' "+cf+
    "; frame-src "+cf+"; frame-ancestors 'self'; base-uri 'none'; form-action 'none'; style-src 'unsafe-inline'";
  return new Response('<!doctype html><meta charset="utf-8"><title>Chat verification</title><div></div><script>'+script+'</script>',{
    headers:{'Content-Type':'text/html; charset=utf-8','Cache-Control':'private, no-store, no-transform',
      'Content-Security-Policy':policy,'Referrer-Policy':'no-referrer','X-Content-Type-Options':'nosniff',
      'Permissions-Policy':'camera=(), microphone=(), geolocation=()','X-Robots-Tag':'noindex, noarchive'}});
}
