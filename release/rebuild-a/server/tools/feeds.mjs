// Whitelist projections only. Forecast rows are keyed by exact UTC seconds, never by list position across models.
const positive = (n, upper) => Number.isFinite(n) && n >= 0 && n <= upper ? n : null;
export const stamp = x => typeof x === 'string' && /(?:Z|[+-]\d\d:\d\d)$/.test(x) && Number.isFinite(Date.parse(x))
  ? Date.parse(x) / 1000 : null;

// Kilometres from the selected public port to the returned model grid cell.
// Regional selections use their named reference point, never a device location.
function km([x,y],lon,lat,round=true) {
  const d=Math.PI/180;
  const a=Math.sin((y-lat)*d/2)**2+Math.cos(y*d)*Math.cos(lat*d)*Math.sin((x-lon)*d/2)**2;
  const distance=12742*Math.asin(Math.sqrt(Math.min(1,a)));
  return round?Math.round(distance):distance;
}
function point(feed, name, place, specs, now) {
  const { point: id, xy: [lon, lat] } = place;
  const rows = feed?.requested_points;
  const model = feed?.models?.[name];
  if (!Array.isArray(rows) || model?.error || !Array.isArray(model?.data) || rows.length !== model.data.length) return;
  const index = rows.findIndex(p => p?.[0] === id);
  if (index < 0 || !Array.isArray(rows[index]) || rows.filter(p => p?.[0] === id).length !== 1) return;
  const [, y, x] = rows[index];
  const data = model.data[index];
  const issue = model.meta?.last_run_initialisation_time;
  if (x !== lon || y !== lat || !data || !Number.isFinite(data.latitude) || !Number.isFinite(data.longitude)
      || Math.abs(data.latitude - y) > .35 || Math.abs(data.longitude - x) > .35
      || !Number.isInteger(issue) || issue <= 0 || issue > now || stamp(model.meta.cycle_iso) !== issue
      || (data.utc_offset_seconds!==undefined && data.utc_offset_seconds!==0)
      || data.hourly_units?.time !== 'unixtime' || !Array.isArray(data.hourly?.time)) return;
  const times = data.hourly.time, end = model.meta.data_end_time;
  const values = new Map();
  for (const [i, time] of times.entries()) {
    if (!Number.isInteger(time) || time % 3600 || (i && time <= times[i - 1])) return;
    if (time < now - 86400 || time > now + 7 * 86400 || time < issue
        || (Number.isFinite(end) && time > end)) continue;
    values.set(time, specs.map(([field, unit, cap]) => {
      const vector = data.hourly[field];
      return data.hourly_units[field] === unit && Array.isArray(vector) && vector.length === times.length
        ? positive(vector[i], cap) : null;
    }));
  }
  const distances=Object.fromEntries(place.locations.map(p=>
    [p.id,km(p.center||p.xy,data.longitude,data.latitude)]));
  return { issue, values,km:distances };
}

const windFields=[['wind_speed_10m','kn',200], ['wind_gusts_10m','kn',250], ['wind_direction_10m','°',360], ['visibility','m',300000]];
const seaFields=[['wave_height','ft',125], ['wave_period','s',60], ['swell_wave_height','ft',125], ['swell_wave_period','s',60]];
const limits=[...windFields.slice(0,3),...seaFields,windFields[3]].map(field=>field[2]);

// NOAA runs four times a day. ECMWF runs twice and each run arrives about 9
// hours later, so an 18-hour limit left no backup for part of every day.
const primaryLimit=18*3600,backupLimit=24*3600;

// Availability order only. A future measured policy can rank each candidate
// for this region, variable and lead without changing readers or trip scores.
export function selectSeries(region,variable,candidates,now,rank=option=>option.priority){
  const chosen=new Map();
  for(const [priority,{name,run,limit=primaryLimit}] of candidates.entries()){
    if(!run || now-run.issue>limit)continue;
    for(const [time,[value]] of run.values){
      if(value==null)continue;
      const order=rank({region,variable,model:name,leadHours:(time-run.issue)/3600,priority});
      if(!Number.isFinite(order) || order>=(chosen.get(time)?.order??Infinity))continue;
      chosen.set(time,{order,priority,issued:run.issue,name,value});
    }
  }
  return chosen;
}

// The port and place pages read the higher of the NOAA and ECMWF models
// (server/advisor/answers/conditions.ts readHour, web/score.ts rateComfort).
// Do the same here, once, for every reader of these rows. The second model
// can raise wind or height and shorten period. A NOAA gap stays missing.
const higher=(first,second)=>first===null?null:Math.max(first,second??0);
// Attribution is independent of ratings and of the direction column.
// 0 = unknown, 1 = NOAA, 2 = ECMWF, 3 = both at the unrounded value.
const fromModels=(value,first,second)=>value==null?0:(value===first?1:0)|(value===second?2:0);
// Gusts are dated at the end of their hour. The wind at that timestamp
// belongs to the next hour and cannot validate or reject this gust.
function gustAt(run,end){
  const speed=run?.values.get(end-3600)?.[0],gust=run?.values.get(end)?.[1];
  return speed!=null && gust!=null && gust>=speed?gust:null;
}

// Wind speed and combined seas are useful when full hourly inputs fail.
// Never put a borrowed value into the rows used for ratings or watches.
// Where both models have the hour, the backup keeps the higher one too.
function backup(feed,place,now,wind,sea){
  const fields=[
    ['wind',windFields[0],'NOAA GFS',wind,'ECMWF IFS','ecmwf_ifs025'],
    ['seas',seaFields[0],'NOAA GFS-Wave',sea,'ECMWF WAM','ecmwf_wam']
  ];
  const series=new Map(),start=Math.floor(now/3600)*3600;
  let needed=false;
  for(const [key,spec,primary,run,alternate,id] of fields){
    const other={name:alternate,run:point(feed,id,place,[spec],now),limit:backupLimit};
    const chosen=selectSeries(place.region,spec[0],[{name:primary,run},other],now);
    const second=selectSeries(place.region,spec[0],[other],now);
    for(const [t,first] of chosen){
      // An older ECMWF run also lists hours from before the NOAA run began.
      // Those alone are no reason to send a second week.
      if(first.priority && (t>=start || now-first.issued<=primaryLimit))needed=true;
      const {priority,issued,name,value}=second.get(t)?.value>first.value?{...second.get(t),priority:1}:first;
      if(!series.has(name))series.set(name,{key,name,issued,alternate:!!priority,km:(priority?other.run:run).km,values:[]});
      series.get(name).values.push([t,value]);
    }
  }
  return needed?[...series.values()]:undefined;
}

// A small, dated cue for dive planning. Do not send the grid, interpolate
// missing coastal cells or infer underwater visibility from water color.
function nearestColor(src,place,area,now){
  const grid=src?.data,at=stamp(grid?.sample_at),checked=stamp(src?.checked_at);
  if(src?.id!=='chlorophyll' || src.status!=='ok' || src.kind!=='grid' || !at || !checked ||
    at>checked || checked>now || now-at>48*3600 || grid.kind!=='chlorophyll' ||
    grid.units?.chlorophyll!=='mg m-3' || !Array.isArray(grid.samples) || grid.samples.length>20000 ||
    !Array.isArray(area.bounds) || !place.center)return;
  const [w,s,e,n]=area.bounds;
  let best=5,result;
  for(const cell of grid.samples){
    if(!cell || cell.time!==grid.sample_at)continue;
    const {longitude:x,latitude:y,chlorophyll:chl}=cell;
    if(![x,y,chl].every(Number.isFinite) || x<w || x>e || y<s || y>n || chl<=0 || chl>200)continue;
    const distance=km(place.center,x,y,false);
    if(distance>best || distance===best && result)continue;
    best=distance;
    result={at,km:Math.round(distance),chl};
  }
  return result;
}

function models(feed, place, now) {
  const wind = point(feed, 'gfs_global', place, [...windFields,['precipitation','mm',250]], now);
  const sea = point(feed, 'ncep_gfswave016', place, [...seaFields,['wave_direction','°',360]], now);
  const otherWind = point(feed, 'ecmwf_ifs025', place, windFields.slice(0,2), now);
  const otherSea = point(feed, 'ecmwf_wam', place, seaFields.slice(0,2), now);
  // Source direction only. Do not shift the columns older clients read.
  const waveFrom=sea && Array.from(sea.values).flatMap(([t,values])=>
    values[0]!==null && values[4]!==null?[[t,values[4]]]:[]);
  const windStart = wind?.values.keys().next().value;
  const times = new Set([...(wind?.values.keys() || []), ...(sea?.values.keys() || [])]);
  // Already-open tabs use the same column for the shortest period and
  // the long-wave limit. They cannot express both when these disagree.
  const missing=[],seas={},origins={},blocked=new Set();
  const hours = Array.from(times).sort((a, b) => a - b).map(t => {
    const [speed,gust,direction,visibility]=wind?.values.get(t) || [null,null,null,null];
    const [height,period,swell,spacing]=sea?.values.get(t) || [null,null,null,null];
    const air=otherWind?.values.get(t),[water,seconds]=otherSea?.values.get(t) || [null,null];
    const shortest=height===null || !period ? null : water===null ? period :
      seconds ? Math.min(period,seconds) : null;
    seas[t]=[height,period,water,seconds];
    const combined=higher(height,water);
    // Fail closed in that hour. Hiding just the period would still let the
    // old reader estimate comfort from height. Retain the actual readings
    // for readers which can evaluate both pairs. Never fill a NOAA gap.
    const hide=combined>=2.5 && (period>=15 || water>=2.5 && seconds>=15) && !(shortest>=15);
    if(hide){
      blocked.add(t);
      seas[t].push(combined,shortest);
    }
    // A gust before the NOAA coverage starts must not gain an ECMWF
    // comparison just because that run happens to start earlier. Inside
    // coverage, keep known peaks even when the NOAA interval has a gap.
    const ownGust=gustAt(wind,t),otherGust=t>windStart?gustAt(otherWind,t):null;
    // Older readers use this list for both the start row and the end gust.
    if([speed,air?.[0]??null,ownGust,otherGust,water,shortest].includes(null))missing.push(t);
    const windPeak=higher(speed,air?.[0]),gustPeak=higher(gust,otherGust);
    // Keep the legacy numeric gust even if its interval cannot be verified.
    // It only earns a source label if that model has a valid ending gust.
    origins[t]=[fromModels(windPeak,speed,air?.[0]),fromModels(gustPeak,ownGust,otherGust),
      fromModels(combined,height,water),fromModels(shortest,period,water===null?null:seconds)];
    return [t,windPeak,gustPeak,direction,hide?null:combined,hide?null:shortest,swell,spacing,visibility];
  });
  // Precipitation and peak gust at the *end* cover the preceding hour.
  // https://open-meteo.com/en/docs (hourly variable definitions)
  const coast=wind && Array.from(wind.values).flatMap(([t,[speed]])=>{
    const end=wind.values.get(t+3600);
    return end && speed!==null ? [[t,higher(speed,otherWind?.values.get(t)?.[0]),higher(end[1],gustAt(otherWind,t+3600)),end[4]]]:[];
  });
  // Which hours lack a usable wind, gust or sea height from either model, and how old the second runs are.
  // A reader must not call an hour calm on one model alone.
  const second={windAt:otherWind?.issue ?? null,seaAt:otherSea?.issue ?? null,missing,seas,
    coast:coast?.map(([t])=>t).filter(t=>[wind,otherWind].some(run=>gustAt(run,t+3600)===null))};
  const spare=backup(feed,place,now,wind,sea);
  // The backup can otherwise trigger the same height-only estimate in an
  // older tab, even when its primary combined-sea row is unavailable.
  if(blocked.size)for(const run of spare||[])if(run.key==='seas')
    run.values=run.values.filter(([t])=>!blocked.has(t));
  return {waveFrom:waveFrom?.length?waveFrom:undefined,coast:coast?.length?coast:undefined,windKm:wind?.km,seaKm:sea?.km,windAt: wind?.issue ?? null, seaAt: sea?.issue ?? null, hours, origins:hours.length?origins:undefined, second:hours.length?second:undefined, backup:spare };
}

export function advisories(source, zone, now) {
  const checked = stamp(source?.checked_at);
  const empty = { zone, checked: null, events: [] };
  if (source?.status !== 'ok' || source.kind !== 'advisory' || source.id !== 'alerts-' + zone
      || !checked || checked > now || !Array.isArray(source.data?.alerts)) return empty;
  const events = [];
  for (const a of source.data.alerts) {
    const from = stamp(a?.onset || a?.effective), until = stamp(a?.ends || a?.expires), expires = stamp(a?.expires);
    if (!from || !until || until <= from || !expires || typeof a.event !== 'string'
        || !/^[A-Za-z -]{1,80}$/.test(a.event)) return empty;
    events.push({ name: a.event, from, until, expires });
  }
  return { zone, checked, events };
}

function tideStation(source, now) {
  const data = source?.data;
  const checked = stamp(source?.checked_at);
  if (source?.id !== 'tides' || !checked || checked > now || source.kind !== 'prediction'
      || typeof source.name !== 'string' || !/^NOAA [A-Za-z ,·-]{2,90}$/.test(source.name)
      || data?.datum !== 'MLLW' || data.units !== 'ft' || data.timezone !== 'UTC'
      || typeof data.station!=='string' || !/^\d{7}$/.test(data.station)) return null;
  return {checked,station:data.station,name:source.name};
}

function tides(source, now) {
  const ref=tideStation(source,now), data=source?.data;
  if (!ref || source.status!=='ok' || !Array.isArray(data.predictions)) return null;
  const turns = data.predictions.flatMap(t => {
    const time = stamp(t?.time);
    return time && ['H','L'].includes(t.type) && Number.isFinite(t.height_ft) && Math.abs(t.height_ft) < 30
      ? [[time, t.type, +t.height_ft.toFixed(1)]] : [];
  });
  if (turns.length!==data.predictions.length || turns.some((t,i)=>i && t[0]<=turns[i-1][0])) return null;
  return turns.length ? { ...ref, turns } : null;
}

function buoys(sources, now) {
  return Object.entries(sources).flatMap(([id, src]) => {
    const d = src?.data, obs = d?.observations?.[0], time = stamp(obs?.time);
    if (!/^buoy-\d{5}$/.test(id) || src?.status !== 'ok' || id !== 'buoy-' + d?.station
        || !time || time > now || stamp(d?.sample_at) !== time) return [];
    const h = d.units?.WVHT === 'm' ? positive(obs.WVHT, 40) : null;
    const w = d.units?.WSPD === 'm/s' ? positive(obs.WSPD, 120) : null;
    const c = d.units?.WTMP === 'degC' && obs.WTMP >= -3 && obs.WTMP < 45 && Number.isFinite(obs.WTMP) ? obs.WTMP : null;
    // NDBC sometimes updates wind before its next wave sample. Keep the
    // earlier height on its own clock, even for cached clients reading feet.
    const name = typeof src.name === 'string' && /^[\p{L}0-9 .,'()–-]{1,72}$/u.test(src.name) ? src.name : undefined;
    const feet = n => +(n / .3048).toFixed(1);
    let previousWave;
    if (h === null && d.units?.WVHT === 'm' && Array.isArray(d.observations)) {
      for (const row of d.observations) {
        const t = stamp(row?.time), height = positive(row?.WVHT, 40);
        if (height !== null && t && t < time && now - t <= 7200 && (!previousWave || t > previousWave.time))
          previousWave = {time:t, feet:feet(height)};
      }
    }
    if (h === null && w === null && c === null)
      return previousWave ? [{station:d.station, name, ...previousWave, knots:null, fahrenheit:null}] : [];
    return [{
      station: d.station, name, time, feet: h === null ? null : feet(h), previousWave,
      knots: w === null ? null : Math.round(w * 3600 / 1852), fahrenheit: c === null ? null : Math.round(c * 1.8 + 32),
    }];
  });
}

// Retain only the two model dates. Two explicit nulls mean NOAA alone.
// Check the same 36-hour span as the saved rows at the time of saving.
// This never changes the selection or expiry of the hours themselves.
export function savedModels(second,saved) {
  const {windAt,seaAt}=second??{};
  if([windAt,seaAt].every(t=>t===null || (Number.isSafeInteger(t) && t>0 && t<=saved && saved-t<=36*3600)))
    return {windAt,seaAt};
}

// A transport failure may leave a useful hourly reference. Keep it out of
// current model rows, including for readers that predate this field.
function previousHours(pack, id, now, retained=false) {
  const p=pack?.points?.[id];
  if(!p || !Array.isArray(p.hours))return;
  const measured=!retained && p.hours.some(r=>Array.isArray(r) && r[1]!=null && r[4]!=null)
    && [p.windAt,p.seaAt].every(t=>Number.isInteger(t) && t>=pack.saved-64800);
  const old=measured?p:p.previous;
  const saved=measured?pack.saved:old?.saved;
  if(!Number.isInteger(saved) || saved>pack.saved || !Number.isInteger(pack.saved) || pack.saved>now ||
      ![old?.windAt,old?.seaAt].every(t=>Number.isInteger(t) && t<=saved && t>=now-36*3600))return;
  const {hours,windAt,seaAt}=old;
  if(!Array.isArray(hours) || !hours.length || hours.length>8*24+1 ||
      !hours.every((row,i)=>Array.isArray(row) && row.length===9 &&
        Number.isInteger(row[0]) && row[0]%3600===0 && (!i || row[0]>hours[i-1][0]) &&
        row[0]>=Math.max(saved-86400,Math.min(windAt,seaAt)) && row[0]<=saved+7*86400 &&
        row.slice(1).every((x,j)=>positive(x,limits[j])===x)))return;
  // Keep the source note separate from "second", which participates in scoring.
  const models=savedModels(measured?old.second:old.models,saved);
  return {saved,windAt,seaAt,hours,models};
}

// Only the typed, dated numeric series can survive a later outage. Local
// exports may also supply a prior, so reconstruct the allowlisted fields.
// `young` keeps only the runs that were within 18 hours when saved.
function previousBackup(pack,id,now,retained=false,young=false){
  const p=pack?.points?.[id];
  const old=!retained && p?.backup?{saved:pack.saved,backup:p.backup}:p?.lastBackup;
  if(!old || !Number.isInteger(old.saved) || old.saved>pack.saved ||
     !Number.isInteger(pack.saved) || pack.saved>now || now-old.saved>129600 ||
     !Array.isArray(old.backup) || !old.backup.length || old.backup.length>4)return;
  const backup=[],listed=young?old.backup.filter(run=>run?.issued>=old.saved-primaryLimit):old.backup;
  if(!listed.length)return;
  for(const entry of listed){
    const {name,key,issued,values}=entry??{};
    const limit=String(name).startsWith('ECMWF')?backupLimit:primaryLimit;
    if(!(key==='wind'?['NOAA GFS','ECMWF IFS']:key==='seas'?['NOAA GFS-Wave','ECMWF WAM']:[]).includes(name) ||
       !Number.isInteger(issued) || issued>old.saved || old.saved-issued>limit || now-issued>129600 ||
       !Array.isArray(values) || !values.length || values.length>193 ||
       !values.every((pair,i)=>Array.isArray(pair) && pair.length===2 && Number.isInteger(pair[0]) &&
         pair[0]%3600===0 && pair[0]>=issued && pair[0]<=old.saved+7*86400 &&
         (!i || values[i-1][0]<pair[0]) && positive(pair[1],key==='wind'?200:125)!=null))return;
    backup.push({key,name,issued,alternate:name.startsWith('ECMWF'),values});
  }
  return {saved:old.saved,backup};
}

// A forecast can have good hours on either side of a gap. Keep one
// original edition for the missing pairs. Never mix its clocks or values
// with the current series, or send a duplicate on a complete refresh.
function pairs(p){
  if(!p.backup)return new Set(p.hours.filter(h=>h[1]!=null && h[4]!=null).map(h=>h[0]));
  const wind=new Set(),sea=new Set();
  for(const r of p.backup)for(const [t] of r.values)(r.key==='wind'?wind:sea).add(t);
  return new Set([...wind].filter(t=>sea.has(t)));
}

export function currentPairs(p,now){
  if(!p.backup && (p.windAt<now-64800 || p.seaAt<now-64800))return new Set();
  return pairs(p);
}

// Only an ECMWF run can be here past 18 hours. The new page alone reads it.
const lateRun=(p,now)=>!!p.backup?.some(run=>run.issued<now-primaryLimit);

// True when every point pairs wind with seas for every upcoming hour from
// its first listed hour to its last. An hour both models omit is a hole too.
// Overlapping writers may keep only such an edition aside. An ECMWF run past
// 18 hours does not count: a page from before edition 120 cannot read it, and
// it must not replace the saved forecast that page still has.
export function completeEdition(pack,now){
  const start=Math.floor(now/3600)*3600,points=Object.values(pack?.points||{});
  return points.length>0 && !points.some(p=>lateRun(p,now)) && points.every(p=>{
    const listed=[...p.hours.map(h=>h[0]),...(p.backup||[]).flatMap(r=>r.values.map(v=>v[0]))]
      .filter(t=>t>=start);
    const paired=[...currentPairs(p,now)].filter(t=>t>=start);
    if(!paired.length)return false;
    const span=(Math.max(...listed)-Math.min(...listed))/3600+1;
    return paired.length===span;
  });
}

// A shorter edition with no gap also looks complete when every model drops
// its first or last hour. True when `held` pairs an upcoming hour at any
// point that `pack` lacks, so an overlapping writer must not replace it.
export function pairsMore(held,pack,now){
  const start=Math.floor(now/3600)*3600;
  return Object.entries(held?.points||{}).some(([id,h])=>{
    const p=pack?.points?.[id];
    if(!h || !Array.isArray(h.hours))return false;
    const mine=p && Array.isArray(p.hours)?currentPairs(p,now):new Set();
    return [...currentPairs(h,now)].some(t=>t>=start && !mine.has(t));
  });
}

// One point's upcoming hours that pair wind with seas, in order. In a
// complete edition they run without a gap from the first to the last.
export function upcomingPairs(p,now){
  const start=Math.floor(now/3600)*3600;
  if(!p || !Array.isArray(p.hours))return [];
  return [...currentPairs(p,now)].filter(t=>t>=start).sort((a,b)=>a-b);
}

// More upcoming hours win, then more hours overall, then the edition that
// reaches the nearer hour; a full tie keeps the recent one.
function fillGaps(current,now,recent,held,read=pairs){
  const start=current.size?Math.floor(now/3600)*3600:0,hour=Math.floor(now/3600)*3600;
  const missing=p=>p?[...read(p)].filter(t=>t>=start && !current.has(t)).sort((a,b)=>a-b):[];
  const r=missing(recent),h=missing(held),ahead=x=>x.filter(t=>t>=hour);
  const rank=ahead(h).length-ahead(r).length || h.length-r.length || (h.length && r[0]-h[0]);
  return rank>0?held:r.length?recent:undefined;
}

// First hours of the three-hour trips a page from before edition 120 can
// read. It skips every run past 18 hours, and reads a trip from the main rows
// or from the backup, never from both. So an older ECMWF run, also one that
// replaced a lower current value, does not count.
const trips=has=>[...has].filter(t=>has.has(t+3600) && has.has(t+7200));
export function olderTrips(p,now){
  const recent=p.backup?.filter(run=>run.issued>=now-primaryLimit)??[];
  return new Set([{...p,backup:undefined},{backup:recent}].flatMap(x=>trips(currentPairs(x,now))));
}

/** @param {import('../types/model.js').Pack} [prior] */
export function project(area, places, forecast, brief, now, prior=undefined) {
  if ((forecast && forecast.region_id !== area.region) || (brief && (brief.region_id !== area.region
      || brief.schema_version !== 1 || brief.part !== 'brief'))) throw Error('Wrong feed for ' + area.region);
  const sources = brief?.sources || {};
  // Multiple selections can use the same public series. Group the data
  // by model point once and keep distances indexed by the chosen place.
  const groups=new Map();
  for(const place of places){
    if(!groups.has(place.point))groups.set(place.point,{...place,locations:[]});
    const group=groups.get(place.point);
    if(place.xy[0]===group.xy[0] && place.xy[1]===group.xy[1])group.locations.push(place);
  }
  const points=Object.fromEntries(Array.from(groups,([key,p])=>{
    const point=models(forecast,p,now);
    const colors={};
    for(const place of p.locations){
      const cell=nearestColor(sources.chlorophyll,place,area,now);
      if(cell)colors[place.id]=cell;
    }
    if(Object.keys(colors).length)point.colors=colors;
    return [key,point];
  }));
  if(prior?.id===area.region){
    for(const id of Object.keys(points)){
      const p=points[id];
      const current=currentPairs(p,now);
      // An ECMWF run past 18 hours fills a gap for the new page only. Choose
      // the saved copies by what the earlier page can read, or it loses them.
      const gap=lateRun(p,now)?[olderTrips(p,now),x=>trips(pairs(x))]:[current,pairs];
      const fill=(newer,older)=>fillGaps(gap[0],now,newer,older,gap[1]);
      const previous=fill(previousHours(prior,id,now),previousHours(prior,id,now,true));
      if(previous)points[id].previous=previous;
      // The earlier page shows a saved backup before saved NOAA hours. Where it
      // has those hours, offer only a backup it could have had without this run.
      const recent=previousBackup(prior,id,now,false,!!previous),held=previousBackup(prior,id,now,true,!!previous);
      // The same run read again past 18 hours is no newer, also when it reaches
      // further. Keep the first copy, with its own values and date.
      const repeat=recent && held && lateRun(recent,recent.saved) &&
        held.backup.every(run=>recent.backup.some(r=>r.name===run.name && r.issued===run.issued));
      const lastBackup=(repeat?fill(held):undefined)??fillGaps(current,now,recent,held)??
        fill(previousBackup(prior,id,now,false,true),held);
      if(lastBackup)points[id].lastBackup=lastBackup;
    }
  }
  return {
    id: area.region, saved: now,
    points,
    zones: area.zones.map(z => advisories(sources['alerts-' + z], z, now)),
    tides: tides(sources.tides, now),
    // A retained source failed its last check. Keep the station reference
    // for a direct lookup, never the old predictions or provider error.
    tideGap: sources.tides?.status==='retained'?tideStation(sources.tides,now):undefined,
    buoys: buoys(sources, now),
  };
}
