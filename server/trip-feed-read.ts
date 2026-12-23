// What a trip check reads of the published feeds: the small files made for it (server/trip-feed.ts), or the whole ones. JSON.parse of a region's
// whole files takes 40 to 160 ms, and the free plan gives a Worker run 10.
//
// A small file counts only when three things hold: the store says that the whole file it was made of is the one published now (by its digest,
// without reading it), its content has the SHA-256 it names, and it has the shape the checks need. Otherwise the whole file is read, as before
// there were small ones, and one line in the log says why.
import {RAW,pinnedFeeds,readFeed} from './feeds.ts';
import {hash} from './http.ts';
import {MORRO_BAY_RAMP_POINT} from './alert-policy.ts';
import {TRIP_FEED_VERSION,forecastFrom,smallName,soundDaily,soundHead,soundHours} from './trip-feed.ts';
import type {FeedCache} from './trip-zones.ts';
import type {ExternalJSON,Region} from './types.ts';

/** Why the whole file is read. `missing`: not there, or the store didn't give it. `no proof`: the whole file isn't there, or nothing tells which one is. */
type Why='missing'|'other run'|'other content'|'no proof';
type Reader=ReturnType<typeof pinnedFeeds>;
type File=Record<string,ExternalJSON>;

const once=<T extends ExternalJSON>(feeds:FeedCache,key:string,read:()=>Promise<T>):Promise<T>=>{if(!feeds.has(key))feeds.set(key,read());return feeds.get(key)! as Promise<T>;};
/** The whole feed, read once per check run; null when it can't be read. The first reason of the run is logged: the feed's name, never a trip or its point. */
const wholeFeed=(feeds:FeedCache,url:string,reason:Why):Promise<ExternalJSON>=>once(feeds,url,()=>{
  console.warn(JSON.stringify({event:'trip_feed_fallback',feed:url.slice(RAW.length),reason}));
  return readFeed(url).catch(()=>null);
});

/** One small file, when its content is what it says it is and has the shape. */
async function opened(reader:Reader,url:string,sound:(file:File)=>boolean):Promise<File|Why>{
  let file:ExternalJSON;
  try{file=await reader.read(url);}catch(error){return error instanceof SyntaxError?'other content':'missing';}
  const {sum,...content}=file??{};
  return sum===await hash(JSON.stringify(content))&&sound(content)?file:'other content';
}
/** The small file of a whole one, read once per check run. */
const smallFeed=(feeds:FeedCache,url:string,region:Region,sound:(file:File)=>boolean):Promise<{file:File;reader:Reader}|Why>=>once(feeds,'small:'+url,async()=>{
  // One reader, so the small file, its points and the digest of the whole one are all of one release.
  const reader=pinnedFeeds(),file=await opened(reader,smallName(url),sound);
  if(typeof file==='string')return file;
  if(file.version!==TRIP_FEED_VERSION||file.region_id!==region.id)return 'other content';
  const published=await reader.digest(url).catch(()=>null);
  return published===null?'no proof':file.of.includes(published)?{file,reader}:'other run';
});

/** The region's forecast with the hours this trip's check reads: those of its own water and, in the Morro Bay region, of the entrance. */
export async function tripForecast(feeds:FeedCache,region:Region,point:string):Promise<ExternalJSON>{
  const url=region.intelligence_feed,small=await smallFeed(feeds,url,region,soundHead);
  if(typeof small==='string')return wholeFeed(feeds,url,small);
  const {file,reader}=small,ids=[...new Set([point,...region.id==='morro-bay'?[MORRO_BAY_RAMP_POINT]:[]])].filter(id=>region.forecast_points.some(p=>p.id===id)),read=new Map<string,File>();
  for(const [i,hours] of (await Promise.all(ids.map(id=>once(feeds,`small:${url}:${id}`,()=>opened(reader,smallName(url,id),soundHours))))).entries()){
    if(typeof hours==='string')return wholeFeed(feeds,url,hours);
    if(hours.sum!==file.parts[ids[i]!])return wholeFeed(feeds,url,'other run');
    read.set(ids[i]!,hours);
  }
  return forecastFrom(file,read);
}

/** The region's season rules and tides. */
export async function tripDaily(feeds:FeedCache,region:Region):Promise<ExternalJSON>{
  const url=region.daily_feed,small=await smallFeed(feeds,url,region,soundDaily);
  return typeof small==='string'?wholeFeed(feeds,url,small):small.file;
}
