import {html,nice,fishName,element,screens,guestOnly} from './ui.js';
import {modes, nearest, directory, supportedPlaces, welcome} from './places.js';

const root = element('root'), dialog = /** @type {HTMLDialogElement} */ (element('sheet'));
document.addEventListener('error',event=>{
  if(event.target instanceof HTMLImageElement && event.target.matches('.scene,.coast,.fish-art'))
    event.target.style.visibility='hidden';
},true);
const input = selector => {
  const node=root.querySelector(selector);
  if (!(node instanceof HTMLInputElement)) throw Error('Missing input');
  return node;
};
const regionURL = id => '/rebuild-a/9ba2424af790d98fda2a/data/'+id+'.json';
const placesURL = '/rebuild-a/9ba2424af790d98fda2a/data/places.json';
const guideURL = '/rebuild-a/9ba2424af790d98fda2a/data/guide.json';
const profileKey = 'rebuild-a-preferences-v1';
const pinKey = 'rebuild-a-guest-plan-v1';
// A recheck (fresh) asks the service worker to wait for the network instead of
// answering with the saved copy after a moment.
const load = async (path, onCache = ()=>{}, signal=AbortSignal.timeout(12000), fresh=false) => {
  // Use the anonymous directory preload. Requests for individual regions always omit credentials.
  const response = await fetch(path,{credentials:path===placesURL?'same-origin':'omit',redirect:'error',signal,
    cache:fresh?'no-cache':'default'});
  if (!response.ok) throw Error('Unavailable data');
  if (response.headers.has('X-SC-Saved')) onCache();
  return response.json();
};
/** @returns {import('../types/model.js').Profile} */
function readProfile(){
  const raw=localStorage.getItem(profileKey);
  try{
    const p=JSON.parse(raw || '{}');
    if(p && typeof p==='object' && !Array.isArray(p))return p;
  }catch{ /* Malformed preferences. */ }
  return {};
}
/** @type {import('../types/model.js').Profile} */
let profile={};
try{profile=readProfile();}catch{ /* Session-only. */ }
/** @type {import('../types/model.js').State} */
const c = {
  places: null, guide:null, place:null, area:null, pack:null, view:'places',
  mode:profile.mode && modes.includes(profile.mode) ? profile.mode : 'Boat', target: profile.target || 'lingcod',
  list:'ports', coast:'Central', search:'', day:'', slot:7, heat:true, mapGroup:'', showLimits:false, rule:null,
  messages:[], offline: !navigator.onLine, now:0, r:null,
  mapData:null, habitat:null, cached:false, regionReady:null,
};
/** @type {Record<string,import('../types/model.js').Rule>} */
let watches={};
let dock;
const wide=matchMedia('(min-width:760px)');
let stopMap, zoom, timer, activePanel, generation=0, connection=0;
let switchedHabitat=false;
// The last unsuccessful manual check belongs to the open place, even
// when Notifications redraws the screen at the next minute.
let recheckText='';
/** @type {AbortController | undefined} */
let placing;
/** @type {string[]} */
let delivered=[];
// Keep a visible match while the user adjusts more than one slider. Recompute
// its window each time. Leaving the page still consumes the daily notice.
let visibleNotices=new Set();
let noticeRun=0;
document.addEventListener('click',e=>{
  if (!(e.target instanceof Element)) return;
  const action = e.target.closest('[data-do]')?.getAttribute('data-do');
  if (action && c.view==='places' && placing) {
    if (e.target.closest('.port-button[aria-busy]')) return;
    endChoice();
  }
  if (action && !placing) handle(action);
  if (e.target===dialog && !e.target.closest('[data-do]')) {
    const rect=dialog.getBoundingClientRect();
    if (e.clientX<rect.left || e.clientX>rect.right || e.clientY<rect.top || e.clientY>rect.bottom) closePanel();
  }
});
root.addEventListener('input',e=>{
  if (!(e.target instanceof HTMLInputElement)) return;
  if (e.target.id==='search') {
    // Typing a port supersedes even a location request still waiting for permission.
    generation++;
    endChoice();
    element('status').textContent='';
    c.search=e.target.value;
    element('directory').innerHTML=String(directory(c));
    root.querySelectorAll('[data-do^="coast:"]').forEach(b=>b.setAttribute('aria-pressed',
      String(!c.search.trim() && c.list==='ports' && b.getAttribute('data-do')==='coast:'+c.coast)));
  }
  if (e.target.type==='range') {
    const {name,value}=e.target;
    element(name+'-out').textContent=name==='fishing' && value==='0'?'Off':
      value+(name==='wind'?' kt':name==='wave'?' ft':'/10');
    e.target.setAttribute('aria-valuetext',element(name+'-out').textContent || value);
  }
});
const saving='Checking the forecast and saving your map…';
function offlineSave(ready) {
  c.regionReady=ready;
  document.querySelectorAll('.snapshot').forEach(node=>node.setAttribute('data-saved',String(ready)));
  if(ready!==null && element('status').textContent===saving)message(ready?'Trip and map saved.':'Couldn’t finish the offline copy. Try again.');
  if (activePanel==='sources') show('sources');
}
if ('serviceWorker' in navigator && !document.documentElement.hasAttribute('data-preview')) {
  // An existing installation can still control the page while the guest scope installs.
  if(guestOnly)navigator.serviceWorker.addEventListener('controllerchange',()=>{
    if(c.pack)storeRegion(c.pack.id);
  });
  navigator.serviceWorker.addEventListener('message',event=>{
    if(guestOnly && event.source!==navigator.serviceWorker.controller)return;
    if (!c.pack || event.data?.region!==c.pack.id) return;
    // Two saves can start with the same old stamp. Compare a validated
    // update with the current page, but only verify that exact copy.
    const next=event.data.update;
    if(next){
      const worker=navigator.serviceWorker.controller;
      if(!worker || event.source!==worker || worker.scriptURL!==new URL('/rebuild-a/9ba2424af790d98fda2a/sw.js',location.origin).href ||
        next.id!==c.pack.id || !Number.isSafeInteger(next.saved) || next.saved<=c.pack.saved)return;
      c.pack=next;
      // Only a successful live check can keep ratings. A newer cached
      // bulletin can add a warning but cannot restore Comfort.
      c.cached=c.cached || event.data.live!==true || !navigator.onLine;
      c.regionReady=null;
      update(true);
      return;
    }
    if(event.data.saved===c.pack.saved)offlineSave(event.data.ready===true);
  });
  window.addEventListener('load',()=>navigator.serviceWorker.register('/rebuild-a/9ba2424af790d98fda2a/sw.js').catch(()=>{}), {once:true});
}

// The directory can handle a first click while the planner downloads.
// A direct link starts its regional forecast transfer in parallel too.
const planner=Promise.all([import('./connect.js'),import('./views.js'),import('./day.js')]);
load(placesURL).then(start).catch(fail);
const [{features,freshForecast,tripFor,lastLook},{shell,panel,friendStamp,comparison,forecastResult,forecastClock},
  {nowSec,firstWindow,outlook,mapChoices,substrate,watchKey,validRule,defaultRule,matchingDays,newNotices,dateKey,shift,shortDay,clock,hour,slots,windowStart}]
  =await planner;
c.now=nowSec();
const linked=features({state:c,feedback:message,go:openSaved,visible:()=>c.view==='chat' || c.view==='alerts' || dock?.visible(),changed(op){
  watches=c.member?.watches || {};
  if(!c.member || op==='confirm') {delivered=[];visibleNotices.clear();}
  if(!c.places || placing)return;
  if(op==='ask' || op==='guest' || (op==='sync' && dialog.open && c.member)) {
    if(c.view!=='chat'){dock?.refresh();return;}
  }
  if(op==='sync' || op==='ask' || op==='guest') refreshTrip();
  else render();
}});
function message(text) {
  const el=element('status');
  el.textContent=text;
  clearTimeout(timer);
  timer=setTimeout(()=>{el.textContent='';},3300);
}
async function save(intent='edit') {
  if(!c.place)return;
  const next={place:c.place.id,mode:c.mode,target:c.target};
  try{
    // Only a deliberate selection may replace an established home port.
    // Another tab can pick one while this tab is still loading a link.
    await navigator.locks.request(profileKey,()=>{
      const usual=findPlace(readProfile().place);
      if(intent==='visit' && usual)return;
      if(intent==='edit' && usual?.id!==next.place)return;
      localStorage.setItem(profileKey,JSON.stringify(next));
    });
  }catch{message('Storage unavailable. Settings last for this visit.');}
}
// Only an explicit guest action stores a departure. Never copy an account trip.
function pinValue(){
  try{return localStorage.getItem(pinKey);}catch{return null;}
}
function readPin(value=pinValue()){
  try{
    const {place,mode,target,day,slot}=JSON.parse(value || '{}');
    const port=findPlace(place);
    if(!port || !modes.includes(mode) || !slots.includes(slot) ||
      typeof day!=='string' || !/^20\d\d-\d\d-\d\d$/.test(day) || shift(day,0)!==day || day>shift(dateKey(nowSec()),6) ||
      !c.guide?.species.some(s=>s.id===target && s.region_groups.includes(port.group)))return;
    return {place,mode,target,day,slot,name:nice(port),start:windowStart(day,slot)};
  } catch {return;}
}
async function changePin(forget){
  if(c.member || !c.place || !c.r)return;
  const seen=JSON.stringify(c.pin), page=generation, start=c.r.start;
  const value=forget?null:JSON.stringify(tripFor(c));
  closePanel();
  try{
    // No unlocked fallback. Compare the plan shown in this tab with the
    // latest value inside the same exclusive lock as the write or removal.
    await navigator.locks.request(pinKey,{ifAvailable:true},lock=>{
      if(!lock)return message('Another tab is changing the saved trip. Try again.');
      if(page!==generation || placing || dialog.open || c.member)return message('Trip changed. Try again.');
      if(JSON.stringify(readPin(localStorage.getItem(pinKey)))!==seen){
        render();message('Saved trip changed. Check it again.');return;
      }
      if(!forget && start<nowSec()){
        refreshTrip();message('Choose a future departure to save.');return;
      }
      if(value===null)localStorage.removeItem(pinKey);
      else localStorage.setItem(pinKey,value);
      if(localStorage.getItem(pinKey)!==value)throw Error();
      render();
      message(forget?'Removed from this device.':'Saved on this device. Reopens before departure.');
    });
  }catch{message('Storage unavailable. Couldn’t change the saved trip.');}
}
function path() {
  if (!c.place || c.view==='places') return '/rebuild-a/9ba2424af790d98fda2a/?view=places';
  const params = new URLSearchParams({place:c.place.id});
  if (c.view!=='trip') params.set('view',c.view);
  if (c.view==='map') params.set('layer',c.heat?'species':'base');
  return '/rebuild-a/9ba2424af790d98fda2a/?'+params;
}
function navigate(view,replace=false) {
  c.planTarget=undefined;
  // The phone replaces the map. Read its selection before the tab changes,
  // just as the dock does while the desktop map remains in view.
  if (view==='chat' && c.view==='map') c.target=friendContext().target;
  c.view=view;
  if (path() !== location.pathname+location.search) history[replace?'replaceState':'pushState'](null,'',path());
  render(true);
}
function closePanel() {
  if (dialog.open) dialog.close();
  activePanel=null;
}
// Compare species the visitor picked or examined during this visit.
// Keep just their IDs so both scores use the same conditions at reading time.
function rememberFish(selected) {
  if(!c.place || !c.r || c.fishChoices?.selected===selected)return;
  c.fishChoices={place:c.place.id,mode:c.mode,start:c.r.start,selected,previous:c.fishChoices?.selected};
}
function show(key,keepDate=false) {
  const keyboard=document.activeElement?.matches('button:focus-visible');
  if(key==='scores')rememberFish(c.target);
  activePanel=key;
  dialog.innerHTML=String(panel(key,c));
  if (!dialog.open) dialog.showModal();
  dialog.scrollTop=0;
  if(key==='tripLink')selectTripLink();
  if(key==='hours'){
    const scroller=dialog.querySelector('.hourly-table');
    const first=dialog.querySelector('tr.chosen'), head=dialog.querySelector('thead');
    if(scroller && first instanceof HTMLElement && head instanceof HTMLElement)
      scroller.scrollTop=first.offsetTop-head.offsetHeight;
  }
  if(keyboard){
    const selected=dialog.querySelector(keepDate?'.days [aria-pressed=true]':'.option[aria-pressed=true]');
    if(selected instanceof HTMLElement)selected.focus();
  }
}
function selectTripLink(){
  const link=dialog.querySelector('#trip-link');
  if(link instanceof HTMLTextAreaElement){link.focus();link.select();}
}
function current() {
  c.now=nowSec();
  c.offline=c.cached || !navigator.onLine;
  const {place,places,area,guide}=c;
  if (!place || !places || !area || !guide) return;
  if (c.day<dateKey(c.now)) Object.assign(c,firstWindow(c.now));
  const rule=watches[watchKey(place,c.mode)];
  c.rule=validRule(rule) && targetFor(place,rule.target)===rule.target ? rule : null;
  const context={...c,place,places,area,guide};
  c.r=outlook(context);
  const pair=c.fishChoices;
  if(pair && (pair.place!==place.id || pair.mode!==c.mode || pair.start!==c.r.start || pair.selected!==c.target))
    c.fishChoices=undefined;
  if (!c.mapGroup) {
    switchedHabitat=false;
    c.mapGroup=mapChoices(context).key;
  }
  return {...context,r:c.r,mapGroup:c.mapGroup};
}
function friendContext() {
  if(c.view==='places' && c.planTarget && c.places)
    return {...c,places:supportedPlaces(c.places,c.planTarget.region_groups),
      greeting:'Pick a port for '+fishName(c.planTarget)+'.'};
  const here=current();
  if(!here || c.view==='places')return c;
  if(c.view==='map' && c.heat){
    const group=mapChoices(here);
    // Only a deliberate layer switch can replace a trip species. Some
    // regional matches, including crab, don't contribute to the group score.
    const active=group.selected.find(s=>s.id===c.target) || (switchedHabitat && group.scored[0]);
    if(active){
      const selected={...here,target:active.id,pageName:'Map · '+active.name.split(' (')[0]};
      return {...selected,r:active.id===c.target?here.r:outlook(selected)};
    }
  }
  return here;
}
async function launchFriend(open=true) {
  if(!screens.chat || !c.places)return;
  if(!dock){
    const mod=await import('./dock.js');
    dock??=mod.dock({read:friendContext,send:linked.ask,act:handle,
      select:id=>pickPlace(findPlace(id))});
  }
  if(!wide.matches)return;
  if(c.view==='chat')navigate('trip',true);
  if(open)dock.open();
}
// Keep a draft on the same trip through a time change, sync or rotation.
// The text stays in the form. Never persist it or replace newer typing.
function preserveDraft() {
  const draft=document.getElementById('question'), place=c.place, member=c.member;
  return ()=>{
    if(place!==c.place || member!==c.member || !(draft instanceof HTMLInputElement) || !draft.value)return;
    const field=document.getElementById('question');
    if(field instanceof HTMLInputElement && !field.value)field.value=draft.value;
  };
}
wide.addEventListener('change',async()=>{
  const restore=preserveDraft();
  if(wide.matches)await launchFriend(c.view==='chat');
  else if(dock?.visible()){dock.close();if(c.place)navigate('chat',true);}
  restore();
});
function refreshTrip() {
  const restore=preserveDraft();
  render();
  restore();
}
// Closing a sheet restores its opener. Keep that exact control across
// the redraw too, even when both the chip and hero open the same sheet.
function rememberFocus() {
  if(root.querySelector('.forecast-next a:focus'))return ()=>{
    const link=root.querySelector('.forecast-next a');
    if(link instanceof HTMLElement)link.focus({preventScroll:true});
  };
  const button=root.querySelector('button[data-do]:focus-visible');
  if(!(button instanceof HTMLButtonElement))return;
  const matching=()=>Array.from(root.querySelectorAll('button')).filter(b=>b.dataset.do===button.dataset.do);
  const index=matching().indexOf(button);
  return ()=>matching()[index]?.focus();
}
// Opening a sheet can call current() without repainting the underlying trip.
let paintedForecast='';
function render(reset=false) {
  if(reset)visibleNotices.clear();
  closePanel();
  const restoreFocus=reset?undefined:rememberFocus();
  stopMap?.();
  stopMap=zoom=null;
  const page=++generation;
  if(c.place)current();
  if(c.guide)c.pin=c.member?undefined:readPin();
  document.title=(c.view==='places'?'California':nice(c.place)+' · '+screens[c.view][1])+' | SkipperCast';
  document.body.className=c.view==='places' ? 'picking':'';
  root.innerHTML=String(c.view==='places' ? welcome(c) : shell(c));
  if(c.view!=='places')paintedForecast=forecastClock(c.r,c.now);
  if(recheckText)showForecastResult(recheckText,false);
  if(c.view==='trip'){
    const node=root.querySelector('.since-look');
    if(node instanceof HTMLElement)void lastLook(c,node).then(change=>{
      if(!change || !node.isConnected)return;
      node.innerHTML=String(comparison(change));
      node.hidden=false;
    });
  }
  if (reset) window.scrollTo(0,0);
  restoreFocus?.();
  if (c.view==='map') {
    import('./map.js').then(async ({openMap})=>{
      if (page!==generation) return;
      const map = await openMap(c,load,()=>page===generation);
      if (map && page===generation) {stopMap=map.dispose; zoom=map.zoom;}
    }).catch(()=>{if (page===generation) element('legend').textContent='Map unavailable. Reconnect to open the overview.';});
  }
  const chat=root.querySelector('.messages');
  if (chat) chat.scrollTop=chat.scrollHeight;
  dock?.refresh();
  if (['trip','alerts'].includes(c.view)) void checkNotifications(page);
}

// Only signed-in, enabled watches read another region. There is no push carrier.
async function checkNotifications(page) {
  const run=++noticeRun, today=dateKey(nowSec());
  const box=document.getElementById('notices');
  if (!box || !c.member || !c.guide || !c.places || document.hidden || !navigator.onLine) return;
  const pending=[];
  const packs=new Map();
  if(c.place && !c.cached && c.pack) packs.set(c.place.region,c.pack);
  for (const [key,rule] of Object.entries(watches)) {
    if (!validRule(rule)) continue;
    const [id,mode]=key.split(':');
    const place=findPlace(id);
    if (!place || !modes.includes(mode) || key!==watchKey(place,mode)) continue;
    const area=c.places.areas.find(a=>a.region===place.region);
    if (!area) continue;
    if (!packs.has(place.region)) {
      let cached=false;
      const pack=await load(regionURL(place.region),()=>{cached=true;},undefined,true).catch(()=>null);
      packs.set(place.region,cached?null:pack);
    }
    const pack=packs.get(place.region);
    if (!pack) continue;
    const context={area,place,mode,guide:c.guide,places:c.places,pack,rule,now:nowSec()};
    for (const d of matchingDays(context)) pending.push({...d,place,mode,rule});
  }
  if (!pending.length) {if(run===noticeRun && page===generation)visibleNotices.clear();return;}
  const present=()=>{
    if (run!==noticeRun || page!==generation || document.hidden || !navigator.onLine || !box.isConnected) return;
    const store='rebuild-a-shown-v1';
    try {
      const past=JSON.parse(localStorage.getItem(store) || '[]');
      if (Array.isArray(past)) delivered.push(...past);
    } catch { /* Per-tab while storage is unavailable. */ }
    const {freshDays,seen}=newNotices(pending,delivered,today);
    delivered=seen;
    const shown=pending.filter(d=>visibleNotices.has(d.key)||freshDays.includes(d));
    visibleNotices=new Set(shown.map(d=>d.key));
    if (!shown.length) return;
    box.innerHTML=String(html`${shown.map(d=>html`<button class="matched" data-do="openDay:${d.place.id}:${d.mode}:${d.day}:${d.start}">
      ${nice(d.place)} · ${d.mode} · ${shortDay(d.start)} at ${clock(d.start)} PT · Comfort ${d.comfort}/10
      ${d.rule.fishing ? ' · Fishing '+d.fishing+'/10' : ' · Comfort only'}</button>`)}`);
    try { localStorage.setItem(store,JSON.stringify(seen)); } catch { /* Memory only. */ }
  };
  if (navigator.locks) await navigator.locks.request('skippercast-notices',present).catch(()=>{});
  else present();
}
function endChoice() {
  if (!placing) return;
  placing.abort();
  placing=undefined;
  root.removeAttribute('aria-busy');
  root.querySelector('.port-button[aria-busy]')?.removeAttribute('aria-busy');
  if (c.view==='places') element('status').textContent='';
}
function fail() {
  endChoice();
  root.innerHTML=String(html`<main class="splash"><h1>Coast unavailable</h1><p>Reconnect to load your saved places.</p><button class="primary" data-do="reload">Try again</button></main>`);
}
function supportsTarget(guide,place,id) {
  return guide?.species.some(s=>s.id===id && s.region_groups.includes(place.group));
}
function targetFor(place,id) {
  return supportsTarget(c.guide,place,id) ? id : 'lingcod';
}
function selectTarget(value) {
  c.target=value;
  c.mapGroup=substrate(c.guide?.species.find(s=>s.id===value),c.mode)||'';
  switchedHabitat=false;
  c.heat=!!c.mapGroup; c.focusGroup=true;
}
function pickPlace(place){
  const target=c.planTarget;
  if(target && !target.region_groups.includes(place.group))
    return message('No outlook for this species at '+nice(place)+'. Choose a listed place.');
  return choose(place,'trip',false,target?.id).catch(fail);
}
async function choose(place,view='trip',back=false,forSpecies='') {
  if (!place || !c.places) throw Error('Unknown place');
  connection++;
  const serial=++generation;
  endChoice();
  const choice=placing=new AbortController();
  closePanel();
  stopMap?.();
  root.setAttribute('aria-busy','true');
  const loading=root.querySelector('.splash p');
  if(loading)loading.textContent='Opening '+nice(place)+'…';
  if (root.querySelector('#directory')) {
    root.querySelector('[data-do="choose:'+place.id+'"]')?.setAttribute('aria-busy','true');
    clearTimeout(timer);
    element('status').textContent='Opening '+nice(place)+'…';
  }
  // A first visit may not have the service worker's timeout yet. Keep
  // the directory usable while waiting, and ignore superseded requests.
  const timeout=AbortSignal.timeout(12000);
  const signal=AbortSignal.any?.([choice.signal,timeout]) ?? timeout;
  let cached=false;
  // The map was explicitly requested. Start its modules together while the
  // forecast is checked. The normal map view still owns the survey and errors.
  if(view==='map')void Promise.all([import('./map.js'),import('./spots.js'),import('./depth.js')]).catch(()=>{});
  const guideRead=c.guide || load(guideURL,undefined,signal).catch(error=>{
    if(!forSpecies)throw error;
    return null;
  });
  const data=await Promise.all([guideRead,
    load(regionURL(place.region),()=>{cached=true;},signal).catch(()=>null),planner])
    .catch(error=>{if (!choice.signal.aborted) throw error;});
  if (choice.signal.aborted) return;
  endChoice();
  if (!data || serial!==generation) return;
  const [guide,pack]=data;
  if(!guide && forSpecies)return message('Couldn’t check the guide. Reconnect and choose the port again.');
  // A new guide may have arrived since the directory. Refresh the list
  // before saving a port or substituting another fish on a guided trip.
  if(forSpecies && !supportsTarget(guide,place,forSpecies)){
    c.guide=guide;
    await route();
    return message('Coverage changed. Check the species and choose a port again.');
  }
  if (c.place?.id !== place.id) {
    c.messages=[]; c.showLimits=false;
    c.mapData=c.habitat=null;
    c.mapCamera=undefined;
    c.focusGroup=false; c.spot=null; c.pins=[];
    c.mapGroup='';
  }
  c.cached=cached || !pack || !navigator.onLine;
  c.guide=guide;
  recheckText='';
  c.place=place;
  c.coast=place.group;
  c.area=c.places.areas.find(p=>p.region===place.region) ?? null;
  if (!c.area) throw Error('Unknown region');
  c.pack=pack?.id===place.region ? pack : null;
  c.regionReady=null;
  c.target=targetFor(place,forSpecies || c.target);
  if(forSpecies && forSpecies===c.target)selectTarget(c.target);
  c.now=nowSec();
  // Compare ports for the same departure. A new visit still starts with
  // the next window, and a date that rolled out of the week is rechecked.
  if (c.day) reopenDay(c.day,c.slot);
  else Object.assign(c,firstWindow(c.now));
  c.search='';
  // Opening someone else's port must not replace a visitor's usual one.
  // Still remember a first port from an ordinary link on a new device.
  if(!back)void save('choose');
  else if(!location.hash.startsWith('#seeDay:'))void save('visit');
  if (back) { c.view=view; render(true); } else navigate(view);
  if(forSpecies && forSpecies===c.target)rememberFish(c.target);
  storeRegion(place.region);
  // A saved copy while connected stays unrated until a live check matches it.
  if(cached && navigator.onLine)void reconnect();
}
function findPlace(id) {return c.places && [...c.places.ports,...c.places.areas].find(p=>p.id===id);}
function pickerTarget(url) {
  return url.pathname==='/rebuild-a/9ba2424af790d98fda2a/' && url.searchParams.get('view')==='places' && url.hash.startsWith('#target=') ?
    url.hash.slice('#target='.length) : '';
}
async function route() {
  const url=new URL(location.href);
  const guidePath=url.pathname.match(/\/ports\/([a-z-]+)$/)?.[1];
  const explicit=guidePath || url.searchParams.get('place');
  const id=explicit || (history.state?.initialPlace ?? profile.place);
  const place=findPlace(id);
  const v=guidePath?'port':url.searchParams.get('view');
  const target=pickerTarget(url);
  c.planTarget=(c.guide?.species ?? c.places?.targets)?.find(s=>s.id===target);
  if(c.planTarget && !c.planTarget.region_groups.includes(c.coast))c.coast=c.planTarget.region_groups[0];
  // Remember what this entry opened. The device preference can change by
  // the time Back reaches it, even across a reload. Empty means the picker.
  if (!explicit && v!=='places' && !history.state)
    history.replaceState({initialPlace:place?.id || ''},'');
  if (v==='map') c.heat=url.searchParams.get('layer')!=='base';
  if (!place || v==='places') {
    endChoice();
    c.view='places';
    render(true);
    if(target && !c.planTarget)message('No trip outlook for that species. Choose a place to start over.');
    if(url.hash.startsWith('#seeDay:'))message('Trip link unavailable. Choose a place.');
    return;
  }
  const view=v && Object.hasOwn(screens,v) ? v : 'trip';
  if (c.place?.id===place.id && !placing) { c.view=view; render(true); }
  else await choose(place,view,true);
  if(c.place!==place || placing)return;
  const jump=url.hash.slice(1);
  if(jump.startsWith('seeDay:')){
    history.replaceState(null,'',path());
    const [,,,day,,target]=jump.split(':');
    if(!explicit || !/^seeDay:(map|trip):(Boat|Shore|Kayak|Charter|Pier):20\d\d-\d\d-\d\d:(7|10|13)(:[a-z-]+)?$/.test(jump) ||
      (target && targetFor(place,target)!==target))show('linkMissing');
    else {
      handle(jump);
      if(c.day!==day)show('linkDate');
    }
  }
  if(view==='chat' && wide.matches)void launchFriend();
}
function storeRegion(region) {
  if (!('serviceWorker' in navigator) || document.documentElement.hasAttribute('data-preview')) return;
  const saved=c.pack?.saved;
  if(guestOnly){
    const active=navigator.serviceWorker.controller;
    if(active?.scriptURL===new URL('/rebuild-a/9ba2424af790d98fda2a/sw.js',location.origin).href)active.postMessage({region,saved});
    return;
  }
  navigator.serviceWorker.ready.then(reg=>reg.active?.postMessage({region,saved})).catch(()=>{});
}

function ask(text) {
  const context=current();
  if(context)void linked.ask(text,context);
}
function setWatch(rule) {
  if (!c.place) return;
  const context={...c,target:rule?.target || c.target};
  return linked.change('watch',context,{rule});
}
function reopenDay(day,slot) {
  const now=nowSec(), today=dateKey(now);
  if(day<today || day>shift(today,6) || shift(day,0)!==day) {
    Object.assign(c,firstWindow(now));
    message(day<today?'That day has passed. Showing the next trip.':'That date is outside this week. Showing the next trip.');
  } else {c.day=day;c.slot=slot;}
}
async function openSaved(trip) {
  const place=findPlace(trip.place);
  if(!place)return;
  dock?.close();
  c.mode=trip.mode; c.target=trip.target; c.mapGroup='';
  await choose(place);
  if(c.place!==place)return;
  reopenDay(trip.day,trip.slot);
  render(true);
}
function locatePort() {
  const page=++generation;
  const failure=()=>{
    if(page!==generation)return;
    message('Location unavailable. Search for a port or region.');
  };
  if (!navigator.geolocation) return failure();
  message('Finding the nearest port…');
  navigator.geolocation.getCurrentPosition(({coords})=>{
    if (page!==generation || !c.places) return;
    const port=nearest(c.places.ports,coords);
    if (!port) return failure();
    message('');
    pickPlace(port);
  },failure,{enableHighAccuracy:false,maximumAge:0,timeout:8000});
}
function handle(action) {
  const [key,value,mode,day,start,target] = action.split(':');
  const wasPanel=activePanel;
  switch(key) {
    case 'reload': location.reload(); return;
    case 'refresh':
      closePanel();
      if(!navigator.onLine)message('Reconnect to check the forecast.');
      else void reconnect('refresh');
      return;
    case 'retrySave':
      if(!navigator.onLine)message('Reconnect to finish saving your trip and map.');
      else if(c.regionReady===false)void reconnect('save');
      return;
    case 'dismiss': closePanel(); return;
    case 'selectLink': selectTripLink(); return;
    case 'tripActions':
    case 'mainTabs': {
      const first=root.querySelector(key==='tripActions'?'.top .place':'.tabs button');
      if(first instanceof HTMLButtonElement)first.focus();
      return;
    }
    case 'coast': c.coast=value; c.search=''; c.list='ports'; render(); return;
    case 'clearSearch': c.search=''; render(); input('#search').focus(); return;
    case 'clearTarget':
      c.planTarget=undefined;
      history.replaceState(null,'','/rebuild-a/9ba2424af790d98fda2a/?view=places');
      render(); return;
    case 'locate': locatePort(); return;
    case 'tripSeason':
    case 'access': {
      if(key==='tripSeason')navigate('trip');
      else if(c.view==='map')navigate('port');
      const heading=element(key);
      heading.focus({preventScroll:true});
      heading.scrollIntoView({block:'start'});
      return;
    }
    case 'charters': element('boats').scrollIntoView({block:'start'}); return;
    case 'list': c.list=value; c.search=''; render(); return;
    case 'choosePort':
    case 'places':
      if(key==='choosePort')c.list='ports';
      c.search=''; navigate('places'); return;
    case 'cancel': navigate('trip'); return;
    case 'choose': pickPlace(findPlace(value)); return;
    case 'view':
      if(value==='chat' && wide.matches){void launchFriend();return;}
      navigate(value); return;
    case 'account': closePanel(); void linked.open(); return;
    case 'saveTrip':
      if(!c.member){current();c.pin=readPin();show('saveTrip');}
      else if(root.querySelector('[data-do="saveTrip"][aria-pressed="true"]'))void linked.open();
      else void linked.change('save',c);
      return;
    case 'syncTrip': closePanel(); void linked.change('save',c); return;
    case 'pinTrip': case 'forgetPin': void changePin(key==='forgetPin'); return;
    case 'openPin':
      if(c.pin && c.pin.start>=nowSec())void openSaved(c.pin).catch(fail);
      else {render();message('That departure has passed.');}
      return;
    case 'seeDay':
      if (mode!==c.mode) c.mapGroup='';
      c.mode=mode; reopenDay(day,Number(start));
      if (target && c.place && targetFor(c.place,target)===target) {
        c.target=target;
        const mapped=substrate(c.guide?.species.find(s=>s.id===target),c.mode);
        c.mapGroup=mapped || ''; c.focusGroup=!!mapped;
        if (value==='map') c.heat=!!mapped;
      }
      navigate(value==='map'?'map':'trip'); return;
    case 'openDay': {
      const place=findPlace(value);
      const rule=place && watches[watchKey(place,mode)];
      if (!place || !rule || !validRule(rule)) return;
      c.mode=mode; c.target=rule.target; c.mapGroup='';
      choose(place,'trip').then(()=>{
        if (c.place!==place || c.mode!==mode) return;
        reopenDay(day,hour(Number(start))); render(true);
      }).catch(fail);
      return;
    }
    case 'day': c.day=value; refreshTrip(); if(wasPanel==='window') show('window',true); return;
    case 'slot': c.slot=Number(value); refreshTrip(); return;
    case 'setMode': c.mode=value; c.mapGroup=''; if (c.view!=='places')void save(); render(); return;
    case 'spotlight': current(); show(action); return;
    case 'focusLayer':
    case 'planFor':
      if (!c.place || targetFor(c.place,value)!==value) return;
      c.target=value;
      c.mapGroup=substrate(c.guide?.species.find(s=>s.id===value),c.mode)||''; c.focusGroup=true;
      c.heat=true;
      void save(); navigate(key==='focusLayer'?'map':'trip'); return;
    case 'setTarget':
      rememberFish(value);
      selectTarget(value);
      void save(); render(); return;
    case 'mapTrip':
      c.target=friendContext().target;
      navigate('trip');return;
    case 'switchBottom':
    case 'habitatGroup':
      if(!c.place || !c.guide || !mapChoices({...c,place:c.place,guide:c.guide}).groups.has(value))return;
      switchedHabitat=true;
      c.mapGroup=value;c.focusGroup=true;c.heat=true;
      navigate('map',true);return;
    case 'pin':
      if(!c.pins?.[Number(value)])return;
      c.spot=c.pins[Number(value)]();
      show('spot');return;
    case 'layer': c.heat=value==='species'; navigate('map',true); return;
    case 'zoom': zoom?.(value); return;

    case 'limits': c.showLimits=!c.showLimits; render(); return;
    case 'ask': ask(value); return;
    case 'watch': setWatch(c.rule ? null : defaultRule(c.target)); return;
    default: current(); show(key);
  }
}
dialog.addEventListener('cancel',()=>{activePanel=null;});
root.addEventListener('submit',e=>{
  e.preventDefault();
  if (e.target instanceof HTMLFormElement && e.target.id==='ask') ask(input('#question'));
});
root.addEventListener('change',async e=>{
  if (!(e.target instanceof HTMLInputElement)) return;
  if (e.target.type==='range' && c.rule) {
    const name=e.target.name;
    await setWatch({...c.rule,[name]:Number(e.target.value)});
    const active=root.querySelector('input[name="'+name+'"]');
    if(active instanceof HTMLInputElement)active.focus({preventScroll:true});
  }
});
function update(newStamp=false) {
  if (placing || !c.place || c.view==='places') return;
  const old=c.r, before=c.now;
  current();
  if (!old || !c.r) return;
  // A dialog can stay open past bulletin expiry, and an offline event can
  // arrive while a favorable chart is covered. Refresh both views.
  const crossed=t=>(before<t)!==(c.now<t);
  const changed=newStamp || old.title!==c.r.title || old.comfort!==c.r.comfort || old.checked!==c.r.checked ||
    old.fishing.score!==c.r.fishing.score || old.fishing.cap!==c.r.fishing.cap ||
    old.recent!==c.r.recent || old.buoys.length!==c.r.buoys.length || old.turns.length!==c.r.turns.length ||
    old.point!==c.r.point || old.previous!==c.r.previous || !!old.metrics!==!!c.r.metrics ||
    paintedForecast!==forecastClock(c.r,c.now) ||
    // A window ends on the hour and a departure becomes past just after it.
    Math.floor(before/3600)!==Math.floor(c.now/3600) || Math.ceil(before/3600)!==Math.ceil(c.now/3600) ||
    (activePanel==='warnings' && c.pack?.zones.some(z=>z.events.some(e=>crossed(e.expires)))) ||
    !!root.querySelector('.offline')!==c.offline;
  const open=activePanel;
  if (dateKey(before)!==dateKey(c.now)) refreshTrip();
  else if (c.view==='chat' || (c.view==='map' && !changed)) {
    const caption=root.querySelector('.friend-head p');
    if (caption) caption.textContent=friendStamp(c);
    root.querySelector('.local-questions')?.toggleAttribute('hidden',!c.offline);
    const tools=root.querySelector('.tools');
    tools?.querySelector('.offline')?.remove();
    if (tools && c.offline) tools.insertAdjacentHTML('afterbegin','<span class="offline">Offline</span>');
  } else if (changed || c.view==='alerts' && !dialog.open && !root.querySelector('input:focus')) render();
  else if (c.view==='trip') {
    document.getElementById('notices')?.replaceChildren();
    void checkNotifications(generation);
  }
  if (open && changed && open!=='spot') show(open);
}
function showForecastResult(text,announce=true) {
  recheckText=text;
  const node=root.querySelector('.forecast-next');
  if(node)node.innerHTML=text?String(forecastResult(text)):'';
  if(!announce)return;
  if(!text)return message('Forecast checked.');
  const top=node?.getBoundingClientRect().top ?? -1;
  if(!node || top<0 || top>innerHeight)return message(text+' Check the latest marine forecast.');
  message('');
  node.scrollIntoView({block:'nearest'});
}
// A Wi-Fi connection can lead to a sign-in page. Wait for a successful, matching forecast
// before restoring ratings. Another outage or port selection invalidates the request.
let checking;
async function reconnect(action='') {
  const place=c.place, previous=c.pack;
  if (placing || !place || !(c.cached || action) || !navigator.onLine || checking===connection) return;
  if(action)message(action==='save'?saving:'Checking the forecast…');
  const request=++connection;
  checking=request;
  const active=()=>request===connection && place===c.place;
  const pack=await freshForecast(place.region,previous,saved=>load(regionURL(place.region),saved,undefined,true),active);
  if (!active()) return;
  checking=undefined;
  if(pack && pack.saved<(c.pack?.saved??0))return;
  if (!pack) {
    if(!c.cached){c.cached=true;update();}
    if(action==='refresh')showForecastResult('Couldn’t check here. Try again when connected.');
    else if(action)message('Couldn’t check the forecast. Try again when connected.');
    return;
  }
  c.pack=pack;
  c.cached=false;
  offlineSave(null);
  storeRegion(place.region);
  update();
  if(action==='refresh'||recheckText)showForecastResult(
    c.r?.forecastGap?'Forecast update failed. Check again later.':!c.r?.recent?'Still out of date.':'',
    action==='refresh');
}
window.addEventListener('popstate',()=>route().catch(fail));
window.addEventListener('online',()=>void reconnect());
window.addEventListener('offline',()=>{connection++;c.cached=true;update();});
document.addEventListener('visibilitychange',()=>{if (!document.hidden) {update();void reconnect();}});
setInterval(update,60000);
async function start(places){
  c.places=places;
  // Older directories have no species coverage. Validate those links as before.
  if(!places.targets && pickerTarget(new URL(location.href)))c.guide=await load(guideURL);
  // A fresh home visit can resume a guest plan. Direct links and Back
  // still open their own destinations. Keep the fast picker path for newcomers.
  if(location.pathname==='/rebuild-a/9ba2424af790d98fda2a/' && !location.search && !location.hash && pinValue()){
    await planner;
    if(!linked.hasAccountHint()){
      c.guide=await load(guideURL).catch(()=>null);
      const pin=readPin();
      if(pin && pin.start>=nowSec() && (!history.state || history.state.initialPlace===pin.place)){
        profile.place=pin.place;
        Object.assign(c,{mode:pin.mode,target:pin.target,day:pin.day,slot:pin.slot});
      }
    }
  }
  await route();
  await planner;
  const jump=location.hash.slice(1);
  if(jump==='boats')document.getElementById('boats')?.scrollIntoView({block:'start'});
  const saved=new URL(location.href).searchParams.get('saved');
  void linked.sync().then(()=>{
    if(!saved || !/^\d+$/.test(saved))return;
    const trip=c.member?.trips[Number(saved)];
    if(trip && c.place?.id===trip.place)void openSaved(trip);
  });
  if(wide.matches)void launchFriend(c.view==='chat');
}
