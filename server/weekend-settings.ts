// The one setting of the Thursday weekend letter (K-19), WEEKEND_EMAIL, a JSON object with exactly these keys:
//   on       true, or false to switch it off. Leave the rest in place then: what the removal log didn't take is still tried again, and Postmark is still asked what came of the letters that went out. Anything else, or no setting, is
//            as if there were no letter at all
//   from     the first day of the season, Pacific, "YYYY-MM-DD"
//   until    the last one
//   address  the company's postal address, on one line with its state and ZIP code: the law wants it in every letter
//   stream   the id of Postmark's broadcast stream, never the one of the trip messages
// It also needs the bucket of the removal log (REMOVALS) and the trip queue (TRIP_QUEUE), whose runs send the letters. If any part is missing or wrong there is
// no letter and no box. Whether email itself is on is server/email.ts's to say.
import type {Env} from './env.ts';

export interface WeekendSettings {from:string;until:string;address:string;stream:string}
const isDay=(v:unknown):v is string=>typeof v==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(v)&&Number.isFinite(Date.parse(v+'T12:00:00Z'))&&new Date(v+'T12:00:00Z').toISOString().slice(0,10)===v;
const ADDRESS=/^(?=.{15,200}$)[^\p{Cc}\u2028\u2029<>]*\d[^\p{Cc}\u2028\u2029<>]*,[^\p{Cc}\u2028\u2029<>]* [A-Z]{2} \d{5}(?:-\d{4})?$/u;
/** `on`: the switch it has to stand at. */
export function weekendSettings(env:Env,wanted=true):WeekendSettings|null{
  const text=env.WEEKEND_EMAIL?.trim();if(!text||!env.REMOVALS||!env.TRIP_QUEUE||!env.DB)return null;
  let value:unknown;try{value=JSON.parse(text);}catch{return null;}
  if(!value||typeof value!=='object'||Array.isArray(value)||Object.keys(value).sort().join()!=='address,from,on,stream,until')return null;
  const {on,from,until,address,stream}=value as Record<string,unknown>;
  return on===wanted&&isDay(from)&&isDay(until)&&from<=until&&typeof address==='string'&&ADDRESS.test(address)&&typeof stream==='string'&&/^[a-z][a-z0-9-]{1,40}$/.test(stream)&&stream!=='outbound'&&stream!=='inbound'
    ?{from,until,address,stream}:null;
}
