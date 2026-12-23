// Pure hour rule of a watched trip: hour-by-hour readings and the trip's own limits in, one result out. Nothing here is sent.
// The 2026 replay in tests/test_trip_call_replay.mjs holds the counts; docs/conditions-model.md says the rule in words.
import type {Values} from './alert-policy.ts';

/** One forecast hour. A number nobody has is null, never 0. */
export type HourReading=Values&{/** Unix seconds. */ t:number};
/** Best to worst. `within-until` also has a passing hour when the forecast goes over a limit later in the trip. */
export const RESULTS=['within','within-until','close','close-then-above','above'] as const;
export type TripResult=typeof RESULTS[number];
/** Why "within" and "close" may not be said. */
export type Block='nws'|'coast-guard'|'entrance'|'unchecked'|'numbers-only'|/** The safety stop stands (trip-safety.ts): `withheld` puts it there. */ 'stopped';
/** Every one must be given: a condition nobody looked at is not a condition that is absent. */
export interface TripConditions {/** An NWS advisory, watch or warning on any part of the trip. */ nws:boolean;
  /** A Coast Guard restriction that applies to this boat, or its reports not read at all for a day or ever. */ coastGuard:boolean;
  /** Our own entrance estimate is hazardous at any hour of a Morro Bay trip. */ entrance:boolean;
  /** Something besides the hours below could not be checked, such as the NWS alerts. */ unchecked:boolean;
  /** Kayak, shore, dive or charter: numbers and warnings, never a result. A trip with no wind, gust or sea limit is one too. */ numbersOnly:boolean}
/** How the caller writes an hour, and a list of hours, in the trip's own time. */
export interface HourNames {hour:(t:number)=>string; hours:(ts:number[])=>string}
export interface TripCall {/** What may be said. Null: nothing may, `blocks` says why. */ result:TripResult|null; launch:number;
  /** First hour within 3 knots of a wind or gust limit, or over a sea or chop limit. */ near:number|null;
  /** First hour over a limit. Beside a block it is only for comparing: `say` never names it alone. */ passing:number|null;
  unchecked:number[]; blocks:Block[]; /** What the message must say, after the reason that blocks. */ say:string[]}

const KEYS=['wind','gust','sea','chop'] as const, NUMBERS=['wind','gust','sea'] as const;
type Margins=Readonly<Record<keyof Values,number>>;
const MARGIN:Margins={wind:3,gust:3,sea:0,chop:0};
const HOUR=3600, EARLY_HOURS=4;
const known=(n:number|null|undefined):n is number=>typeof n==='number'&&Number.isFinite(n);

/** The table of the hour rule, before anything blocks it. */
function hourRule(launch:number,near:number|null,passing:number|null):TripResult{
  if(near===null)return 'within';
  if(near-launch>=EARLY_HOURS*HOUR)return 'within-until';
  if(passing===null)return 'close';
  return passing>near?'close-then-above':'above';
}

/** `hours` in time order, launch to trip end. `blank`: the limits the skipper was asked for and left blank; without it, those of wind, gusts and seas. A blank limit is not judged. A limit counts wherever its number is known, also in an hour that lacks another. */
export function tripCall(trip:{launch:number;hours:HourReading[];limits:Values;blank?:readonly (keyof Values)[];conditions:TripConditions},names:HourNames):TripCall{
  const {launch,hours,limits,conditions}=trip;
  const numbersOnly=conditions.numbersOnly||NUMBERS.every(k=>!known(limits[k]));
  // The wave model leaves chop out where it finds only swell, so a blank chop is "not reported" and never makes an hour unchecked.
  const needed=NUMBERS.filter(k=>numbersOnly||known(limits[k]));
  const over=(hour:HourReading,margin:Margins|null)=>KEYS.some(k=>{const value=hour[k],limit=limits[k];return known(value)&&known(limit)&&value>limit-(margin?.[k]??0);});
  const first=(margin:Margins|null)=>numbersOnly?null:hours.find(hour=>over(hour,margin))?.t??null;
  const near=first(MARGIN),passing=first(null),unchecked=hours.filter(hour=>needed.some(k=>!known(hour[k]))).map(hour=>hour.t);
  const open=conditions.unchecked||unchecked.length>0||!hours.length;
  const blocks:Block[]=[...conditions.nws?['nws' as const]:[],...conditions.coastGuard?['coast-guard' as const]:[],...conditions.entrance?['entrance' as const]:[],...open?['unchecked' as const]:[],...numbersOnly?['numbers-only' as const]:[]];
  const rule=hourRule(launch,near,passing);
  // An hour over a limit stays news when another could not be checked: then the trip is above, with the unchecked hours named.
  const result=numbersOnly?null:open&&passing!==null?'above':blocks.length&&rule!=='above'?null:rule;
  const call={result,launch,near,passing,unchecked,blocks};
  // A limit left blank is named with the answer: "within" speaks only for the limits that are set.
  const blank=numbersOnly?[]:(trip.blank??NUMBERS.filter(k=>!known(limits[k]))).map(k=>({wind:'wind',gust:'gusts',sea:'seas',chop:'chop'})[k]);
  return {...call,say:[...callWords(call,names),...blank.length?['Not judged, no limit set: '+blank.join(', ')]:[]]};
}

/** It says "within" or "close". */
export const promises=(call:Pick<TripCall,'result'>|null|undefined):boolean=>Boolean(call?.result)&&call!.result!=='above';
/** The words of the sentences. `gap` is the unchecked hours, '' for the whole trip; `at` is an hour with its "about". */
export interface CallPhrases {about(hour:string):string; couldNot(gap:string):string; notChecked(gap:string):string; numbersOnly:string; cannot:string; nears(at:string):string;
  above:string; aboveFrom(at:string):string; within:string; withinUntil(at:string):string; closeFrom(at:string):string; thenAbove:string; laterAbove(at:string):string}
export const SENT:CallPhrases={about:hour=>'about '+hour,couldNot:gap=>gap?'Could not check '+gap:'Could not check this trip',
  notChecked:gap=>gap?'Not checked: '+gap:'Could not check all of this trip',numbersOnly:"We aren't checking your limits",cannot:"We can't call this trip within your limits",
  nears:at=>'Forecast nears or passes your limits from '+at,above:'ABOVE your limits',aboveFrom:at=>'ABOVE your limits from '+at,within:'WITHIN your limits all trip',
  withinUntil:at=>'WITHIN your limits until '+at,closeFrom:at=>'CLOSE to your limits from '+at,thenAbove:', then ABOVE',laterAbove:at=>', ABOVE from '+at};

/** The sentences a result asks for. The caller puts the warning, restriction or estimate that blocks before them, and the numbers after "We can't call". */
export function callWords({result,launch,near,passing,unchecked,blocks}:Omit<TripCall,'say'>,names:HourNames,words:CallPhrases=SENT):string[]{
  const about=(t:number|null)=>words.about(names.hour(t!)),open=blocks.includes('unchecked');
  const gap=unchecked.length?names.hours(unchecked):'';
  if(blocks.includes('numbers-only'))return [...open?[words.couldNot(gap)]:[],words.numbersOnly];
  const rule=hourRule(launch,near,passing);
  // A "within" or "close" that may not be said. The hour the forecast comes near a limit stands for both: the passing hour alone reads as a promise until then.
  const blocked=[words.cannot,...passing===null?[]:[words.nears(about(near))]];
  if(result===null)return [...open?[words.couldNot(gap)]:[],...blocked];
  const missing=open?[words.notChecked(gap)]:[];
  if(result==='above')return rule==='above'?[words.aboveFrom(about(passing)),...missing]:[words.above,...missing,...blocked];
  if(result==='within')return [words.within];
  const later=passing===null?'':passing===near?words.thenAbove:words.laterAbove(about(passing));
  return [(result==='within-until'?words.withinUntil(about(near)):words.closeFrom(about(near)))+later];
}

// A blocked trip keeps its place in the order by the hours it still has, so news behind a block is not lost.
const place=(call:TripCall)=>RESULTS.indexOf(call.result??hourRule(call.launch,call.near,call.passing));
const earlier=(before:number|null,after:number|null)=>before!==null&&after!==null&&before-after>=HOUR;
/** Down the order, a near or passing hour that comes an hour or more earlier, a passing hour where there was none, or a result that is now blocked. */
export function gotWorse(previous:TripCall,current:TripCall):boolean{
  return place(current)>place(previous)||earlier(previous.near,current.near)||earlier(previous.passing,current.passing)
    ||previous.passing===null&&current.passing!==null||previous.result!==null&&current.result===null;
}
/** Got worse, moved up the order, or can be called again. */
export function changed(previous:TripCall,current:TripCall):boolean{
  return gotWorse(previous,current)||place(current)<place(previous)||previous.result===null&&current.result!==null;
}
