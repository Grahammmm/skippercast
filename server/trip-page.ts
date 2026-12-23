// The trip page's data (GET /t/{id}, PRODUCT 15.1): what a saved trip's page may say, the page's own id and the owner's cancel.
// Reading it writes nothing and asks NWS nothing: the alerts and the bar report are what the 15-minute checks last kept.
import {answerWords,dateInZone,finite,saidResult,tripTimes,withheld} from './alert-policy.ts';
import type {Assessment,SeenHour} from './alert-policy.ts';
import {assess,hoursAhead,tripSpan,WATCH_MS} from './trips.ts';
import type {Checked} from './trips.ts';
import {hasNumber,readKept,warningsOf} from './trip-kept.ts';
import type {KeptHour,Warning} from './trip-kept.ts';
import {marineZone,storedZones} from './trip-zones.ts';
import {hourNames} from './trip-message.ts';
import type {Found} from './trip-message.ts';
import {callWords,promises} from './trip-call.ts';
import {safetyStop} from './trip-safety.ts';
import {plugs} from './trip-plugs.ts';
import {storedBarState} from './bar-report-read.ts';
import {entranceLine} from './bar-report.ts';
import {readFeed} from './feeds.ts';
import {db,hash} from './http.ts';
import {deployment,regionById} from './config.ts';
import {sourceStation,stationClock} from '../web/station-label.ts';
import {shortDate} from './advisor/pages/render.ts';
import {FT_PER_M,KN_PER_MS} from './units.js';
import {TRIP_COPY} from '../web/trip-page-copy.ts';
import type {Env} from './env.ts';
import type {ExternalJSON,ForecastPoint,Region,TripRow} from './types.ts';

/** Every region the watch covers is on this clock, and the page closes by it. */
const PACIFIC='America/Los_Angeles';
const HOUR=3600000;
/** 96 random bits, 16 characters: nobody can count up or guess one, and it still fits a text. */
export const PAGE_ID=/^[A-Za-z0-9_-]{16}$/;
const newPageId=():string=>btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(12)))).replaceAll('+','-').replaceAll('/','_');

/** The link a message carries (K-08). The id is made the first time it is asked for and then kept. Null: no such trip. */
export async function tripPageLink(env:Env,tripId:string):Promise<string|null>{
  const row=await db(env).prepare('UPDATE trips SET page_id=COALESCE(page_id,?) WHERE id=? RETURNING page_id').bind(newPageId(),tripId).first<{page_id:string}>();
  return row?pageAddress(row.page_id):null;
}
export const pageAddress=(pageId:string):string=>`${deployment.public_origin}/t/${pageId}`;

const plusDays=(date:string,n:number):string=>new Date(Date.parse(date+'T12:00:00Z')+n*86400000).toISOString().slice(0,10);
/** The last day the page is open: the day after the trip. A return at or before the launch hour is the next day, so that trip ends a day later. */
export const lastOpenDay=(trip:Pick<TripRow,'date'|'start_hour'|'end_hour'>):string=>plusDays(trip.date,trip.end_hour<=trip.start_hour?2:1);

/** The trip behind a page id, while its page is open. A wrong, closed and deleted id are all null. */
export async function pageTrip(env:Env,id:string,now:number):Promise<{trip:TripRow;region:Region}|null>{
  if(!PAGE_ID.test(id))return null;
  const trip=await db(env).prepare('SELECT * FROM trips WHERE page_id=?').bind(id).first<TripRow>();
  if(!trip||dateInZone(now,PACIFIC)>lastOpenDay(trip))return null;
  const region=regionById(trip.region);
  return region?{trip,region}:null;
}

const NOT_OWN_BOAT=new Set(['kayak','shore','dive','charter']);
/** Numbers and warnings, never a result: kayak, shore, dive or charter, or a trip with no wind, gust or sea limit. */
export const numbersOnly=(trip:TripRow):boolean=>NOT_OWN_BOAT.has(trip.travel_mode??'')||[trip.wind_limit,trip.gust_limit,trip.sea_limit].every(limit=>!finite(limit));

export interface BuoyReading {name:string;at:number;seas:number|null;period:number|null;wind:number|null;gust:number|null;water:number|null}
/** The newest reading of the buoy nearest the trip's water, from the live conditions feed. Null: none can be read. */
export async function buoyReading(region:Region,point:ForecastPoint|undefined,now:number):Promise<BuoyReading|null>{
  const stations=region.contexts?.[point?.context??'']?.stations??region.stations,buoy=stations?.nearshore_buoy;
  if(!buoy||!region.conditions_feed)return null;
  const live=await readFeed(region.conditions_feed).catch(()=>null) as ExternalJSON;
  if(live?.region_id!==region.id||live.schema_version!==1)return null;
  const source=live.sources?.[`buoy-${buoy}`]??(buoy===region.stations?.nearshore_buoy?live.sources?.diablo:undefined),data=source?.data,station=sourceStation(source,data?.station);
  if(!station||data?.station!==station.id||station.id!==buoy&&station.backupFor!==buoy||!Array.isArray(data.observations))return null;
  const units=data.units??{},number=(v:unknown,unit:string,name:string)=>units[name]===unit&&finite(v)&&v>=0?v:null;
  let best:BuoyReading|null=null;
  for(const row of data.observations){
    const at=stationClock(row?.time);
    if(!Number.isFinite(at)||at>now+5*60000||best&&at<=best.at)continue;
    const seas=number(row.WVHT,'m','WVHT'),wind=number(row.WSPD,'m/s','WSPD');
    if(seas===null&&wind===null)continue;
    const gust=number(row.GST,'m/s','GST'),water=number(row.WTMP,'degC','WTMP');
    best={name:station.backupFor?station.id:stations?.nearshore_buoy_name??station.id,at,seas:seas===null?null:seas*FT_PER_M,period:number(row.DPD,'sec','DPD'),
      wind:wind===null?null:wind*KN_PER_MS,gust:gust===null?null:gust*KN_PER_MS,water:water===null?null:water*1.8+32};
  }
  return best;
}

const moment=(v:unknown):number|null=>typeof v==='string'&&Number.isFinite(Date.parse(v))?Date.parse(v):null;

/** `early`: more than 72 hours before launch, so nothing is checked yet. `over`: the trip has ended. */
export type PageState='early'|'watching'|'over'|'stopped';
export interface TripPageData {
  state:PageState; date:string; launch:number|null; end:number|null; overnight:boolean; zone:string; water:string; area:string; marineZone:string;
  /** The last check. Null: none, or stopped. */
  checkedAt:number|null; mode:string|null; numbersOnly:boolean;
  /** As checked now. Null once the trip is over or stopped. `entrance` and `heldForAll` are the same whatever the boat and the limits are. */
  now:{assessment:Checked;/** Its answer as a message sent now would word it. */ words:string;hours:SeenHour[];warnings:Warning[];alertsRead:boolean;forecastRead:boolean;entrance:Assessment['entrance']|null;/** No boat and no limits could be called "within". */ heldForAll:boolean}|null;
  /** Once the trip is over: what was kept of its hours while it was out, and the hours nothing was kept of. The same whatever the boat and the limits are. */
  kept:{hours:KeptHour[];missing:number[];warnings:Warning[];alertsRead:boolean}|null;
  /** The last message that reached someone. */ told:Told|null; buoy:BuoyReading|null; reviewedAt:number|null; withdrawn:boolean;
  /** The safety stop stands: no "within" and no "close", not of now and not of a message from before. */ halted:boolean;
}
const parse=(text:string|null):Checked|null=>{try{const value=JSON.parse(text??'null');return value&&typeof value==='object'?value:null;}catch{return null;}};
const WITHIN=new Set(['within','within-until']);
/** What a message said of the limits, in its own words, and when it went out. `schedule`: a member's message (server/trip-members.ts), which has other words. */
export interface Told {words:string;within:boolean;/** It said "within" or "close". */ promised:boolean;at:number;schedule?:true}
const memberWords=(found:Pick<Found,'assessment'>&{warningsOnly?:boolean},zone:string):string=>callWords(found.warningsOnly?{...found.assessment.call,blocks:['numbers-only']}:found.assessment.call,hourNames(zone)).join('. ');
/** The last message to a member that arrived. Without members there are none. */
async function lastToMember(env:Env,trip:TripRow,zone:string):Promise<Told|null>{
  const row=plugs.memberOf&&await db(env).prepare("SELECT at,found FROM trip_message WHERE trip_id=? AND owner=? AND kind NOT IN ('missed','stopped') AND 'accepted' IN (push,email,text) ORDER BY at DESC,rowid DESC LIMIT 1").bind(trip.id,trip.owner).first<{at:number;found:string}>();
  if(!row)return null;
  const found=JSON.parse(row.found);return {words:memberWords(found,zone),within:!found.warningsOnly&&WITHIN.has(found.assessment.call.result??''),promised:!found.warningsOnly&&promises(found.assessment.call),at:row.at,schedule:true};
}
/** SQL: when the event `e`, that reached someone, went out: pushed, or in the app. One that nobody was pushed went out when it was put in the app, not when it was read. */
export const WENT_OUT="CASE WHEN e.status='in-app' OR e.status='read' AND NOT EXISTS (SELECT 1 FROM delivery_receipts r WHERE r.event_id=e.id AND r.status='accepted') THEN e.created_at ELSE COALESCE(e.delivered_at,e.created_at) END";
/** The last message that reached someone. */
async function lastTold(env:Env,trip:TripRow,zone:string):Promise<Told|null>{
  const row=await db(env).prepare("SELECT message,"+WENT_OUT+" AS went_out FROM alert_events e WHERE owner=? AND trip_id=? AND kind<>'stopped' AND status IN ('delivered','read','in-app') ORDER BY went_out DESC,created_at DESC,rowid DESC LIMIT 1")
    .bind(trip.owner,trip.id).first<{message:string;went_out:string}>(),said=row&&saidResult(row.message);
  const free=said?{...said,promised:said.within,at:Date.parse(row.went_out)}:null,member=await lastToMember(env,trip,zone);
  return member&&(!free||member.at>=free.at)?member:free;
}
/** When the trip ends, epoch ms. A date that has no such hour ends with its day. */
const tripEnd=(trip:TripRow,zone:string,now:number):number=>tripSpan(trip,zone)?.end??(dateInZone(now,zone)>trip.date?0:now);

export async function pageData(env:Env,trip:TripRow,region:Region,now:number):Promise<TripPageData>{
  const point=region.forecast_points.find(p=>p.id===trip.point),span=tripSpan(trip,region.timezone),stored=parse(trip.last_assessment);
  const state:PageState=!trip.enabled?'stopped':now>tripEnd(trip,region.timezone,now)?'over':span&&now<span.launch-WATCH_MS?'early':'watching';
  const data:TripPageData={state,date:trip.date,launch:span?.launch??null,end:span?.end??null,overnight:trip.end_hour<=trip.start_hour,zone:region.timezone,
    water:point?.name??region.name??region.id,area:region.name??region.id,marineZone:marineZone(region,point),checkedAt:null,mode:trip.travel_mode,numbersOnly:numbersOnly(trip),
    now:null,kept:null,told:null,buoy:null,reviewedAt:null,withdrawn:false,halted:false};
  if(state==='stopped')return data;
  // Asked last, once everything else has been read: a stop that opens while the forecast is on its way still counts.
  const halt=async()=>{data.halted=await safetyStop(env)!==null;if(data.halted&&data.told?.promised)data.told=null;};
  // Without a result there is nothing to compare a message with.
  [data.buoy,data.told]=await Promise.all([buoyReading(region,point,now),data.numbersOnly||state==='early'?null:lastTold(env,trip,region.timezone)]);
  if(state==='over'){
    await halt();
    const kept=readKept(trip.page_kept),times=tripTimes(trip,region.timezone),hours=(kept?.hours??[]).filter(h=>times.includes(h.t)&&hasNumber(h));
    data.checkedAt=kept?.at??null;
    data.kept={hours,missing:times.filter(t=>!hours.some(h=>h.t===t)),warnings:kept?.warnings??[],alertsRead:kept?.read??false};
    return data;
  }
  const read=(url:string)=>readFeed(url).catch(()=>null) as Promise<ExternalJSON>;
  const [intel,daily,zones,bar]=await Promise.all([read(region.intelligence_feed),read(region.daily_feed),storedZones(env,region,point,trip.travel_mode,now),region.id==='morro-bay'?storedBarState(env):null]);
  await halt();
  // Once out, only the hours still ahead, as the checks judge them.
  const judged=span&&now>=span.launch?hoursAhead(trip,now):trip,hours:SeenHour[]=[];
  const judgement=assess(judged,region,intel,daily,zones,bar,stored,now,hours),assessment=data.halted?withheld(judgement):judgement;
  const times=tripTimes(judged,region.timezone);
  const warnings=warningsOf(zones.alerts,times);
  data.checkedAt=zones.readAt;
  data.reviewedAt=moment(daily?.regulations?.reviewed_at);
  // A shore trip never gets entrance lines.
  if(trip.travel_mode==='shore')delete assessment.entrance;
  // The line for a boat of no known length, and what holds even the longest one: what this boat's length does to it is part of the result.
  const entrance=assessment.entrance?{...entranceLine(bar,null,now),estimate:assessment.entrance.estimate}:null;
  const heldForAll=data.halted||warnings.length>0||zones.unread||!hours.length||hours.some(h=>h.wind===null&&h.gust===null&&h.sea===null)
    ||entrance!==null&&(entrance.estimate.hazardous!==null||entranceLine(bar,Infinity,now).blocks);
  data.now={assessment,words:data.told?.schedule?memberWords({assessment:assessment as Found['assessment']},region.timezone):answerWords(assessment,trip),hours,warnings,alertsRead:!zones.unread,
    forecastRead:hours.some(h=>h.wind!==null||h.gust!==null||h.sea!==null),
    entrance,heldForAll};
  // While the stop stands the page says it for every trip alike.
  if(state==='watching'&&!data.halted&&!WITHIN.has(assessment.call?.result??'')){
    data.withdrawn=data.told?.within
      ||Boolean(await db(env).prepare("SELECT 1 AS x FROM alert_events WHERE trip_id=? AND kind='retraction' AND status IN ('delivered','read','in-app') LIMIT 1").bind(trip.id).first());
  }
  return data;
}

/** SQL: the trip is switched on and has not ended. */
const STILL_WATCHED='id=? AND owner=? AND enabled=1 AND ?<=?';
const stillWatched=(trip:TripRow,now:number)=>[trip.id,trip.owner,now,tripEnd(trip,regionById(trip.region)?.timezone??PACIFIC,now)];
/**
 * The record of a watch that was stopped before the trip ended: an alert event of kind `stopped`, still `pending`. K-08 sends it by push
 * and email. It goes in the same batch as whatever stops the watch, before it, and writes nothing for a trip that is over or already stopped.
 */
export async function stoppedRecord(env:Env,trip:TripRow,now:number):Promise<D1PreparedStatement>{
  const region=regionById(trip.region);
  const hour=(h:number)=>TRIP_COPY.en.clock(h,0).replace(' ','');
  const water=region?.forecast_points.find(p=>p.id===trip.point)?.name??trip.point;
  // "Off Avila" carries the word itself.
  const message=`We've stopped watching ${shortDate(trip.date,'en')}, off ${water.replace(/^off /i,'')}, ${hour(trip.start_hour)}-${hour(trip.end_hour)}.`;
  return db(env).prepare("INSERT OR IGNORE INTO alert_events(id,trip_id,owner,kind,message,created_at) SELECT ?,id,owner,'stopped',?,? FROM trips WHERE "+STILL_WATCHED)
    .bind(await hash(trip.id+':stopped'),message,new Date(now).toISOString(),...stillWatched(trip,now));
}

/** The owner stops the watch (the page's cancel, and K-08's confirm link). The trip is kept. One that has ended stays as it is. */
export async function stopWatching(env:Env,trip:TripRow,now:number):Promise<void>{
  await db(env).batch([await stoppedRecord(env,trip,now),db(env).prepare("UPDATE trips SET enabled=0,status='cancelled',updated_at=? WHERE "+STILL_WATCHED).bind(new Date(now).toISOString(),...stillWatched(trip,now))]);
}
