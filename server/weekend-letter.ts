// What stands in the Thursday weekend letter (K-19, PRODUCT 16): what is officially posted for a port's water, then the forecast from Friday evening to Sunday.
// It judges nothing. The words are web/weekend-copy.ts and, for the entrance, the trip page's.
import ports from '../catalog/home-ports.json' with {type:'json'};
import {assessTrip,localHour} from './alert-policy.ts';
import type {SeenHour} from './alert-policy.ts';
import {html,raw} from './advisor/pages/render.ts';
import type {Html} from './advisor/pages/render.ts';
import {storedBarState} from './bar-report-read.ts';
import {entranceLine,says} from './bar-report.ts';
import type {BarReport,EntranceLine} from './bar-report.ts';
import {deployment,regionById} from './config.ts';
import {readFeed} from './feeds.ts';
import {ECMWF} from './trip-page-view.ts';
import {warningsOf} from './trip-kept.ts';
import type {Warning} from './trip-kept.ts';
import {marineZone,storedZones,tripZones} from './trip-zones.ts';
import {TRIP_COPY} from '../web/trip-page-copy.ts';
import type {TripCopy} from '../web/trip-page-copy.ts';
import {WEEKEND_COPY} from '../web/weekend-copy.ts';
import type {Env} from './env.ts';
import type {ExternalJSON,ForecastPoint,Region,TripRow} from './types.ts';

export type Language='en'|'es';
export const LANGUAGES:readonly Language[]=['en','es'];
export interface Port {id:string;name:string;region:Region;point:ForecastPoint}
/** The ports the letter is for: the ones whose region is active. The others have "tell me when this covers" (server/port-news.ts). */
export const weekendPorts=():Port[]=>ports.ports.flatMap(({id,name,region:at,forecast_point})=>{const region=regionById(at),point=region?.forecast_points.find(p=>p.id===forecast_point);return region?.status==='active'&&point?[{id,name,region,point}]:[];});

const DAY=86400000,dayAfter=(day:string,n:number)=>new Date(Date.parse(day+'T12:00:00Z')+n*DAY).toISOString().slice(0,10);
type PartName='evening'|'morning'|'afternoon';
/** `missing`: Unix seconds of the hours without a wind, a gust and a sea from both forecasts. */
interface Part {day:string;name:PartName;wind:Range;gust:Range;sea:Range;period:Range|null;missing:number[]}
type Range=[low:number,high:number];
/** `oldestRun`: of the model runs in it, Unix seconds. */
export interface Numbers {forecastAt:number;oldestRun:number;parts:Part[]}
const PARTS:[after:number,name:PartName,from:number,to:number][]=[[1,'evening',17,23],[2,'morning',0,11],[2,'afternoon',12,23],[3,'morning',0,11],[3,'afternoon',12,23]];
const rangeOf=(values:(number|null)[]):Range|null=>{const read=values.filter(v=>v!==null);return read.length?[Math.min(...read),Math.max(...read)]:null;};
/** The two sources the letter names: NOAA's wind and wave models, and ECMWF's. */
const SOURCES=[['gfs_global','ncep_gfswave016'],['ecmwf_ifs025','ecmwf_wam']];
/**
 * The hours are read by assessTrip, the trip checks' own reader: which feed is too old, which model run, and the higher of two are decided there. The letter says that
 * each hour is the higher of two forecasts, so each source is also read alone: an hour that only one of them has counts as not complete and is named, though its
 * numbers stay in the range. Null: too old or missing, or only one source, for any part of the weekend.
 */
export async function readNumbers({region,point}:Port,week:string,now:number):Promise<Numbers|null>{
  const intel=await readFeed(region.intelligence_feed).catch(()=>null) as ExternalJSON,parts:Part[]=[],models=intel?.forecast?.models??{};
  const alone=SOURCES.map(ids=>({...intel,forecast:{...intel?.forecast,models:Object.fromEntries(ids.map(id=>[id,models[id]]))}}));
  const read=(feed:ExternalJSON,day:string,from:number,to:number):SeenHour[]=>{
    const hours:SeenHour[]=[];assessTrip({region:region.id,point:point.id,species:'reef',date:day,start_hour:from,end_hour:to,wind_limit:null,gust_limit:null,sea_limit:null,travel_mode:'shore'} as unknown as TripRow,region,feed,null,[],now,null,null,hours);return hours;
  };
  const whole=(h:SeenHour|undefined)=>h!==undefined&&h.wind!==null&&h.gust!==null&&h.sea!==null;
  for(const [after,name,from,to] of PARTS){
    const day=dayAfter(week,after),hours=read(intel,day,from,to),each=alone.map(feed=>read(feed,day,from,to)),missing=hours.filter((_,i)=>!each.every(one=>whole(one[i]))).map(h=>h.t),[wind,gust,sea]=[rangeOf(hours.map(h=>h.wind)),rangeOf(hours.map(h=>h.gust)),rangeOf(hours.map(h=>h.sea))];
    if(missing.length===hours.length||!wind||!gust||!sea)return null;
    parts.push({day,name,wind,gust,sea,period:rangeOf(hours.map(h=>h.period)),missing});
  }
  return {forecastAt:Date.parse(intel.completed_at),oldestRun:Math.min(...SOURCES.flat().map(id=>models[id].meta.last_run_initialisation_time)),parts};
}

/** `restriction`: the Coast Guard's report that is in force. `line`: the entrance otherwise, only for Morro Bay. */
export interface Posted {warnings:Warning[];restriction:BarReport|null;line:Pick<EntranceLine,'kind'|'report'>|null}
export const isPosted=({warnings,restriction}:Posted):boolean=>warnings.length>0||restriction!==null;
/** A reading of this run and not one of an earlier run that is kept: NWS's answer carries its own time, which may lie a little back. */
const READ_NOW_MS=60000;
/** The bar report is read each quarter hour, right before the letters: an older one means that this read failed. Whoever only looks at a text may come at any minute of it. */
const BAR_MS=10*60000,BAR_LOOKED_MS=20*60000;
/** What is posted now for the port's water, beach and coast included, until the end of the weekend. Null: it could not be read in full, so nobody may say that there is nothing.
 * The trip checks go on with a reading of up to an hour ago when NWS doesn't answer, and call an entrance unread. The letter says what is posted now, and what is
 * posted needs a yes, so here neither is a reading. */
export async function readPosted(env:Env,port:Port,week:string,now:number,looks=false):Promise<Posted|null>{
  const zones=await tripZones(env,port.region,port.point,'kayak',now,new Map());if(zones.unread)return null;
  const {readAt}=await storedZones(env,port.region,port.point,'kayak',now);if(readAt===null||now-readAt>READ_NOW_MS)return null;
  const warnings=warningsOf(zones.alerts,[Math.floor(now/1000),Date.parse(dayAfter(week,4)+'T12:00:00Z')/1000]);
  const state=port.id==='morro-bay'?await storedBarState(env):null,bar=port.id==='morro-bay'?entranceLine(state,null,now):null;
  if(bar&&(bar.kind==='not-checked'||!state||now-state.readAt>(looks?BAR_LOOKED_MS:BAR_MS)))return null;
  const restriction=bar?.kind==='restricted'?bar.report:null;
  return {warnings,restriction,line:bar&&!restriction?{kind:bar.kind,report:bar.report}:null};
}
/** The restriction in the Coast Guard's terms, as the trip page says it. */
function restricted(report:BarReport,copy:TripCopy,guard:string):string{
  const said=says(report),feet=typeof said==='object'?said.feet:null;
  return feet!==null?copy.someBoats(guard,feet):/\bclos/i.test(report.status)?copy.closed(guard):/\ball\b/i.test(report.restrictions??'')?copy.allBoats(guard):copy.unclear(guard);
}
/** The same is posted: a notice that began in the past may begin at another time, because NWS writes a new one each time it issues it again. */
export function samePosted(a:Posted,b:Posted,now:number):boolean{
  const all=({warnings,restriction}:Posted)=>JSON.stringify([warnings.map(w=>JSON.stringify([w.event,w.until,w.from!==null&&w.from>now?w.from:null])).sort(),restriction&&restricted(restriction,TRIP_COPY.en,'')]);
  return all(a)===all(b);
}
export const postedNames=({warnings,restriction}:Posted,language:Language):string=>{const copy=WEEKEND_COPY[language].mail;return [...new Set(warnings.map(w=>w.event??copy.unreadable)),...restriction?[copy.restriction]:[]].join(', ');};

export interface Letter {subject:string;text:string;html:string}
/** With and without the one line for the offer. */
export type Letters=Record<Language,{plain:Letter;offer:Letter}>;
function letter(port:Port,week:string,posted:Posted,{forecastAt,parts}:Numbers,now:number,language:Language,offer:boolean):Letter{
  const copy=WEEKEND_COPY[language].mail,trip=TRIP_COPY[language],zone=port.region.timezone,format=(options:Intl.DateTimeFormatOptions)=>new Intl.DateTimeFormat(trip.locale,{timeZone:zone,...options});
  const minutes=new Intl.DateTimeFormat('en-US',{timeZone:zone,minute:'2-digit'}),clock=(at:number)=>trip.clock(localHour(at/1000,zone),Number(minutes.format(at)));
  const stamp=(at:number)=>`${format({weekday:'short',month:'short',day:'numeric'}).format(at)}, ${clock(at)}`,noon=(day:string)=>new Date(day+'T19:00:00Z');
  const dayName=(day:string)=>format({weekday:'short',month:'short',day:'numeric'}).format(noon(day)),shortDay=(day:string)=>format({month:'short',day:'numeric'}).format(noon(day));
  const days=trip.span(shortDay(dayAfter(week,1)),shortDay(dayAfter(week,3))),{warnings,restriction,line}=posted,names=postedNames(posted,language);
  const range=([low,high]:Range,digits:number)=>[...new Set([low.toFixed(digits),high.toFixed(digits)])],said=(r:string[])=>r.join(language==='es'?' a ':' to ');
  const guard=(report:BarReport)=>trip.guard(stamp(report.at)),nws=warnings.map(w=>copy.posted(w.event??copy.unreadable,(w.from===null?'':copy.from(stamp(w.from)))+(w.until===null?'':copy.until(stamp(w.until)))));
  const entrance=restriction?restricted(restriction,trip,guard(restriction)):!line?null:line.kind==='no-restrictions'&&line.report?`${trip.entrance}: ${trip.noRestrictions(guard(line.report))}`:line.kind==='none-yet-today'?`${trip.entrance}: ${trip.noneToday}`:trip.entranceUnread;
  // What is posted comes first, whichever of the two it is.
  const lead=[...nws,...restriction?[entrance!]:[]],rest=[...nws.length?[]:[copy.none(stamp(now))],...entrance&&!restriction?[entrance]:[]];
  const sources=[copy.alertSource(stamp(now)),...entrance?[copy.guardSource]:[]],counts=lead.length?[copy.counts]:[];
  const rows=parts.map(p=>({when:`${dayName(p.day)}, ${copy.parts[p.name]}`,wind:range(p.wind,0),gust:range(p.gust,0),sea:range(p.sea,1),period:p.period&&range(p.period,0)}));
  const spans=(hours:number[])=>{const out:[number,number][]=[];for(const t of hours){const last=out.at(-1);if(last&&t-last[1]===3600)last[1]=t;else out.push([t,t]);}return out.map(([a,b])=>stamp(a*1000)+(b>a?' – '+clock(b*1000):'')).join('; ');};
  const missing=parts.flatMap(p=>p.missing),gaps=missing.length?[copy.missing(spans(missing))]:[],water=`${port.name} (${port.point.name})`;
  const about=[copy.range,copy.windSource(stamp(forecastAt)),copy.seaSource(stamp(forecastAt)),copy.unseen,copy.pacific],credit=ECMWF(week.slice(0,4)),licence='https://creativecommons.org/licenses/by/4.0/';
  const nwsPage=`https://forecast.weather.gov/MapClick.php?TextType=2&zoneid=${marineZone(port.region,port.point)}`,buy=deployment.public_origin+'/map',ends=copy.stop?[copy.stop]:[];
  // "5 p. m." ends a sentence by itself.
  const plain=(lines:string[])=>lines.map(line=>line.replace(/\.\.(?=\s|$)/g,'.')),para=(lines:string[],style=''):Html[]=>plain(lines).map(text=>html`<p${style?raw(` style="${style}"`):''}>${text}</p>`),cell='padding:6px 8px 6px 0;border-bottom:1px solid #c5cdd3;text-align:left;vertical-align:top';
  return {subject:lead.length?copy.warned(names,port.name,days):copy.subject(port.name,days),
    text:[plain([...lead,...rest]).join('\n'),plain([...counts,...sources]).join('\n'),[copy.numbers(water),...rows.map(r=>copy.line(r.when,said(r.wind),said(r.gust),said(r.sea),r.period&&said(r.period))),...plain(gaps)].join('\n'),plain(about).join('\n'),
      `${credit} ${licence}`,`${copy.limits} ${nwsPage}`,...offer?[`${copy.offer} ${buy}`]:[],...ends].join('\n\n'),
    html:html`<!doctype html><html lang="${language}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head><body style="margin:0 auto;max-width:600px;padding:16px;font:16px/1.5 Arial,sans-serif;color:#10222e;background:#fff">
${para(lead,'margin:0 0 12px;padding:12px;border:2px solid #a3260f;font-weight:bold;font-size:18px')}${para(rest)}${para(counts)}${para(sources,'font-size:14px')}
<h2 style="font-size:18px">${copy.numbers(water)}</h2>
<table style="width:100%;border-collapse:collapse;font-size:14px"><thead><tr>${[copy.columns.when,copy.columns.wind,copy.columns.gust,copy.columns.sea,copy.columns.period].map(name=>html`<th scope="col" style="${cell}">${name}</th>`)}</tr></thead><tbody>
${rows.map(r=>html`<tr><th scope="row" style="${cell}">${r.when}</th>${[r.wind,r.gust,r.sea,r.period??['–']].map(value=>html`<td style="${cell};white-space:nowrap">${value.join('–')}</td>`)}</tr>`)}
</tbody></table>${para(gaps)}${para(about,'font-size:14px;margin:8px 0')}
<p lang="en" style="font-size:12px">${credit} <a href="${licence}">CC BY 4.0</a></p>
<p>${copy.limits} <a href="${nwsPage}">${trip.nws}</a></p>${offer?html`<p>${copy.offer} <a href="${buy}">${buy}</a></p>`:''}${para(ends)}`.value};
}
export const lettersOf=(port:Port,week:string,posted:Posted,numbers:Numbers,now:number):Letters=>Object.fromEntries(LANGUAGES.map(language=>[language,{plain:letter(port,week,posted,numbers,now,language,false),offer:letter(port,week,posted,numbers,now,language,true)}])) as Letters;

/** What he reads of a letter: exactly what goes out, up to the link and the address that the email module adds. */
export const asRead=({subject,text}:Letter):string=>`${subject}\n\n${text}`;
let words:Record<Language,string>|null=null;
/** Every word of the letter, the box and the unsubscribe page, for his one yes: with two made-up weeks, one with something posted and one without. */
export function allWords():Record<Language,string>{
  if(words)return words;
  const week='2027-04-01',at=(day:string,hour:number)=>Date.parse(`${day}T${String(hour).padStart(2,'0')}:00:00-07:00`),now=at(week,17),report=(status:string,restrictions:string):BarReport=>({at:at(week,14),status,restrictions});
  const port=weekendPorts()[0];if(!port)throw Error('no port has a weekend letter');
  const numbers=(missing:number[]):Numbers=>({forecastAt:at(week,16),oldestRun:0,parts:PARTS.map(([after,name],i):Part=>({day:dayAfter(week,after),name,wind:[8,14],gust:[11,19],sea:[3.1,4.6],period:i?[9,12]:null,missing:i?[]:missing}))});
  const gale:Posted={warnings:[{event:'Gale Warning',from:at('2027-04-02',15),until:at('2027-04-03',21)},{event:null,from:null,until:null}],restriction:report('Restricted','30 FT'),line:null};
  const none:Posted={warnings:[],restriction:null,line:{kind:'no-restrictions',report:report('No Restrictions','')}},first=at('2027-04-02',22)/1000;
  const [warned,plain]=[lettersOf(port,week,gale,numbers([first,first+3600]),now),lettersOf(port,week,none,numbers([]),now)];
  return words=Object.fromEntries(LANGUAGES.map(language=>{
    const {panel,leave}=WEEKEND_COPY[language],said=(list:Record<string,unknown>)=>Object.values(list).map(one=>typeof one==='function'?one(port.name):one).join('\n');
    return [language,['THE BOX IN THE ACCOUNT',said(panel),'A LETTER, NOTHING POSTED, SOMETHING ON SALE',asRead(plain[language].offer),'A LETTER, SOMETHING POSTED, NOTHING ON SALE',asRead(warned[language].plain),'THE PAGE BEHIND THE UNSUBSCRIBE LINK',said(leave)].join('\n\n')];
  })) as Record<Language,string>;
}
