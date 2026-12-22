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
      const files=new Set([...document.querySelectorAll('link[rel=modulepreload],link[rel=stylesheet],script[type=module]')].map(tag=>tag.href || tag.src));
      void (async()=>{
        let gone=false;
        const get=async(url,cache)=>{
          for(let wait=300;;wait=Math.min(wait*1.5,10000)){
            try{
              const response=await fetch(url,{cache,signal:AbortSignal.timeout(30000)}), text=await response.text();
              gone ||= response.status===404;
              if(response.status<500)return text; // A missing file will not appear by asking again.
            }catch{ /* Not yet. */ }
            await new Promise(resolve=>setTimeout(resolve,wait));
          }
        };
        // The page of the port list does not name the planner's files. The app does, so they join the list there.
        for(const url of files)
          for(const [name] of ((await get(url)).match(/planner=[^;]+/)?.[0] ?? '').matchAll(/\.\/[^'"]+/g))files.add(new URL(name,url).href);
        // The page itself comes last: never trade this screen for the browser's own error page.
        await get(location.href,'no-store');
        // This version of the site lacks a file. The page's guard (open-guard.js) reloads once, then says so.
        if(gone && document.querySelector('script[data-app]')){busy=false;page.setAttribute('data-reopen','gone');dispatchEvent(new Event('sc-missing'));}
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
