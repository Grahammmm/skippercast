// AGE-5105: on a dropping link one of the app's own files can fail, and then none of its code runs: the opening
// screen would stay up for good. This file stands apart from the app. When the page has finished loading and the app
// has not started, it fetches the page's files one at a time until each has arrived, then opens the page again. The
// browser keeps those files, so the second opening needs little from the network. Three reopenings at most; the app
// clears the count once a trip is on screen.
// AGE-5128: for about a minute after a release, a place that still has the old one answers 404 for a new file. So a
// missing file is asked for again too, for half a minute. A missing file gets one reload in a tab and release, no more.
// AGE-5688: when the signal is gone, the screen says so, and offers the earlier copy if this device can open all of it.
(()=>{
  const slow='Slow connection. Still trying…', lost='Reconnect to open your coast.';
  const find=tag=>document.querySelector(tag);
  let busy=false, checks=0, retryWait, patience=0;
  const retry=document.createElement('button');
  retry.textContent=document.documentElement.lang==='es'?'Volver a intentar':'Try again';
  retry.className='primary';
  retry.onclick=()=>retryWait?.();
  const say=(text,button='')=>{
    const line=find('.splash p');
    if(!line || find('.splash button'))return;
    line.textContent=text;
    line.after(button);
  };
  const count='rebuild-a-slow-start', key=count+2, release=()=>find('[type=module]').src;
  const reloaded=()=>sessionStorage.getItem(key) || '', spent=()=>sessionStorage.getItem(count)>2 || reloaded().includes(release());
  /** The one reload for a missing file. Without a place to note it, there is none. */
  const reloadOnce=()=>{
    sessionStorage.setItem(key,reloaded()+' '+release());
    location.reload();
  };
  /** Ask once. */
  const ask=async(url,cache='no-store')=>{
    const response=await fetch(url,{cache,signal:AbortSignal.timeout(30000)}), text=await response.text();
    if(response.status<500)return {text,missing:response.status===404};
    throw 0;
  };
  const read=async url=>(await ask(url)).text;
  /** Ask until it arrives. All missing files together get half a minute: a page of another release may not need them. */
  const get=async(url,cache='default')=>{
    for(let wait=300;;wait=Math.min(wait*1.5,10000)){
      try{
        const {text,missing}=await ask(url,cache);
        if(missing)patience||=Date.now()+30000;
        if(navigator.onLine && !(missing && Date.now()<patience))return text; // A worker answers without a signal too. Never reopen by itself then.
      }catch{ /* Not yet. */ }
      await new Promise(resolve=>{
        // A tap skips this wait, not the file check. Keep the tab here until the files and page are back.
        const resume=()=>{retryWait=undefined;retry.disabled=true;resolve();};
        const timer=setTimeout(resume,wait);
        retryWait=()=>{clearTimeout(timer);resume();};
        retry.disabled=false;
        if(navigator.onLine)say(slow,retry);
      });
    }
  };
  /** Fetch each file, then those it names: a page its own files, the app its planner's. The page of the port list does
   *  not name the planner's. True when any file was named. */
  const walk=async(files,fetcher)=>{
    for(const url of files){
      const names=(await fetcher(url)).match(/planner=[^;]+|^<!.*/s);
      for(const [name] of String(names).matchAll(/(\.|\/rebuild-a)\/[^'"]+\.\w+/g))files.add(new URL(name,url).href);
    }
    return files.size>1;
  };
  const offer=document.createElement('button');
  offer.textContent='Open saved copy';
  offer.className='primary';
  offer.onclick=()=>tell(1);
  /** Say what this device can do now, and again when the signal goes or returns. A recovery under way goes on behind it. */
  const tell=async why=>{
    const check=++checks;
    window.ononline=window.onoffline=tell;
    offer.remove();
    if(navigator.onLine)return busy?say(slow,retryWait?retry:''):why?location.reload():say('The connection is too slow or keeps dropping. Reload to try again.');
    retry.remove();
    say(lost);
    try{
      // A reload opens what the worker in control holds. The device can also hold stores of another scope, or of a
      // release that still waits. So ask that worker, if it is this app's own, for the page and all it needs. If the
      // signal came back in the meantime, the network may have answered instead: only the latest check counts.
      if(navigator.serviceWorker.controller.scriptURL===new URL('sw.js',release()).href &&
        await walk(new Set([location.href]),read) && check===checks && !navigator.onLine)why===1?location.reload():say(lost,offer);
    }catch{ /* No worker, or no whole copy. */ }
  };
  /** True when it will reopen the page. The app calls this when a later module fails. */
  const reopen=()=>{
    if(!busy)try{
      if(navigator.onLine && !spent()){
        sessionStorage.setItem(count,(sessionStorage.getItem(count)|0)+1);
        busy=true;
        tell();
        // The page itself comes last: never trade this screen for the browser's own error page.
        walk(new Set([...document.querySelectorAll('[rel=modulepreload],[rel=stylesheet],[type=module]')].map(tag=>tag.href || tag.src)),get)
          .then(()=>get(location.href,'no-store')).then(()=>{retry.remove();patience?reloadOnce():location.reload();});
      }
    }catch{ /* Nowhere to count the reopenings. */ }
    return busy;
  };
  window.guestReopen=reopen;
  /** The app keeps the error in guestLost and calls this when its failure is on screen. After a lost script the message
   *  stays until every script is there, then the page opens again, unless the visitor has moved on. WebKit does not say
   *  which script it lost, so ask for all. */
  const failed=window.guestReload=async()=>{
    const shown=find('.splash [data-do=reload]');
    try{
      // With data-reopen, reopen() is on it: two at once would open the page before its files are here.
      if(!shown || find('[data-reopen]') || !navigator.onLine || !/module/.test(window.guestLost) || spent())return;
      await new Promise(done=>setTimeout(done,2000));
      for(const {name} of performance.getEntriesByType('resource'))
        if(/rebuild-a.+\.js$/.test(name))await get(name);
      await get(location.href,'no-store');
      if(shown.isConnected)reloadOnce();
    }catch{ /* Nowhere to note the reload. */ }
  };
  failed(); // The app may have failed before this file arrived.
  setTimeout(()=>find('[data-started]') || window.ononline || say(slow),10000);
  // The app can start and then lose a later module before this file arrives. Its own screen stays up if the reopenings
  // are used up.
  const start=()=>find('[data-started]') ? find('[data-reopen]') && reopen() : reopen() || tell();
  if(document.readyState==='complete')start();
  else window.addEventListener('load',start);
})();
