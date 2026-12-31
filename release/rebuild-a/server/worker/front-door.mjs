// One front door. Both immutable releases carry the same two clients.
// No flag in a request, cookie, account, database or live control plane can switch the entry.
import {regionalReads,preserveWarnings} from './regions.mjs';
import {guestDocument,shareHTML,renderPicture} from './share-card.mjs';
import {decodeCard} from './card-info.mjs';
import {completeEdition,upcomingPairs,savedModels} from '../tools/feeds.mjs';
const origin='https://skippercast.com';
const namespace='/rebuild-a/';
// A proxy can insert an analytics script on HTML navigations. Keep the served
// document identical to the offline fill. Leave compression available for data,
// scripts, charts and other assets. The script policy remains in force.
const documentPolicy='no-store, no-transform';
// Old highlights keep their addresses but are rewritten to withhold unapproved boats.
const renamed=/^(?!highlights\.).*[.-][0-9a-f]{16}\.(?:js|css)$/;

function navigation(request){
  const mode=request.headers.get('Sec-Fetch-Mode');
  // Chromium changes a navigation to same-origin when a service worker sets
  // cache: no-store. It keeps the HTML Accept header. A precache requests */*.
  return mode==='navigate' || (!mode || mode==='same-origin') && /\btext\/html\b/i.test(request.headers.get('Accept')||'');
}

// Facebook, Instagram, Google and mail tools add a mark of their own to every link people tap. It names no place, so it
// is dropped. With a mark in the address a visitor got the older app, and a shared trip was lost.
const mark=/^(utm_\w+|fbclid|igsh|igshid|gclid|gbraid|wbraid|gad_\w+|dclid|msclkid|ttclid|twclid|mc_[ce]id|_gl)$/;
function unmarked(address){
  const url=new URL(address);
  for(const key of [...url.searchParams.keys()])if(mark.test(key))url.searchParams.delete(key);
  return url;
}

// Some link preview readers request */* or omit Accept entirely. Only a
// complete public trip can take this path. Browser cache fills carry a mode.
function tripPreview(request,url,directory){
  return url.pathname==='/' && url.searchParams.has('card') &&
    !request.headers.has('Sec-Fetch-Mode') && (request.headers.get('Accept')??'*/*')==='*/*' &&
    !!decodeCard(url,directory);
}

function reply(request,edition,body,status,headers={}){
  return new Response(request.method==='HEAD'?null:body,{status,headers:{
    ...edition.security,'Cache-Control':'no-store','Referrer-Policy':'no-referrer',
    ...(status===302?{}:{'X-Robots-Tag':'noindex, nofollow, noarchive'}),...headers
  }});
}

// The bare home address is the only guest page a search engine may list. Its
// files and every link stay in the release scope. The language addresses are
// excluded from search, so this page does not offer them as alternates.
function homePage(request,edition){
  const {html,scope,directory,staticFiles}=edition;
  const page=guestDocument(html,new URL(origin+scope),directory,origin+'/',staticFiles)
    .replace('<meta name="robots" content="noindex,nofollow,noarchive">\n','')
    .replace(/<link rel="alternate" hreflang[^>]*>\n/g,'');
  const response=reply(request,edition,page,200,{'Content-Type':'text/html; charset=utf-8',
    'Cache-Control':documentPolicy,Vary:'Accept, Sec-Fetch-Mode'});
  response.headers.delete('X-Robots-Tag');
  return response;
}

// Old app URLs carry the plan in the fragment. Forward only the public
// directory selection. Leave the fragment for the browser to inherit.
function planSearch({search,searchParams:p},directory){
  if(!search || search==='?view=places')return search;
  const lang=p.get('lang');
  if(p.has('lang')){
    if(!['en','es'].includes(lang) || p.getAll('lang').length!==1)return;
    if(p.size===1)return '?lang='+lang;
    if(p.size===2 && p.get('view')==='places')return '?view=places&lang='+lang;
  }
  const place=p.get('place'),view=p.get('view'),layer=p.get('layer');
  if(!place || ![...directory.areas,...directory.ports||[]].some(a=>a.id===place) ||
    (view!==null && !['trip','port','map'].includes(view)) ||
    (layer!==null && (view!=='map'||!['base','species'].includes(layer))))return;
  const clean=new URLSearchParams({place});
  if(view)clean.set('view',view);
  if(layer)clean.set('layer',layer);
  const plan=p.get('plan');
  if(view==='map' && layer==='species' && /^v1-[1-9]\d{0,3}-(9|1\d)-(8|12|18)-[ABC]{1,3}(-[a-z0-9]{8}){1,3}$/.test(plan))clean.set('plan',plan);
  const mode=p.get('mode');
  if(mode && /^(pier|kayak)$/i.test(mode))clean.set('mode',mode);
  if(lang)clean.set('lang',lang);
  const card=p.get('card');
  if(!mode && card && card.length<=110 && /^(Boat|Shore|Spearfishing|Charter)\.20\d\d-\d\d-\d\d\.(7|10|13)\.[a-z-]{1,25}(\.(m1-\d{1,7}-\d{1,7}-[1-9]\d{1,6}|s1-[ABCPS1-9]-\d{1,7}-\d{1,7}-(x|\d{1,4})))?$/.test(card))clean.set('card',card);
  if(p.size===clean.size)return '?'+clean;
}

// Places the older map still understands (web/fish-links.ts).
export const olderPlaces=new Set(['coast','morro','avila','cambria','monterey','carmel','point-sur','big-sur','gorda','arguello','conception']);
// A home link to a place nobody lists. Without this the older map opened the
// visitor's last port instead. Never forward the name that was typed.
function unknownPlace({searchParams:p},directory){
  const [place,...more]=p.getAll('place');
  if(place===undefined || more.length || p.has('region') || p.has('coast') || olderPlaces.has(place) ||
    [...directory.areas,...directory.ports||[]].some(a=>a.id===place))return;
  const lang=p.getAll('lang').join();
  return '?place=unknown'+(['en','es'].includes(lang)?'&lang='+lang:'');
}

export function frontDoor(legacy,edition,entry='bridge'){
  const {scope,directory,staticFiles}=edition;
  if(!/^\/rebuild-a\/[0-9a-f]{20}\/$/.test(scope)||!['bridge','candidate'].includes(entry))
    throw Error('Unknown release');
  const regions=new Set(directory.areas.map(a=>a.region));
  const allowed=new Set(staticFiles);
  const primary=entry==='candidate';
  return {...legacy,async fetch(request,env,ctx){
    const url=unmarked(request.url),path=url.pathname;
    const get=request.method==='GET'||request.method==='HEAD';
    const send=(...args)=>reply(request,edition,...args);
    const redirect=Location=>send(null,302,{Location});
    // An address that names a page gets the site's own "page not found". A
    // service worker asks for guides without an HTML Accept header. Scripts,
    // data and any surprise from the site keep the empty reply.
    const missing=async()=>{
      if(primary && request.method==='GET' && !/[.%]|\/(?:api|data)\//.test(path)){
        try{
          const page=await legacy.fetch(new Request(origin+namespace+'page-not-found',{headers:{Accept:'text/html'}}),env,ctx);
          if(page.status===404 && page.headers.get('Content-Type')?.startsWith('text/html'))return page;
        }catch{ /* The plain reply below. */ }
      }
      return send(null,404);
    };
    // Preserve the legacy cache warmer, accounts, writes, secondary host, area parameters
    // and every existing map and document handler. Never pick a replacement port.
    if(!path.startsWith(namespace)){
      if(get && url.origin===origin){
        if(primary && (navigation(request) || tripPreview(request,url,directory))){
          // Only a missing index falls back to the existing guest list.
          if(request.url===origin+'/species' && allowed.has('species')){
            const index=await legacy.fetch(request,env,ctx);
            return index.status===404?redirect(scope+'species'):index;
          }
          if(path==='/'){
            // Compare the address as it was asked for. With a mark or an empty query it is a second address for this page.
            if(request.url===origin+'/')return homePage(request,edition);
            const query=planSearch(url,directory);
            if(query!==undefined)return redirect(scope+query);
            const unknown=unknownPlace(url,directory);
            if(unknown)return redirect(scope+unknown);
            if(url.search==='?view=map' && allowed.has('coverage'))return redirect(scope+'coverage');
          }
        }
        if(path==='/terms'||path==='/licenses')return redirect(path+'.html');
      }
      return legacy.fetch(request,env,ctx);
    }
    if(url.origin!==origin)return send(null,404);
    if(!path.startsWith(scope)){
      if(primary && get && /^\/rebuild-a\/[a-f0-9]{20}\/$/.test(path)){
        const query=planSearch(url,directory);
        if(query!==undefined)return redirect(scope+query);
      }
      // Shared profile and guide links outlive their build. A fragment-free redirect
      // retains the chosen day and party in the browser. Never forward a
      // query, old assets, arbitrary routes or a page absent from this edition.
      const prior=path.match(/^\/rebuild-a\/[a-f0-9]{20}\/((?:(?:boats|species|ports)\/)?[a-z0-9-]+)$/)?.[1];
      if(primary && get && !url.search && prior && allowed.has(prior))return redirect(scope+prior);
      return missing();
    }
    if(!get)return send(null,405,{Allow:'GET, HEAD'});
    const key=path.slice(scope.length);
    if(!key){
      // A connected launch of an installed guest client must honor an undo.
      // The service worker's own cache fill is not a navigation.
      if(!primary && navigation(request))return redirect('/');
      const html=primary?guestDocument(edition.html,url,directory,undefined,staticFiles,edition.tripReader):edition.html;
      let page=html;
      if(primary && url.searchParams.has('card')){
        const now=Math.floor(Date.now()/1000);
        page=await shareHTML(url,{...edition,html},now,trip=>snapshot(trip,scope,now,globalThis.caches));
      }
      const headers={'Content-Type':'text/html; charset=utf-8','Cache-Control':documentPolicy};
      // Permit exactly the reviewed bytes, and only on the page that uses them.
      if(primary && edition.tripReader && html.includes('<script data-reads="')){
        const policy='Content-Security-Policy';
        headers[policy]=edition.security[policy].replace("script-src 'self';",
          "script-src 'self' 'sha256-"+edition.tripReader.digest+"';");
      }
      return send(page,200,headers);
    }
    if(primary && key==='share.png'){
      try{
        const card=await picture(url,edition,env.ASSETS);
        return card?send(card,200,{'Content-Type':'image/png','Cache-Control':'public, max-age=60, no-transform'}):send(null,404);
      }catch{
        return send(null,503);
      }
    }
    if(key==='sw.js' && !url.search)return send(edition.sw,200,{
      'Content-Type':'text/javascript; charset=utf-8','Service-Worker-Allowed':scope
    });
    // A separate request has its own allowance if the main forecast was
    // interrupted. Allow only the three local public inputs. The backup
    // never updates the verified cache or claims a complete alert check.
    const recovery=key.match(/^data\/backup\/([a-z-]+)\.json$/)?.[1];
    if(primary && regions.has(recovery) && !url.search){
      const read=regionalReads(directory,req=>new URL(req.url).origin===origin?
        legacy.fetch(req,env,ctx):Promise.resolve(new Response(null,{status:503})));
      const pack=await read(recovery).catch(()=>null);
      if(!pack)return send(null,503);
      return send(JSON.stringify({...pack,recovery:true,zones:pack.zones.map(z=>({...z,checked:null})),
        shore:pack.shore?.map(z=>({...z,checked:null}))}),
        200,{'Content-Type':'application/json'});
    }
    const id=key.match(/^data\/([a-z-]+)\.json$/)?.[1];
    if(regions.has(id)){
      if(url.search)return send(null,404);
      const pack=await regionPack(id,{scope,directory,countyNotices:true},req=>legacy.fetch(req,env,ctx)).catch(()=>null);
      return pack?send(JSON.stringify(pack),200,{'Content-Type':'application/json'}):send(null,503);
    }
    if(!allowed.has(key))return missing();
    const guide=!key.includes('.');
    if(!primary && guide && navigation(request))return redirect('/');
    // Any file without its hash in its name can change under that name. Send
    // its tag, so the browser can ask each time and download only a new copy.
    const tag=request.headers.get('If-None-Match');
    const asset=await env.ASSETS.fetch(new Request(origin+path,tag?{headers:{'If-None-Match':tag}}:undefined));
    if(asset.status!==200 && asset.status!==304)return send(null,404);
    // files.json lists these files for the next deploy, so it is never stored.
    const headers={'Cache-Control':guide||key==='files.json'?documentPolicy:renamed.test(key)?'public, max-age=31536000, immutable':'no-cache'};
    for(const name of ['Content-Type','ETag'])if(asset.headers.has(name))headers[name]=asset.headers.get(name);
    return send(asset.body,asset.status,headers);
  }};
}

// Keep the rest of the Worker's allowance available to the three local
// endpoints. A missing shortcut can otherwise cost two reads per old slot.
function requestCache(raw){
  let left=32;
  const use=()=>{if(left<=0)throw Error('Regional read budget exhausted');left--;};
  return {
    match(key){use();return raw.match(key);},
    put(key,value){use();return raw.put(key,value);},
    request(req){use();return fetch(req);},
    remaining(){return left;}
  };
}

// Fixed NWS reads only. Cache per edge for one minute, including failed
// reads. Keep coastal text separate from the alert feed and preserve dates.
async function nws(request,cache){
  const url=new URL(request.url);
  const text=!url.search && /^\/zones\/coastal\/PZZ\d{3}\/forecast$/.test(url.pathname);
  if(url.origin!=='https://api.weather.gov'||(!text && url.pathname!=='/alerts/active'))throw Error('Unsupported source');
  const key=origin+namespace+(text?url.pathname.slice(1):'alerts'+url.search);
  const missed=key+'&unavailable';
  let held=await cache.match(key) || await cache.match(missed);
  if(!held){
    const raw=await cache.request(request).catch(()=>null);
    const ok=raw?.status===200 && raw.headers.has('Date');
    held=new Response(ok?raw.body:null,{headers:{'Cache-Control':'public, max-age=60',
      'Content-Type':raw?.headers.get('Content-Type')||'text/plain',
      'X-Source-Date':ok?raw.headers.get('Date'):''}});
    await cache.put(ok?key:missed,held.clone());
  }
  const date=held.headers.get('X-Source-Date');
  if(!date)throw Error('Alert check unavailable');
  return new Response(held.body,{headers:{Date:date,'Content-Type':held.headers.get('Content-Type')}});
}

// Cache.put cannot compare timestamps. A shortcut holds the merged history
// through a numbered position. A late shortcut write can move that pointer
// back, but a reader still sees every successor. Only public readings go
// into this edge-local cache. Eviction or a different edge remains a miss.
const kept=(age=129600)=>({headers:{'Cache-Control':'public, max-age='+age}});
async function history(cache,base,clock,combine,{update,age=129600,cursor,progress={},readOnly=false}){
  const read=async k=>(await cache.match(base+k))?.json();
  const put=(k,v)=>cache.put(base+k,Response.json(v,kept(age)));
  const head=cursor??await read('confirmed');
  let state=head?.state,next=head?.next??0,gap=head?.gap??false;
  for(let step=0;step<64;step++,next++){
    // A later read can fail. The prefix may retain a warning, never confirm a clear.
    progress.state=state;
    // Repair a lost shortcut in bounded pieces. Never advance past an
    // unfinished writer. Leave room for fresh weather and the shared alert
    // check even when the optional saved weather has a long backlog.
    if(step && step%4===0){
      if(!readOnly && !gap && state)await put('confirmed',{next,state});
      if(combine===saveEdition && !update)break;
    }
    const slot=next+'/',closed=slot+'closed',body=slot+'body';
    // A weather read can resume at the open position it just observed.
    // The check *after* the ticket write is still mandatory.
    let at=cursor && !step?null:await read(closed);
    if(!at){
      if(!update)return {state,next,gap};
      const merged=combine(state,update);
      if(merged===state)return {state,next,gap};
      if(cache.remaining()<7)throw Error('Regional history write deferred');
      // A writer must see the gate open after leaving its ticket, then
      // see its own ticket after closing it. At most one writer succeeds.
      const ticket=crypto.randomUUID();
      await put(slot+'writer',ticket);
      at=await read(closed);
      if(!at){
        at=clock();
        await put(closed,at);
        const last=await read(slot+'writer');
        if(!last)return {state:merged,next,gap}; // non-storing cache
        if(last===ticket){
          await put(body,update);
          if(await read(slot+'skipped'))continue; // reapply after a very late write
          state=merged;
          if(!gap)await put('confirmed',{next:next+1,state});
          if(cursor)return; // a weather save needs no readback for this response
          update=undefined;
          continue;
        }
      }
    }
    let delta=await read(body);
    // An unfinished position cannot hold up another region. Keep it in
    // the visible tail. After 30s a writer may seal an abandoned position:
    // either its second read sees the update or the paused writer retries.
    if(!delta && update && at<=clock()-30){
      await put(slot+'skipped',true);
      delta=await read(body);
    }else if(!delta)gap=true;
    if(delta)state=combine(state,delta);
  }
  progress.state=state;
  throw Error('Too many overlapping regional updates');
}

// At the same source second, neither reply can cancel the other's active
// warnings. Dropping an ended event and adding its replacement can leave
// the count unchanged. Keep the old object only for an unchanged set.
function sameSecond(held,incoming,now){
  const live=held.events.filter(e=>e.until>now);
  const {events}=preserveWarnings({...held,checked:null,events:live},incoming,now);
  if(events.length===held.events.length && events.every((e,i)=>e===held.events[i]))return held;
  return {...held,events};
}

// A row with `at` came from a feed that could not all be read. Its warnings
// are real, but it verifies nothing. Keep them beside the verified row, each
// with the time of its feed, until a later full check of that zone.
const notice=({at,...e})=>e;
const alike=(a,b)=>a.name===b.name && a.from===b.from && a.until===b.until;
function keepUnread(held,z,now){
  const rows=(held?.unread||[]).filter(e=>e.until>now);
  let changed=false;
  for(const event of z.events){
    if(event.until<=now || held?.checked>z.at)continue;
    const i=rows.findIndex(e=>alike(e,event) && (!z.zone.startsWith('CAC') || JSON.stringify(e.shape)===JSON.stringify(event.shape)));
    if(i>=0 && rows[i].at>=z.at)continue;
    rows.splice(i<0?rows.length:i,1,{...event,at:z.at});
    changed=true;
  }
  return changed?{zone:z.zone,checked:null,events:[],...held,unread:rows}:held;
}
function combineZones(now){
  return (state,changes)=>{
    const merged={...state};
    let changed=false;
    for(const z of changes){
      const held=merged[z.zone];
      let next=held;
      if(z.at)next=keepUnread(held,z,now);
      else if(!held || z.checked>held.checked){
        const unread=held?.unread?.filter(e=>e.at>=z.checked && e.until>now);
        next=unread?.length?{...z,unread}:z;
      }else if(z.checked===held.checked)next=sameSecond(held,z,now);
      if(next!==held){
        merged[z.zone]=next;
        changed=true;
      }
    }
    return changed?merged:state;
  };
}
// Add the warnings a full check has not yet confirmed or cleared. The zone is
// then unchecked. The saved row's own bookkeeping never leaves the Worker.
function withUnread({unread:_,...zone},saved,now){
  const events=(saved?.unread||[]).filter(e=>e.until>now && !(zone.checked>e.at)).map(notice);
  return events.length?preserveWarnings({...zone,checked:null},{zone:zone.zone,events},now):zone;
}

// A preview must follow the shared zone history even if a late port write
// moved its shortcut back. Never request feeds, repair history or save data
// for a crawler. Weather and verified bulletins have independent clocks.
async function snapshot(trip,scope,now,storage){
  if(trip.at<now || !storage)return;
  const id=trip.area.region,base=origin+scope+'data/'+id+'.json';
  const cache=requestCache(await storage.open('sc-regions-v1'));
  let failed=false;
  async function get(path){
    try{
      const pack=await (await cache.match(path))?.json();
      if(pack?.id===id && Number.isFinite(pack.saved) && pack.saved<=now)return pack;
    }catch{failed=true;}
  }
  const [held,latest]=await Promise.all([get(base),get(base+'/weather')]);
  const weather=latest && (!held || latest.saved>held.saved)?latest:held;
  const progress={},combine=combineZones(now);
  const result=await history(cache,origin+scope+'verified/all/',()=>now,combine,{readOnly:true,progress})
    .catch(()=>({gap:true,state:progress.state}));
  const port=[...held?.zones||[],...held?.shore||[]].map(z=>z.checked<=held.saved?z:{...z,checked:null});
  const forecastZones=Object.fromEntries(Object.entries(result.state||{}).filter(([code])=>!code.startsWith('CAC')));
  const shared=Object.values(forecastZones);
  // A zone known only from an unfinished feed does not put other coasts in doubt.
  const partial=failed || result.gap || shared.some(z=>!(z.unread && z.checked===null) && (!Number.isFinite(z.checked) || z.checked>now));
  // An incomplete read must not clear a known warning or advertise good weather.
  const zones=(partial?[...port,...shared]:Object.values(combine(forecastZones,port)||{})).map(z=>withUnread(z,z,now));
  return {weather:partial?undefined:weather,verified:{id,saved:now,zones}};
}

export function picture(url,edition,assets,storage=globalThis.caches,now=Math.floor(Date.now()/1000)){
  return renderPicture(url,edition,assets,now,trip=>snapshot(trip,edition.scope,now,storage));
}

// One NWS response covers all regions. Merge each verified zone independently.
// An incomplete feed may keep warnings but can never clear another zone.
function zoneHistory(cache,scope,clock,regionalRead,fromPack){
  let writing;
  const check=(active,now)=>{
    if(!writing){
      const rows=regionalRead && active?[...active.values()].filter(z=>z.checked || z.at && z.events.length):[];
      const age=Math.max(129600,...rows.flatMap(z=>z.events.map(e=>Math.ceil(e.until-now))));
      const combine=combineZones(now);
      const progress={};
      writing=cache?history(cache,origin+scope+'verified/all/',clock,combine,{update:rows.length?rows:undefined,age,progress})
        .catch(()=>({state:progress.state,incomplete:true})):Promise.resolve({incomplete:true});
    }
    return writing;
  };
  const resolve=async (zone,previous,now,active,daily)=>{
    const result=await check(active,now),cached=result.state?.[zone.zone],county=zone.zone.startsWith('CAC');
    if(!regionalRead || result.incomplete || county && result.gap){
      // Keep every available positive warning. A partial history cannot certify
      // an all-clear, replace the verified pack, or enable a watch.
      let pending={...zone,checked:null};
      for(const known of [cached,previous,daily])pending=preserveWarnings(pending,known,now);
      return pending;
    }
    // Either the regional copy or the shared history can be evicted first.
    let known=cached;
    if(!cached || previous?.checked>cached.checked)known=previous;
    else if(previous?.checked===cached.checked)known=sameSecond(cached,previous,now);
    if(!zone.checked)return preserveWarnings(zone,known,now);
    if(known?.checked>zone.checked){
      if(fromPack){
        if(county && Number.isFinite(known.checked) && known.checked<=now)return known;
        const pending=preserveWarnings({...zone,checked:null},known,now);
        // A newer complete reading can add warnings without invalidating the
        // pack's own check. Keep its timestamp with the saved weather. With a
        // gap in the history the newer reading cannot be vouched for.
        return !result.gap && Number.isFinite(known.checked) && known.checked<=now?{...pending,checked:zone.checked}:pending;
      }
      return preserveWarnings({zone:zone.zone,checked:null,events:[]},known,now);
    }
    if(known?.checked===zone.checked){
      const merged=sameSecond(zone,known,now);
      if(merged!==zone)return {...merged,checked:null};
    }
    return zone;
  };
  const resolveZone=async (zone,previous,now,active,daily)=>{
    const answer=await resolve(zone,previous,now,active,daily);
    const shared=(await writing).state?.[zone.zone];
    const result=withUnread(answer,shared,now);
    if(result.checked || !result.events.length)return result;
    // A phone can get another edge's older clear after this warning. Carry
    // the source time for ordering only. Never upgrade it to a full check.
    const reading=active?.get(zone.zone);
    const sources=[result,previous,shared,reading,daily];
    let seen=0;
    for(const row of sources)if(row?.events?.length)
      seen=Math.max(seen,row.checked||row.seen||row.at||0);
    for(const e of shared?.unread||[])if(e.until>now)seen=Math.max(seen,e.at);
    return seen?{...result,seen}:result;
  };
  return {check,resolveZone};
}

export async function regionPack(id,{scope,directory,countyNotices=false},readLocal,storage=globalThis.caches,now=()=>Math.floor(Date.now()/1000)){
  const key=origin+scope+'data/'+id+'.json';
  let cache,held,regionalRead=false;
  try{
    cache=requestCache(await storage.open('sc-regions-v1'));
    held=await (await cache.match(key))?.json();
    regionalRead=true;
  }catch{ /* The public local feeds can still provide dated weather. */ }
  const prior=held?.id===id && held.saved<=now() ? held : undefined;
  const fromPack=prior && now()-prior.saved<60;
  const {check,resolveZone}=zoneHistory(cache,scope,now,regionalRead,fromPack);
  if(fromPack){
    // Another supported region may already have observed a later bulletin.
    const zones=await Promise.all(prior.zones.map(z=>resolveZone(z,undefined,now())));
    const shore=prior.shore && await Promise.all(prior.shore.map(async z=>({...await resolveZone(z,undefined,now()),name:z.name})));
    const county=countyNotices && prior.county && await Promise.all(prior.county.map(z=>resolveZone(z,undefined,now())));
    return {...prior,zones,shore,...county && {county}};
  }
  // regionalReads creates new anonymous GETs from the reviewed directory. No recursion
  // through the public host, no visitor credentials, no shared pending requests.
  const modelKey=key+'/weather',fullKey=modelKey+'/full/';
  let cursor,saved;
  const loadWeather=async (active,at)=>{
    // A lost weather shortcut can consume the allowance needed to commit the
    // alert check. Finish the shared history before optional weather cache work.
    await check(active,at);
    const progress={};
    cursor=cache && await history(cache,fullKey,now,saveEdition,{progress}).catch(()=>null);
    saved=cursor?.state??progress.state;
    let weather;
    try{weather=await (await cache?.match(modelKey))?.json();}catch{ /* Optional reference only. */ }
    const recent=weather?.id===id && weather.saved<=now() && weather.saved>(prior?.saved??0);
    const base=recent?{...weather,zones:prior?.zones,shore:prior?.shore}:prior;
    const full=fullEdition(saved,id,now());
    return full?keepEdition(base,full):base;
  };
  // Without the shared cache, do not send one external request per visitor.
  const read=regionalReads({...directory,countyNotices},req=>new URL(req.url).origin===origin?readLocal(req):cache && nws(req,cache),
    now,resolveZone,async()=>saved?.coastal);
  const pack=await read(id,loadWeather);
  if(!pack || !cache)return pack;
  const text=pack.coastal;
  const fresh=text && !text.heldAt && text.issued<=pack.saved;
  const complete=completeEdition(pack,pack.saved);
  try{
    if(cursor && cache.remaining()>=8 && (fresh || complete))await history(cache,fullKey,now,saveEdition,{
      cursor,update:{saved:pack.saved,coastal:fresh?text:undefined,points:complete?pack.points:undefined}
    });
    // An unchecked result can supply saved weather but never a verified response.
    if(!cache.remaining())return pack;
    if(pack.zones.every(z=>z.checked))
      await cache.put(key,Response.json(pack,kept()));
    else if(fresh || Object.values(pack.points).some(p=>p.backup || p.hours.some(h=>h[1]!=null && h[4]!=null)))
      await cache.put(modelKey,Response.json({id,saved:pack.saved,points:pack.points,coastal:pack.coastal},kept()));
  }catch{
    // Saving a reference for a later visit must not hide today's warning.
    // Alert verification above still fails closed.
    console.warn('Could not cache the regional forecast');
  }
  return pack;
}

// Retain a complete point per first paired hour, choosing the longest
// uninterrupted run. Equal lengths at different starts are not interchangeable.
// Only a new *complete* forecast advances the one-hour comparison window.
// Saving coastal text alone must not discard any of those forecasts.
function saveEdition(state,pack){
  let {coastal,editions=[]}=state??{};
  if(pack.coastal && (!coastal || pack.coastal.issued>coastal.issued))
    coastal={...pack.coastal,heldAt:pack.saved};
  if(pack.points){
    const newest=Math.max(pack.saved,...editions.map(e=>e.saved));
    const choices=new Map();
    const current=Object.entries(pack.points).map(([name,point])=>{
      const pairs=upcomingPairs(point,pack.saved);
      const {windAt,seaAt,hours,backup}=point;
      const second=savedModels(point.second,pack.saved);
      return {name,saved:pack.saved,point:{windAt,seaAt,hours,backup,second},first:pairs[0],count:pairs.length};
    });
    for(const e of [...editions,...current]){
      if(newest-e.saved>=3600)continue;
      const key=e.name+'/'+e.first,held=choices.get(key);
      if(!held || e.count>held.count || e.count===held.count && e.saved>held.saved)choices.set(key,e);
    }
    editions=[...choices.values()];
  }
  return {editions,coastal};
}

// More upcoming paired hours win; at equal counts the one that reaches the
// nearer hour, then the newer save.
function better(a,b,now){
  const x=upcomingPairs(a.point,now),y=upcomingPairs(b.point,now);
  return x.length-y.length || (x.length && y[0]-x[0]) || a.saved-b.saved;
}

function fullEdition(state,id,now){
  const pick={};
  for(const e of state?.editions??[]){
    if(e.saved<=now && now-e.saved<=129600 && (!pick[e.name] || better(e,pick[e.name],now)>0))pick[e.name]=e;
  }
  const chosen=Object.values(pick);
  if(!chosen.length)return;
  return {id,saved:Math.min(...chosen.map(e=>e.saved)),
    points:Object.fromEntries(chosen.map(e=>[e.name,e.point])),
    at:Object.fromEntries(chosen.map(e=>[e.name,e.saved]))};
}

// Offer the saved complete edition as each point's retained reference when
// it is newer than the one the base pack carries. The feed layer validates
// and dates it again, and still prefers fuller current hours. A point's
// edition may be up to an hour older than another's; the pack keeps the older.
function keepEdition(base,{at,...full}){
  if(!base || full.saved>base.saved)return {...full,zones:base?.zones,shore:base?.shore};
  const points=Object.fromEntries(Object.entries(base.points||{}).map(([n,p])=>{
    const f=full.points?.[n],saved=at[n];
    if(!f)return [n,p];
    const q={...p};
    if(f.hours?.length && saved>(p.previous?.saved??0))
      q.previous={saved,windAt:f.windAt,seaAt:f.seaAt,hours:f.hours,models:savedModels(f.second,saved)};
    if(f.backup && saved>(p.lastBackup?.saved??0))q.lastBackup={saved,backup:f.backup};
    return [n,q];
  }));
  return {...base,points};
}
