// What a trip check reads of the published feeds: the small files made for it (server/trip-feed.ts), or the whole ones. JSON.parse of a region's
// whole files takes 40 to 160 ms, and the free plan gives a Worker run 10.
//
// A small file counts only when it was made of the whole file that is published now. The release table names every file by its SHA-256, so that is
// known without reading the whole one. A store without releases can't tell: there a small file counts until the whole one would be out of date itself.
// Anything else (not there, not readable, of another run) and the whole file is read, as before there were small ones.
import {pinnedFeeds,readFeed} from './feeds.ts';
import {MORRO_BAY_RAMP_POINT} from './alert-policy.ts';
import {TRIP_FEED_VERSION,forecastFrom,smallName} from './trip-feed.ts';
import type {FeedCache} from './trip-zones.ts';
import type {ExternalJSON,Region} from './types.ts';

const HOUR=3600000;
/** The oldest a whole file may be: the forecast by the checks' own rule (alert-policy.ts), the daily file by catalog/feed-health.json. */
const FORECAST_HOURS=3,DAILY_HOURS=36;

const once=<T extends ExternalJSON>(feeds:FeedCache,key:string,read:()=>Promise<T>):Promise<T>=>{if(!feeds.has(key))feeds.set(key,read());return feeds.get(key)! as Promise<T>;};
/** A whole published feed, read once per check run; null when it can't be read. */
const wholeFeed=(feeds:FeedCache,url:string):Promise<ExternalJSON>=>once(feeds,url,()=>readFeed(url).catch(()=>null));

type Reader=ReturnType<typeof pinnedFeeds>;
interface Small {file:ExternalJSON;reader:Reader}
/** The small file of a whole one, read once per check run. Null: read the whole one. */
const smallFeed=(feeds:FeedCache,url:string,region:Region,hours:number,now:number):Promise<Small|null>=>once(feeds,'small:'+url,async()=>{
  try{
    // One reader, so the small file, its points and the name of the whole one are all of one release.
    const reader=pinnedFeeds(),file=await reader.read(smallName(url));
    if(file?.version!==TRIP_FEED_VERSION||file.region_id!==region.id)return null;
    const published=await reader.sha(url),age=now-Date.parse(file.completed_at);
    return (published===null?age<=hours*HOUR&&age>=-HOUR:file.of===published)?{file,reader}:null;
  }catch{return null;}
});

/** The region's forecast with the hours this trip's check reads: those of its own water and, in the Morro Bay region, of the entrance. */
export async function tripForecast(feeds:FeedCache,region:Region,point:string,now:number):Promise<ExternalJSON>{
  const url=region.intelligence_feed,small=await smallFeed(feeds,url,region,FORECAST_HOURS,now);
  if(small){
    const {file,reader}=small,ids=[...new Set([point,...region.id==='morro-bay'?[MORRO_BAY_RAMP_POINT]:[]])].filter(id=>region.forecast_points.some(p=>p.id===id));
    const read=await Promise.all(ids.map(id=>once(feeds,`small:${url}:${id}`,()=>reader.read(smallName(url,id)).then(hours=>hours?.part===file.parts?.[id]&&Array.isArray(hours?.times)&&hours.models?hours:null,()=>null))));
    if(read.every(Boolean))try{return forecastFrom(file,new Map(ids.map((id,i)=>[id,read[i]])));}catch{/* not a file this version can use */}
  }
  return wholeFeed(feeds,url);
}

/** The region's season rules and tides. */
export async function tripDaily(feeds:FeedCache,region:Region,now:number):Promise<ExternalJSON>{
  return (await smallFeed(feeds,region.daily_feed,region,DAILY_HOURS,now))?.file??wholeFeed(feeds,region.daily_feed);
}
