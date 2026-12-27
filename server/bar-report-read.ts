// Fetches the Coast Guard's bar reports and keeps the Morro Bay state in D1 (bar_reports). The rules are in server/bar-report.ts.
import {nextBarState,readBars,restrictionTimes} from './bar-report.ts';
import type {BarRead,BarState} from './bar-report.ts';
import {db} from './http.ts';
import type {Env} from './env.ts';

/** NWS Portland's Local Bar Observations, the file behind https://www.weather.gov/pqr/allbars. US Government work, public domain. */
export const BAR_REPORT_URL='https://www.weather.gov/source/pqr/barcams/AllBars.xml';
const BAR='morro-bay',MAX_LENGTH=1000000;

interface BarRow {report:string|null; restriction:string|null; missing:number; read_at:string; restriction_since:number|null; restriction_seen:number|null; restriction_past:string|null}
async function load(env:Env):Promise<BarState|null>{
  const row=await db(env).prepare('SELECT report,restriction,missing,read_at,restriction_since,restriction_seen,restriction_past FROM bar_reports WHERE bar=?').bind(BAR).first<BarRow>();
  return row&&{report:JSON.parse(row.report??'null'),restriction:JSON.parse(row.restriction??'null'),missing:row.missing===1,readAt:Date.parse(row.read_at),since:row.restriction_since,seen:row.restriction_seen,...row.restriction_past?{past:JSON.parse(row.restriction_past)}:{}};
}
const failed=(what:string,error:unknown)=>console.error(what,{reason:String((error as Error).message).slice(0,200)});
/** What is stored now. Null when nothing was ever read, or it can't be: both hold a Morro Bay trip. */
export async function storedBarState(env:Env):Promise<BarState|null>{
  try{return await load(env);}catch(error){failed('Bar report state unavailable',error);return null;}
}
async function fetchBars(now:number):Promise<BarRead|null>{
  try{
    const response=await fetch(BAR_REPORT_URL,{signal:AbortSignal.timeout(18000),redirect:'manual',headers:{'User-Agent':'SkipperCast-worker (+https://skippercast.com)'}});
    if(!response.ok)throw Error('HTTP '+response.status);
    const text=await response.text();if(text.length>MAX_LENGTH)throw Error('file too large');
    const read=readBars(text,now);if(!read)throw Error('not the bar report file');
    return read;
  }catch(error){failed('Bar report file unavailable',error);return null;}
}
/**
 * One read on the clock: call it once each time trips are checked, before them. Fetches the file, applies the rules and stores the result; never throws.
 * A failed fetch writes nothing, and a file without our entry keeps `readAt`, so that stays at the last entry that came. Of two overlapping calls, only the first to write counts.
 */
export async function refreshBarReport(env:Env,now=Date.now()):Promise<BarState|null>{
  try{
    const read=await fetchBars(now),state=await load(env);
    if(!read)return state;
    const next=nextBarState(state,read,now),json=(v:unknown)=>v===null?null:JSON.stringify(v);
    if(!next)return null;
    const times=restrictionTimes(state,next,now),written=await db(env).prepare('INSERT INTO bar_reports(bar,report,restriction,missing,read_at,restriction_since,restriction_seen,restriction_past) VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(bar) DO UPDATE SET report=excluded.report,restriction=excluded.restriction,missing=excluded.missing,read_at=excluded.read_at,restriction_since=excluded.restriction_since,restriction_seen=excluded.restriction_seen,restriction_past=excluded.restriction_past WHERE bar_reports.read_at IS ?')
      .bind(BAR,json(next.report),json(next.restriction),next.missing?1:0,new Date(next.readAt).toISOString(),times.since,times.seen,json(times.past??null),state?new Date(state.readAt).toISOString():null).run();
    return written.meta.changes?{...next,...times}:await load(env);
  }catch(error){failed('Bar report could not be stored',error);return null;}
}
