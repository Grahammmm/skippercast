// The daily scorecard's numbers (K-18), for the page of routes/scorecard.ts: visitors from the totals of server/visits.ts, members and free first trips from
// the rows of K-11 and K-12 as they stand at this moment, spend and Graham's hours as he typed them. Nothing about a person leaves this file.
//   member   an account from 2027 or later that a payment covers now. A refund takes it out with the statement that writes the refund. Its day is the day he paid.
//   free first trip   one whose watch began. `finished`: it is over and wasn't cancelled. `paid`, `repeated`: of those, a member now; saved another trip since.
// Four periods, by Pacific days: today, yesterday, the seven days that end today, and everything since the start.
import {dayOf,DISPUTED,EXEMPT_BEFORE,HAS_COVER,PACIFIC} from './coverage.ts';
import {regionById} from './config.ts';
import {db} from './http.ts';
import {saleTerms} from './sale.ts';
import {tripEnd} from './trip-page.ts';
import {nextDay} from '../web/trip-form.ts';
import {codeOf} from '../web/visit-codes.ts';
import type {Code,Phone,VisitPage,Way} from '../web/visit-codes.ts';
import type {Env} from './env.ts';
import type {TripRow} from './types.ts';

/** The days the periods are made of. `last`: the seven days that end today, the newest first; `week`: the first of them. */
function spans(now:number):{today:string;yesterday:string;week:string;last:string[]}{
  const today=dayOf(now),last=Array.from({length:7},(_,i)=>nextDay(today,-i));
  return {today,yesterday:last[1]!,week:last[6]!,last};
}
/** One number for each period. */
export type Four=[today:number,yesterday:number,week:number,start:number];
export const none=():Four=>[0,0,0,0];
export const add=(to:Four,more:Four):Four=>to.map((n,i)=>n+more[i]!) as Four;
/** What happened on a day, as the four periods have it. */
const at=(day:string,now:number):Four=>{const {today,yesterday,week}=spans(now);return [Number(day===today),Number(day===yesterday),Number(day>=week&&day<=today),1];};
type Sums={today:number;yesterday:number;week:number;start:number};
const four=(row:Sums):Four=>[row.today,row.yesterday,row.week,row.start];
const SUMS='SUM(visits*(day=?1)) AS today,SUM(visits*(day=?2)) AS yesterday,SUM(visits*(day>=?3 AND day<=?1)) AS week,SUM(visits) AS start';

export interface Visitors {all:Four;code:Map<Code,Four>;page:Map<VisitPage,Four>;phone:Map<Phone,Four>;way:Map<Way,Four>;/** Visitors who haven't said how they go. */ unsaid:Four}
export async function visitors(env:Env,now:number):Promise<Visitors>{
  const {today,yesterday,week}=spans(now),out:Visitors={all:none(),code:new Map(),page:new Map(),phone:new Map(),way:new Map(),unsaid:none()};
  const into=<K>(map:Map<K,Four>,key:K,sums:Four)=>map.set(key,add(map.get(key)??none(),sums));
  const [arrivals,ways]=await db(env).batch<unknown>([db(env).prepare(`SELECT code,page,phone,${SUMS} FROM visit_total GROUP BY code,page,phone`).bind(today,yesterday,week),
    db(env).prepare(`SELECT way,${SUMS} FROM visit_way GROUP BY way`).bind(today,yesterday,week)]);
  for(const row of arrivals!.results as (Sums&{code:string;page:VisitPage;phone:Phone})[]){
    const sums=four(row);out.all=add(out.all,sums);into(out.code,codeOf(row.code),sums);into(out.page,row.page,sums);into(out.phone,row.phone,sums);
  }
  let said=none();
  for(const row of ways!.results as (Sums&{way:Way})[]){const sums=four(row);out.way.set(row.way,sums);said=add(said,sums);}
  // Somebody may come on one day and say it on the next, so a single day can have more answers than arrivals.
  out.unsaid=out.all.map((n,i)=>Math.max(0,n-said[i]!)) as Four;
  return out;
}

/** The accounts a payment covers now, each with the first such payment and its code. Bound: the ISO of 2027, now, now, now. */
const MEMBERS=`SELECT o.account,o.source,MIN(o.paid_at) AS paid_at FROM plan_order o JOIN users u ON u.id=o.account
  WHERE u.created_at>=? AND o.paid_at IS NOT NULL AND o.refused IS NULL AND o.refund_all_at IS NULL AND (o.ended_at IS NULL OR o.ended_at>?) AND o.covers_until>? AND NOT ${DISPUTED('o')} AND ${HAS_COVER('o.account')} GROUP BY o.account`;
const SINCE_2027=new Date(EXEMPT_BEFORE).toISOString();
export interface Members {all:Four;/** `null`: bought while nothing was counted. */ code:Map<Code|null,Four>;/** Accounts from before 2027, who never count as paying. */ before2027:number;trips:{finished:Four;paid:Four;repeated:Four;/** Used, but the trip is no longer stored. */ gone:number}}
export async function members(env:Env,now:number):Promise<Members>{
  const [paying,old,free]=await db(env).batch<unknown>([db(env).prepare(MEMBERS).bind(SINCE_2027,now,now,now),db(env).prepare('SELECT COUNT(*) AS n FROM users WHERE created_at<?').bind(SINCE_2027),
    db(env).prepare(`SELECT t.*,f.owner AS who,EXISTS (SELECT 1 FROM trips n WHERE n.owner=f.owner AND n.id<>f.trip_id AND n.created_at>f.began_at) AS again
      FROM free_trip f JOIN users u ON u.id=f.owner LEFT JOIN trips t ON t.id=f.trip_id WHERE f.began_at IS NOT NULL AND u.created_at>=?`).bind(SINCE_2027)]);
  const out:Members={all:none(),code:new Map(),before2027:(old!.results[0] as {n:number}).n,trips:{finished:none(),paid:none(),repeated:none(),gone:0}},pays=new Set<string>();
  for(const {account,source,paid_at} of paying!.results as {account:string;source:string|null;paid_at:number}[]){
    const when=at(dayOf(paid_at),now),code=source===null?null:codeOf(source);
    pays.add(account);out.all=add(out.all,when);out.code.set(code,add(out.code.get(code)??none(),when));
  }
  for(const trip of free!.results as (TripRow&{who:string;again:number})[]){
    if(!trip.id){out.trips.gone++;continue;}
    const end=tripEnd(trip,regionById(trip.region)?.timezone??PACIFIC,now);
    if(!trip.enabled||now<=end)continue;
    const when=at(dayOf(end||Date.parse(trip.date+'T20:00:00Z')),now);
    out.trips.finished=add(out.trips.finished,when);
    if(pays.has(trip.who))out.trips.paid=add(out.trips.paid,when);
    if(trip.again)out.trips.repeated=add(out.trips.repeated,when);
  }
  return out;
}

export interface Typed {day:string;spend_cents:number|null;minutes:number|null}
/** A sum of what was typed, and for how many days of the period nothing was. */
export interface Sum {total:number;missing:number;days:number}
export interface ByHand {spend:Sum[];minutes:Sum[];/** The last seven days, the newest first. */ week:Typed[]}
export async function byHand(env:Env,now:number):Promise<ByHand>{
  const {today,yesterday,last}=spans(now),rows=new Map((await db(env).prepare('SELECT day,spend_cents,minutes FROM score_day ORDER BY day').all<Typed>()).results.map(row=>[row.day,row]));
  const counted=(await db(env).prepare('SELECT MIN(day) AS day FROM visit_total').first<{day:string|null}>())?.day;
  // The start: the first day that anything is known of, the opening of sales, or the first of the seven days, whichever is earliest. What nobody typed since then is missing.
  const opens=saleTerms(env)?.opens,first=[counted,...rows.keys(),opens===undefined?null:dayOf(opens),last[6]].filter((day):day is string=>day!=null).sort()[0]!;
  const every:string[]=[];for(let day=first;day<=today;day=nextDay(day))every.push(day);
  const periods=[[today],[yesterday],last,every];
  const sum=(key:'spend_cents'|'minutes'):Sum[]=>periods.map(days=>days.reduce((all,day)=>{const n=rows.get(day)?.[key]??null;return n===null?{...all,missing:all.missing+1}:{...all,total:all.total+n};},{total:0,missing:0,days:days.length}));
  return {spend:sum('spend_cents'),minutes:sum('minutes'),week:last.map(day=>rows.get(day)??{day,spend_cents:null,minutes:null})};
}
/** What he types for one day takes the place of what stood there. Null: nothing is known. */
export async function type(env:Env,{day,spend_cents,minutes}:Typed):Promise<void>{
  await db(env).prepare('INSERT INTO score_day(day,spend_cents,minutes) VALUES(?,?,?) ON CONFLICT(day) DO UPDATE SET spend_cents=excluded.spend_cents,minutes=excluded.minutes').bind(day,spend_cents,minutes).run();
}
