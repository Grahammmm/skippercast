// Cover has ended, for whatever reason (K-12): every trip still ahead that was watched against its owner's limits gets one message. Here it is written down, once for each
// trip and each end, as an alert event of kind `ended`; server/trip-members.ts sends it by his ways, and the app shows it. The timer comes here every quarter hour, so an end
// that nobody was there for, midnight or a Worker that stopped, is found from the rows.
import {coverOf,limitsFrom,personOf,watchedHere} from './cover.ts';
import type {Cover} from './cover.ts';
import {coveragesOf,EXEMPT_BEFORE,EXEMPT_UNTIL,HAS_COVER,PACIFIC} from './coverage.ts';
import {dateInZone} from './alert-policy.ts';
import {regionById} from './config.ts';
import {db,hash} from './http.ts';
import {tripEnd} from './trip-page.ts';
import {tripName} from './trip-page.ts';
import {nextDay,numbersOnly} from '../web/trip-form.ts';
import type {Env} from './env.ts';
import type {TripRow} from './types.ts';

/** The sentence of the terms, and what the trip carries from now on. */
export function endedWords(trip:TripRow,after:Cover):string{
  const name=tripName(trip);
  // Where the region isn't active the free alerts go on comparing with his limits, so only the plan ends there.
  if(after==='as before')return `Your plan no longer covers ${name}. Any earlier call is withdrawn. The trip goes on with the free alerts.`;
  // His free first trip keeps the full watch without a plan. After this message he counts as told nothing, so the next one that is due brings the call.
  if(after==='first free trip')return `Your plan no longer covers ${name}. It goes on as your free first trip, and we still check it against your limits. Any earlier call is withdrawn until our next message.`;
  return `We're no longer checking your limits for ${name}. Any earlier call is withdrawn. `+(after==='unwatched'?'No more messages will come about this trip while another trip of yours is ahead.':'You still get official warnings and entrance restrictions for it, and we say when we could not check.');
}
/**
 * Writes what is missing, for one account or for all. `ask`: a check of his trips is queued, which sends it. Everybody's cover is read at once, because most of them have been told
 * already, or have nothing that ends, and must not hold up the others. `room` is asked only before something is written, so a run that has none left leaves less to the next one.
 */
export async function noteEnds(env:Env,now:number,account:string|null,room:()=>boolean=()=>true):Promise<void>{
  const d=db(env),free=now>=EXEMPT_UNTIL,from=limitsFrom(env,now);
  // The timer reads five hundred trips in a run and may have no room for all of them. The next run goes on behind the trip where this one stopped, one time with the trips
  // that nothing was ever written for first, the other time with the rest, so no trip stays behind the others for good.
  const turn=Math.floor(now/900000)%2,place='plans.ends.'+turn,kept=account===null?(await d.prepare('SELECT value FROM job_state WHERE key=?').bind(place).first<{value:string}>())?.value:undefined;
  const [behind,trip]=kept===undefined?['','']:JSON.parse(kept) as [string,string];let last:string|null=null,left=false;
  const {results}=await d.prepare(`SELECT t.*,l.at AS noted FROM trips t LEFT JOIN plan_lapse l ON l.trip_id=t.id WHERE (?1 IS NULL OR t.owner=?1) AND t.enabled=1 AND t.date>=?2
    AND (EXISTS (SELECT 1 FROM plan_order o WHERE o.account=t.owner AND o.paid_at IS NOT NULL AND o.refused IS NULL)${free?' OR EXISTS (SELECT 1 FROM users u WHERE u.id=t.owner AND u.created_at<?7)':''}) AND NOT ${HAS_COVER('t.owner').replace('? BETWEEN','?3 BETWEEN')}
    ORDER BY (l.at IS NOT NULL)<>?4,(t.owner,t.id)<=(?5,?6),t.owner,t.id LIMIT 500`).bind(account,nextDay(dateInZone(now,PACIFIC),-2),now,turn,behind,trip,...free?[new Date(EXEMPT_BEFORE).toISOString()]:[]).all<TripRow&{noted:number|null}>();
  const owners=[...new Set(results.map(t=>t.owner))],covers=await coveragesOf(env,owners,now);
  for(const owner of owners){
    const {ended}=covers.get(owner)!;if(!ended){last=owner;continue;}
    // Without the limits, and for a trip from before them, an exempt account had nothing that ends.
    const {at}=ended,open=results.filter(t=>t.owner===owner&&t.noted!==at&&Date.parse(t.created_at)<at&&!numbersOnly(t)&&now<=tripEnd(t,regionById(t.region)?.timezone??PACIFIC,now)&&(ended.order!==null||watchedHere(t.region)&&from!==null&&t.created_at>=from)).sort((a,b)=>a.date<b.date?-1:a.date>b.date?1:a.start_hour-b.start_hour);
    if(!open.length){last=owner;continue;}
    if(!room()){left=true;break;}
    last=owner;
    const person=await personOf(env,owner,now),still=`EXISTS (SELECT 1 FROM trips WHERE id=? AND enabled=1) AND NOT ${HAS_COVER('?')}`;
    await d.batch((await Promise.all(open.map(async t=>[
      d.prepare("INSERT OR IGNORE INTO alert_events(id,trip_id,owner,kind,message,created_at) SELECT ?,?,?,'ended',?,? WHERE "+still).bind(await hash(`${t.id}:ended:${at}`),t.id,owner,endedWords(t,coverOf(person,t)),new Date(now).toISOString(),t.id,owner,now),
      d.prepare('INSERT INTO plan_lapse(trip_id,owner,at,seen) SELECT ?,?,?,? WHERE '+still+' ON CONFLICT(trip_id) DO UPDATE SET at=excluded.at,seen=excluded.seen').bind(t.id,owner,at,at,t.id,owner,now)]))).flat());
    await env.TRIP_QUEUE?.sendBatch([{body:{owners:[owner],slot:new Date(Math.floor(now/900000)*900000).toISOString()},contentType:'json'}]).catch(()=>console.error(JSON.stringify({event:'cover_end_check_failed'})));
  }
  const to=left?results.findLast(t=>t.owner===last):results.at(-1);
  if(account===null&&to&&(left||results.length===500))await d.prepare('INSERT INTO job_state(key,value,updated_at) VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at').bind(place,JSON.stringify([to.owner,to.id]),new Date(now).toISOString()).run();
}
