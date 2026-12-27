import {assess,dateKey,shift,slots,windowStart} from '../public/day.js';

const tripKeys=['place','day','slot','mode','target'];
const modes=['Boat','Kayak','Shore','Spearfishing','Charter'];
const iso=t=>new Date(t*1000).toISOString();
const validTime=(t,now)=>Number.isSafeInteger(t) && t>0 && t<=now;
export function selection(trip,directory,now){
  if(!trip || Object.keys(trip).length!==tripKeys.length || !tripKeys.every(key=>Object.hasOwn(trip,key)))return;
  const {place:id,day,slot,mode,target}=trip;
  const place=[...directory.areas,...directory.ports].find(p=>p.id===id);
  if(!place || !modes.includes(mode) || !slots.includes(slot) ||
    !directory.targets.some(s=>s.id===target && s.region_groups.includes(place.group)))return;
  if(!Array.from({length:7},(_,i)=>shift(dateKey(now),i)).includes(day))return;
  const area=directory.areas.find(a=>a.region===place.region);
  if(!area)return;
  return {place,area,day,slot,mode,target};
}

// Only public station and trip fields leave the Worker. Re-read through the
// same candidate handler as Trip, without headers, URL parameters or a pin.
export async function forecast(trip,guest,edition,env,ctx,now){
  let pack;
  const {place,area,day,slot,mode,target}=trip;
  try{
    const req=new Request('https://skippercast.com'+edition.scope+'data/'+area.region+'.json',
      {redirect:'manual',credentials:'omit',signal:AbortSignal.timeout(4500)});
    const res=await guest.fetch(req,env,ctx);
    const raw=res.status===200 && await res.json();
    if(raw?.id===area.region)pack=raw;
  }catch{ /* No forecast is better than an invented one. */ }
  const start=windowStart(day,slot);
  const r=assess({place,area,mode,now,pack},start,3);
  const warnings=[...new Set(r.warnings.map(w=>w.name))];
  const complete=r.checked && r.warnings.every(w=>!w.stale);
  const readings=r.recent && r.metrics?{windKnots:r.metrics.wind,gustKnots:r.metrics.gust,seasFeet:r.metrics.wave}:null;
  return {station:place.station,mode,target,day,slot,start:iso(start),
    saved:validTime(pack?.saved,now)?iso(pack.saved):null,
    windIssued:validTime(r.point?.windAt,now)?iso(r.point.windAt):null,
    seasIssued:validTime(r.point?.seaAt,now)?iso(r.point.seaAt):null,
    readings,warnings,alertsChecked:complete};
}
