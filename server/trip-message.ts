// The words of a watched trip's messages: the state of a trip goes in, two forms come out. Pure: nothing here sends, stores, schedules or reads a clock.
// `full` (email, push, the trip page) always carries everything. `text` aims at two segments: over that it leaves things out in one fixed order, and only what may never go takes it further. It is never cut.
// The result comes from trip-call.ts and the entrance from bar-report.ts, in their own words. Every other word is in EN, so Spanish can stand beside it.
import {CALL_WITHDRAWN, advisoryWindow, finite, localHour, tripHours} from './alert-policy.ts';
import type {AlertTrip, Assessment, Values} from './alert-policy.ts';
import {callWords, changed, gotWorse, tripCall} from './trip-call.ts';
import type {HourNames, TripCall} from './trip-call.ts';
import {isOvernight, nextDay} from '../web/trip-form.ts';

/** An NWS notice on the trip. `event` null: one we could not read. `until`: epoch ms. */
export interface Notice {event:string|null; until:number|null}
/** The newest reading of the nearest buoy. `at`: epoch ms; feet, seconds and knots. */
export interface BuoyReading {name:string; at:number; seas:number|null; period:number|null; wind:number|null; gust:number|null}
/** What one check found, or what the last message was built from. */
export interface Found {assessment:Assessment&{call:TripCall}; notices:Notice[]; /** Every NWS zone of the trip was read in full. */ alertsRead:boolean;
  /** Only official warnings and "could not check" go out for this trip. */ warningsOnly?:boolean}
export interface TripState extends Found {
  trip:AlertTrip; zone:string; /** The forecast point's name. */ water:string; /** Without https://. */ link:string;
  /** First hour (Unix seconds) with fog, or a thunderstorm, in the forecast. */ fogAt:number|null; stormAt:number|null;
  /** Longest wave period of the trip, seconds. */ period:number|null;
  /** When the season rules were last reviewed, epoch ms. */ reviewedAt:number|null;
  /** Read for the morning message. */ buoy?:BuoyReading|null;
  /** A watch that was stopped, or cover that ended: the sentence of its record (trip-page.ts), because the trip itself may be gone. Then `link` is empty. */ stopped?:string}

/** `restriction-out` and `restriction` are the same news, after launch and before it. */
export const KINDS=['first','evening','morning','changed','worse','warning','restriction','restriction-out','could-not-check','resumed','stopped','missed','withdrawn','ended'] as const;
export type MessageKind=typeof KINDS[number];
export interface MessageOptions {/** What the last message was built from. Null: none went out. */ said?:Found|null;
  /** The evening message of someone who gets no texts at night. */ noOvernight?:boolean;
  /** A missed message: which one, and the sentence that says what we do about it. The caller has the terms, this file does not. */ missed?:{which:'evening'|'morning'; remedy:string|null};
  /** We stop judging limits for good: he has paid, so his refund is on its way. */ refund?:boolean}
/** What a text left out, in the order it goes. */
export type Dropped='rules'|'number'|'chop'|'nears'|'first number';
export interface TripMessage {full:string; text:string; dropped:Dropped[]; /** How many segments the text is sent and counted as. */ segments:number}
/** Two segments. Over this a text starts to leave things out. */
export const TEXT_MAX=306;
/** One text holds 160 plain characters; a longer one is sent in parts of 153. */
const segments=(text:string)=>text.length<=160?1:Math.ceil(text.length/153);

const EN={
  locale:'en-US', brand:'SkipperCast: ', stop:'Reply STOP to end',
  by:{kayak:'by kayak',shore:'from shore',dive:'diving',charter:'on a charter'} as Record<string,string>,
  off:(water:string)=>'off '+water, trip:(date:string,place:string,hours:string)=>`${date}, ${place}, ${hours}`,
  changed:'CHANGED.', noChange:'No change', now:'Now', noLonger:'No longer within your limits', worse:'Worse than we said', withdrawn:'Our earlier call is withdrawn.',
  nws:(names:string)=>`NWS ${names}.`, to:(name:string,when:string)=>`${name} to ${when}`, unreadable:"notice we can't read", covers:(names:string,many:boolean,trip:string)=>`NWS ${names} now ${many?'cover':'covers'} ${trip}.`, also:(names:string)=>`Also posted: ${names}.`, lasts:(name:string,when:string|null)=>`NWS ${name} now lasts ${when===null?'longer':'to '+when}.`,
  none:(when:string)=>`As of ${when}, NWS has no warning or advisory posted for your trip.`,
  hazardous:(hour:string)=>`ENTRANCE: our estimate reads HAZARDOUS from about ${hour}.`, unjudged:'No entrance estimate.', harbor:'Call Harbor Patrol or VHF 16.', harborOut:'Call Harbor Patrol or VHF 16 before coming in.',
  season:{closed:'SEASON CLOSED',restricted:'SEASON RESTRICTED'} as Record<string,string>, unconfirmed:'Season NOT CONFIRMED', cdfw:(season:string)=>season+': check CDFW.', seasonFull:(season:string,notes:string)=>`${season}: ${notes}. Check CDFW.`,
  rules:(date:string)=>`Rules: open when reviewed ${date}, check CDFW.`,
  fog:(hour:string)=>'fog about '+hour, storm:(hour:string)=>'thunderstorms about '+hour, weather:(list:string)=>`Forecast ${list}.`, fogUnchecked:'Fog not checked.', stormUnchecked:'Thunderstorms not checked.', swell:'Long swell: watch shallow reef.',
  names:{wind:'wind',gust:'gusts',sea:'seas',chop:'chop'} as Record<keyof Values,string>, units:{wind:'kt',gust:'kt',sea:'ft',chop:'ft'} as Record<keyof Values,string>,
  period:(seconds:number)=>` at ${seconds} s`, yours:(limit:string)=>` (yours ${limit})`, noChop:'chop not reported', chopGaps:'chop not reported for every hour',
  blank:(list:string)=>`Not judged: ${list}.`, blankFull:(list:string)=>`Not judged, no limit set: ${list}.`,
  surf:', or surf at your launch', noneSet:': you set none',
  buoy:(when:string,list:string)=>`Buoy ${when}: ${list}.`, buoyFull:(name:string,when:string,list:string)=>`${name} buoy ${when}: ${list}.`, noBuoy:'No buoy reading.',
  aid:'Planning aid.', aidNws:'Planning aid: check NWS.', aidNwsGo:'Planning aid: check NWS before you go.', nwsGo:'Check NWS before you go.', nwsShort:'Check NWS.', noOvernight:'No overnight texts: recheck NWS before you go.', read:'Read the NWS marine forecast.',
  couldNot:(trip:string,why:string)=>`We could NOT check ${trip}: ${why}.`, couldNotAll:(trip:string)=>`We could NOT check all of ${trip}.`, couldNotSome:(what:string,trip:string)=>`We could NOT check ${what} for ${trip}.`, official:'official warnings', forecast:'the forecast', bar:'the Coast Guard entrance reports', or:' or ',
  late:'our forecast is late', gap:(hours:string)=>'no forecast for '+hours, alerts:"we can't read the NWS alerts", and:' and ',
  treat:CALL_WITHDRAWN.treat, callWithdrawn:CALL_WITHDRAWN.lead, dont:CALL_WITHDRAWN.dont,
  noLimits:'From today we no longer check limits.', earlierCall:(trip:string)=>`Any earlier call on ${trip} is withdrawn.`, warningsStill:'Official warnings still come.', refund:"We've emailed you about your refund.", willTell:"We'll message you when we can check.", again:'We can check again.',
  stopped:(trip:string)=>`We've stopped watching ${trip}.`, noMore:'Any earlier call is withdrawn, and no more messages will come about this trip.',
  missed:(which:string,trip:string)=>`We missed your ${which} message for ${trip}.`, evening:'evening', morning:'morning', sorry:"We're sorry.",
  allTrip:' all trip', rest:' for the rest of the trip',
  stopReply:"You're unsubscribed and will get no more texts.", onBy:{email:'email',push:'phone notification'}, goesOn:(by:string)=>`Trip alerts still come by ${by}.`, noneLeft:'Alerts by email and phone notification are off too, so no trip alert will reach you.',
  notCancelled:(at:string)=>`If you have a membership, it isn't cancelled. Manage it at ${at}.`, start:'Reply START to get texts again.',
  helpReply:'we check the forecast and official warnings for the fishing trips you save, and text you about them. Msg frequency varies. Msg & data rates may apply.', helpAt:(at:string)=>`Help: ${at}.`, cancel:'Reply STOP to cancel.',
};

// ---- hours and numbers ----------------------------------------------------------------

const made=new Map<string,Intl.DateTimeFormat>();
/** A formatter is kept: making one costs far more than using it. */
function format(at:number,zone:string,options:Intl.DateTimeFormatOptions):string{
  const key=zone+JSON.stringify(options);let f=made.get(key);
  if(!f)made.set(key,f=new Intl.DateTimeFormat(EN.locale,{timeZone:zone,...options}));
  return f.format(at);
}
const hourWord=(h:number)=>`${h%12||12}${h<12?'am':'pm'}`;
/** "6am-1pm", and "7-11am" within one half of the day. */
const span=(from:number,to:number)=>(from<12)===(to<12)?`${from%12||12}-${hourWord(to)}`:`${hourWord(from)}-${hourWord(to)}`;
export function hourNames(zone:string):HourNames{
  const hour=(t:number)=>hourWord(localHour(t,zone));
  return {hour,hours:ts=>{
    const spans:[number,number][]=[];
    for(const t of ts){const last=spans.at(-1);if(last&&t-last[1]===3600)last[1]=t;else spans.push([t,t]);}
    return spans.map(([a,b])=>a===b?hour(a):span(localHour(a,zone),localHour(b,zone))).join(', ');
  }};
}
/** "2pm" or "3:30am"; with its weekday when that is another day than `now`. */
const clock=(at:number,zone:string)=>format(at,zone,{hour:'numeric',minute:'2-digit'}).replace(':00','').replace(/\s/g,'').toLowerCase();
const dayClock=(at:number,zone:string)=>format(at,zone,{weekday:'short'})+' '+clock(at,zone);
const dayName=(date:string)=>format(Date.parse(date+'T12:00:00Z'),'UTC',{weekday:'short',month:'short',day:'numeric'}).replace(',','');
function tripWords({trip,water}:TripState):string{
  const {start,end}=tripHours(trip),by=EN.by[trip.travel_mode??''],place=water.replace(/^off /i,'');
  const back=isOvernight(trip)?`${hourWord(start)}-${hourWord(end)} ${dayName(nextDay(trip.date)).slice(0,3)}`:span(start,end);
  return EN.trip(dayName(trip.date),by?place+' '+by:EN.off(place),back);
}

const KEYS=['wind','gust','sea','chop'] as const,rounded=(n:number,step:number)=>String(Math.round(n*step)/step);
/** Whole knots, tenths of a foot. A number over its limit never rounds back to it. */
function amount(key:keyof Values,value:number,limit:number|null):string{
  const shown=rounded(value,key==='wind'||key==='gust'?1:10);
  return limit!==null&&value>limit&&Number(shown)<=limit?String(Math.ceil(value*10)/10):shown;
}
const NOTHING={nws:false,coastGuard:false,entrance:false,unchecked:false,numbersOnly:false};
/** Is this number near or over its limit? The hour rule itself answers, on one hour with this one number. The wind limit only keeps a chop limit from standing alone. */
const nears=(key:keyof Values,value:number,limit:number)=>tripCall({launch:0,hours:[{t:0,wind:null,gust:null,sea:null,chop:null,[key]:value}],limits:{wind:999,gust:null,sea:null,chop:null,[key]:limit},conditions:NOTHING},{hour:String,hours:String}).near!==null;
/** The safety stop has taken his result away: it is not said, and he is told when it can be again. */
export const halted=(s:Found)=>s.assessment.call.blocks.includes('stopped');
const isPlain=(s:Found)=>s.assessment.call.blocks.includes('numbers-only');
/** The trip's highest numbers: near or over a limit first, worst first; without any, wind and seas. `full`: all the others behind them. */
function numbers(s:TripState,full:boolean):string[]{
  const {assessment:a,trip}=s,plain=isPlain(s),long=s.period!==null&&s.period>=15,limits:Values=plain?{wind:null,gust:null,sea:null,chop:null}:{wind:trip.wind_limit,gust:trip.gust_limit,sea:trip.sea_limit,chop:a.chop_limit??null};
  const known=KEYS.filter(k=>finite(a.values[k])),set=known.filter(k=>limits[k]!==null),part=(k:keyof Values)=>a.values[k]!/limits[k]!;
  const first=set.filter(k=>nears(k,a.values[k]!,limits[k]!)).sort((x,y)=>part(y)-part(x)),usual=set.filter(k=>k==='wind'||k==='sea');
  const list=plain?known.filter(k=>full||k!=='chop'):first.length?first:usual.length?usual:set;
  // Long swell stands beside the height of the seas, so that number comes along.
  const all=[...new Set([...list,...long&&known.includes('sea')?['sea' as const]:[],...full?known:[]])];
  return all.map(k=>`${EN.names[k]} ${amount(k,a.values[k]!,limits[k])}${plain&&!full&&k==='gust'&&known.includes('wind')?'':' '+EN.units[k]}`
    +(k==='sea'&&s.period!==null&&(plain||long)?EN.period(Math.round(s.period)):'')+(limits[k]===null?'':EN.yours(rounded(limits[k]!,10))));
}

// ---- what a state holds ---------------------------------------------------------------

const restricted=(s:Found):boolean=>s.assessment.entrance?.kind==='restricted'&&s.assessment.entrance.blocks;
/** The Coast Guard's reports have not been read for a day, or ever. */
export const barOut=(a:Assessment):boolean=>a.entrance?.kind==='not-checked'&&a.entrance.blocks;
const openCall=(s:Found)=>s.assessment.call.blocks.includes('unchecked');
/** Something could not be checked. A trip with warnings only has no result that a missing bar report could hold, so there it counts by itself. */
const unread=(s:Found,warningsOnly?:boolean)=>openCall(s)||warningsOnly===true&&(!s.alertsRead||barOut(s.assessment));
const worse=(said:Found|null,now:Found)=>said!==null&&gotWorse(said.assessment.call,now.assessment.call);
const hazard=(s:Found)=>s.assessment.entrance?.estimate.hazardous??null;
const hasNumbers=(a:Assessment)=>KEYS.some(k=>finite(a.values[k]));
const HOUR=3600000;

/** The trip two states are compared on. */
type Watched=Pick<TripState,'trip'|'zone'|'warningsOnly'>;
/** What the restriction on this boat says, without the report's hour and his own length: the same words are the same news. Null: none on this boat. */
export const restriction=(s:Found['assessment']):string|null=>s.entrance?.kind==='restricted'&&s.entrance.blocks?s.entrance.text.replace(/^.*?(?= RESTRICTS | reports )/,'').replace(/ \([^)]*\)/,''):null;
/** A warning is new when the last message did not carry its name. */
const newNotices=(said:Found|null,now:Found)=>now.notices.filter(n=>!said?.notices.some(old=>old.event===n.event));
/** Warnings the last message named that now last an hour or more longer into the trip, each with its latest end. One without an end lasts through the trip. */
function longerNotices(said:Found|null,now:Found,{trip,zone}:Watched):Notice[]{
  const end=(advisoryWindow(trip,zone).at(-1)??0)*1000,last=(s:Found,event:string|null)=>s.notices.filter(n=>n.event===event).reduce<Notice|null>((a,n)=>a&&(a.until??Infinity)>=(n.until??Infinity)?a:n,null),reach=(n:Notice)=>Math.min(n.until??Infinity,end);
  return !said?[]:[...new Set(now.notices.map(n=>n.event))].flatMap(event=>{const before=last(said,event),after=last(now,event)!;return before&&reach(after)-reach(before)>=HOUR?[after]:[];});
}
/** An hour or a reason that could be checked, or was not named, before. A late forecast stood for every hour. */
function newFailure(said:Found|null,now:Found,only?:boolean):boolean{
  if(!unread(now,only))return false;
  if(!said||!unread(said,only)||said.alertsRead&&!now.alertsRead)return true;
  const a=said.assessment,b=now.assessment;
  // With warnings only, which hours the forecast lacks is not his news; the warnings and the entrance are.
  if(only)return barOut(b)&&!barOut(a);
  return hasNumbers(a)&&(!hasNumbers(b)||b.call.unchecked.some(t=>!a.call.unchecked.includes(t)));
}
/** What blocks a result, beside the official warnings: our estimate is hazardous where it was not, or from an hour or more earlier; or the bar report is out. A trip that was blocked already does not hide it. */
function newBlock(said:Found,now:Found):boolean{
  const before=hazard(said),after=hazard(now),holds=(s:Found)=>s.assessment.call.blocks.includes('coast-guard');
  return after!==null&&(before===null||(before-after)*1000>=HOUR)||holds(now)&&!holds(said);
}
const newRestriction=(said:Found|null,now:Found)=>restricted(now)&&(!said||restriction(now.assessment)!==restriction(said.assessment));
/** Anything beside the result itself that the last message did not say. */
const news=(said:Found,now:Found,on:Watched)=>newNotices(said,now).length>0||longerNotices(said,now,on).length>0||newRestriction(said,now)||newFailure(said,now,on.warningsOnly)||newBlock(said,now);

/** The part of the watch a check falls in; the caller has the clock. `early`: before the evening message. `before`: after it, until launch. `out`: from launch to the end. */
export type Moment='early'|'evening'|'before'|'morning'|'out';
/** Which message a check calls for. `always`: no cap may hold it back. Null: nothing to say. */
export function messageFor(said:Found|null,now:Found&Watched,moment:Moment):{kind:MessageKind;always:boolean}|null{
  if(moment==='evening'||moment==='morning')return {kind:moment,always:true};
  const only=now.warningsOnly;
  if(!said)return {kind:'first',always:now.notices.length>0||restricted(now)||unread(now,only)};
  if(newNotices(said,now).length||longerNotices(said,now,now).length)return {kind:'warning',always:true};
  if(newRestriction(said,now))return {kind:moment==='out'?'restriction-out':'restriction',always:true};
  if(newFailure(said,now,only))return {kind:'could-not-check',always:true};
  const bad=!only&&!isPlain(now)&&(worse(said,now)||newBlock(said,now));
  // While the safety stop stands "we can check again" is not true of his limits.
  if((unread(said,only)||!only&&halted(said))&&!unread(now,only)&&(only||!halted(now)))return {kind:'resumed',always:bad};
  if(only||isPlain(now)||moment==='out')return null;
  return bad?{kind:'worse',always:true}:moment==='early'&&changed(said.assessment.call,now.assessment.call)?{kind:'changed',always:false}:null;
}

// ---- the messages ---------------------------------------------------------------------

/** What a text still carries. `numbers`: how many. */
interface Room {full:boolean; rules:boolean; numbers:number; chop:boolean; nears:boolean}
const upper=(s:string)=>s.charAt(0).toUpperCase()+s.slice(1),sentence=(s:string)=>upper(s)+'.';
/** Capitals where the numbers would otherwise come first: a trip without a result. */
const noticeNames=(s:TripState,list:Notice[],until:boolean)=>[...new Set(list.map(n=>{const name=n.event??EN.unreadable,said=isPlain(s)?name.toUpperCase():name;return until&&n.until!==null?EN.to(said,dayClock(n.until,s.zone)):said;}))].join(', ');
/** Why the trip could not be checked. */
function why(s:TripState):string{
  const {call}=s.assessment;
  const reasons=[...!hasNumbers(s.assessment)?[EN.late]:call.unchecked.length?[EN.gap(hourNames(s.zone).hours(call.unchecked))]:[],...s.alertsRead?[]:[EN.alerts]];
  return reasons.join(EN.and)||EN.late;
}
/** "We aren't checking your limits", and what else is not looked at. */
function notChecking(s:TripState):string{
  const mode=s.trip.travel_mode,words=callWords({...s.assessment.call,blocks:['numbers-only']},hourNames(s.zone))[0]!;
  return sentence(words+(mode==='kayak'?EN.surf:!s.warningsOnly&&(!mode||mode==='boat')?EN.noneSet:''));
}
/** The sentences of the result. `nearing`, that the forecast nears a limit, stands apart: a text may leave it out. It is the one that goes when there is no passing hour. */
function callParts(s:TripState,names:HourNames):{words:string[];nearing:string[]}{
  const {trip,assessment:{call}}=s;
  // On the water only the hours ahead are judged, so nothing is said of the whole trip.
  const words=callWords(call,names).map(w=>trip.from===undefined?w:w.replace(EN.allTrip,EN.rest)),without=callWords({...call,passing:null},names);
  const nearing=words.length>1&&!without.includes(words.at(-1)!)?words.splice(-1):[];
  // Behind the hours, or instead of them, the reason: with the alerts unread there may be a warning we don't know of.
  if(call.blocks.includes('unchecked'))words[failedAt(s)]+=!call.unchecked.length?': '+why(s):s.alertsRead?'':','+EN.and+EN.alerts;
  return {words,nearing};
}
/** Where "Could not check" stands among the sentences of the result: first, but behind an hour over a limit. */
const failedAt=(s:Found)=>s.assessment.call.result===null?0:1;
/** The hours of the forecast that are missing, or all of it; false also where only the alerts are. */
const forecastOut=(s:Found)=>!hasNumbers(s.assessment)||s.assessment.call.unchecked.length>0;
/** What could not be checked of a trip with warnings only. */
const notRead=(s:TripState):string=>[...s.alertsRead?[]:[EN.official],...forecastOut(s)?[EN.forecast]:[],...barOut(s.assessment)?[EN.bar]:[]].join(EN.or)||EN.official;
/** What could not be checked, as a sentence of its own. A bar report that is missing has its line in `holding`. */
function failures(s:TripState):string[]{
  const {call}=s.assessment,names=hourNames(s.zone);
  if(s.warningsOnly?s.alertsRead&&!forecastOut(s):!unread(s))return [];
  return [sentence(s.warningsOnly?callWords({...call,unchecked:[],blocks:['unchecked','numbers-only']},names)[0]!+': '+why(s):callParts(s,names).words[failedAt(s)]!)];
}
/** What holds the trip at the entrance: the Coast Guard's restriction or missing report, then our own estimate. */
const holding=(s:TripState)=>[...s.assessment.entrance?.blocks?[s.assessment.entrance.text]:[],...hazard(s)===null||s.warningsOnly?[]:[EN.hazardous(hourNames(s.zone).hour(hazard(s)!))]];
const season=({assessment:a}:TripState,full:boolean)=>full&&a.rules?.length?EN.seasonFull(EN.season[a.legal]??EN.unconfirmed,a.rules.map(r=>r.replace(/\.$/,'')).join('; ')):EN.cdfw(EN.season[a.legal]??EN.unconfirmed);
/** Forecast fog and thunderstorms with their hour, in one sentence; none when neither is forecast. */
function weather({fogAt,stormAt,zone}:TripState):string[]{
  const {hour}=hourNames(zone),list=[...fogAt===null?[]:[EN.fog(hour(fogAt))],...stormAt===null?[]:[EN.storm(hour(stormAt))]];
  return list.length?[EN.weather(list.join(', '))]:[];
}
const cannot=(s:TripState)=>sentence(callWords({...s.assessment.call,result:null,passing:null,blocks:[]},hourNames(s.zone))[0]!);
/**
 * What a news text (new warning, restriction on the water, could not check) carries behind its news: everything known that speaks against the trip, in the
 * order of `status`. Other warnings, what holds the entrance, a closed or unconfirmed season, forecast fog or thunderstorms, an hour over a limit with its number,
 * what could not be checked.
 * What is only unknown or harmless is in the full form. `old`: the sentence of the other warnings. `told`: sentences the news has said, or that its text does not say.
 */
function against(s:TripState,room:Room,old:string[],told:string[]):string[]{
  const {legal,call}=s.assessment,{words,nearing}=callParts(s,hourNames(s.zone)),list=call.passing===null?'':numbers(s,false).slice(0,room.numbers).join(', '),later=room.nears?nearing.map(sentence):[];
  const result=s.warningsOnly||isPlain(s)?failures(s)
    :call.result==='above'?[words[0]!+(list?': '+list:'')+'.',...words.slice(1).map(sentence),...later]
    :call.result===null?[...words.map(sentence),...list?[sentence(list)]:[],...later]:[];
  return [...old,...holding(s),...hazard(s)===null||s.warningsOnly?[]:[EN.harbor],...s.warningsOnly||legal==='reviewed season'||legal==='restricted'?[]:[season(s,false)],...s.warningsOnly?[]:weather(s),...result].filter(one=>!told.includes(one));
}

/** Everything after the trip's name, in the order warnings, withdrawn call, entrance, season, result. */
function status(kind:MessageKind,s:TripState,{said=null,noOvernight=false}:MessageOptions,room:Room):string[]{
  const {assessment:a,trip,zone}=s,{call,entrance}=a,{full}=room,plain=isPlain(s),names=hourNames(zone),now=Date.parse(a.checked_at),out=trip.from!==undefined;
  const night=noOvernight&&kind==='evening',nws=s.notices.length&&kind!=='could-not-check'?[EN.nws(noticeNames(s,s.notices,full||plain||s.warningsOnly===true))]:[];
  const hit=hazard(s),holds=holding(s),stands=entrance&&!entrance.blocks?[entrance.text]:[];
  const harbor=(restricted(s)||hit!==null)?[EN.harbor]:[];
  if(s.warningsOnly){
    // "NWS has no warning" is the news of a text without any. Under a restriction there is one.
    const seen=[...nws,...s.notices.length||!s.alertsRead||restricted(s)&&!full?[]:[EN.none(clock(now,zone))]];
    return [...seen,...holds,...kind==='could-not-check'?[]:failures(s),notChecking(s),...stands,...restricted(s)?[EN.harbor]:[],...night?[EN.noOvernight]:[EN.read]];
  }

  // What the last message said against this one. A result is withdrawn in words; a blocked one by "We can't call".
  const compare=said&&!plain&&(kind==='morning'||kind==='evening'||kind==='worse'||kind==='changed')?said:null,down=worse(compare,s),better=compare!==null&&!down&&changed(compare.assessment.call,call)&&kind!=='evening';
  const was=compare?.assessment.call.result??null,wasWithin=was==='within'||was==='within-until';
  const still=compare!==null&&!news(compare,s,s)&&!news(s,compare,s);
  const turn=!compare||call.result===null?'':down?wasWithin&&call.result!=='within-until'?EN.noLonger:EN.worse:better?EN.now:kind==='morning'&&still?EN.noChange:'';
  const same=kind==='morning'&&compare&&call.result===null&&!down&&!better&&still;

  const seasons=a.legal==='reviewed season'?[]:[season(s,full)],signs=weather(s);

  const {words,nearing}=callParts(s,names);
  // "We could NOT check" has led with it.
  if(kind==='could-not-check'&&call.result===null&&call.blocks.includes('unchecked'))words.shift();
  const gaps=!finite(a.chop_limit)||plain?null:a.values.chop===null?EN.noChop:a.notes?.some(note=>/^chop not reported/i.test(note))?EN.chopGaps:null;
  const list=numbers(s,full).slice(0,room.numbers),figures=[...list,...room.chop&&gaps?[gaps]:[]].join(', ');
  // "No longer within your limits: ABOVE from about 9am, wind 17 kt": in one sentence, unless an entrance, a season or the weather stands between.
  const between=holds.length+seasons.length+signs.length>0,apart=turn!==''&&turn!==EN.now&&turn!==EN.noChange&&between?[turn+'.']:[];
  const joined=apart.length?'':turn===EN.now?turn+' ':turn?turn+': ':'',main=down&&turn?words[0]!.replace(/ (?:to )?your limits/,''):words[0]!;
  const result=plain?[...words.slice(0,-1).map(sentence),...figures?[sentence(figures)]:[],notChecking(s)]
    :call.result===null?[...words.map(sentence),...figures?[sentence(figures)]:[],...room.nears?nearing.map(sentence):[]]
    :[joined+(full&&apart.length?words[0]!:main)+(figures?(joined.endsWith(': ')?', ':': ')+figures:'')+'.',...words.slice(1).map(sentence),...room.nears?nearing.map(sentence):[]];

  const b=s.buoy,seas=(x:BuoyReading)=>x.seas===null?[]:[rounded(x.seas,10)+' ft'+(x.period===null?'':EN.period(Math.round(x.period)))],wind=(x:BuoyReading)=>x.wind===null?[]:[`${EN.names.wind} ${rounded(x.wind,1)} kt`,...x.gust===null?[]:[`${EN.names.gust} ${rounded(x.gust,1)} kt`]];
  const read=(x:BuoyReading)=>format(x.at,zone,{dateStyle:'short'})===format(now,zone,{dateStyle:'short'})?clock(x.at,zone):dayClock(x.at,zone);
  const buoy=kind!=='morning'?[]:!b||!seas(b).length&&!wind(b).length?[EN.noBuoy]:[full?EN.buoyFull(b.name,read(b),[...seas(b),...wind(b)].join(', ')):EN.buoy(read(b),(seas(b).length?seas(b):wind(b)).join(', '))];
  const blank=(a.not_judged??[]).map(k=>EN.names[k]).join(', '),aid=call.result!==null&&call.result!=='above';
  const rules=(full||!plain&&(kind==='evening'||kind==='first'))&&room.rules&&!seasons.length&&s.reviewedAt!==null?[EN.rules(format(s.reviewedAt,zone,{month:'short',day:'numeric'}))]:[];
  const end=halted(s)&&!plain&&call.result===null&&kind!=='could-not-check'?[...night&&!full?[]:[EN.treat],...night?[EN.noOvernight]:[]]:night?[...aid?[EN.aid]:[],EN.noOvernight]:aid?[out||!full&&(kind==='morning'||call.result!=='within')?EN.aidNws:EN.aidNwsGo]:plain?[EN.nwsShort]:harbor.length&&!nws.length&&!full?[]:[out?EN.nwsShort:EN.nwsGo];
  // In the full form an earlier "within" or "close" that is now blocked is taken back in so many words.
  const earlier=said&&!plain?said.assessment.call.result:null,back=full&&call.result===null&&earlier!==null&&earlier!=='above';
  return [...nws,...same?[EN.noChange+'.']:back?[EN.withdrawn]:[],...apart,...holds,...seasons,...signs,...result,...buoy,...stands,...entrance&&!entrance.estimate.judged&&hit===null?[EN.unjudged]:[],
    ...(a.notes?.includes('Fog not checked')||!hasNumbers(a))&&s.fogAt===null?[EN.fogUnchecked]:[],...full&&a.notes?.includes('Thunderstorms not checked')&&s.stormAt===null?[EN.stormUnchecked]:[],
    ...blank?[full?EN.blankFull(blank):EN.blank(blank)]:[],...s.period!==null&&s.period>=15?[EN.swell]:[],...rules,...harbor,...end];
}

/** The sentences of one message with this much room. */
function sentences(kind:MessageKind,s:TripState,options:MessageOptions,room:Room):string[]{
  const trip=tripWords(s),{call}=s.assessment,said=options.said??null,{full}=room,rest=()=>status(kind,s,options,room),unwatched=s.warningsOnly||isPlain(s),nws=s.notices.length?[EN.nws(noticeNames(s,s.notices,full))]:[];
  switch(kind){
    case 'stopped':return [s.stopped??EN.stopped(trip),EN.noMore,EN.read];
    case 'missed':{const m=options.missed??{which:'evening',remedy:null};return [EN.missed(EN[m.which],trip),EN.sorry,...m.remedy?[m.remedy]:[],EN.treat];}
    case 'withdrawn':return [EN.callWithdrawn,trip+'.',EN.dont,EN.treat,EN.willTell];
    // A single lapse carries its own recorded sentence. Only a service-wide end uses the safety notice.
    case 'ended':return s.stopped!==undefined?[s.stopped,EN.read]:[EN.noLimits,EN.earlierCall(trip),EN.warningsStill,...options.refund?[EN.refund]:[],EN.read];
    case 'warning':{
      const fresh=newNotices(said,s),longer=longerNotices(said,s,s),old=s.notices.filter(n=>!fresh.includes(n)&&!longer.some(l=>l.event===n.event));
      const lasts=longer.map(n=>EN.lasts(noticeNames(s,[n],false),n.until===null?null:dayClock(n.until,s.zone))),lead=fresh.length?[EN.covers(noticeNames(s,fresh,false),new Set(fresh.map(n=>n.event)).size>1,trip),...lasts]:[...lasts,trip+'.'];
      if(full)return [...lead,...rest()];
      return [...lead,...against(s,room,old.length?[EN.also(noticeNames(s,old,false))]:[],[]),...unwatched?[notChecking(s),EN.read]:[EN.read,EN.aid]];
    }
    case 'restriction':{const line=s.assessment.entrance!.text;return [trip+'.',line,...rest().filter(other=>other!==line)];}
    case 'restriction-out':{
      const line=s.assessment.entrance!.text,told=[line,EN.harbor];
      return full?[trip+'.',line,EN.harborOut,...rest().filter(other=>!told.includes(other))]:[line,EN.harborOut,...against(s,room,nws,[...told,cannot(s)]),...unwatched?[notChecking(s)]:[]];
    }
    case 'could-not-check':{
      // An hour over a limit is said, also when others could not be checked.
      const above=call.result==='above'&&!s.warningsOnly,lead=s.warningsOnly?EN.couldNotSome(notRead(s),trip):above?EN.couldNotAll(trip):EN.couldNot(trip,why(s)),treat=above||unwatched?[]:[EN.treat];
      if(full)return [lead,...nws,...treat,...rest(),EN.willTell];
      return [lead,...against(s,room,nws,above?[]:[...failures(s),cannot(s)]),...unwatched?[notChecking(s)]:[],...treat.length?treat:[EN.read],EN.willTell];
    }
    case 'resumed':return [EN.again,trip+'.',...rest()];
    default:{
      // The evening and the morning text have a changed result in its own words: "No longer", "Worse than we said", "Now". Other news needs the word.
      const turned=said!==null&&changed(said.assessment.call,call);
      const marked=!unwatched&&said!==null&&(kind==='changed'||kind==='worse'||kind==='evening'&&full&&worse(said,s)||kind==='morning'&&(full||call.result===null||!turned)&&(turned||news(said,s,s)));
      return [...marked?[EN.changed]:[],trip+'.',...rest()];
    }
  }
}

/** Both forms of one message. A text over TEXT_MAX has nothing left that may go. When three or more things meet, that can be more than three segments: `segments` says so, and the text is whole. */
export function tripMessage(kind:MessageKind,state:TripState,options:MessageOptions={}):TripMessage{
  const link=state.link?[state.link]:[],text=(room:Room)=>EN.brand+[...sentences(kind,state,options,room),...link,EN.stop].join(' ').replace(/^We(?=[ '])/,'we').replace(/^From /,'from ');
  const room:Room={full:false,rules:true,numbers:numbers(state,false).length,chop:true,nears:true},dropped:Dropped[]=[];
  let out=text(room);
  const drop=(what:Dropped,less:Partial<Room>)=>{
    if(out.length<=TEXT_MAX)return;
    Object.assign(room,less);const next=text(room);
    if(next!==out){out=next;if(!dropped.includes(what))dropped.push(what);}
  };
  drop('rules',{rules:false});
  while(out.length>TEXT_MAX&&room.numbers>1)drop('number',{numbers:room.numbers-1});
  drop('chop',{chop:false});drop('nears',{nears:false});drop('first number',{numbers:0});
  return {full:[...sentences(kind,state,options,{full:true,rules:true,numbers:Infinity,chop:true,nears:true}),...link].join('\n'),text:out,dropped,segments:segments(out)};
}

// ---- the replies ----------------------------------------------------------------------

/** An address the caller must know: an empty one would send people nowhere. */
function given(name:string,value:string):string{if(!value.trim())throw new Error(name+' is empty');return value.trim();}
const reply=(...parts:string[])=>{const text=EN.brand+parts.join(' ');return {text,segments:segments(text)};};
/** The one answer to STOP. `email`, `push`: which other alerts are on. `manageAt`: where the membership is managed. */
export function stopReply({email,push,manageAt}:{email:boolean;push:boolean;manageAt:string}):{text:string;segments:number}{
  const by=[...email?[EN.onBy.email]:[],...push?[EN.onBy.push]:[]].join(EN.and);
  return reply(EN.stopReply,by?EN.goesOn(by):EN.noneLeft,EN.notCancelled(given('manageAt',manageAt)),EN.start);
}
/** The one answer to HELP. `helpAt`: where a person can be reached. */
export const helpReply=({helpAt}:{helpAt:string}):{text:string;segments:number}=>reply(EN.helpReply,EN.helpAt(given('helpAt',helpAt)),EN.cancel);
