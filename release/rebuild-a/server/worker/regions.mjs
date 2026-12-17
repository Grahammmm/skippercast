// No account, report or browser input crosses this boundary. Only public regional GETs.
import {advisories,currentPairs,project,stamp} from '../tools/feeds.mjs';

// Station IDs and reviewed alternates from regions/<id>/region.json at
// Grahammmm/skippercast a86b4d2918658c16720f289a933ae5c2de0753ff.
const stations = new Map([
  ['crescent-city', ['9419750','46027','46015']],
  ['trinidad-klamath', ['9419059','46244','46022']],
  ['humboldt-bay-cape-mendocino', ['9418767','46244','46022']],
  ['shelter-cove-north-mendocino', ['9418024','46213','46014','46022']],
  ['fort-bragg-point-arena', ['9417426','46014']],
  ['point-arena-bodega', ['9415625','46013','46014']],
  ['bodega-point-reyes', ['9415625','46013']],
  ['point-reyes-pigeon', ['9414131','46012','46026']],
  ['santa-cruz-monterey-bay', ['9413745','46236','46042']],
  ['monterey-point-sur', ['9413450','46236','46042']],
  ['big-sur-coast', ['9413450','46028','46042']],
  ['south-big-sur-san-simeon', ['9412553','46215','46028']],
  ['morro-bay', ['9412110','46215','46028','46011']],
  ['cambria-san-simeon', ['9412553','46215','46028']],
  ['point-arguello-conception', ['9412110','46215','46011']],
  ['santa-barbara-channel', ['9411340','46054','46053']],
  ['channel-islands-north', ['9411340','46053','46054']],
  ['santa-monica-palos-verdes', ['9410660','9410680','46221','46025']],
  ['san-pedro-orange-county', ['9410660','9410680','46222','46025']],
  ['outer-islands-borderland', ['9410660','9410680','46221','46025']],
  ['san-diego', ['9410170','9410166','46258','46086']],
]);

async function read(request,path,id) {
  try {
    const response=await request(new Request('https://skippercast.com'+path,{
      // The production compatibility date supports manual redirects. Reject every non-200 below.
      credentials:'omit',redirect:'manual',signal:AbortSignal.timeout(path.startsWith('/api/forecast?')?4500:8000)
    }));
    if (response.status!==200 || !/^application\/json(?:;|$)/i.test(response.headers.get('content-type')||'')) return;
    const body=await response.json();
    if (body?.region_id===id) return body;
  } catch { /* Independent failures. No upstream body or error detail in the response. */ }
}

function valid(body,now) {
  return body?.schema_version===1 && body.sources && !Array.isArray(body.sources) &&
    typeof body.sources==='object' && (stamp(body.generated_at)??Infinity)<=now;
}

// One fixed request for all 25 public marine zones. Never poll separately per visitor or port.
function bulletins(areas,request,clock) {
  const zones=[...new Set(areas.flatMap(a=>a.zones))].sort();
  const url='https://api.weather.gov/alerts/active?zone='+zones.join(',');
  async function load() {
    try {
      const r=await request(new Request(url,{redirect:'manual',credentials:'omit',signal:AbortSignal.timeout(8000),
        headers:{'User-Agent':'SkipperCast (https://skippercast.com)',Accept:'application/geo+json'}}));
      if(r.status!==200 || !/^application\/geo\+json(?:;|$)/i.test(r.headers.get('content-type')||'')) return;
      const data=await r.json(),now=clock(),at=Date.parse(r.headers.get('date')||'')/1000;
      if(!(at<=now && at>=now-600) || data?.type!=='FeatureCollection' || !Array.isArray(data.features) ||
          data.pagination?.next || (stamp(data.updated)??Infinity)>now) return;
      const byZone=new Map(zones.map(z=>[z,/** @type {any[]} */([])]));
      for(const row of data.features){
        const p=row?.properties,codes=p?.geocode?.UGC;
        if(p?.status!=='Actual' || !['Alert','Update'].includes(p.messageType) ||
            !Array.isArray(codes) || !codes.some(z=>byZone.has(z)))return;
        for(const code of codes)byZone.get(code)?.push(p);
      }
      const result=new Map(zones.map(zone=>[zone,advisories({id:'alerts-'+zone,status:'ok',kind:'advisory',
        checked_at:new Date(at*1000).toISOString(),data:{alerts:byZone.get(zone)}},zone,now)]));
      // Keep valid warnings from a partial feed, never take an all-clear from it.
      if([...result.values()].some(z=>!z.checked))
        for(const value of result.values())if(!value.events.length)value.checked=null;
      return result;
    }catch{ /* A failed check cannot confirm an all-clear. */ }
  }
  let until=0,reading;
  return ()=>{
    if(!reading || clock()>=until){until=clock()+60;reading=load();}
    return reading;
  };
}

// Only request the zone narrative if a selectable point lacks wind or
// combined seas. Neither this text nor a saved forecast supplies a rating.
function covered(p,now){
  const available=currentPairs(p,now),start=Math.floor(now/3600)*3600;
  for(let t=start;t<start+7*86400;t+=3600)if(!available.has(t))return false;
  return true;
}

function narrative(zone,issued,rows,now){
  if(!Number.isInteger(issued) || issued>now || issued<now-43200 ||
      !Array.isArray(rows) || !rows.length || rows.length>16)return;
  const periods=[];
  for(const [i,row] of rows.entries()){
    const name=row?.name,text=row?.detailedForecast;
    if(row?.number!==i+1 || typeof name!=='string' || !/^[A-Za-z][A-Za-z .-]{0,47}$/.test(name) ||
       typeof text!=='string' || !text.trim() || text.length>1400 || /[<>\x00-\x1f]/.test(text))return;
    periods.push({name,text});
  }
  return {zone,issued,periods};
}

function savedNarrative(zone,prior,now){
  const last=prior?.coastal,heldAt=last?.heldAt??prior?.saved;
  if(!last || last.zone!==zone || !Number.isInteger(heldAt) || !Number.isInteger(prior.saved) ||
     heldAt>prior.saved || prior.saved>now || last.issued>heldAt ||
     !Array.isArray(last.periods) || last.periods.length>16)return;
  const rows=last.periods.map((p,i)=>({name:p?.name,number:i+1,detailedForecast:p?.text}));
  const text=narrative(zone,last.issued,rows,now);
  if(text)return {...text,heldAt};
}

// The newer of the pack's own saved text and the text held at the edge.
async function kept(zone,prior,edge,now){
  const own=savedNarrative(zone,prior,now);
  const last=await edge.catch(()=>undefined);
  const other=savedNarrative(zone,{saved:last?.heldAt,coastal:last},now);
  return other?.issued>(own?.issued??-Infinity)?other:own;
}

async function coastal(zone,request,clock,deadline){
  if(!/^PZZ\d{3}$/.test(zone))return;
  try{
    const url='https://api.weather.gov/zones/coastal/'+zone+'/forecast';
    const res=await request(new Request(url,{redirect:'manual',credentials:'omit',signal:deadline,
      headers:{'User-Agent':'SkipperCast (https://skippercast.com)',Accept:'application/geo+json'}}));
    if(res.status!==200 || !/^application\/geo\+json(?:;|$)/i.test(res.headers.get('content-type')||''))return;
    const data=await res.json(),p=data?.properties,now=clock(),issued=stamp(p?.updated);
    if(data.type==='Feature' && p?.zone==='https://api.weather.gov/zones/forecast/'+zone)
      return narrative(zone,issued,p.periods,now);
  }catch{ /* No invented zone text, times or numeric wind and wave estimates. */ }
}

function observations(body,id,now) {
  if(!valid(body,now))return {};
  const allowed=stations.get(id),sources={};
  for(const [key,s] of Object.entries(body.sources)){
    const station=s?.data?.station,checked=stamp(s?.checked_at);
    if(!allowed?.includes(station) || !/^\d{5}$/.test(station) || s?.id!==key || s.kind!=='observation' ||
        !['diablo','offshore','buoy-'+station].includes(key) || !checked || checked>now ||
        (stamp(s.data.sample_at)??Infinity)>checked)continue;
    sources['buoy-'+station]=s;
  }
  return sources;
}

// A daily audit or previous observation can supply a warning but never a current all-clear.
export function preserveWarnings(zone,earlier,now,_active=undefined,_daily=undefined){
  if(zone.checked)return zone;
  const active=earlier?.zone===zone.zone?earlier.events.filter(e=>e.until>now &&
    !zone.events.some(a=>a.name===e.name && a.from===e.from && a.until===e.until)):[];
  return {...zone,checked:null,events:[...zone.events,...active]};
}

// Create per preview server or per Worker request. Never share a pending edge request across visitors.
// held(id) may return coastal text another writer saved at the edge, with
// its own heldAt. It is validated like the pack's own saved text.
export function regionalReads({areas,ports},request=fetch,clock=()=>Math.floor(Date.now()/1000),resolveZone=preserveWarnings,
  held=async(_id)=>undefined) {
  const last=new Map(), pending=new Map();
  const alerts=bulletins(areas,request,clock);
  async function update(area,prior) {
    const id=area.region;
    const deadline=AbortSignal.timeout(8400);
    const [forecast,raw,conditions,active]=await Promise.all([
      read(request,'/api/forecast?region='+id,id),read(request,'/api/daily?region='+id+'&part=brief',id),
      read(request,'/feeds/conditions/regions/'+id+'/latest.json',id),alerts()
    ]);
    const now=clock(),daily=valid(raw,now) && raw.part==='brief' ? raw.sources : {};
    const sources=observations(conditions,id,now);
    sources.chlorophyll=daily.chlorophyll;
    if(stations.get(id)?.includes(daily.tides?.data?.station))sources.tides=daily.tides;
    for(const z of area.zones)sources['alerts-'+z]=daily['alerts-'+z];
    const brief={schema_version:1,part:'brief',region_id:id,sources};
    const points=[...ports.filter(p=>p.region===id),area];
    const previous=last.get(id)??(prior?.id===id?prior:undefined);
    const pack=project(area,points,forecast,brief,now,previous);
    const text=Object.values(pack.points).every(p=>covered(p,now))?undefined:
      coastal(area.zones[0],request,clock,deadline);
    pack.zones=await Promise.all(pack.zones.map(z=>{
      const current=active?.get(z.zone);
      const earlier=previous?.zones?.find(old=>old.zone===z.zone);
      return resolveZone(current?.checked?current:{...z,checked:null},earlier,now,active,z);
    }));
    const fallback=text && (await text || await kept(area.zones[0],previous,held(id),clock()));
    const weather=fallback || Object.values(pack.points).some(p=>p.previous || p.lastBackup || p.backup ||
      p.hours.some(h=>h[1]!=null && h[4]!=null));
    if (!weather && !pack.tides && !pack.buoys.length && !pack.zones.some(z=>z.checked || z.events.length)) return null;
    // Never re-date older weather. A newer brief may carry a new warning.
    const current=fallback?{...pack,coastal:fallback}:pack;
    last.set(id,current);
    return current;
  }
  return async (id,prior=undefined)=>{
    const area=areas.find(a=>a.region===id);
    if (!area || !stations.has(id)) return null;
    const saved=last.get(id);
    if (saved && saved.saved<=clock() && clock()-saved.saved<60) return saved;
    if (!pending.has(id)) pending.set(id,update(area,prior).finally(()=>pending.delete(id)));
    return pending.get(id);
  };
}
