// The small forecast files of the trip checks: what the checks read of a region's two published feeds, and nothing else. The jobs that publish
// the feeds write them beside the whole files (scripts/trip_feeds.mjs); server/trip-feed-read.ts reads them. Pure, so both sides share it.
//
// A field the checks start to read has to be added here. tests/test_trip_feed.mjs finds one that was forgotten.
import type {ExternalJSON} from './types.ts';

/** Another number is another shape: the checks then read the whole file until the jobs have written the new one. */
export const TRIP_FEED_VERSION=1;
/** What is copied of each model's hours. */
const HOURS:Readonly<Record<string,readonly string[]>>={
  gfs_global:['wind_speed_10m','wind_gusts_10m','wind_direction_10m','visibility','weather_code'],
  ecmwf_ifs025:['wind_speed_10m','wind_gusts_10m','weather_code'],
  ncep_gfswave016:['wave_height','wave_period','swell_wave_height','swell_wave_period','wind_wave_height'],
  ecmwf_wam:['wave_height','wave_period'],
};
const STAMPS=['schema_version','region_id','run_id','generated_at','completed_at','published_at'];
const POINT=/^[a-z0-9][a-z0-9-]{0,63}$/;

type Row=Record<string,ExternalJSON>;
const record=(v:unknown):v is Row=>!!v&&typeof v==='object'&&!Array.isArray(v);
/** These keys, where they are there: a missing value stays missing. Anything but an object is passed on as it is. */
const pick=(v:ExternalJSON,keys:readonly string[]):ExternalJSON=>record(v)?Object.fromEntries(keys.filter(k=>Object.hasOwn(v,k)).map(k=>[k,v[k]])):v;
/** `change` on every value of an object, or every row of a list. */
const each=(v:ExternalJSON,change:(value:ExternalJSON)=>ExternalJSON):ExternalJSON=>Array.isArray(v)?v.map(change):record(v)?Object.fromEntries(Object.entries(v).map(([k,x])=>[k,change(x)])):v;
/** The object with one of its values changed, if it has it. */
const within=(v:ExternalJSON,key:string,change:(value:ExternalJSON)=>ExternalJSON):ExternalJSON=>record(v)&&Object.hasOwn(v,key)?{...v,[key]:change(v[key])}:v;

/** `intelligence.json` -> `intelligence-trips.json`, or that of one forecast point. */
export const smallName=(whole:string,point=''):string=>whole.replace(/\.json$/,`-trips${point&&'-'+point}.json`);

/**
 * The regional forecast: one file with the run and the sources, and one for each forecast point with its hours. `of` is the SHA-256 of the whole file,
 * `digest` the caller's SHA-256. Throws when the feed is not one the checks could use.
 */
export function smallForecast(whole:ExternalJSON,of:string,digest:(text:string)=>string):{head:Row;points:Map<string,Row>}{
  const asked=whole?.forecast?.requested_points,models=whole?.forecast?.models;
  if(!Array.isArray(asked)||!record(models))throw Error('The forecast has no points or no models');
  const points=new Map<string,Row>(),parts:Record<string,string>={};
  for(const [i,row] of asked.entries()){
    const id=row?.[0];
    if(typeof id!=='string'||!POINT.test(id)||points.has(id))throw Error('A forecast point has no usable name');
    // The four models mostly share one list of hours, so each list is written once.
    const times:unknown[]=[],texts:string[]=[],data:Row={};
    for(const [model,fields] of Object.entries(HOURS)){
      const at=models[model]?.data?.[i];if(at===undefined)continue;
      data[model]=within(within(pick(at,['hourly_units','hourly']),'hourly_units',units=>pick(units,['time',...fields])),'hourly',hourly=>within(pick(hourly,['time',...fields]),'time',time=>{
        const text=JSON.stringify(time);if(!texts.includes(text)){texts.push(text);times.push(time);}
        return texts.indexOf(text);
      }));
    }
    const hours={times,models:data};
    parts[id]=digest(JSON.stringify(hours));
    points.set(id,{part:parts[id],...hours});
  }
  const sources=whole.sources,used=Object.keys(HOURS).map(model=>'model-'+model);
  return {points,head:{version:TRIP_FEED_VERSION,of,...pick(whole,STAMPS),sources:each(pick(sources,used),source=>pick(source,['status'])),
    forecast:{requested_points:asked,models:each(models,model=>within(pick(model,['error','meta']),'meta',meta=>pick(meta,['last_run_initialisation_time','data_end_time'])))},parts}};
}

/** The forecast in the shape of the whole file, with the hours of the points that were read. Any other point has no hours: "could not check", never calm. */
export function forecastFrom(head:ExternalJSON,read:ReadonlyMap<string,ExternalJSON>):ExternalJSON{
  const asked:ExternalJSON[]=head.forecast.requested_points;
  return {...head,forecast:{...head.forecast,models:Object.fromEntries(Object.entries(head.forecast.models as Row).map(([id,model])=>[id,record(model)?{...model,data:asked.map(([point])=>{
    const hours=read.get(point);
    return within(hours?.models?.[id],'hourly',hourly=>within(hourly,'time',time=>hours.times[time]));
  })}:model]))}};
}

/** The daily file: the season rules with their source checks, and the tides. */
export function smallDaily(whole:ExternalJSON,of:string):Row{
  if(!record(whole))throw Error('The daily feed is not an object');
  const window=['start','end','restriction','requires_opening_review','start_at'];
  const rules=pick(whole.regulations,['valid_from','valid_through','reviewed_at','species','checks','sources']);
  return {version:TRIP_FEED_VERSION,of,...pick(whole,STAMPS),
    sources:within(pick(whole.sources,['tides']),'tides',tides=>within(pick(tides,['status','data']),'data',data=>within(pick(data,['predictions']),'predictions',list=>each(list,row=>pick(row,['time','height_ft','type']))))),
    regulations:within(within(within(rules,'species',list=>each(list,p=>within(pick(p,['windows','source_ids']),'windows',windows=>each(windows,w=>pick(w,window))))),
      'checks',list=>each(list,c=>pick(c,['status','source_status','content_sha256','data_retrieved_at']))),'sources',list=>each(list,s=>pick(s,['approved_content_sha256'])))};
}
