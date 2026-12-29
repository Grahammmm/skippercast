// Pure, region-independent alert assessment. Threshold fit is not trip clearance.
import type {Region, ExternalJSON} from './types.ts';
import {FORECAST_AGE,LONG_PERIOD_SWELL} from '../web/score.ts';
import {BAR_CHECK, barHours, entranceFor} from '../packages/coast/src/bar-conditions.ts';
import type {ForecastHour, TideEvent} from '../packages/coast/src/types.ts';
import {promises, SENT, tripCall, type HourReading, type TripCall} from './trip-call.ts';
import {entranceLine, type BarState, type EntranceLine} from './bar-report.ts';
import {isOvernight, nextDay, numbersOnly, usesMorroBayEntrance} from '../web/trip-form.ts';

/** The trip fields an assessment reads (a TripRow, or a trip under test). */
export interface AlertTrip {point: string; date: string; species: string; start_hour: number; /** At or before start_hour: the next day. */ end_hour: number; /** Null: not set, so not judged. */ wind_limit: number | null; gust_limit: number | null; sea_limit: number | null; chop_limit?: number | null; travel_mode?: string | null; /** Only the hours from here on (Unix seconds): the boat is out. */ from?: number; boat_sea?: number | null; boat_name?: string | null; boat_length_ft?: number | null; plan?: string | null; launch_point?: string | null}
export type Values = {wind: number | null; gust: number | null; sea: number | null; chop: number | null};
/** Our own estimate at the Morro Bay ramp's forecast point: the first hazardous hour of the trip (Unix seconds), and whether every hour could be judged. */
export interface EntranceEstimate {hazardous: number | null; judged: boolean}
export interface Assessment {status: string; legal: string; values: Values; chop_limit?: number; issues: string[]; checked_at: string; runs: Record<string, number | null>; legs?: {depart: boolean; return: boolean}; hazards?: string[];
  /** Season and rule-page notes. */ rules?: string[]; /** Hours no model could answer, in words. */ unchecked?: string;
  /** Limits the skipper left blank, on a trip that is judged by the others. The text always names them. */ not_judged?: (keyof Values)[];
  /** What was not looked at. */ notes?: string[]; /** Longest wave period of the trip, from 15 s. */ swell_period?: number;
  /** The hour rule: within, close or above, and from which hour. No text or status reads it yet. */ call?: TripCall;
  /** Trips from Morro Bay only: what the Coast Guard last said of the entrance, and our estimate. The alert text says what holds the trip. */ entrance?: EntranceLine & {estimate: EntranceEstimate};
  /** Names of the NWS notices on the trip (server/trips.ts). */ warnings?: string[]; /** The NWS alerts could not be read. Only on a trip with a travel mode: an older one keeps its assessment as it was. */ alerts_unread?: true}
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
export function windowInstants(date:string,zone:string,start:number,end:number):number[]{
  const out:number[]=[],day=Date.parse(date+'T00:00Z')/1000;
  if(!finite(day))return out;
  for(let t=day-14*3600;t<=day+(24+14)*3600;t+=3600)if(dateInZone(t*1000,zone)===date&&localHour(t,zone)>=start&&localHour(t,zone)<=end)out.push(t);
  return out;
}
/** Every real whole hour of the trip, launch to return, in time order. A return at or before the launch hour is the next day; one in the hour the clocks skip is the hour after it. */
export function tripTimes(trip:AlertTrip,zone:string):number[]{
  const {start,end}=tripHours(trip),{from}=trip;
  const times=!isOvernight(trip)?windowInstants(trip.date,zone,start,end)
    :!finite(Date.parse(trip.date))?[]:[...windowInstants(trip.date,zone,start,23),...windowInstants(nextDay(trip.date),zone,0,23).filter(t=>localHour(t,zone)<=end||localHour(t-3600,zone)<end)];
  return from===undefined?times:times.filter(t=>t>=from);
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
export const planWindow=(trip:AlertTrip):{depart?:string;return_by?:string}=>{
  try{
    const w=JSON.parse(trip.plan||'null')?.window;
    if(!w||[w.depart,w.return_by].some(v=>v!=null&&(typeof v!=='string'||!/^([01]\d|2[0-3]):[0-5]\d$/.test(v)))||w.depart&&w.return_by&&w.return_by<w.depart)return {};
    return w;
  }catch{return {};}
};
export function tripHours(trip:AlertTrip):{start:number;end:number;depart:number|null;ret:number|null}{
  // A plan's window is one day's. An overnight trip keeps its saved hours.
  if(isOvernight(trip))return {start:trip.start_hour,end:trip.end_hour,depart:null,ret:null};
  const w=planWindow(trip),depart=w.depart==null?null:Number(w.depart.slice(0,2)),ret=w.return_by==null?null:Number(w.return_by.slice(0,2));
  return {start:Math.min(trip.start_hour,depart??trip.start_hour),end:Math.max(trip.end_hour,ret??trip.end_hour),depart,ret};
}
/** While underway the check drops the plan's legs but still watches until the planned minute. */
export function returnMinute(trip:AlertTrip & {returnMinute?:number}):number{
  if(trip.returnMinute!==undefined)return trip.returnMinute;
  const {ret,end}=tripHours(trip);
  return ret===end?Number(planWindow(trip).return_by!.slice(3)):0;
}
/** Notice boundaries in Unix seconds. Don't add a fractional hour to the forecast samples. */
export function advisoryWindow(trip:AlertTrip,zone:string,times=tripTimes(trip,zone)):number[]{
  return times.length?[times[0]!,times.at(-1)!+60*returnMinute(trip)]:[];
}
/** The feed's own completed_at: finite, at most 3 h old and at most 1 h ahead. */
export const feedTimeOk=(intelligence:ExternalJSON,now:number):boolean=>{const t=Date.parse(intelligence?.completed_at);return finite(t)&&now-t<=3*3600000&&t<=now+3600000;};
/** The time of a model run, Unix seconds: finite, at most 36 h old and at most 1 h ahead. */
export const runTimeOk=(run:unknown,now:number):boolean=>finite(run)&&now/1000-run<=36*3600&&run<=now/1000+3600;
/** A forecast model the policy reads: source ok, no error, current provider input and valid model run time. */
const modelUsable=(intelligence:ExternalJSON,model:string,now:number):boolean=>{
  const m=intelligence?.forecast?.models?.[model],source=intelligence?.sources?.['model-'+model];
  // Older packets used the feed's own completion time and carry no model input clock.
  const asked=source?.input_at===undefined?Date.parse(intelligence?.completed_at):Date.parse(source.input_at);
  return source?.status==='ok'&&!m?.error&&finite(asked)&&now-asked<=3*3600000&&asked<=now+3600000&&runTimeOk(m?.meta?.last_run_initialisation_time,now);
};
/** Saved-trip bar notes, and the first hour the estimate reads hazardous (SC0922-02). The same shared estimate as the brief and the advisor, offshore basis, at the saved forecast point; an estimate, never a status. */
function tripBarNotes(trip:AlertTrip,region:Region,intelligence:ExternalJSON,daily:ExternalJSON,now:number):{notes:string[];hit:number|null;partial:boolean}{
  const entrance=entranceFor(region.id,region.id);
  if(!entrance)return {notes:[],hit:null,partial:true};
  const lead=(hit:number|null)=>hit===null?`Regional ${entrance.name}: bar not judged for the complete saved window; this does not establish the trip's launch or crossing.`:`Regional ${entrance.name}: the offshore bar estimate reads hazardous at ${hourWords(localHour(hit,region.timezone))}; this does not establish the trip's launch or crossing.`;
  const note=(hit:number|null,partial:boolean,windUnknown:boolean)=>`${lead(hit)} ${BAR_CHECK}${hit!==null&&partial?' The bar was not judged for the complete saved window.':''}${windUnknown?' Wind against the ebb was not judged.':''}`;
  try{
    const want=tripTimes(trip,region.timezone);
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
/** The chop limit a trip carries: the skipper's own or, on a trip from before the form asked how they go, the saved boat's. Without one, chop is shown, not judged. */
const chopLimitOf=(trip:AlertTrip):number|null=>trip.travel_mode?trip.chop_limit??null:finite(trip.boat_sea)?tripChopLimit(trip):null;
const higher=(a:number|null,b:number|null):number|null=>a===null?b:b===null?a:Math.max(a,b);
/** "7 am to 9 am, 1 pm": real hours in a row read as one span. */
function hourSpans(times:number[],zone:string):string{
  const spans:[number,number][]=[];
  for(const t of times){const last=spans.at(-1);if(last&&t-last[1]===3600)last[1]=t;else spans.push([t,t]);}
  return spans.map(([a,b])=>hourWords(localHour(a,zone))+(b>a?' to '+hourWords(localHour(b,zone)):'')).join(', ');
}
/** Where a boat from the Morro Bay ramp meets the entrance: the ramp's forecast_point in catalog/launch-points.json. */
export const MORRO_BAY_RAMP_POINT='central';
/** The season and its rule pages. Said in their own line; nothing here changes what the forecast says. */
export function tripRules(trip:AlertTrip,region:Region,rules:ExternalJSON,times:number[],now:number):{legal:string;rules:string[]}{
  const notes:string[]=[],days=isOvernight(trip)?[trip.date,nextDay(trip.date)]:[trip.date];
  let legal='reviewed season';
  for(const id of trip.species==='reef'?['lingcod','rockfish']:[trip.species]){
    const p=rules?.species?.[id];
    if(!p||trip.date<rules.valid_from||days.at(-1)!>rules.valid_through){notes.push('Trip-date rules unavailable');legal='unverified';continue;}
    // Both days of an overnight trip must be in season; what restricts one of them restricts the trip.
    const found=days.map(day=>p.windows.find((w:ExternalJSON)=>day>=w.start&&day<=w.end)),window=found.every(Boolean)?found.find(w=>w.restriction)??found.find(w=>w.requires_opening_review)??found[0]:undefined;
    if(!window){legal='closed';notes.push('Outside the reviewed species season');}
    else if(window.restriction){legal='restricted';notes.push(window.restriction);}
    else if(window.requires_opening_review){legal='unverified';notes.push('Scheduled opening needs review');}
    // Each day's hours against the opening time of that day's own window.
    for(const [i,day] of days.entries()){
      const window=found[i];
      if(!window?.start_at||i&&window===found[0])continue;
      const opening=Date.parse(window.start_at);
      if(!/T\d{2}:\d{2}:\d{2}(?:Z|[+-]\d{2}:\d{2})$/.test(window.start_at)||!finite(opening)||dateInZone(opening,region.timezone)!==window.start){legal='unverified';notes.push('Season opening time is invalid or unavailable');}
      else if(times.some(t=>t*1000<opening&&(window===found[0]||dateInZone(t*1000,region.timezone)===day))){legal='closed';notes.push('The saved fishing window starts before the legal season opening time');}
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
  const hours=tripHours(trip),times=tripTimes(trip,region.timezone),crosses=usesMorroBayEntrance(trip,region.id);
  // From shore there is no entrance, and someone who answered that he launches elsewhere has no Morro Bay entrance.
  const bar=trip.travel_mode==='shore'||trip.travel_mode&&region.id==='morro-bay'&&!crosses?{notes:[]}:tripBarNotes(trip,region,intelligence,daily,now);
  // The note above stays at the trip's own water. What may block a trip from Morro Bay is read where the boat crosses.
  const ramp=crosses?tripBarNotes({...trip,point:MORRO_BAY_RAMP_POINT},region,intelligence,daily,now):null;
  const entrance=ramp&&{...entranceLine(barReport,finite(trip.boat_length_ft)?trip.boat_length_ft:null,now),estimate:{hazardous:ramp.hit,judged:!ramp.partial}};
  // Not their own boat, or no wind, gust or sea limit: nothing is judged, chop included.
  const plain=numbersOnly(trip),limits:Values=plain?{wind:null,gust:null,sea:null,chop:null}:{wind:trip.wind_limit??null,gust:trip.gust_limit??null,sea:trip.sea_limit??null,chop:chopLimitOf(trip)};
  // An hour is checked when every limit that is set has a reading; with numbers only, when the three numbers do.
  const needed=(['wind','gust','sea'] as const).filter(k=>plain||limits[k]!==null);
  const notJudged=plain?[]:(['wind','gust','sea','chop'] as const).filter(k=>limits[k]===null&&(k!=='chop'||trip.travel_mode));
  const window=advisoryWindow(trip,region.timezone,times);
  const advised=Array.isArray(advisories)&&advisories.some((a:unknown)=>advisoryApplies(a,window.length?window[0]!*1000:null,window.length?window[1]!*1000:null));
  let old=false;
  const callOf=(readings:HourReading[]):TripCall=>{
    // Launch is the minute the plan gives; without one, the first hour of the window.
    const minutes=hours.depart===hours.start?Number(planWindow(trip).depart!.slice(3)):0;
    return tripCall({launch:(times[0]??0)+minutes*60,hours:readings,limits,blank:notJudged,conditions:{nws:advised,coastGuard:entrance?.blocks===true,entrance:ramp!==null&&ramp.hit!==null,unchecked:!Array.isArray(advisories)||old,numbersOnly:plain}},
      {hour:t=>hourWords(localHour(t,region.timezone)),hours:ts=>hourSpans(ts,region.timezone)});
  };
  // Only the four regulated harbours have a bar note; any other region keeps its old assessment shape.
  const unread=!trip.travel_mode||Array.isArray(advisories)?{}:{alerts_unread:true as const};
  const early=(message:string):Assessment=>({...unread,status:plain?'numbers only':'unverified',legal:'unverified',issues:[message],values,checked_at:new Date(now).toISOString(),runs:{},...(notJudged.length?{not_judged:notJudged}:{}),...(bar.notes.length?{hazards:bar.notes}:{}),call:callOf([]),...(entrance?{entrance}:{})});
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
  // A run past FORECAST_AGE.holdHours still counts toward "above", but a reading that only such runs give is never "within".
  const recent=[...usable].filter(model=>now/1000-models[model].meta.last_run_initialisation_time<=FORECAST_AGE.holdHours*3600);
  const onlyOld=(a:string,b:string,key:string,t:number,unit:string)=>either(a,b,key,t,unit)!==null&&!recent.some(model=>(model===a||model===b)&&read(model,key,t,unit)!==null);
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
      if(value===null){if(key==='chop')open.chop=true;else if(needed.includes(key))missing.add(key);continue;}
      values[key]=higher(values[key],value);
      if(limit!==null&&value>limit){above=true;if(legs&&leg)legs[leg]=true;}
    }
    if(needed.some(k=>hour[k]===null))unchecked.push(t);
    // ECMWF's open data has no visibility (src/skippercast/forecast/models.py), so fog is NOAA's alone.
    const visibility=read('gfs_global','visibility',t,'m'),code=either('gfs_global','ecmwf_ifs025','weather_code',t,'wmo code');
    if(visibility===null)open.fog=true;
    if(code===null)open.storm=true;
    const late={wind:onlyOld('gfs_global','ecmwf_ifs025','wind_speed_10m',t,'kn'),gust:onlyOld('gfs_global','ecmwf_ifs025','wind_gusts_10m',t,'kn'),sea:onlyOld('ncep_gfswave016','ecmwf_wam','wave_height',t,'ft')};
    if(needed.some(k=>late[k])){old=true;issues.push(`Forecast run is over ${FORECAST_AGE.holdHours} hours old`);}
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
  const status=plain?'numbers only':above?'above limits':issues.length?'unverified':'within limits';
  // Earliest real hour wins; ties take the greater height, then period, then model id. Raw values decide, rounded values only display.
  const first=[...swell].sort((a,b)=>a.t-b.t||b.height-a.height||b.period-a.period||(a.model<b.model?-1:a.model>b.model?1:0))[0];
  const hazards=[...first?[`Long-period swell (${Number(first.height.toFixed(1))} ft at ${Math.round(first.period)} s) at ${hourWords(localHour(first.t,region.timezone))}; surge${trip.travel_mode==='shore'?'':' and entrance'} conditions need a separate check.`]:[],...bar.notes];
  // What was not looked at, once some of the trip was.
  const notes=unchecked.length===times.length?[]:[...open.fog?['Fog not checked']:[],...open.storm?['Thunderstorms not checked']:[],...open.period?['Swell period not reported']:[],
    ...open.chop&&values.chop!==null?[CHOP_GAPS]:[],...longest?['Long swell: watch shallow reef']:[]];
  const season=tripRules(trip,region,rules,times,now);
  return {...unread,status,legal:season.legal,values,...(limits.chop===null?{}:{chop_limit:limits.chop}),...(notJudged.length?{not_judged:notJudged}:{}),...(legs?{legs}:{}),issues:[...new Set(issues)],checked_at:new Date(now).toISOString(),
    runs:Object.fromEntries(Object.entries(models).map(([id,m]:[string,ExternalJSON])=>[id,m.meta?.last_run_initialisation_time??null])),...(hazards.length?{hazards}:{}),
    ...(season.rules.length?{rules:season.rules}:{}),...(unchecked.length?{unchecked:hourSpans(unchecked,region.timezone)}:{}),...(notes.length?{notes}:{}),...(longest?{swell_period:longest}:{}),call:callOf(readings),...(entrance?{entrance}:{})};
}

const STOPPED='Limit checks are stopped';
/** The first sentences of the message that takes a call back because of a problem on our side. */
export const CALL_WITHDRAWN={lead:'CALL WITHDRAWN.',dont:"Don't use our earlier message about this trip.",treat:'Treat this trip as unchecked and read the NWS marine forecast.'};
/**
 * The same assessment while the safety stop stands: no "within" and no "close", in no field of it. Above a limit, or numbers only, it stays as it is. This is the
 * one place that takes them out, for the messages, the free alerts, the trip page and the app.
 */
export function withheld<A extends Assessment>(a:A):A{
  const {call}=a,within=a.status==='within limits';
  if(!within&&(!call||call.result==='above'||call.blocks.includes('numbers-only')||call.blocks.includes('stopped')))return a;
  return {...a,...within?{status:'unverified',issues:[...a.issues,STOPPED]}:{},...call?{call:{...call,result:null,blocks:[...call.blocks.filter(b=>b!=='stopped'),'stopped'],
    say:promises(call)?[SENT.cannot,...call.say.filter(s=>s.startsWith('Not judged'))]:call.say}}:{}};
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
const NAMES:Record<keyof Values,string>={wind:'wind',gust:'gusts',sea:'seas',chop:'chop'};
const listed=(keys:(keyof Values)[]):string=>{const names=keys.map(k=>NAMES[k]);return names.length>1?names.slice(0,-1).join(', ')+' and '+names.at(-1):names[0]??'';};
/** A limit left blank is named next to the answer, so "within" never speaks for it by silence. */
export function answerWords(a:Assessment,trip:AlertTrip):string{
  if(a.status==='numbers only'){
    const open=a.unchecked?`Could not check ${a.unchecked}. `:a.call?.blocks.includes('unchecked')?'Could not check this trip. ':'';
    return open+"We aren't checking your limits"+(trip.travel_mode==='kayak'?', or surf at your launch':!trip.travel_mode||trip.travel_mode==='boat'?': you set none':'');
  }
  const blank=a.not_judged??[],answer=conditionsWords(a);
  if(!blank.length)return answer;
  const judged=(Object.keys(NAMES) as (keyof Values)[]).filter(k=>!blank.includes(k)&&(k!=='chop'||a.chop_limit!==undefined)),names=listed(blank);
  return (a.status==='within limits'?answer+' for '+listed(judged):answer)+`. ${names[0]!.toUpperCase()+names.slice(1)} not judged: no limit set`;
}
/** The conditions answer in words. An hour nobody could read is named, also when another hour is over a limit. */
function conditionsWords(a:Assessment):string{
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
/** The wind, gusts and seas that an alert says (alertMessage), or null: it says none. */
export function saidNumbers(message:string):{wind:number|null;gust:number|null;sea:number|null}|null{
  const said=/^Wind (\d+\.\d kt|unavailable); gust (\d+\.\d kt|unavailable); seas (\d+\.\d ft|unavailable)/m.exec(message);
  if(!said)return null;
  const [wind,gust,sea]=said.slice(1).map(v=>v==='unavailable'?null:Number.parseFloat(v)) as [number|null,number|null,number|null];
  return {wind,gust,sea};
}
/**
 * Two alerts say the same: the same words, and no number that differs by as much as alertDecision calls news. The heading, the chop (it comes and goes) and the time of the check don't count.
 * For a message that is still on its way: what is no news beside it needs no message of its own.
 */
export function saysSame(a:string,b:string):boolean{
  const words=(message:string)=>message.split('\n').slice(1).filter(line=>!/^(Wind|Checked) /.test(line)).join('\n');
  const x=saidNumbers(a),y=saidNumbers(b);if(!x||!y||words(a)!==words(b))return false;
  return ([['wind',2],['gust',3],['sea',.5]] as const).every(([key,step])=>x[key]===y[key]||x[key]!==null&&y[key]!==null&&Math.abs(x[key]-y[key])<step);
}
export const saidChop=(message:string):number|null=>{const said=/; chop (\d+\.\d) ft\.$/m.exec(message);return said?Number(said[1]):null;};
/** What an alert said of the trip's limits, in its own words, read from the line below that ends in the window. Null: it has no such line. The trip page quotes it; when the messages change, change it here. */
export const saidResult=(message:string):{words:string;within:boolean}|null=>{const words=/^(.+)\. Window \d+:00–\d+:00 /m.exec(message)?.[1];return words?{words,within:/^within/i.test(words)}:null;};
export function alertMessage(trip:AlertTrip,region:Region,assessment:Assessment,kind:string):string{
  const value=(v:number|null,u:string,none='unavailable')=>finite(v)?v.toFixed(1)+' '+u:none;
  const point=region.forecast_points.find(p=>p.id===trip.point),name=point?.name||trip.point,{values:v}=assessment;
  const w=planWindow(trip),legText=(assessment.legs?.depart&&w.depart?`\nDeparture at ${w.depart}: above saved limits`:'')+(assessment.legs?.return&&w.return_by?`\nReturn by ${w.return_by}: above saved limits`:'');
  const heading=kind==='retraction'?(assessment.status==='unverified'?'Can no longer be confirmed':'No longer within saved limits'):kind==='final'?'Day-before assessment':kind==='missed-final'?'Missed day-before assessment':kind==='initial'?'Saved-trip assessment':'Trip update';
  const verdict=assessment.status!=='within limits'&&assessment.status!=='above limits'?[]:[(assessment.status==='within limits'?'Within':'Above')+' your numerical preferences; this does not evaluate route, entrance or catch success.'];
  return `${heading} · ${trip.date} · ${name}\n`
    +(kind==='retraction'&&assessment.issues.includes(STOPPED)?Object.values(CALL_WITHDRAWN).join(' ')+'\n':'')
    +holdWords(assessment,region.timezone)
    // A season that is closed or not confirmed is said first, and apart from the conditions.
    +(assessment.rules?.length?`${SEASON[assessment.legal]??'Season NOT CONFIRMED'}: ${assessment.rules.map(note=>note.replace(/\.$/,'')).join('; ')}.\n`:'')
    +`${answerWords(assessment,trip)}. Window ${trip.start_hour}:00–${trip.end_hour}:00 ${isOvernight(trip)?'the next day ':''}${region.timezone}.\n`
    +`Wind ${value(v.wind,'kt')}; gust ${value(v.gust,'kt')}; seas ${value(v.sea,'ft')}${assessment.swell_period?`, longest period ${Math.round(assessment.swell_period)} s`:''}; chop ${value(v.chop,'ft','not reported')}.\n`
    +(assessment.hazards??[]).map(note=>`Hazard note: ${note}\n`).join('')
    +(finite(trip.boat_sea)?`Boat: ${trip.boat_name||'saved boat'} · chop limit ${(assessment.chop_limit??tripChopLimit(trip)).toFixed(1)} ft for this boat.\n`:'')
    +(assessment.notes?.length?assessment.notes.join('. ')+'.\n':'')
    +`${[...assessment.issues,...verdict].join('; ')}\nRules: ${assessment.legal}. Recheck current marine${trip.travel_mode==='shore'?' and species':', species and entrance'} conditions before departure.\n`
    +`Checked ${assessment.checked_at}. NOAA/ECMWF run times: ${Object.entries(assessment.runs||{}).map(([k,t])=>k+' '+(t?new Date(t*1000).toISOString():'unavailable')).join('; ')}\n`
    +`https://forecast.weather.gov/MapClick.php?TextType=2&zoneid=${(region.contexts?.[point?.context??'']?.marine_zones||region.marine_zones)[point?.offshore?'offshore':'coastal']}\n${region.harbor.information_url}${legText}`;
}
