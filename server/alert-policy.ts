// Pure, region-independent alert assessment. Threshold fit is not trip clearance.
import type {Region, ExternalJSON} from './types.ts';
import {LONG_PERIOD_SWELL} from '../web/score.ts';
import {BAR_CHECK, barHours, entranceFor} from '../packages/coast/src/bar-conditions.ts';
import type {ForecastHour, TideEvent} from '../packages/coast/src/types.ts';
import {tripCall, type HourReading, type TripCall} from './trip-call.ts';
import {entranceLine, type BarState, type EntranceLine} from './bar-report.ts';

/** The trip fields an assessment reads (a TripRow, or a trip under test). */
export interface AlertTrip {/** Null: saved before the trip form asked. */ travel_mode?: string | null; /** Unix seconds: hours before it are over and not judged. */ from?: number; point: string; date: string; species: string; start_hour: number; end_hour: number; wind_limit: number; gust_limit: number; sea_limit: number; boat_sea?: number | null; boat_name?: string | null; boat_length_ft?: number | null; plan?: string | null; launch_point?: string | null}
export type Values = {wind: number | null; gust: number | null; sea: number | null; chop: number | null};
/** Our own estimate at the Morro Bay ramp's forecast point: the first hazardous hour of the trip (Unix seconds), and whether every hour could be judged. */
export interface EntranceEstimate {hazardous: number | null; judged: boolean}
export interface Assessment {status: string; legal: string; values: Values; chop_limit?: number; issues: string[]; checked_at: string; runs: Record<string, number | null>; legs?: {depart: boolean; return: boolean}; hazards?: string[];
  /** Season and rule-page notes. */ rules?: string[]; /** Hours no model could answer, in words. */ unchecked?: string;
  /** What was not looked at. */ notes?: string[]; /** Longest wave period of the trip, from 15 s. */ swell_period?: number;
  /** The hour rule: within, close or above, and from which hour. No text or status reads it yet. */ call?: TripCall;
  /** Trips from Morro Bay only: what the Coast Guard last said of the entrance, and our estimate. The alert text says what holds the trip. */ entrance?: EntranceLine & {estimate: EntranceEstimate};
  /** Names of the NWS notices on the trip (server/trips.ts). */ warnings?: string[]}
/** One hour as judged, with its longest wave period and whether the forecast has fog or a thunderstorm in it. */
export type SeenHour = HourReading & {period: number | null; fog: boolean; storm: boolean};
export const finite=(n:unknown):n is number=>typeof n==='number'&&Number.isFinite(n);
// Making a formatter costs far more than using it, and its memory is freed late: one trip check made 114 of them, about 3 MB. One per time zone is kept.
const perZone=(locale:string,parts:Intl.DateTimeFormatOptions)=>{
  const kept=new Map<string,Intl.DateTimeFormat>();
  return (zone:string)=>{let f=kept.get(zone);if(!f)kept.set(zone,f=new Intl.DateTimeFormat(locale,{...parts,timeZone:zone}));return f;};
};
const dayIn=perZone('en-CA',{year:'numeric',month:'2-digit',day:'2-digit'}),hourIn=perZone('en-US',{hour:'2-digit',hourCycle:'h23'});
export function dateInZone(epoch:number,zone:string):string{return dayIn(zone).format(new Date(epoch));}
export const localHour=(t:number,zone:string)=>Number(hourIn(zone).format(new Date(t*1000)));
const hourWords=(h:number)=>h===0?'midnight':h===12?'noon':h<12?h+' am':(h-12)+' pm';
/** Unix seconds of every real whole UTC hour on `date` (local) with local hour in [start,end]: 01:00 twice on fall-back day, no 02:00 on spring-forward day. */
export function windowInstants(date:string,zone:string,start:number,end:number,from=-Infinity):number[]{
  const out:number[]=[],day=Date.parse(date+'T00:00Z')/1000;
  if(!finite(day))return out;
  for(let t=day-14*3600;t<=day+(24+14)*3600;t+=3600)if(t>=from&&dateInZone(t*1000,zone)===date&&localHour(t,zone)>=start&&localHour(t,zone)<=end)out.push(t);
  return out;
}
export function samplePoint(data:ExternalJSON,key:string,time:number,unit:string):number|null{
  const h=data?.hourly, i=h?.time?.indexOf(time);
  if(data?.hourly_units?.[key]!==unit||data?.hourly_units?.time!=='unixtime'||i<0||!finite(h?.[key]?.[i]))return null;
  return h[key][i];
}
// The chop limit of a saved boat: 1 ft for the reference 23 ft boat, scaled by the
// boat's sea factor (dist/boat-handling.js).
export const REFERENCE_CHOP_FT=1;
export function tripChopLimit(trip:Partial<AlertTrip>|null|undefined):number{
  const s=trip?.boat_sea,sea=finite(s)&&s>=.45&&s<=2.6?s:1;
  return Math.round(REFERENCE_CHOP_FT*sea*10)/10;
}
// Advisory time: undefined when absent, null when present but unreadable, else epoch ms.
const advisoryTime=(v:unknown):number|null|undefined=>v===undefined||v===null||v===''?undefined:typeof v==='string'&&finite(Date.parse(v))?Date.parse(v):null;
/** Fail closed: a non-object advisory, or one with a present but unreadable onset/ends/expires, applies. */
export function advisoryApplies(a:unknown,startMs:number|null,endMs:number|null):boolean{
  if(typeof a!=='object'||a===null||Array.isArray(a)||startMs===null||endMs===null)return true;
  const r=a as Record<string,unknown>,onset=advisoryTime(r.onset),ends=advisoryTime(r.ends),end=ends===undefined?advisoryTime(r.expires):ends;
  if(onset===null||end===null)return true;
  return (onset===undefined||onset<=endMs)&&(end===undefined||end>=startMs);
}
const planWindow=(trip:AlertTrip):{depart?:string;return_by?:string}=>{
  try{
    const w=JSON.parse(trip.plan||'null')?.window;
    if(!w||[w.depart,w.return_by].some(v=>v!=null&&(typeof v!=='string'||!/^([01]\d|2[0-3]):[0-5]\d$/.test(v)))||w.depart&&w.return_by&&w.return_by<w.depart)return {};
    return w;
  }catch{return {};}
};
export const overnight=(trip:AlertTrip):boolean=>!!trip.travel_mode&&trip.end_hour<=trip.start_hour;
export function tripHours(trip:AlertTrip):{start:number;end:number;depart:number|null;ret:number|null}{
  const w=planWindow(trip),depart=w.depart==null?null:Number(w.depart.slice(0,2)),ret=w.return_by==null?null:Number(w.return_by.slice(0,2));
  // A return at or before the launch hour is the next day; only the trip form saves such trips, always with a travel mode. This version reads the hours until midnight and says so (server/trips.ts assess).
  // With `from` they are the hours still ahead, and an ordinary trip's last hour stands alone there.
  const last=trip.from===undefined&&overnight(trip)?23:trip.end_hour;
  return {start:Math.min(trip.start_hour,depart??trip.start_hour),end:Math.max(last,ret??last),depart,ret};
}
/** The feed's own completed_at: finite, at most 3 h old and at most 1 h ahead. */
const feedTimeOk=(intelligence:ExternalJSON,now:number):boolean=>{const t=Date.parse(intelligence?.completed_at);return finite(t)&&now-t<=3*3600000&&t<=now+3600000;};
/** A forecast model the policy reads: source ok, no error, its provider asked in the last 3 h (feeds from before `input_at` don't say), run time finite, at most 36 h old and at most 1 h ahead. */
const modelUsable=(intelligence:ExternalJSON,model:string,now:number):boolean=>{
  const m=intelligence?.forecast?.models?.[model],source=intelligence?.sources?.['model-'+model],run=m?.meta?.last_run_initialisation_time;
  const asked=source?.input_at===undefined?now:Date.parse(source.input_at);
  return !(source?.status!=='ok'||m?.error||!finite(asked)||now-asked>3*3600000||!finite(run)||now/1000-run>36*3600||run>now/1000+3600);
};
/** Saved-trip bar notes, and the first hour the estimate reads hazardous (SC0922-02). The same shared estimate as the brief and the advisor, offshore basis, at the saved forecast point; an estimate, never a status. */
function tripBarNotes(trip:AlertTrip,region:Region,intelligence:ExternalJSON,daily:ExternalJSON,now:number):{notes:string[];hit:number|null;partial:boolean}{
  const entrance=entranceFor(region.id,region.id);
  if(!entrance)return {notes:[],hit:null,partial:true};
  const lead=(hit:number|null)=>hit===null?`Regional ${entrance.name}: bar not judged for the complete saved window; this does not establish the trip's launch or crossing.`:`Regional ${entrance.name}: the offshore bar estimate reads hazardous at ${hourWords(localHour(hit,region.timezone))}; this does not establish the trip's launch or crossing.`;
  const note=(hit:number|null,partial:boolean,windUnknown:boolean)=>`${lead(hit)} ${BAR_CHECK}${hit!==null&&partial?' The bar was not judged for the complete saved window.':''}${windUnknown?' Wind against the ebb was not judged.':''}`;
  try{
    const hours=tripHours(trip),want=windowInstants(trip.date,region.timezone,hours.start,hours.end,trip.from);
    const point=region.forecast_points.findIndex(p=>p.id===trip.point);
    const expectedPoints=region.forecast_points.map(p=>[p.id,p.latitude,p.longitude]);
    const identity=point>=0&&intelligence?.region_id===region.id&&JSON.stringify(intelligence?.forecast?.requested_points)===JSON.stringify(expectedPoints)&&feedTimeOk(intelligence,now);
    const models=intelligence?.forecast?.models||{};
    // A sample is read only from a usable model whose published horizon covers that instant.
    const read=(model:string,key:string,t:number,unit:string):number|null=>{
      const m=models[model];
      return identity&&modelUsable(intelligence,model,now)&&finite(m?.meta?.data_end_time)&&t<=m.meta.data_end_time?samplePoint(m?.data?.[point],key,t,unit):null;
    };
    const pair=(h:number|null,p:number|null):[number|null,number|null]=>finite(h)&&h>=0&&finite(p)&&p>0?[h,p]:[null,null];
    const forecast:ForecastHour[]=want.map(t=>{
      const [waveFt,wavePeriodS]=pair(read('ncep_gfswave016','wave_height',t,'ft'),read('ncep_gfswave016','wave_period',t,'s'));
      const [swellFt,swellPeriodS]=pair(read('ncep_gfswave016','swell_wave_height',t,'ft'),read('ncep_gfswave016','swell_wave_period',t,'s'));
      return {at:new Date(t*1000).toISOString(),windKnots:read('gfs_global','wind_speed_10m',t,'kn'),gustKnots:null,windDirectionDeg:read('gfs_global','wind_direction_10m',t,'°'),waveFt,wavePeriodS,swellFt,swellPeriodS};
    });
    const tides=daily?.sources?.tides,tideEvents:TideEvent[]=[];
    if(tides?.status==='ok'&&Array.isArray(tides.data?.predictions))for(const row of tides.data.predictions)if(row&&typeof row==='object'&&finite(row.height_ft)&&typeof row.time==='string'&&(row.type==='H'||row.type==='L'))tideEvents.push({at:row.time,heightFt:row.height_ft,type:row.type});
    const bar=barHours({hours:forecast,site:undefined,entrance,tideEvents});
    const hit=bar.filter(h=>h.band==='Hazardous').map(h=>Date.parse(h.at)/1000).sort((a,b)=>a-b)[0]??null;
    const partial=!bar.length||bar.some(h=>h.swell.heightFt===null||h.swell.periodS===null||h.tide.stage===null||h.band==='Unknown');
    const windUnknown=entrance.seawardDeg===null||!forecast.length||forecast.some(h=>h.windKnots===null||h.windDirectionDeg==null);
    return {notes:hit!==null||partial||windUnknown?[note(hit,partial,windUnknown)]:[],hit,partial};
  }catch{return {notes:[note(null,true,true)],hit:null,partial:true};}
}
/** The chop limit a trip carries: the saved boat's. Without a boat there is none, and chop is shown, not judged. */
const chopLimitOf=(trip:AlertTrip):number|null=>finite(trip.boat_sea)?tripChopLimit(trip):null;
const higher=(a:number|null,b:number|null):number|null=>a===null?b:b===null?a:Math.max(a,b);
/** "7 am to 9 am, 1 pm": real hours in a row read as one span. */
function hourSpans(times:number[],zone:string):string{
  const spans:[number,number][]=[];
  for(const t of times){const last=spans.at(-1);if(last&&t-last[1]===3600)last[1]=t;else spans.push([t,t]);}
  return spans.map(([a,b])=>hourWords(localHour(a,zone))+(b>a?' to '+hourWords(localHour(b,zone)):'')).join(', ');
}
/** The launches of the Morro Bay region that never cross the Morro Bay entrance. */
const PORT_SAN_LUIS=['port-san-luis-launch','olde-port-beach'];
/** Where a boat from the Morro Bay ramp meets the entrance: the ramp's forecast_point in catalog/launch-points.json. */
export const MORRO_BAY_RAMP_POINT='central';
/** A trip with no launch saved counts as one from Morro Bay, unless its water is Avila. */
const fromMorroBay=(trip:AlertTrip,region:Region):boolean=>region.id==='morro-bay'&&(trip.launch_point?!PORT_SAN_LUIS.includes(trip.launch_point):trip.point!=='avila');
/** The season and its rule pages. Said in their own line; nothing here changes what the forecast says. */
function tripRules(trip:AlertTrip,region:Region,rules:ExternalJSON,times:number[],now:number):{legal:string;rules:string[]}{
  const notes:string[]=[];
  let legal='reviewed season';
  for(const id of trip.species==='reef'?['lingcod','rockfish']:[trip.species]){
    const p=rules?.species?.[id];
    if(!p||trip.date<rules.valid_from||trip.date>rules.valid_through){notes.push('Trip-date rules unavailable');legal='unverified';continue;}
    const window=p.windows.find((w:ExternalJSON)=>trip.date>=w.start&&trip.date<=w.end);
    if(!window){legal='closed';notes.push('Outside the reviewed species season');}
    else if(window.restriction){legal='restricted';notes.push(window.restriction);}
    else if(window.requires_opening_review){legal='unverified';notes.push('Scheduled opening needs review');}
    if(window?.start_at){
      const opening=Date.parse(window.start_at);
      if(!/T\d{2}:\d{2}:\d{2}(?:Z|[+-]\d{2}:\d{2})$/.test(window.start_at)||!finite(opening)||dateInZone(opening,region.timezone)!==window.start){legal='unverified';notes.push('Season opening time is invalid or unavailable');}
      else if(times.some(t=>t*1000<opening)){legal='closed';notes.push('The saved fishing window starts before the legal season opening time');}
    }
    if(p.source_ids.some((s:string)=>{const c=rules.checks?.[s];return c?.status!=='unchanged'||c.source_status!=='ok'||c.content_sha256!==rules.sources?.[s]?.approved_content_sha256||!finite(Date.parse(c.data_retrieved_at))||now-Date.parse(c.data_retrieved_at)>36*3600000;})){
      legal='unverified';notes.push('Rules changed or need a fresh source check');
    }
  }
  return {legal,rules:[...new Set(notes)]};
}
/**
 * Each hour counts the higher of NOAA and ECMWF; where one has no reading, the other's stands. An hour that lacks wind, gusts or seas in
 * both is unchecked: never calm, so the trip is never "within". Over a limit in any hour is "above", whatever else is open.
 * `barReport`: what is stored of the Coast Guard's reports on Morro Bay. Null, none ever read, holds a trip from there as a restriction does.
 * `seen`, when given, is filled with each hour's numbers, for the trip page.
 */
export function assessTrip(trip:AlertTrip,region:Region,intelligence:ExternalJSON,rules:ExternalJSON,advisories:ExternalJSON[]|null|undefined,now=Date.now(),daily:ExternalJSON|null=null,barReport:BarState|null=null,seen?:SeenHour[]):Assessment{
  const point=region.forecast_points.findIndex(p=>p.id===trip.point);
  const issues:string[]=[],values:Values={wind:null,gust:null,sea:null,chop:null};
  const hours=tripHours(trip),times=windowInstants(trip.date,region.timezone,hours.start,hours.end,trip.from),bar=tripBarNotes(trip,region,intelligence,daily,now);
  // The note above stays at the trip's own water. What may block a trip from Morro Bay is read where the boat crosses.
  const ramp=fromMorroBay(trip,region)?tripBarNotes({...trip,point:MORRO_BAY_RAMP_POINT},region,intelligence,daily,now):null;
  const entrance=ramp&&{...entranceLine(barReport,finite(trip.boat_length_ft)?trip.boat_length_ft:null,now),estimate:{hazardous:ramp.hit,judged:!ramp.partial}};
  const limits:Values={wind:trip.wind_limit,gust:trip.gust_limit,sea:trip.sea_limit,chop:chopLimitOf(trip)};
  const advised=Array.isArray(advisories)&&advisories.some((a:unknown)=>advisoryApplies(a,times.length?times[0]!*1000:null,times.length?times.at(-1)!*1000:null));
  const callOf=(readings:HourReading[]):TripCall=>{
    // Launch is the minute the plan gives; without one, the first hour of the window.
    const minutes=hours.depart===hours.start?Number(planWindow(trip).depart!.slice(3)):0;
    return tripCall({launch:(times[0]??0)+minutes*60,hours:readings,limits,conditions:{nws:advised,coastGuard:entrance?.blocks===true,entrance:ramp!==null&&ramp.hit!==null,unchecked:!Array.isArray(advisories),numbersOnly:false}},
      {hour:t=>hourWords(localHour(t,region.timezone)),hours:ts=>hourSpans(ts,region.timezone)});
  };
  // Only the four regulated harbours have a bar note; any other region keeps its old assessment shape.
  const early=(message:string):Assessment=>({status:'unverified',legal:'unverified',issues:[message],values,checked_at:new Date(now).toISOString(),runs:{},...(bar.notes.length?{hazards:bar.notes}:{}),call:callOf([]),...(entrance?{entrance}:{})});
  if(point<0||intelligence?.region_id!==region.id)return early('Regional forecast unavailable');
  const expectedPoints=region.forecast_points.map(p=>[p.id,p.latitude,p.longitude]);
  if(JSON.stringify(intelligence.forecast?.requested_points)!==JSON.stringify(expectedPoints))return early('Forecast locations do not match this regional release');
  const fresh=feedTimeOk(intelligence,now);
  if(!fresh)issues.push('Forecast feed time is missing, stale or invalid');
  const models=intelligence.forecast?.models||{};
  const legs=hours.start<trip.start_hour||hours.end>trip.end_hour?{depart:false,return:false}:undefined;
  const usable=new Set(['gfs_global','ecmwf_ifs025','ncep_gfswave016','ecmwf_wam'].filter(model=>fresh&&modelUsable(intelligence,model,now)));
  // One reading of a usable model, at an hour its published run covers. A negative number is no reading.
  const read=(model:string,key:string,t:number,unit:string):number|null=>{
    const m=models[model];
    if(!usable.has(model)||!finite(m?.meta?.data_end_time)||t>m.meta.data_end_time)return null;
    const v=samplePoint(m?.data?.[point],key,t,unit);
    return v!==null&&v>=0?v:null;
  };
  const either=(a:string,b:string,key:string,t:number,unit:string)=>higher(read(a,key,t,unit),read(b,key,t,unit));
  // Long-period swell: height and period from the same wave model, point and hour. A hazard note, never an issue.
  const swell:{t:number;model:string;height:number;period:number}[]=[];
  const readings:HourReading[]=[],unchecked:number[]=[],missing=new Set<string>(),open={fog:false,storm:false,period:false,chop:false};
  let above=false,longest=0;
  for(const t of times){
    const h=localHour(t,region.timezone),leg=!legs?null:h<trip.start_hour?'depart':h>trip.end_hour?'return':null;
    const wind=either('gfs_global','ecmwf_ifs025','wind_speed_10m',t,'kn'),gust=either('gfs_global','ecmwf_ifs025','wind_gusts_10m',t,'kn');
    // GFS takes its wind and its gusts from two grids, so a gust can come out under the wind. It is never less than the wind.
    const hour:Values={wind,gust:gust===null?null:higher(gust,wind),sea:either('ncep_gfswave016','ecmwf_wam','wave_height',t,'ft'),chop:read('ncep_gfswave016','wind_wave_height',t,'ft')};
    readings.push({t,...hour});
    for(const key of ['wind','gust','sea','chop'] as const){
      const value=hour[key],limit=limits[key];
      if(value===null){if(key==='chop')open.chop=true;else missing.add(key);continue;}
      values[key]=higher(values[key],value);
      if(limit!==null&&value>limit){above=true;if(legs&&leg)legs[leg]=true;}
    }
    if(hour.wind===null||hour.gust===null||hour.sea===null)unchecked.push(t);
    // ECMWF's open data has no visibility (src/skippercast/forecast/models.py), so fog is NOAA's alone.
    const visibility=read('gfs_global','visibility',t,'m'),code=either('gfs_global','ecmwf_ifs025','weather_code',t,'wmo code');
    if(visibility===null)open.fog=true;
    if(code===null)open.storm=true;
    if(visibility!==null&&visibility<1609.344||code!==null&&code>=95)issues.push('Fog or thunderstorm signal');
    let named=false,hourPeriod:number|null=null;
    for(const model of ['ncep_gfswave016','ecmwf_wam']){
      const period=read(model,'wave_period',t,'s'),height=read(model,'wave_height',t,'ft');
      if(!period)continue;
      named=true;
      hourPeriod=higher(hourPeriod,period);
      if(period>=LONG_PERIOD_SWELL.period&&height)longest=Math.max(longest,period);
      if(height!==null&&height>=LONG_PERIOD_SWELL.height&&period>=LONG_PERIOD_SWELL.period)swell.push({t,model,height,period});
    }
    if(!named)open.period=true;
    seen?.push({t,...hour,period:hourPeriod,fog:visibility!==null&&visibility<1609.344,storm:code!==null&&code>=95});
  }
  if(!times.length)issues.push('The saved window has no hours');
  if(fresh&&missing.size)issues.push(`No ${[...missing].join(', ')} forecast from either model for part of the trip`);
  if(!Array.isArray(advisories))issues.push('Marine advisories unavailable');
  else if(advised)issues.push('Applicable marine advisory');
  const status=above?'above limits':issues.length?'unverified':'within limits';
  // Earliest real hour wins; ties take the greater height, then period, then model id. Raw values decide, rounded values only display.
  const first=[...swell].sort((a,b)=>a.t-b.t||b.height-a.height||b.period-a.period||(a.model<b.model?-1:a.model>b.model?1:0))[0];
  const hazards=[...first?[`Long-period swell (${Number(first.height.toFixed(1))} ft at ${Math.round(first.period)} s) at ${hourWords(localHour(first.t,region.timezone))}; surge and entrance conditions need a separate check.`]:[],...bar.notes];
  // What was not looked at, once some of the trip was.
  const notes=unchecked.length===times.length?[]:[...open.fog?['Fog not checked']:[],...open.storm?['Thunderstorms not checked']:[],...open.period?['Swell period not reported']:[],
    ...open.chop&&values.chop!==null?[CHOP_GAPS]:[],...longest?['Long swell: watch shallow reef']:[]];
  const season=tripRules(trip,region,rules,times,now);
  return {status,legal:season.legal,values,...(limits.chop===null?{}:{chop_limit:limits.chop}),...(legs?{legs}:{}),issues:[...new Set(issues)],checked_at:new Date(now).toISOString(),
    runs:Object.fromEntries(Object.entries(models).map(([id,m]:[string,ExternalJSON])=>[id,m.meta?.last_run_initialisation_time??null])),...(hazards.length?{hazards}:{}),
    ...(season.rules.length?{rules:season.rules}:{}),...(unchecked.length?{unchecked:hourSpans(unchecked,region.timezone)}:{}),...(notes.length?{notes}:{}),...(longest?{swell_period:longest}:{}),call:callOf(readings),...(entrance?{entrance}:{})};
}

export const CHOP_GAPS='Chop not reported for every hour';
/** What an alert says was left open. */
export const openPoints=(a:Assessment):string[]=>[...a.unchecked?['Not checked: '+a.unchecked]:[],...a.notes??[]];
export const everyChop=(a:Assessment):boolean=>finite(a.values?.chop)&&!a.notes?.includes(CHOP_GAPS);

export function alertDecision(previous:Assessment|null,current:Assessment,{final=false,missed=false}={}):string|null{
  if(missed)return 'missed-final';
  if(final)return 'final';
  if(!previous)return 'initial';
  if(previous.status==='within limits'&&current.status!=='within limits')return 'retraction';
  if(previous.status!==current.status||JSON.stringify(previous.issues)!==JSON.stringify(current.issues))return 'update';
  if(previous.legal!==current.legal||JSON.stringify(previous.rules??[])!==JSON.stringify(current.rules??[]))return 'update';
  if(JSON.stringify(previous.hazards??[])!==JSON.stringify(current.hazards??[]))return 'update';
  // A gap that opens, or that is about other hours now, is news. One that closes is not: the last alert was only the more careful one.
  const told=openPoints(previous);if(openPoints(current).some(point=>point!==CHOP_GAPS&&!told.includes(point)))return 'update';
  // Chop is a gap that opens only when the last answer had it for every hour, on a trip that is held to a chop limit. The wave model often
  // names chop for some hours or for none, and between those two nothing is news.
  if(finite(current.chop_limit)&&everyChop(previous)&&!everyChop(current))return 'update';
  const limits:Record<keyof Values,number>={wind:2,gust:3,sea:.5,chop:.5};
  return (Object.keys(limits) as (keyof Values)[]).some(k=>{const a=previous.values?.[k],b=current.values[k];
    // A chop number that comes, or that goes when it was there for some hours only, is no news by itself (above).
    if(finite(a)!==finite(b))return k!=='chop';
    return finite(b)&&Math.abs(b-(a as number))>=limits[k];})?'update':null;
}

const SEASON:Record<string,string>={closed:'Season closed',restricted:'Season restricted'};
/** The conditions answer in words. An hour nobody could read is named, also when another hour is over a limit. */
export function answerWords(a:Assessment):string{
  if(a.status!=='unverified')return a.status+(a.unchecked?`. Not checked: ${a.unchecked}`:'');
  if(a.unchecked)return 'Could not check '+a.unchecked;
  return Object.values(a.values).some(finite)?"We can't call this trip within your limits":'Could not check this trip';
}
/** What holds the trip, before everything else: NWS notices by name, then the entrance (PRODUCT order: warnings, restriction, our estimate). */
function holdWords({warnings,entrance}:Assessment,zone:string):string{
  const hit=entrance?.estimate.hazardous??null;
  return [...warnings?.length?[`NWS: ${warnings.join(', ')}.`]:[],...entrance?.blocks?[entrance.text]:[],
    ...hit===null?[]:[`ENTRANCE: our estimate reads hazardous at Morro Bay at ${hourWords(localHour(hit,zone))}. Ask Harbor Patrol or VHF 16.`]].map(line=>line+'\n').join('');
}
/** The chop an alert named, read from the numbers line below. Null: it named none. */
export const saidChop=(message:string):number|null=>{const said=/; chop (\d+\.\d) ft\.$/m.exec(message);return said?Number(said[1]):null;};
/** What an alert said of the trip's limits, in its own words, read from the line below that ends in the window. Null: it has no such line. The trip page quotes it; when the messages change, change it here. */
export const saidResult=(message:string):{words:string;within:boolean}|null=>{const words=/^(.+)\. Window \d+:00–\d+:00 /m.exec(message)?.[1];return words?{words,within:/^within/i.test(words)}:null;};
export function alertMessage(trip:AlertTrip,region:Region,assessment:Assessment,kind:string):string{
  const value=(v:number|null,u:string,none='unavailable')=>finite(v)?v.toFixed(1)+' '+u:none;
  const point=region.forecast_points.find(p=>p.id===trip.point),name=point?.name||trip.point,{values:v}=assessment;
  const w=planWindow(trip),legText=(assessment.legs?.depart&&w.depart?`\nDeparture at ${w.depart}: above saved limits`:'')+(assessment.legs?.return&&w.return_by?`\nReturn by ${w.return_by}: above saved limits`:'');
  const heading=kind==='retraction'?(assessment.status==='unverified'?'Can no longer be confirmed':'No longer within saved limits'):kind==='final'?'Day-before assessment':kind==='missed-final'?'Missed day-before assessment':kind==='initial'?'Saved-trip assessment':'Trip update';
  const verdict=assessment.status==='unverified'?[]:[(assessment.status==='within limits'?'Within':'Above')+' your numerical preferences; this does not evaluate route, entrance or catch success.'];
  return `${heading} · ${trip.date} · ${name}\n`
    +holdWords(assessment,region.timezone)
    // A season that is closed or not confirmed is said first, and apart from the conditions.
    +(assessment.rules?.length?`${SEASON[assessment.legal]??'Season NOT CONFIRMED'}: ${assessment.rules.map(note=>note.replace(/\.$/,'')).join('; ')}.\n`:'')
    +`${answerWords(assessment)}. Window ${trip.start_hour}:00–${trip.end_hour}:00 ${region.timezone}.\n`
    +`Wind ${value(v.wind,'kt')}; gust ${value(v.gust,'kt')}; seas ${value(v.sea,'ft')}${assessment.swell_period?`, longest period ${Math.round(assessment.swell_period)} s`:''}; chop ${value(v.chop,'ft','not reported')}.\n`
    +(assessment.hazards??[]).map(note=>`Hazard note: ${note}\n`).join('')
    +(finite(trip.boat_sea)?`Boat: ${trip.boat_name||'saved boat'} · chop limit ${(assessment.chop_limit??tripChopLimit(trip)).toFixed(1)} ft for this boat.\n`:'')
    +(assessment.notes?.length?assessment.notes.join('. ')+'.\n':'')
    +`${[...assessment.issues,...verdict].join('; ')}\nRules: ${assessment.legal}. Recheck current marine, species and entrance conditions before departure.\n`
    +`Checked ${assessment.checked_at}. NOAA/ECMWF run times: ${Object.entries(assessment.runs||{}).map(([k,t])=>k+' '+(t?new Date(t*1000).toISOString():'unavailable')).join('; ')}\n`
    +`https://forecast.weather.gov/MapClick.php?TextType=2&zoneid=${(region.contexts?.[point?.context??'']?.marine_zones||region.marine_zones)[point?.offshore?'offshore':'coastal']}\n${region.harbor.information_url}${legText}`;
}
