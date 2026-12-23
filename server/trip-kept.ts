// What the trip page shows once the trip is over (PRODUCT 15.1): the forecast numbers and the official warnings of its hours. Every check of a trip
// that is out writes them (server/trips.ts), whatever the limits, the boat and the messages are. The feeds can't give them any more: the published
// forecast starts at midnight UTC of the day it is built, 4 or 5 pm Pacific the day before, and NWS lists only what is still in force.
import {advisoryApplies,tripHours,windowInstants} from './alert-policy.ts';
import type {SeenHour} from './alert-policy.ts';
import type {ZoneReading} from './trip-zones.ts';
import type {ExternalJSON,TripRow} from './types.ts';

export interface Warning {event:string|null;from:number|null;until:number|null}
export type KeptHour=Omit<SeenHour,'fog'|'storm'>;
/** `at`: the last check. `read`: it had a full reading of the NWS alerts. */
export interface Kept {at:number;read:boolean;hours:KeptHour[];warnings:Warning[]}

const moment=(v:unknown):number|null=>typeof v==='string'&&Number.isFinite(Date.parse(v))?Date.parse(v):null;
const once=(list:Warning[]):Warning[]=>[...new Map(list.map(w=>[JSON.stringify(w),w])).values()];
/** The notices that apply to any of these hours (Unix seconds), each once. */
export const warningsOf=(alerts:ExternalJSON[],times:number[]):Warning[]=>once(alerts.filter(a=>advisoryApplies(a,times.length?times[0]!*1000:null,times.length?times.at(-1)!*1000:null))
  .map(a=>({event:typeof a?.event==='string'?a.event:null,from:moment(a?.onset),until:moment(a?.ends)??moment(a?.expires)})));

export const readKept=(text:string|null|undefined):Kept|null=>{try{const value=JSON.parse(text??'null');return Array.isArray(value?.hours)&&Array.isArray(value.warnings)?value:null;}catch{return null;}};
export const hasNumber=(h:KeptHour):boolean=>h.wind!==null||h.gust!==null||h.sea!==null;
/** What was kept, with what this check has now; `times` are the trip's hours. An hour that has passed stays as it was: a newer run may have it from one model
 * only, or not at all. A number or a notice that is gone from its source stays too, and a notice NWS has issued again is replaced. A check that began
 * before the one that wrote `before` only adds what is missing there. */
export function keep(before:Kept|null,seen:SeenHour[],zones:ZoneReading,times:number[],now:number):Kept{
  const hours=new Map((before?.hours??[]).map(h=>[h.t,h])),current=warningsOf(zones.alerts,times),late=before!==null&&before.at>now;
  for(const mine of seen){
    const {t}=mine,old=hours.get(t);if(old&&(t+3600)*1000<=now)continue;
    const [first,then]=late&&old?[old,mine]:[mine,old];
    const hour={t,wind:first.wind??then?.wind??null,gust:first.gust??then?.gust??null,sea:first.sea??then?.sea??null,chop:first.chop??then?.chop??null,period:first.period??then?.period??null};
    if(hasNumber(hour))hours.set(t,hour);
  }
  const list=[...hours.values()].sort((a,b)=>a.t-b.t);
  if(late)return {...before,hours:list,warnings:once([...before.warnings,...current.filter(c=>!before.warnings.some(w=>w.event===c.event))])};
  return {at:now,read:!zones.unread,hours:list,
    warnings:once([...(before?.warnings??[]).filter(w=>w.until!==null&&w.until<=now||!current.some(c=>c.event===w.event)),...current])};
}

const nextDay=(date:string):string=>new Date(Date.parse(date+'T12:00:00Z')+86400000).toISOString().slice(0,10);
/** Every hour of the trip, also those after midnight, which no check reads yet. */
export function allHours(trip:TripRow,zone:string):number[]{
  const {start,end}=tripHours(trip),overnight=trip.end_hour<=trip.start_hour;
  return [...windowInstants(trip.date,zone,start,overnight?23:end),...overnight?windowInstants(nextDay(trip.date),zone,0,trip.end_hour):[]];
}
