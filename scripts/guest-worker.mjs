import {readFile, writeFile} from 'node:fs/promises';
import {join} from 'node:path';

// The site keeps its own copy of the guest's service worker, so a change to the
// app's source never reaches it by itself. These are the reviewed edits that
// make it quick on a weak signal. Each one must match exactly once.
export function quickWorker(sw, replace) {
  const at = (old, next) => { sw = replace(sw, old, next); };
  const before = (old, added) => at(old, added + old);

  // Activation takes control only of pages that have opened. One that was still on its way asks for it
  // with its first save (122-late-page.patch). Finish that before the answer, so that no warning told
  // to the pages in control can miss it. A page outside this scope cannot ask.
  before("  event.waitUntil((async()=>{\n    const bundle=['/data/'", `  const taken=event.data.claim===true && event.source?.url?.startsWith(worker.registration.scope) &&
    worker.clients.claim().catch(()=>{});
`);
  before('      const stamp=await advance(await checked(bundle[0],', '      await taken;\n');

  // A save gives up when nothing at all has arrived for ten seconds, or after
  // two minutes, not while files still come in. The page may have begun the
  // survey while this worker was installing. It reports each piece, then hands
  // over the bytes, or null if its read failed.
  before('    // An initial page can predate worker control. Deliver any newer bulletin\n', `    const quiet=new AbortController(),stop=()=>quiet.abort();
    const limit=setTimeout(stop,120000);
    let timer;
    const heard=()=>{clearTimeout(timer);timer=setTimeout(stop,10000);};
    const port=event.ports?.[0];
    const begun=port && new Promise(done=>{
      port.onmessage=({data})=>{heard();if(data!==true)done(data);};
      port.addEventListener('close',()=>done(null));
      quiet.signal.addEventListener('abort',()=>done(null));
    });
`);
  at('    try {\n      const cache=await caches.open(regions);\n', '    try {\n      heard();\n      const cache=await caches.open(regions);\n');
  // The page's bytes still have to match the survey's published digest.
  at("        const r=await checked(path,await fetch(scoped(path),{redirect:'error',credentials:'omit',signal:AbortSignal.timeout(10000)}));\n",
    `        const given=path===bundle[4] && await begun;
        const r=given && await checked(path,new Response(given,{headers:{'Content-Type':'application/json'}})) ||
          await checked(path,await whole(await fetch(scoped(path),{redirect:'error',credentials:'omit',signal:quiet.signal}),heard));
`);
  before('    event.source?.postMessage({region:id,saved:displayed,ready', '    clearTimeout(limit);clearTimeout(timer);\n');
  before('function expectedType(path,response) {', `// Read a download to its end and report each piece as it arrives.
async function whole(response,heard){
  const reader=response.body?.getReader(),parts=[],at=seconds();
  for(let piece;reader && !(piece=await reader.read()).done;){
    heard();
    parts.push(piece.value);
  }
  return Object.assign(new Response(new Blob(parts),response),{at});
}
`);

  // The opening page and its forecast used to take turns on a slow line. When
  // the address or the only saved coast says which forecast comes next, ask for
  // it now. The page shares this read if it arrives within three seconds.
  at('function download(cache,path){', 'function download(cache,path,keep=0){');
  at('  own.finally(()=>{ if(downloads.get(path)===own)downloads.delete(path); });\n  return own;\n}\n', `  const done=()=>{ if(downloads.get(path)===own)downloads.delete(path); };
  own.then(response=>{ if(keep && response)setTimeout(done,keep); else done(); });
  return own;
}
async function early(query){
  try {
    const cache=await openRegions();
    const saved=(await cache.keys()).map(r=>local(new URL(r.url).pathname)).filter(path=>path.startsWith('/data/'));
    let path=!query.toString() && saved.length===1 ? saved[0] : undefined;
    const place=query.get('place');
    const list=place && await (await caches.open(name)).match(scoped('/data/places.json'));
    if(list){
      const {ports,areas}=await list.json();
      path='/data/'+[...ports,...areas].find(p=>p.id===place)?.region+'.json';
    }
    if(path && saved.includes(path))await download(cache,path,3000);
  } catch { /* The page asks for its own forecast. */ }
}
`);

  // Another answer, or a warning from an open page, can replace that read in the
  // meantime. Stop sharing it then, even if the new one cannot be stored.
  at('async function acceptForecast(cache,path,response) {', 'async function acceptForecast(cache,path,response,own) {');
  at('const accepted=await acceptForecast(cache,path,response);\n      return accepted.ok', 'const accepted=await acceptForecast(cache,path,response,pending);\n      return accepted.ok');
  before('    { // The first copy too', '    if(downloads.get(path)!==own)downloads.delete(path);\n');
  before('    if(bulletins(kept)!==bulletins(held))await cache.put(', '    if(bulletins(kept)!==bulletins(held))downloads.delete(path);\n');

  // A full phone can refuse a new forecast. Then answer from memory, and remove the saved copy if it lacks
  // a warning: no copy is better than a clear one. Only a stored forecast counts as saved for the trip.
  at('const current = await caches.open(regions);', 'const current = await openRegions();');
  at('const cache=await caches.open(regions);\n      if(', 'const cache=await openRegions();\n      if(');
  at('const cache = await caches.open(!shell.includes(path) && regional.test(path) ? regions : name);',
    'const cache = await (!shell.includes(path) && regional.test(path) ? openRegions() : caches.open(name));');
  at('stamp>0 && stamp===displayed;', 'stamp>0 && stamp===displayed && !unsaved.has(scoped(bundle[0]));');
  before('async function keepPageWarnings(', `const unsaved=new Map();
async function openRegions(){
  const cache=await caches.open(regions);
  return {
    keys:()=>cache.keys(),
    match:async key=>unsaved.get(key)?.clone() || cache.match(key),
    async put(key,response){
      try { await cache.put(key,response.clone()); }
      catch(error){
        if(!key.startsWith(scoped('/data/')))throw error;
        unsaved.set(key,response.clone());
        const old=await cache.match(key);
        if(!old || !lacksWarning(await old.json(),await response.clone().json()))throw error;
        await cache.delete(key);
        await cache.put(key,response.clone()); // It may fit now.
      }
      unsaved.delete(key);
    }
  };
}
function lacksWarning(old,next){
  // A copy saved before edition 206 can hold a blank marine row.
  const names=pack=>[pack.zones,pack.shore].flatMap(list=>(list||[]).flatMap(z=>(z?.events||[]).map(e=>z.zone+JSON.stringify(e))));
  const known=names(old);
  return names(next).some(name=>!known.includes(name));
}
`);

  // A page compares its own early reply with the last accepted copy. On a first visit there is none yet: say so with an
  // empty answer. WebKit reports Response.error() as an error on the page, even though the page catches it.
  at('    const saved = await checked(path,await cache.match(scoped(path)));\n    // Surveys belong',
    `    const saved = await checked(path,await cache.match(scoped(path)));
    if(req.headers?.has('X-SC-Accepted'))return saved || new Response(null,{status:204,headers:{'Cache-Control':'no-store'}});
    // Surveys belong`);

  // One at a time under the first lock, however long that takes. The page compares and draws under the second,
  // for three seconds at most (settle in app.js). A phone can suspend it right then: go on without that one after five.
  at("  return worker.navigator.locks ? worker.navigator.locks.request('forecast:'+scoped(path),run) : queued(path,run);\n", `  const {locks}=worker.navigator;
  if(!locks)return queued(path,run);
  let held=false;
  return locks.request('accept:'+scoped(path),()=>
    locks.request('forecast:'+scoped(path),{signal:AbortSignal.timeout(5000)},()=>{held=true;return run();})
      .catch(error=>{if(held)throw error;return run();}));
`);

  // An open page may show a copy without a new warning. Tell every page once the warning is stored.
  at('  return locked(path,replace);\n}\n', `  return locked(path,async()=>{
    const last=await cache.match(scoped(path)),answer=await replace();
    if(answer.ok)await tell(last,answer).catch(()=>{}); // The answer itself still stands.
    return answer;
  });
}
async function tell(last,answer){
  const update=await answer.clone().json(),old=await last?.clone().json().catch(()=>null);
  if(!lacksWarning(old||{},update))return;
  const live=!answer.headers.has('X-SC-Saved');
  for(const page of await worker.clients.matchAll())page.postMessage({region:update.id,update,live});
}
`);
  at('await cache.put(scoped(path),rewrite(kept,last));\n', `{
      const next=rewrite(kept,last);
      try { await cache.put(scoped(path),next.clone()); } finally { await tell(last,fallback(next)); }
    }
`);

  // The page itself has three seconds before the saved copy opens (guest-editions.mjs).
  before("    event.respondWith((async()=>{\n      const live=fetch(req,{cache:'no-store'}).then(", '    event.waitUntil(early(url.searchParams));\n');

  // The species list and guides carry closure notices. Opening one asks the site first. A copy answers without a signal,
  // when the site fails or after three seconds, and says so at the top. With no copy the page has nine seconds. The
  // request is never cut off: a late page is kept for the next visit, unless a later visit already settled what to keep.
  before('  if (!shell.includes(path) && !regional.test(path)', `  if (req.mode==='navigate' && (path==='/species' || speciesPage.test(path))) {
    const turn=++guideTurn,live=liveGuide(req,path);
    event.waitUntil(live.then(({copy,gone})=>(copy || gone) && keepGuide(path,turn,copy)).catch(()=>{}));
    event.respondWith((async()=>{
      const wait=await savedGuide(path)?3000:9000;
      let timer;
      const late=new Promise(resolve=>{timer=setTimeout(resolve,wait);});
      const answer=await Promise.race([live,late]).catch(()=>undefined);
      clearTimeout(timer);
      // Look again: another visit may have replaced or removed the copy meanwhile.
      return answer?.response || await savedGuide(path) || noGuide(path);
    })());
    return;
  }
`);
  before('function expectedType(path,response) {', `let guideTurn=0;
const guideTurns=new Map();
const ended=text=>/<\\/html>\\s*$/.test(text);
// The guide this address names, not an error page or another guide. Each one shows its own large picture.
function isGuide(path,response,text){
  return response.ok && !response.redirected && /^text\\/html\\b/.test(response.headers.get('Content-Type')) &&
    ended(text) && text.includes('<main class="reader">') &&
    text.includes(path==='/species'?'<h1>California species</h1>':scoped('/art/fish/studio/'+path.slice(9)+'.webp"'));
}
async function liveGuide(req,path){
  const response=await fetch(req,{cache:'no-store'});
  if(response.status>=500 || response.status===408 || response.status===429)throw Error('Site unavailable');
  // A redirect goes to the browser. Only a real "not found" removes the copy.
  if(!response.ok)return {response,gone:response.status===404 || response.status===410};
  const copy=response.clone(),text=await response.clone().text();
  if(!ended(text))throw Error('Incomplete guide');
  return {response,copy:!new URL(req.url).search && isGuide(path,response,text) && copy};
}
function keepGuide(path,turn,copy){
  return queued('guide:'+path,async()=>{
    if(turn<guideTurns.get(path))return;
    guideTurns.set(path,turn);
    const cache=await caches.open(name);
    await (copy?cache.put(scoped(path),copy):cache.delete(scoped(path)));
  });
}
// Any other read of a guide may only fill an empty place, and only while no visit has settled what to keep. Read the
// page to its end first, so that a stalled one cannot hold up a visit.
async function fillGuide(path,response){
  const copy=response.clone();
  await response.clone().arrayBuffer();
  return queued('guide:'+path,async()=>{
    const cache=await caches.open(name);
    if(!guideTurns.has(path) && !await cache.match(scoped(path)))await cache.put(scoped(path),copy);
  });
}
async function savedGuide(path){
  try {
    const saved=await (await caches.open(name)).match(scoped(path)),text=await saved.text();
    if(!isGuide(path,saved,text))return;
    // The site's own clock when it sent the page. That is not when anyone checked the rules.
    const sent=Date.parse(saved.headers.get('Date'));
    const when=sent?' The site sent it on '+new Intl.DateTimeFormat('en-US',{timeZone:'America/Los_Angeles',dateStyle:'medium'}).format(sent)+' (Pacific time).':'';
    const headers=new Headers(saved.headers);
    for(const key of ['Content-Length','Content-Encoding','ETag'])headers.delete(key);
    headers.set('X-SC-Saved','1');
    return new Response(text.replace('<main class="reader">',main=>main+'<div class="guide-notice" role="note"><p><strong>Saved copy.</strong>'+when+
      ' Rules may have changed since. Reconnect, then open this page again.</p></div>'),{headers});
  } catch { /* No copy, or none that can be read. */ }
}
`);
  before('      try { await cache.put(scoped(path),response.clone()); } catch { /* The response is usable', `      if(path==='/species' || speciesPage.test(path)){
        await fillGuide(path,response).catch(()=>{});
        return response;
      }
`);
  // The recovery page for a guide with no copy now serves the list too, where a second link to the list says nothing.
  const recovery=sw.match(/      \/\/ Only a document navigation gets a recovery page\.[^\n]*\n[^\n]*\n      if \(req\.mode==='navigate' && speciesPage\.test\(path\)\) \{\n([\s\S]*?\}\}\);\n)      \}\n/);
  if(!recovery)throw Error('Recheck the guide recovery page');
  at(recovery[0],'');
  before('async function savedGuide(path){', 'function noGuide(path){\n' + recovery[1] + '}\n');
  const toList=`'<a class="row" href="'+scoped('/species')+'">Browse species</a>'+`;
  at(toList, `(path==='/species'?'':${toList.slice(0,-1)})+`);

  // Trip saves the small coast picture. Reuse it for a shared picture that
  // wants the full one, without storing it under that address.
  at("      return fallback(saved,new Response('No saved copy',{status:503}));\n", `      const small=/^\\/art\\/coasts\\/[a-z-]+\\.webp$/.test(path) &&
        await cache.match(scoped(path.replace('/coasts/','/coasts/small/')));
      return small || fallback(saved,new Response('No saved copy',{status:503}));
`);
  return sw;
}

// The launch page names one release's files, but its own address has no version.
// A worker that asked for it while a release went out stored the next release's
// page beside its own files, and the trip then opened blank without a signal.
// So the worker brings its own page. Later releases keep the files it installs.
// Run this last: it packs the page and checks the file list as they are served.
export async function packLaunch(dist) {
  const entry = join(dist,'server/edition.mjs');
  const edition = JSON.parse((await readFile(entry,'utf8')).match(/^export default (.*);\n?$/)[1]);
  const {scope,directory,staticFiles} = edition;
  const at = (old, next) => {
    if (edition.sw.split(old).length !== 2) throw Error('Recheck the guest install');
    edition.sw = edition.sw.replace(old, () => next);
  };
  // The same bytes that the front door gives a worker's own request. Load it only here: it brings a large font table,
  // which the browser tests' compiler cannot always read.
  const {guestDocument} = await import('../release/rebuild-a/server/worker/share-card.mjs');
  const page = guestDocument(edition.html,new URL('https://skippercast.com' + scope),directory,undefined,staticFiles);
  const names = [...page.matchAll(/(?:href|src)="([^"]+)"/g)].filter(([,url]) => url.startsWith(scope)).map(([,url]) => url.slice(scope.length));
  const saved = edition.sw.match(/^const shell = \[[^\]]*\];/m)?.[0];
  if (!names.length || !saved) throw Error('Recheck the guest install');
  for (const name of names) if (!saved.includes("'/" + name + "'")) throw Error('The launch page needs a file that is not saved: ' + name);
  at('  event.waitUntil(caches.open(name).then(cache=>cache.addAll(shell.map(scoped))));\n', `  event.waitUntil(caches.open(name).then(async cache=>{
    // Another release may be out by now. Its launch page would name files that are not here.
    const launch=${JSON.stringify(page)};
    // An earlier front door promised every file for a year. Ask again for those without a hash.
    await cache.addAll(shell.filter(path=>path!=='/').map(path=>
      new Request(new URL(scoped(path),self.location.origin),{cache:hashed.test(path)?'default':'no-cache'})));
    // A guide has the site's headers for a page. Store the launch page last, when all it needs is here.
    const headers=new Headers((await cache.match(scoped('/how-we-score'))).headers);
    headers.delete('Content-Length');headers.delete('Content-Encoding');
    await cache.put(scope,new Response(launch,{headers}));
  }));
`);
  // Nor may a later request put the site's current page in that place.
  at('      try { await cache.put(scoped(path),response.clone()); } catch { /* The response is usable',
    "      if(path!=='/')try { await cache.put(scoped(path),response.clone()); } catch { /* The response is usable");
  const reader = staticFiles.findLast(f => /^trip-pack\.[a-f0-9]{16}\.js$/.test(f));
  const overlays = edition.sw.match(/^const overlays=new Set\(\[[^\]]*\]\);/m)?.[0];
  if (!reader || !overlays?.includes("'/" + reader + "'")) throw Error('Recheck the offline rules reader');
  keepTripRules(at, reader);
  await writeFile(entry,'export default ' + JSON.stringify(edition) + ';\n');
}

// A waiting worker and the current worker each know their own reader URL.
function keepTripRules(at, reader) {
  const install = "worker.addEventListener('install', event=>{";
  at(install, `async function keepRulesReader(){
  try{
    if(!(await caches.keys()).some(k=>k.startsWith('sc-trip-rules-v1:')))return false;
    const path='/${reader}',key=scoped(path),cache=await caches.open(name);
    if(await checked(path,await cache.match(key)))return true;
    const file=await checked(path,await fetch(key,{credentials:'omit',redirect:'error',signal:AbortSignal.timeout(9000)}));
    if(!file)return false;
    await cache.put(key,file);
    return !!await checked(path,await cache.match(key));
  }catch{return false;}
}
` + install);
  const ready = '    await cache.put(scope,new Response(launch,{headers}));';
  at(ready, ready + '\n    // An unavailable optional reader must not block the app.\n    await keepRulesReader();');
  at('const id = event.data?.region;', 'const id = event.data?.offlineTrip ?? event.data?.region;');
  const last = '    if(charts[fine])bundle.push(fine);';
  at(last, last + `
    // Offline coverage is based only on durable files, never a forecast request.
    if (event.data.offlineTrip) {
      const reply=event.ports?.[0];
      if (!reply || !event.source?.url?.startsWith(worker.registration.scope)) return;
      try {
        if(event.data.keepRules===true){reply.postMessage(await keepRulesReader());return;}
        const read=(path,cacheName)=>caches.match(scoped(path),{cacheName}).then(r=>checked(path,r));
        const water='/maps/protected-'+id+'.json';
        const area=charts[water] && await read(water,regions);
        const charted=area && {data:await area.json(),saved:Date.parse(area.headers.get('Date'))/1000||null};
        if(event.data.areasOnly){reply.postMessage({charted});return;}
        const [forecast,...maps]=await Promise.all(bundle.map(path=>read(path,regions)));
        const assets=shell.filter(path=>path==='/' || path==='/data/places.json' || path==='/data/guide.json' || path.endsWith('.js') || path.endsWith('.css'));
        if(!await caches.has(name))throw Error('No shell');
        const held=new Set((await (await caches.open(name)).keys()).map(r=>r.url));
        const app=overlays.has(event.data.reader) && held.has(new URL(scoped(event.data.reader),worker.location.origin).href) && assets.includes(event.data.entry) &&
          assets.every(path=>held.has(new URL(scoped(path),worker.location.origin).href));
        const map=maps.every(Boolean) && {saved:Math.min(...maps.map(r=>Date.parse(r.headers.get('Date'))/1000))||null};
        const weather=await forecastTime(bundle[0],forecast)?await forecast.json():null;
        const coastFull=Array.isArray(weather?.shore) && covers(weather.shore,weather.id);
        reply.postMessage({app,map,weather,coastFull,charted});
      } catch { reply.postMessage(null); }
      finally { reply.close(); }
      return;
    }
`);
  // A survey handed over by the page has no network headers.
  at("new Response(given,{headers:{'Content-Type':'application/json'}})",
    "new Response(given,{headers:{'Content-Type':'application/json',Date:new Date().toUTCString()}})");
}
