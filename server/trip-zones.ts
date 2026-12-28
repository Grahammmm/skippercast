// The NWS alerts of a saved trip's zones, read each time trips are checked. The last full reading of a zone is kept in D1 (job_state),
// so one failed request is not an unread zone. A zone not read for an hour is, and then the trip could not be checked: never "no warning".
import {landZones,regionalReads} from '../release/rebuild-a/server/worker/regions.mjs';
import {readFeed} from './feeds.ts';
import {db} from './http.ts';
import type {Env} from './env.ts';
import type {ExternalJSON,ForecastPoint,Region} from './types.ts';

/** These go in from the beach, so its land zones are theirs too. A boat, and a trip saved without an answer, has its marine zones only. */
const FROM_THE_BEACH=new Set<string|null|undefined>(['kayak','shore','dive']);

/** `alerts`: every notice known, also from a reading that is old or not complete. `unread`: no full reading in the last hour. */
export interface ZoneReading {alerts:ExternalJSON[]; unread:boolean; now?:boolean; /** Of each zone, what was read when: `zoneLog`. */ logs?:ZoneRead[][]}
/** Full readings that all said the same, from the first to the last of them, epoch ms. Never more than ZONE_MEMORY_MS between two. */
export interface ZoneRead {from:number; to:number; alerts:ExternalJSON[]}
/** Parsed public inputs, shared by the trips of one check run (or queue batch). */
export type FeedCache=Map<string,Promise<ExternalJSON>>;
const KEY='nws_alerts.',LOG='nws_log.',/* What the answers since the last full one listed that said themselves that there is more. */ HALF='nws_half.',ALERTS='https://api.weather.gov/alerts/active?zone=';
/** An hour, less the five minutes readFeed may hold an answer. */
export const ZONE_MEMORY_MS=55*60000;
/** The log of a zone goes back this far, and holds no more readings than this that differ. */
const LOG_MS=48*3600000,LOG_MOST=60;
/** One full reading more in the log of its zone, oldest first (trip-safety.ts asks it what was in force at a launch). It goes in the batch that keeps the reading, so it costs no query. */
const zoneLog=(env:Env,zone:string,at:number,alerts:ExternalJSON[]):D1PreparedStatement=>db(env).prepare(`INSERT INTO job_state(key,value,updated_at) VALUES(?,json_array(json(?)),?)
  ON CONFLICT(key) DO UPDATE SET value=CASE WHEN json_extract(job_state.value,'$[#-1].alerts')=json_extract(excluded.value,'$[0].alerts') AND json_extract(excluded.value,'$[0].to')-json_extract(job_state.value,'$[#-1].to')<${ZONE_MEMORY_MS}
      THEN json_set(job_state.value,'$[#-1].to',json_extract(excluded.value,'$[0].to'))
      ELSE json_insert(CASE WHEN json_array_length(job_state.value)>=${LOG_MOST} OR json_extract(excluded.value,'$[0].to')-json_extract(job_state.value,'$[0].to')>${LOG_MS} THEN json_remove(job_state.value,'$[0]') ELSE job_state.value END,'$[#]',json(json_extract(excluded.value,'$[0]'))) END,
    updated_at=excluded.updated_at WHERE excluded.updated_at>job_state.updated_at`).bind(LOG+zone,JSON.stringify({from:at,to:at,alerts}),new Date(at).toISOString());

/**
 * Each notice with the time it was issued. A source that has none: the time we first read a notice of that name on this zone, kept with it from then on. A time
 * that is there and can't be read stays as it is: nobody knows how old that notice is.
 */
const dated=(alerts:ExternalJSON[],kept:ExternalJSON[],at:number):ExternalJSON[]=>alerts.map(a=>!a||a.sent!=null?a
  :{...a,sent:kept.filter(k=>k?.event===a.event&&Number.isFinite(Date.parse(k.sent))).map(k=>k.sent as string).sort((a,b)=>Date.parse(a)-Date.parse(b))[0]??new Date(at).toISOString()});
interface Row {key:string; value:string; updated_at:string}
/** Half an answer is added to the halves since the last full one: what one of them listed stands until a full one doesn't have it. */
const halfNote=(env:Env,zone:string,alerts:ExternalJSON[],now:number):D1PreparedStatement=>db(env).prepare(`INSERT INTO job_state(key,value,updated_at) VALUES(?,?,?)
  ON CONFLICT(key) DO UPDATE SET value=CASE WHEN job_state.updated_at>COALESCE((SELECT f.updated_at FROM job_state f WHERE f.key=?),'')
      THEN (SELECT json_group_array(json(value)) FROM (SELECT value FROM json_each(job_state.value) UNION SELECT value FROM json_each(excluded.value))) ELSE excluded.value END,
    updated_at=MAX(job_state.updated_at,excluded.updated_at)`).bind(HALF+zone,JSON.stringify(alerts),new Date(now).toISOString(),KEY+zone);
/** What is kept of a zone, and when it was last read in full (NaN: not since NWS said that there is more, or never). Half an answer that is newer than the full one adds to it. */
function known(zone:string,rows:Row[]):{alerts:ExternalJSON[];at:number}{
  const full=rows.find(r=>r.key===KEY+zone),half=rows.find(r=>r.key===HALF+zone),newer=half&&!(Date.parse(half.updated_at)<=Date.parse(full?.updated_at??''))?half:null;
  const before:ExternalJSON[]=JSON.parse(full?.value??'[]');
  return {alerts:[...before,...newer?dated(JSON.parse(newer.value),before,Date.parse(newer.updated_at)):[]],at:newer||!full?NaN:Date.parse(full.updated_at)};
}
/** The zone as read now (`at` null: not read, or not in full), with what is kept of it when that is not enough. */
async function settle(env:Env,zone:string,at:number|null,alerts:ExternalJSON[],now:number,half:ExternalJSON[]|null=null):Promise<ZoneReading>{
  const old=()=>db(env).prepare('SELECT value,updated_at FROM job_state WHERE key=?').bind(KEY+zone).first<{value:string;updated_at:string}>();
  if(at!==null){
    if(alerts.some(a=>a&&a.sent==null))alerts=dated(alerts,JSON.parse((await old())?.value??'[]'),at);
    const [,,log]=await db(env).batch<{value:string}>([db(env).prepare('INSERT INTO job_state(key,value,updated_at) VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at WHERE excluded.updated_at>job_state.updated_at')
      .bind(KEY+zone,JSON.stringify(alerts),new Date(at).toISOString()),zoneLog(env,zone,at,alerts),db(env).prepare('SELECT value FROM job_state WHERE key=?').bind(LOG+zone)]);
    return {alerts,unread:false,now:at<=now&&now-at<=5*60000,logs:[JSON.parse(log!.results[0]!.value)]};
  }
  const kept=db(env).prepare('SELECT key,value,updated_at FROM job_state WHERE key IN (?,?,?)').bind(KEY+zone,LOG+zone,HALF+zone);
  // One call to the database either way.
  const rows=(half?(await db(env).batch<Row>([halfNote(env,zone,half,now),kept]))[1]!:await kept.all<Row>()).results;
  const {alerts:before,at:read}=known(zone,rows);
  return {alerts:[...before,...dated(alerts,before,now)],unread:!(now-read<ZONE_MEMORY_MS),logs:[JSON.parse(rows.find(r=>r.key===LOG+zone)?.value??'[]')]};
}
/** What the policy reads of a notice. One that is not an object stays, as null: it applies. */
const notice=(f:ExternalJSON)=>{
  const p=f&&typeof f==='object'&&!Array.isArray(f)?f.properties:null;
  return p&&typeof p==='object'&&!Array.isArray(p)?{event:p.event,onset:p.onset,ends:p.ends,expires:p.expires,/* When NWS issued it: trip-safety.ts. */ sent:p.sent??p.effective}:null;
};
async function marine(env:Env,zone:string,now:number):Promise<ZoneReading>{
  // An answer that goes on on another page: what it has applies, and NWS says itself that there is more, so an older full reading doesn't stand in for the rest (#5098).
  // After any other failure the last full reading counts for its hour.
  let partial:ExternalJSON[]|null=null;
  const answer=await readFeed(ALERTS+zone).catch(error=>{partial=Array.isArray(error?.partial)?error.partial:null;return null;}),features=Array.isArray(answer?.features)?answer.features as ExternalJSON[]:null;
  const listed=(features??partial??[]).map(notice);
  return partial?settle(env,zone,null,[],now,listed):settle(env,zone,features?now:null,listed,now);
}
interface LandZone {zone:string; checked:number|null; events:{name:string;from:number;until:number;expires:number}[]}
/**
 * The beach and coastal land zones of a region. The zone table, the request and the parsing are the front planner's (#4748), read as
 * server/land-alerts.ts (K-23) reads them for /map: call that once it is on main. A region the table does not know stays unread.
 */
async function land(env:Env,region:string,now:number):Promise<ZoneReading>{
  const zones=landZones.get(region)??[];
  if(!zones.length)return {alerts:[],unread:true,logs:[[]]};
  // The shared reader also asks for the forecast and the marine zones. Only the land request leaves here.
  const url=ALERTS+[...zones].sort().join(','),answers:ExternalJSON[]=[];
  // Its events leave out when NWS issued them, so that is taken from the same answer.
  const only=async(r:Request)=>{if(r.url!==url)return new Response(null,{status:503});const answer=await fetch(r);answers.push(await answer.clone().json().catch(()=>null));return answer;};
  const near=(v:unknown,seconds:number)=>typeof v==='string'&&Math.abs(Date.parse(v)/1000-seconds)<1;
  const issued=(zone:string,e:LandZone['events'][number]):string|undefined=>answers.flatMap(a=>Array.isArray(a?.features)?a.features:[]).map((f:ExternalJSON)=>f?.properties)
    .filter(p=>p?.event===e.name&&Array.isArray(p.geocode?.UGC)&&p.geocode.UGC.includes(zone)&&near(p.onset||p.effective,e.from)&&near(p.ends||p.expires,e.until)).map(p=>p.sent??p.effective).filter(v=>typeof v==='string').sort((a,b)=>Date.parse(a)-Date.parse(b))[0];
  const pack=await regionalReads({areas:[{region,zones:[],point:'',xy:[0,0]}],ports:[]},only as typeof fetch)(region).catch(()=>null) as {shore?:LandZone[]}|null;
  const iso=(seconds:number)=>new Date(seconds*1000).toISOString();
  const readings=await Promise.all(zones.map(async zone=>{
    const row=pack?.shore?.find(z=>z.zone===zone);
    return settle(env,zone,row?.checked?row.checked*1000:null,(row?.events??[]).map(e=>({event:e.name,onset:iso(e.from),ends:iso(e.until),expires:iso(e.expires),sent:issued(zone,e)})),now);
  }));
  return {alerts:readings.flatMap(r=>r.alerts),unread:readings.some(r=>r.unread),now:readings.every(r=>r.now),logs:readings.flatMap(r=>r.logs??[])};
}
/** The marine zone of a trip's water. */
export const marineZone=(region:Region,point:ForecastPoint|undefined):string=>(region.contexts?.[point?.context??'']?.marine_zones||region.marine_zones)[point?.offshore?'offshore':'coastal'];
/** A harbor's own zones, such as its bar: in the region's table, and no part of it (`contexts`) names them. From shore nobody crosses it. */
function harborZones(region:Region,mode:string|null|undefined):string[]{
  const parts=new Set(Object.values(region.contexts??{}).flatMap(part=>Object.values(part?.marine_zones??{})));
  return mode==='shore'?[]:Object.entries(region.marine_zones).filter(([name,zone])=>name!=='coastal'&&name!=='offshore'&&!parts.has(zone)).map(([,zone])=>zone);
}
/**
 * What the checks last kept of a trip's zones, for the trip page: nothing is asked of NWS and nothing is written. `readAt` is the oldest
 * of those reads, null when a zone has none. The same hour-old rule as a check decides `unread`.
 */
export async function storedZones(env:Env,region:Region,point:ForecastPoint|undefined,mode:string|null|undefined,now:number):Promise<ZoneReading&{readAt:number|null}>{
  const beach=FROM_THE_BEACH.has(mode)?landZones.get(region.id)??[]:[],zones=[marineZone(region,point),...harborZones(region,mode),...beach];
  const kept=await Promise.all(zones.map(async zone=>known(zone,(await db(env).prepare('SELECT key,value,updated_at FROM job_state WHERE key IN (?,?)').bind(KEY+zone,HALF+zone).all<Row>()).results)));
  const times=kept.map(zone=>zone.at),complete=times.every(Number.isFinite);
  return {alerts:kept.flatMap(zone=>zone.alerts),
    unread:!complete||times.some(at=>!(now-at<ZONE_MEMORY_MS))||FROM_THE_BEACH.has(mode)&&!beach.length,readAt:complete?Math.min(...times):null};
}
/** Every alert zone of one trip. A zone is read once per check run; after an error, again for the next trip. */
export async function tripZones(env:Env,region:Region,point:ForecastPoint|undefined,mode:string|null|undefined,now:number,cache:FeedCache):Promise<ZoneReading>{
  const once=(key:string,read:()=>Promise<ZoneReading>):Promise<ZoneReading>=>{if(!cache.has(key))cache.set(key,read().catch(error=>{cache.delete(key);throw error;}));return cache.get(key)!;};
  const readings=await Promise.all([...[marineZone(region,point),...harborZones(region,mode)].map(zone=>once('marine:'+zone,()=>marine(env,zone,now))),...FROM_THE_BEACH.has(mode)?[once('land:'+region.id,()=>land(env,region.id,now))]:[]]);
  return {alerts:readings.flatMap(r=>r.alerts),unread:readings.some(r=>r.unread),now:readings.every(r=>r.now),logs:readings.flatMap(r=>r.logs??[])};
}
