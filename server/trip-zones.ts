// The NWS alerts of a saved trip's zones, read each time trips are checked. The last full reading of a zone is kept in D1 (job_state),
// so one failed request is not an unread zone. A zone not read for an hour is, and then the trip could not be checked: never "no warning".
import {landZones,regionalReads} from '../release/rebuild-a/server/worker/regions.mjs';
import {readFeed} from './feeds.ts';
import {db} from './http.ts';
import type {Env} from './env.ts';
import type {ExternalJSON,ForecastPoint,Region} from './types.ts';

/** These go in from the beach, so its land zones are theirs too. A boat, and a trip saved without an answer, has its marine zone only. */
const FROM_THE_BEACH=new Set<string|null|undefined>(['kayak','shore','dive']);

/** `alerts`: every notice known, also from a reading that is old or not complete. `unread`: no full reading in the last hour. `now`: this very call read every zone in full, from an answer of the last five minutes. */
export interface ZoneReading {alerts:ExternalJSON[]; unread:boolean; now?:boolean}
/** Parsed public inputs, shared by the trips of one check run (or queue batch). */
export type FeedCache=Map<string,Promise<ExternalJSON>>;
const KEY='nws_alerts.',ALERTS='https://api.weather.gov/alerts/active?zone=';
/** An hour, less the five minutes readFeed may hold an answer. */
export const ZONE_MEMORY_MS=55*60000;
/** As long as readFeed may hold an answer; the land reader takes one of up to ten minutes, which is enough for the trip checks. */
const ANSWER_MS=5*60000;

/** The zone as read now (`at` null: not read, or not in full), with what is kept of it when that is not enough. */
async function settle(env:Env,zone:string,at:number|null,alerts:ExternalJSON[],now:number):Promise<ZoneReading>{
  if(at!==null){
    await db(env).prepare('INSERT INTO job_state(key,value,updated_at) VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at WHERE excluded.updated_at>job_state.updated_at')
      .bind(KEY+zone,JSON.stringify(alerts),new Date(at).toISOString()).run();
    return {alerts,unread:false,now:true};
  }
  const kept=await db(env).prepare('SELECT value,updated_at FROM job_state WHERE key=?').bind(KEY+zone).first<{value:string;updated_at:string}>();
  return kept?{alerts:[...JSON.parse(kept.value),...alerts],unread:!(now-Date.parse(kept.updated_at)<ZONE_MEMORY_MS)}:{alerts,unread:true};
}
/** What the policy reads of a notice. One that is not an object stays, as null: it applies. */
const notice=(f:ExternalJSON)=>{
  const p=f&&typeof f==='object'&&!Array.isArray(f)?f.properties:null;
  return p&&typeof p==='object'&&!Array.isArray(p)?{event:p.event,onset:p.onset,ends:p.ends,expires:p.expires}:null;
};
async function marine(env:Env,zone:string,now:number):Promise<ZoneReading>{
  // An answer that goes on on another page is a request that failed: what it has applies, and for the rest the last full reading counts for its hour, as after any other failure.
  const answer=await readFeed(ALERTS+zone).catch(()=>null),features=Array.isArray(answer?.features)?answer.features as ExternalJSON[]:null;
  return settle(env,zone,features&&!answer.pagination?.next?now:null,(features??[]).map(notice),now);
}
interface LandZone {zone:string; checked:number|null; events:{name:string;from:number;until:number;expires:number}[]}
/**
 * The beach and coastal land zones of a region. The zone table, the request and the parsing are the front planner's (#4748), read as
 * server/land-alerts.ts (K-23) reads them for /map: call that once it is on main. A region the table does not know stays unread.
 */
async function land(env:Env,region:string,now:number):Promise<ZoneReading>{
  const zones=landZones.get(region)??[];
  if(!zones.length)return {alerts:[],unread:true};
  // The shared reader also asks for the forecast and the marine zones. Only the land request leaves here.
  const url=ALERTS+[...zones].sort().join(','),only=(r:Request)=>r.url===url?fetch(r):Promise.resolve(new Response(null,{status:503}));
  const pack=await regionalReads({areas:[{region,zones:[],point:'',xy:[0,0]}],ports:[]},only as typeof fetch)(region).catch(()=>null) as {shore?:LandZone[]}|null;
  const iso=(seconds:number)=>new Date(seconds*1000).toISOString();
  const readings=await Promise.all(zones.map(async zone=>{
    const row=pack?.shore?.find(z=>z.zone===zone);
    const at=row?.checked?row.checked*1000:null,reading=await settle(env,zone,at,(row?.events??[]).map(e=>({event:e.name,onset:iso(e.from),ends:iso(e.until),expires:iso(e.expires)})),now);
    return {...reading,now:at!==null&&now-at<=ANSWER_MS};
  }));
  return {alerts:readings.flatMap(r=>r.alerts),unread:readings.some(r=>r.unread),now:readings.every(r=>r.now)};
}
/** The marine zone of a trip's water. */
export const marineZone=(region:Region,point:ForecastPoint|undefined):string=>(region.contexts?.[point?.context??'']?.marine_zones||region.marine_zones)[point?.offshore?'offshore':'coastal'];
/**
 * What the checks last kept of a trip's zones, for the trip page: nothing is asked of NWS and nothing is written. `readAt` is the oldest
 * of those reads, null when a zone has none. The same hour-old rule as a check decides `unread`.
 */
export async function storedZones(env:Env,region:Region,point:ForecastPoint|undefined,mode:string|null|undefined,now:number):Promise<ZoneReading&{readAt:number|null}>{
  const beach=FROM_THE_BEACH.has(mode)?landZones.get(region.id)??[]:[],zones=[marineZone(region,point),...beach];
  const kept=await Promise.all(zones.map(zone=>db(env).prepare('SELECT value,updated_at FROM job_state WHERE key=?').bind(KEY+zone).first<{value:string;updated_at:string}>()));
  const times=kept.map(row=>row?Date.parse(row.updated_at):NaN),complete=times.every(Number.isFinite);
  return {alerts:kept.flatMap(row=>row?JSON.parse(row.value):[]),
    unread:!complete||times.some(at=>!(now-at<ZONE_MEMORY_MS))||FROM_THE_BEACH.has(mode)&&!beach.length,readAt:complete?Math.min(...times):null};
}
/** Every alert zone of one trip. A zone is read once per check run; after an error, again for the next trip. */
export async function tripZones(env:Env,region:Region,point:ForecastPoint|undefined,mode:string|null|undefined,now:number,cache:FeedCache):Promise<ZoneReading>{
  const once=(key:string,read:()=>Promise<ZoneReading>):Promise<ZoneReading>=>{if(!cache.has(key))cache.set(key,read().catch(error=>{cache.delete(key);throw error;}));return cache.get(key)!;};
  const zone=marineZone(region,point);
  const readings=await Promise.all([once('marine:'+zone,()=>marine(env,zone,now)),...FROM_THE_BEACH.has(mode)?[once('land:'+region.id,()=>land(env,region.id,now))]:[]]);
  return {alerts:readings.flatMap(r=>r.alerts),unread:readings.some(r=>r.unread),now:readings.every(r=>r.now)};
}
