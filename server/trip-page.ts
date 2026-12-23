// The trip page's data (GET /t/{id}, PRODUCT 15.1): what a saved trip's page may say, the page's own id and the owner's cancel.
// Reading it writes nothing and asks NWS nothing: the alerts and the bar report are what the 15-minute checks last kept.
import {advisoryApplies,dateInZone,finite,tripHours,windowInstants} from './alert-policy.ts';
import type {SeenHour} from './alert-policy.ts';
import {assess,hoursAhead,tripSpan,WATCH_MS} from './trips.ts';
import type {Checked} from './trips.ts';
import {marineZone,storedZones} from './trip-zones.ts';
import {storedBarState} from './bar-report-read.ts';
import {says} from './bar-report.ts';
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
  return row?`${deployment.public_origin}/t/${row.page_id}`:null;
}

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
async function buoyReading(region:Region,point:ForecastPoint|undefined,now:number):Promise<BuoyReading|null>{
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

export interface Warning {event:string|null;from:number|null;until:number|null}
const moment=(v:unknown):number|null=>typeof v==='string'&&Number.isFinite(Date.parse(v))?Date.parse(v):null;

/** `early`: more than 72 hours before launch, so nothing is checked yet. `over`: the trip has ended. */
export type PageState='early'|'watching'|'over'|'stopped';
export interface TripPageData {
  state:PageState; date:string; launch:number|null; end:number|null; overnight:boolean; zone:string; water:string; area:string; marineZone:string;
  checkedAt:number|null; mode:string|null; numbersOnly:boolean;
  /** As checked now. Null once the trip is over or stopped. */ now:{assessment:Checked;hours:SeenHour[];warnings:Warning[];alertsRead:boolean;forecastRead:boolean;boatRestricted:boolean}|null;
  /** What was last sent. */ sent:Checked|null; buoy:BuoyReading|null; reviewedAt:number|null; withdrawn:boolean;
}
const parse=(text:string|null):Checked|null=>{try{const value=JSON.parse(text??'null');return value&&typeof value==='object'?value:null;}catch{return null;}};
const WITHIN=new Set(['within','within-until']);

export async function pageData(env:Env,trip:TripRow,region:Region,now:number):Promise<TripPageData>{
  const point=region.forecast_points.find(p=>p.id===trip.point),span=tripSpan(trip,region.timezone),sent=parse(trip.last_assessment);
  const state:PageState=!trip.enabled?'stopped':span&&now>span.end?'over':span&&now<span.launch-WATCH_MS?'early':'watching';
  const data:TripPageData={state,date:trip.date,launch:span?.launch??null,end:span?.end??null,overnight:trip.end_hour<=trip.start_hour,zone:region.timezone,
    water:point?.name??region.name??region.id,area:region.name??region.id,marineZone:marineZone(region,point),checkedAt:moment(sent?.checked_at),mode:trip.travel_mode,numbersOnly:numbersOnly(trip),
    now:null,sent,buoy:null,reviewedAt:null,withdrawn:false};
  if(state==='stopped')return data;
  data.buoy=await buoyReading(region,point,now);
  if(state==='over')return data;
  const read=(url:string)=>readFeed(url).catch(()=>null) as Promise<ExternalJSON>;
  const [intel,daily,zones,bar]=await Promise.all([read(region.intelligence_feed),read(region.daily_feed),storedZones(env,region,point,trip.travel_mode,now),region.id==='morro-bay'?storedBarState(env):null]);
  // Once out, only the hours still ahead, as the checks judge them.
  const judged=span&&now>=span.launch?hoursAhead(trip,region.timezone,now):trip,hours:SeenHour[]=[];
  const assessment=assess(judged,region,intel,daily,zones,bar,sent,now,hours);
  const window=tripHours(judged),times=windowInstants(trip.date,region.timezone,window.start,window.end,(judged as {from?:number}).from);
  const warnings:Warning[]=zones.alerts.filter(a=>advisoryApplies(a,times.length?times[0]!*1000:null,times.length?times.at(-1)!*1000:null))
    .map(a=>({event:typeof a?.event==='string'?a.event:null,from:moment(a?.onset),until:moment(a?.ends)??moment(a?.expires)}));
  data.checkedAt=zones.readAt;
  data.reviewedAt=moment(daily?.regulations?.reviewed_at);
  // A shore trip never gets entrance lines.
  if(trip.travel_mode==='shore')delete assessment.entrance;
  const restriction=bar?.restriction?says(bar.restriction):null;
  data.now={assessment,hours,warnings:[...new Map(warnings.map(w=>[JSON.stringify(w),w])).values()],alertsRead:!zones.unread,
    forecastRead:hours.some(h=>h.wind!==null||h.gust!==null||h.sea!==null),
    boatRestricted:assessment.entrance?.kind==='restricted'&&assessment.entrance.blocks&&typeof restriction==='object'};
  if(state==='watching'&&!WITHIN.has(assessment.call?.result??'')){
    data.withdrawn=WITHIN.has(sent?.call?.result??'')||sent?.status==='within limits'
      ||Boolean(await db(env).prepare("SELECT 1 AS x FROM alert_events WHERE trip_id=? AND kind='retraction' AND status IN ('delivered','read','in-app') LIMIT 1").bind(trip.id).first());
  }
  return data;
}

/**
 * The record of a watch that was stopped before the trip ended: an alert event of kind `stopped`, still `pending`. K-08 sends it by push
 * and email. It goes in the same batch as whatever stops the watch, and writes nothing for a trip that is over or already stopped.
 */
export async function stoppedRecord(env:Env,trip:TripRow,now:number):Promise<D1PreparedStatement|null>{
  const region=regionById(trip.region),zone=region?.timezone??PACIFIC,span=tripSpan(trip,zone);
  if(span?now>span.end:dateInZone(now,zone)>trip.date)return null;
  const hour=(h:number)=>TRIP_COPY.en.clock(h,0).replace(' ','');
  const water=region?.forecast_points.find(p=>p.id===trip.point)?.name??trip.point;
  const message=`We've stopped watching ${shortDate(trip.date,'en')}, off ${water}, ${hour(trip.start_hour)}-${hour(trip.end_hour)}.`;
  return db(env).prepare("INSERT OR IGNORE INTO alert_events(id,trip_id,owner,kind,message,created_at) SELECT ?,id,owner,'stopped',?,? FROM trips WHERE id=? AND owner=? AND enabled=1")
    .bind(await hash(trip.id+':stopped'),message,new Date(now).toISOString(),trip.id,trip.owner);
}

/** The owner stops the watch (the page's cancel, and K-08's confirm link). The trip is kept. */
export async function stopWatching(env:Env,trip:TripRow,now:number):Promise<void>{
  const record=await stoppedRecord(env,trip,now);
  await db(env).batch([...record?[record]:[],db(env).prepare("UPDATE trips SET enabled=0,status='cancelled',updated_at=? WHERE id=? AND owner=? AND enabled=1").bind(new Date(now).toISOString(),trip.id,trip.owner)]);
}
