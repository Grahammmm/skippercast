// AGE-5105: on a dropping link one of the app's own files can fail, and then none of its code runs: the opening
// screen would stay up for good. This file stands apart from the app. When the page has finished loading and the app
// has not started, it fetches the page's files one at a time until each has arrived, then opens the page again. The
// browser keeps those files, so the second opening needs little from the network. Three reopenings at most; the app
// clears the count once a trip is on screen.
(()=>{
  const key='rebuild-a-slow-start', page=document.documentElement;
  const started=()=>page.hasAttribute('data-started');
  const say=text=>{
    const line=document.querySelector('#root .splash p');
    if(line && !document.querySelector('#root .splash button'))line.textContent=text;
  };
  const slow='Slow connection. Still trying…';
  let busy=false;
  /** True when it will reopen the page. The app calls this when a later module fails. */
  const reopen=()=>{
    if(busy)return true;
    try{
      const n=Number(sessionStorage.getItem(key))||0;
      if(n>2 || !navigator.onLine)return false;
      sessionStorage.setItem(key,String(n+1));
      busy=true;
      say(slow);
      const files=[...document.querySelectorAll('link[rel=modulepreload],link[rel=stylesheet],script[type=module]')].map(tag=>tag.href || tag.src);
      void (async()=>{
        // The page itself comes last: never trade this screen for the browser's own error page.
        let gone=false;
        for(const url of [...new Set(files),location.href]){
          for(let wait=300;;wait=Math.min(wait*1.5,10000)){
            try{
              const response=await fetch(url,{cache:url===location.href?'no-store':'default',signal:AbortSignal.timeout(30000)});
              await response.arrayBuffer();
              gone ||= response.status===404;
              if(response.status<500)break; // A missing file will not appear by asking again.
            }catch{ /* Not yet. */ }
            await new Promise(resolve=>setTimeout(resolve,wait));
          }
        }
        // This version of the site lacks a file. The page's guard (open-guard.js) reloads once, then says so.
        if(gone && document.querySelector('script[data-app]')){busy=false;dispatchEvent(new Event('sc-missing'));}
        else location.reload();
      })();
      return true;
    }catch{return false;}
  };
  window.guestReopen=reopen;
  setTimeout(()=>{if(!started())say(slow);},10000);
  const check=()=>{
    // The app started, but one of its later modules failed before this file arrived. Its own screen stays up if the
    // reopenings are used up.
    const failed=page.hasAttribute('data-reopen');
    if(started() && !failed || reopen() || failed)return;
    say(navigator.onLine?'The connection is too slow or keeps dropping. Reload to try again.':'Reconnect to open your coast.');
    window.addEventListener('online',()=>location.reload(),{once:true});
  };
  if(document.readyState==='complete')check();
  else window.addEventListener('load',check);
})();
