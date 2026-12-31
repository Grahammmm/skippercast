// No account, report or browser input crosses this boundary. Only public regional GETs.
import {advisories,olderTrips,project,stamp} from '../tools/feeds.mjs';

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

// NWS public forecast zones for the open coast, bays and islands of each area.
// api.weather.gov/points for the public beaches, piers and points in
// coast-names.js, Dec 22, 2026. Inland zones are left out. San Nicolas and
// San Clemente islands returned no public zone.
const landNames={CAZ006:'San Francisco',CAZ043:'San Diego County Coastal Areas',CAZ087:'Catalina and Santa Barbara Islands',
  CAZ101:'Coastal Del Norte',CAZ103:'Northern Coastal Humboldt',CAZ104:'Southwestern Humboldt',CAZ109:'Coastal Mendocino',
  CAZ340:'San Luis Obispo County Beaches',CAZ346:'Santa Barbara County Central Coast Beaches',
  CAZ349:'Santa Barbara County Southwestern Coast',CAZ350:'Santa Barbara County Southeastern Coast',
  CAZ354:'Ventura County Beaches',CAZ362:'Malibu Coast',CAZ366:'Los Angeles County Beaches',
  CAZ505:'Coastal North Bay Including Point Reyes National Seashore',CAZ508:'San Francisco Bay Shoreline',
  CAZ509:'San Francisco Peninsula Coast',CAZ529:'Northern Monterey Bay',CAZ530:'Southern Monterey Bay and Big Sur Coast',
  CAZ549:'San Miguel and Santa Rosa Islands',CAZ550:'Santa Cruz and Anacapa Islands',CAZ552:'Orange County Coastal'};
export const landZones=new Map([
  ['crescent-city', ['CAZ101']],
  ['trinidad-klamath', ['CAZ103']],
  ['humboldt-bay-cape-mendocino', ['CAZ103','CAZ104']],
  ['shelter-cove-north-mendocino', ['CAZ104','CAZ109']],
  ['fort-bragg-point-arena', ['CAZ109']],
  ['point-arena-bodega', ['CAZ109','CAZ505']],
  ['bodega-point-reyes', ['CAZ505']],
  ['point-reyes-pigeon', ['CAZ505','CAZ006','CAZ508','CAZ509']],
  ['santa-cruz-monterey-bay', ['CAZ509','CAZ529','CAZ530']],
  ['monterey-point-sur', ['CAZ530']],
  ['big-sur-coast', ['CAZ530']],
  ['south-big-sur-san-simeon', ['CAZ530','CAZ340']],
  ['morro-bay', ['CAZ340']],
  ['cambria-san-simeon', ['CAZ340']],
  ['point-arguello-conception', ['CAZ346','CAZ349']],
  ['santa-barbara-channel', ['CAZ349','CAZ350','CAZ354']],
  ['channel-islands-north', ['CAZ549','CAZ550']],
  ['santa-monica-palos-verdes', ['CAZ354','CAZ362','CAZ366']],
  ['san-pedro-orange-county', ['CAZ366','CAZ552','CAZ043']],
  ['outer-islands-borderland', ['CAZ087']],
  ['san-diego', ['CAZ043']],
]);
// Air temperature and air quality do not change the water at the entry.
// Every other product stays, including names this file has never seen.
const notCoastal=/^(?:Frost|(?:Hard )?Freeze|(?:Extreme )?Cold(?: Weather)?|(?:Extreme |Excessive )?Heat|Air Quality|Air Stagnation) (?:Advisory|Watch|Warning|Alert)$/;
const countyFlood=/^(?:Flash Flood Warning|Flood Advisory)$/;
// County UGCs supplement, rather than replace, the forecast zones. The
// polygon is what places a county bulletin at a particular harbor or beach.
const countiesByLand={
  CAZ006:[75],CAZ043:[73],CAZ087:[37],CAZ101:[15],CAZ103:[23],CAZ104:[23],CAZ109:[45],
  CAZ340:[79],CAZ346:[83],CAZ349:[83],CAZ350:[83],CAZ354:[111],CAZ362:[37],CAZ366:[37],
  CAZ505:[41,97],CAZ508:[1,13,41,75,81,85,95,97],CAZ509:[81],CAZ529:[87],CAZ530:[53,87],
  CAZ549:[83],CAZ550:[83,111],CAZ552:[59],
};
const countyZones=id=>[...new Set((landZones.get(id)||[]).flatMap(code=>countiesByLand[code]||[])
  .map(number=>'CAC'+String(number).padStart(3,'0')))];

function floodShape(geometry){
  const coordinates=geometry?.coordinates;
  const shapes=geometry?.type==='Polygon'?[coordinates]:geometry?.type==='MultiPolygon'?coordinates:null;
  if(!Array.isArray(shapes) || !shapes.length || shapes.length>24)return;
  const ring=points=>Array.isArray(points) && points.length>=4 && points.length<=1200 &&
    points.every(p=>Array.isArray(p) && p.length===2 && p.every(Number.isFinite) &&
      Math.abs(p[0])<=180 && Math.abs(p[1])<=90) &&
    points[0].every((n,i)=>n===points.at(-1)[i]);
  if(shapes.every(shape=>Array.isArray(shape) && shape.length>0 && shape.length<=12 && shape.every(ring)) &&
      shapes.flat().reduce((size,ring)=>size+ring.length,0)<=1500)return shapes;
}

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

// NWS can send the same description for an advisory and a later warning.
// Keep the words for this product only. Never guess a range or copy a URL.
function beachDetails({event,parameters,description}) {
  if(!/^(High Surf (Advisory|Warning|Watch)|Beach Hazards Statement)$/.test(event))return;
  const code=parameters?.VTEC?.[0];
  const office=typeof code==='string' && /^\/O\.[A-Z]{3}\.K([A-Z]{3})\./.exec(code)?.[1];
  const details=office?{office}:{};
  if(typeof description!=='string' || description.length>16000)return details;
  const sections=[...description.matchAll(/^[ \t]*\*[ \t]*WHAT\.\.\.([^*]+)/gim)];
  if(sections.length!==1)return details;
  const what=sections[0][1].trim().replace(/\s+/g,' ');
  if(/[<>\x00-\x1f]/.test(what))return details;
  const start='For the '+event+', ';
  const matches=what.split(/(?=For the [A-Z -]+ (?:Advisory|Warning|Watch|Statement),)/i)
    .filter(part=>part.startsWith(start));
  const surf=matches.length===1?matches[0].slice(start.length).trim():what;
  if(!surf || surf.length>500 || /\b(?:Advisory|Warning|Watch|Statement)\b/i.test(surf))return details;
  return {...details,surf};
}

// One fixed request for all 25 public marine zones and one for the coastal land
// zones, so either can fail alone. Never poll separately per visitor or port.
function bulletins(list,request,clock,skip=undefined) {
  const zones=[...new Set(list)].sort();
  const withCounties=zones.some(code=>code.startsWith('CAC'));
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
      let unread=false;
      for(const row of data.features){
        const p=row?.properties,codes=p?.geocode?.UGC;
        // An unreadable row could belong to any zone. Nothing is checked then,
        // but the warnings that can be read still count.
        if(p?.status!=='Actual' || !['Alert','Update'].includes(p.messageType) ||
            !Array.isArray(codes) || !codes.length){
          unread=true;continue;
        }
        if(codes.some(z=>typeof z!=='string' || !/^[A-Z]{2}[CZ]\d{3}$/.test(z)) ||
            !withCounties && !codes.some(z=>byZone.has(z)))unread=true;
        if(typeof p.event==='string' && skip?.test(p.event))continue;
        for(const code of codes)if(byZone.has(code) &&
          (!code.startsWith('CAC') || typeof p.event!=='string' || countyFlood.test(p.event)))
          byZone.get(code).push({properties:p,geometry:row.geometry});
      }
      // Read each notice alone. One bad notice leaves its zone unchecked and
      // cannot hide a valid warning beside it.
      const checked_at=new Date(at*1000).toISOString();
      const one=(zone,alerts)=>advisories({id:'alerts-'+zone,status:'ok',kind:'advisory',checked_at,data:{alerts}},zone,now);
      const result=new Map(zones.map(zone=>{
        const rows=(byZone.get(zone)||[]).map(({properties:p,geometry})=>{
          const row=one(zone,[p]);
          // A partial feed can still supply a real notice. Its own date
          // survives a later failed read without certifying the whole zone.
          for(const e of row.events)Object.assign(e,{lastSeen:at},zone.startsWith('CAZ') && beachDetails(p));
          if(zone.startsWith('CAC')){
            const shape=floodShape(geometry);
            if(!shape)row.checked=null;
            for(const e of row.events)if(shape)e.shape=shape;
          }
          return row;
        });
        return [zone,{...one(zone,[]),...unread || rows.some(r=>!r.checked)?{checked:null}:{},events:rows.flatMap(r=>r.events)}];
      }));
      // Keep valid warnings from a partial feed, never take an all-clear from it.
      if([...result.values()].some(z=>!z.checked))
        for(const value of result.values())if(!value.events.length)value.checked=null;
      // Date an unfinished reading, so a later full check can replace it.
      for(const value of result.values())if(!value.checked)value.at=at;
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
// A trip counts only if a page from before edition 120 can read it too.
function covered(p,now){
  const has=olderTrips(p,now),start=Math.floor(now/3600)*3600;
  for(let t=start;t<=start+7*86400-10800;t+=3600)if(!has.has(t))return false;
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
  // A daily fallback may repeat an older copy of a notice we saw live.
  // Keep the more recently observed copy, never its time on another event.
  const seen=e=>Number.isFinite(e.lastSeen) && e.lastSeen>0 && e.lastSeen<=now?e.lastSeen:0;
  const events=[...zone.events];
  if(earlier?.zone===zone.zone)for(const e of earlier.events)if(e.until>now){
    const i=events.findIndex(a=>a.name===e.name && a.from===e.from && a.until===e.until &&
      (!zone.zone.startsWith('CAC') || JSON.stringify(a.shape)===JSON.stringify(e.shape)));
    if(i<0)events.push(e);
    else if(seen(e)>seen(events[i]))events[i]=e;
  }
  return {...zone,checked:null,events};
}

// Create per preview server or per Worker request. Never share a pending edge request across visitors.
// held(id) may return coastal text another writer saved at the edge, with
// its own heldAt. It is validated like the pack's own saved text.
export function regionalReads({areas,ports,countyNotices=false},request=fetch,clock=()=>Math.floor(Date.now()/1000),resolveZone=preserveWarnings,
  held=async(_id)=>undefined) {
  const last=new Map(), pending=new Map();
  const alerts=bulletins(areas.flatMap(a=>a.zones),request,clock);
  const ashore=bulletins(areas.flatMap(a=>[...landZones.get(a.region)||[],...countyNotices?countyZones(a.region):[]]),request,clock,notCoastal);
  async function update(area,reference) {
    const id=area.region;
    const deadline=AbortSignal.timeout(8400);
    const [forecast,raw,conditions,marine,land]=await Promise.all([
      read(request,'/api/forecast?region='+id,id),read(request,'/api/daily?region='+id+'&part=brief',id),
      read(request,'/feeds/conditions/regions/'+id+'/latest.json',id),alerts(),ashore()
    ]);
    const active=marine||land?new Map([...marine||[],...[...land||[]].filter(([code])=>code.startsWith('CAZ'))]):undefined;
    const bulletin=zone=>{const {at:_at,...rest}=active?.get(zone)??{};return rest.zone?rest:undefined;};
    const now=clock(),daily=valid(raw,now) && raw.part==='brief' ? raw.sources : {};
    // The Worker can defer its saved weather lookup until it has checked the bulletins.
    const prior=typeof reference==='function'?await reference(active,now):reference;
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
      // The daily copy has its own observation time, even when a live
      // request fails. Keep it on that event only, never as a zone check.
      if(z.checked)for(const e of z.events)e.lastSeen=z.checked;
      const current=bulletin(z.zone);
      const earlier=previous?.zones?.find(old=>old.zone===z.zone);
      const partial=current?.events.length?preserveWarnings(current,z,now):{...z,checked:null};
      return resolveZone(current?.checked?current:partial,earlier,now,active,z);
    }));
    // A missing land check stays in the list as unchecked, never as no alert.
    pack.shore=await Promise.all((landZones.get(id)||[]).map(async zone=>{
      const current=bulletin(zone),empty={zone,checked:null,events:[]};
      const earlier=previous?.shore?.find(old=>old.zone===zone);
      return {...await resolveZone(current?.checked || current?.events.length?current:empty,earlier,now,active),name:landNames[zone]};
    }));
    if(countyNotices)pack.county=countyZones(id).map(zone=>{
      const {at:_at,...current}=land?.get(zone)||{zone,checked:null,events:[]};
      return preserveWarnings(current,previous?.county?.find(row=>row.zone===zone),now);
    });
    const fallback=text && (await text || await kept(area.zones[0],previous,held(id),clock()));
    const weather=fallback || Object.values(pack.points).some(p=>p.previous || p.lastBackup || p.backup ||
      p.hours.some(h=>h[1]!=null && h[4]!=null));
    if (!weather && !pack.tides && !pack.buoys.length && ![...pack.zones,...pack.shore,...pack.county||[]].some(z=>z.checked || z.events.length)) return null;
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
