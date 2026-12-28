// The trip page as HTML: works without JavaScript and loads none. It prints only the water, the hours and the numbers: never a spot,
// coordinates, a name, a boat, an address, a limit or an account. Order (PRODUCT 6.2): warnings, a withdrawn call, the entrance, the
// season, the result, then the numbers. The result, what the last message said and a withdrawn call print only for someone who has ticked
// the terms, and nothing else on the page, no sentence, order or attribute, may depend on the trip's limits or the boat's length. The launch
// shows in one thing: a trip from Port San Luis has no entrance section and is not held by one (PRODUCT 4.5).
import {html,raw} from './advisor/pages/render.ts';
import type {Html} from './advisor/pages/render.ts';
import {callWords} from './trip-call.ts';
import type {HourNames,TripCall} from './trip-call.ts';
import {says} from './bar-report.ts';
import type {KeptHour} from './trip-kept.ts';
import type {TripPageData} from './trip-page.ts';
import {TRIP_COPY} from '../web/trip-page-copy.ts';
import type {TripCopy,TripLanguage} from '../web/trip-page-copy.ts';
import {TRIP_TERMS} from '../web/trip-page-terms.ts';

export interface PageView {
  language:TripLanguage;
  /** The stylesheet and icon tags of the site's readable shell. */ head:string;
  origin:string; id:string;
  /** `?lang=` when the address carries it, so forms and links keep the language. */ query:string;
}

function words(zone:string,copy:TripCopy){
  const parts=new Intl.DateTimeFormat('en-US',{timeZone:zone,hour:'numeric',minute:'2-digit',hourCycle:'h23'});
  const clock=(at:number)=>{const p=Object.fromEntries(parts.formatToParts(at).map(x=>[x.type,x.value]));return copy.clock(Number(p.hour),Number(p.minute));};
  const day=(at:number)=>new Intl.DateTimeFormat(copy.locale,{timeZone:zone,weekday:'short',month:'short',day:'numeric'}).format(at);
  const weekday=new Intl.DateTimeFormat(copy.locale,{timeZone:zone,weekday:'short'}),monthDay=new Intl.DateTimeFormat(copy.locale,{timeZone:zone,month:'short',day:'numeric'});
  /** "Fri 11 am"; from six days back, where a weekday could be either of two, "Dec 14, 11 am". */
  const recent=(at:number,now:number)=>now-at<6*24*3600000?`${weekday.format(at)} ${clock(at)}`:`${monthDay.format(at)}, ${clock(at)}`;
  const calendar=(date:string)=>new Intl.DateTimeFormat(copy.locale,{timeZone:'UTC',weekday:'short',month:'short',day:'numeric'}).format(new Date(date+'T12:00:00Z'));
  /** Unix seconds: hours in a row read as one span. */
  const spans=(times:number[])=>{const out:[number,number][]=[];for(const t of times){const last=out.at(-1);if(last&&t-last[1]===3600)last[1]=t;else out.push([t,t]);}
    return out.map(([a,b])=>clock(a*1000)+(b>a?' – '+clock(b*1000):'')).join(', ');};
  const names:HourNames={hour:t=>clock(t*1000),hours:spans};
  return {clock,day,recent,calendar,spans,names,stamp:(at:number)=>`${day(at)}, ${clock(at)}`};
}

const nwsLink=(copy:TripCopy,zone:string)=>html`<a href="https://forecast.weather.gov/MapClick.php?TextType=2&zoneid=${zone}" rel="noopener noreferrer">${copy.nws}</a>`;

function warnings(data:TripPageData,copy:TripCopy,say:ReturnType<typeof words>):Html{
  const now=data.now??data.kept;
  const list=(now?.warnings??[]).map(w=>html`<li><strong>${w.event??copy.unreadableNotice}</strong>${w.from===null?'':' '+copy.from(say.stamp(w.from))}${w.until===null?'':' '+copy.until(say.stamp(w.until))}</li>`);
  return html`<h2>${copy.warnings}</h2>
${list.length?html`<ul class="gap trip-warnings">${list}</ul>`:''}${!now||data.state==='early'?'':!now.alertsRead?html`<p class="gap">${data.kept?copy.alertsUnreadThen:copy.alertsUnread}</p>`:list.length?'':html`<p>${copy.noWarnings}</p>`}
<p>${nwsLink(copy,data.marineZone)}</p>`;
}

/** The Coast Guard's report in its own terms, always with its day, and our estimate. The same for a boat of any length. */
function entrance(data:TripPageData,copy:TripCopy,say:ReturnType<typeof words>):Html|string{
  const now=data.now,held=now?.entrance;
  if(!now||!held)return '';
  const report=held.report;
  const guard=report?copy.guard(say.recent(report.at,Date.parse(now.assessment.checked_at))):'';
  const said=report?says(report):'nothing';
  let line=held.kind==='no-restrictions'?copy.noRestrictions(guard):held.kind==='none-yet-today'?copy.noneToday:copy.entranceUnread;
  if(held.kind==='restricted'&&report&&typeof said==='object'){
    line=said.feet!==null?copy.someBoats(guard,said.feet):/\bclos/i.test(report.status)?copy.closed(guard):/\ball\b/i.test(report.restrictions??'')?copy.allBoats(guard):copy.unclear(guard);
  }
  const hazardous=held.estimate.hazardous;
  return html`<h2>${copy.entrance}</h2>
<p${held.kind==='restricted'?raw(' class="gap"'):''}>${line}</p>${hazardous===null?'':html`<p class="gap">${copy.hazardous(say.clock(hazardous*1000))}</p>`}${held.estimate.judged?'':html`<p>${copy.unjudged}</p>`}`;
}

function season(data:TripPageData,copy:TripCopy,say:ReturnType<typeof words>):Html|string{
  const a=data.now?.assessment;
  if(!a)return '';
  const notes=a.rules??[];
  const note=(text:string)=>Object.hasOwn(copy.seasonNotes,text)?html`${copy.seasonNotes[text]!}`:html`<span lang="en">${text}</span>`;
  const link=html`<p><a href="https://wildlife.ca.gov/OceanSportfishMap" rel="noopener noreferrer">${copy.cdfw}</a></p>`;
  if(notes.length){
    const title=a.legal==='closed'?copy.seasonClosed:a.legal==='restricted'?copy.seasonRestricted:copy.seasonUnconfirmed;
    return html`<h2>${copy.season}</h2><div class="gap"><p><strong>${title}</strong></p><ul>${notes.map(n=>html`<li>${note(n)}</li>`)}</ul></div>${link}`;
  }
  return a.legal==='reviewed season'&&data.reviewedAt!==null?html`<h2>${copy.season}</h2><p>${copy.seasonOpen(say.day(data.reviewedAt))}</p>${link}`:'';
}

/** What could not be checked, what holds every trip, and what the forecast has that the limits don't judge. Everyone sees it. */
function conditions(data:TripPageData,copy:TripCopy,say:ReturnType<typeof words>,ticked:boolean):Html|string{
  const now=data.now;
  if(!now||data.state==='early')return '';
  // Hours that lack a number, not the hours that lack one with a limit: those tell which limits are blank.
  const a=now.assessment,unchecked=now.hours.filter(h=>h.wind===null||h.gust===null||h.sea===null).map(h=>h.t),lines:string[]=[];
  if(!now.forecastRead)lines.push(copy.couldNotForecast);
  else if(unchecked.length)lines.push(copy.notChecked(say.spans(unchecked)));
  // Only what holds a trip of any boat and any limits. Once ticked, the result says it.
  if(now.heldForAll&&!data.numbersOnly&&!data.carries&&!ticked)lines.push(copy.cannot);
  const fog=now.hours.filter(h=>h.fog).map(h=>h.t),storm=now.hours.filter(h=>h.storm).map(h=>h.t);
  const notes=[...storm.length?[copy.storm(say.spans(storm))]:[],...fog.length?[copy.fog(say.spans(fog))]:[],...a.notes?.includes('Fog not checked')?[copy.fogUnchecked]:[],
    ...a.notes?.includes('Thunderstorms not checked')?[copy.stormUnchecked]:[],...a.swell_period?[copy.longSwell(Math.round(a.swell_period))]:[]];
  // Its own heading: without one these read as part of the season rules above.
  return lines.length||notes.length?html`<h2>${copy.notes}</h2>${lines.map(line=>html`<p class="gap">${line}</p>`)}${notes.map(line=>html`<p>${line}</p>`)}`:'';
}

/** The limits left blank, named with a result: "within" speaks only for the ones that are set. */
export interface Blank {wind:boolean;gust:boolean;sea:boolean;chop:boolean}
const blankNote=(blank:Blank,copy:TripCopy):Html|string=>{const missing=(['wind','gust','sea','chop'] as const).filter(key=>blank[key]).map(key=>copy.blankNames[key]);return missing.length?html`<p>${copy.blank(missing.join(', '))}</p>`:'';};
function resultWords(call:TripCall,copy:TripCopy,say:ReturnType<typeof words>,blank:Blank):Html{
  const lines=callWords(call,say.names,copy.phrases);
  // "Above" beside a warning or a restriction: both are said.
  if(call.blocks.length&&!lines.includes(copy.phrases.cannot))lines.push(copy.phrases.cannot);
  return html`${lines.map(line=>html`<p><strong>${line}</strong></p>`)}${blankNote(blank,copy)}`;
}

/**
 * What the last message said, in its own words, when the page says something else. A forecast that got better is not sent, so the page can be milder
 * than the message that led here. The result has changed when a message sent now would say another thing; "close" may only be said finer here.
 */
function lastMessage({told,now:checked}:TripPageData,copy:TripCopy,say:ReturnType<typeof words>,now:number):Html|string{
  if(!told||!checked)return '';
  const same=checked.words===told.words;
  return same&&(!told.within||checked.assessment.call?.result==='within')?'':html`<p class="gap">${copy.lastMessage(say.recent(told.at,now),copy.quote(told.words))}${same?'':' '+copy.changedSince}</p>`;
}

const one=(n:number|null)=>n===null?null:n.toFixed(1),whole=(n:number|null)=>n===null?null:String(Math.round(n));

export interface ResultGate {ticked:boolean;asked:boolean;blank:Blank}
function result(data:TripPageData,view:PageView,copy:TripCopy,say:ReturnType<typeof words>,gate:ResultGate,now:number):Html|string{
  // Once the trip is over there is only what was last sent. Whether anything was can depend on the limits, so that is said behind the tick too.
  const over=data.state==='over',call=data.state==='watching'?data.now?.assessment.call:undefined,sent=over?data.told:null;
  // A safety stop can hide an earlier result. That does not mean no message went out.
  if(data.numbersOnly||data.carries||!call&&!over||over&&data.halted&&!sent)return '';
  if(!gate.ticked){
    const terms=TRIP_TERMS[view.language];
    return html`<h2 id="result">${copy.result}</h2>
<p>${over?copy.gateOver:copy.gate}</p>
<form method="post" action="/t/${view.id}/terms${view.query}">
<p class="gap">${terms.notice}</p>
${gate.asked?html`<p class="gap" role="alert">${copy.tickFirst}</p>`:''}<label class="trip-check"><input type="checkbox" name="terms" value="${TRIP_TERMS.version}" required><span>${terms.box}</span></label>
<button type="submit">${copy.show}</button>
</form>`;
  }
  return html`<h2 id="result">${copy.result}</h2>
<article>${call?html`${lastMessage(data,copy,say,now)}${resultWords(call,copy,say,gate.blank)}`:sent?html`<p>${copy.lastSent(say.stamp(sent.at))}</p><p><strong>${copy.quote(sent.words)}</strong></p>${blankNote(gate.blank,copy)}`:html`<p>${copy.nothingSent}</p>`}
<p>${copy.planningAid} ${nwsLink(copy,data.marineZone)}</p></article>`;
}

function numbers(data:TripPageData,copy:TripCopy,say:ReturnType<typeof words>):Html|string{
  const {now,kept}=data;
  if(kept)return html`<h2>${copy.hourly}</h2>${kept.hours.length?html`${table(kept.hours,copy,say)}<p class="small">${copy.asKept}</p>`:''}${kept.missing.length?html`<p class="gap">${copy.notKept(say.spans(kept.missing))}</p>`:''}`;
  if(!now)return '';
  return html`<h2>${copy.hourly}</h2>${now.forecastRead?table(now.hours,copy,say):html`<p>${copy.noForecast}</p>`}`;
}
function table(hours:KeptHour[],copy:TripCopy,say:ReturnType<typeof words>):Html{
  const c=copy.columns,cell=(value:string|null,none=copy.noReading)=>value??html`<span class="small">${none}</span>`;
  return html`
<div class="forecast-table-wrap" role="region" tabindex="0" aria-label="${copy.hourly}"><table class="trip-hours"><thead><tr><th scope="col">${c.hour}</th><th scope="col">${c.wind}</th><th scope="col">${c.gust}</th><th scope="col">${c.sea}</th><th scope="col">${c.chop}</th></tr></thead><tbody>
${hours.map(h=>html`<tr><th scope="row">${say.clock(h.t*1000)}</th><td>${cell(whole(h.wind))}</td><td>${cell(whole(h.gust))}</td><td>${cell(one(h.sea))}${h.sea!==null&&h.period!==null?html`<br><span class="small">${copy.period(Math.round(h.period))}</span>`:''}</td><td>${cell(one(h.chop),copy.noChop)}</td></tr>`)}
</tbody></table></div>
<p class="small">${copy.higher}</p>`;
}

function buoy(data:TripPageData,copy:TripCopy,say:ReturnType<typeof words>,now:number):Html|string{
  if(data.state==='stopped')return '';
  const b=data.buoy;
  if(!b)return html`<h2>${copy.buoy}</h2><p>${copy.noBuoy}</p>`;
  const readings=[...b.seas===null?[]:[copy.buoySeas(b.seas.toFixed(1),b.period===null?null:Math.round(b.period))],...b.wind===null?[]:[copy.buoyWind(Math.round(b.wind),b.gust===null?null:Math.round(b.gust))],
    ...b.water===null?[]:[copy.buoyWater(Math.round(b.water))]];
  return html`<h2>${copy.buoy}</h2><p>${readings.join(', ')}.</p><p class="small">${copy.buoyAt(b.name,say.stamp(b.at))}${now-b.at>3*3600000?' '+copy.buoyOld:''}</p>`;
}

/** ECMWF's licence asks for its own words (as server/public-record-page.ts prints them). */
export const ECMWF=(year:string)=>`ECMWF data: Copyright © ${year} European Centre for Medium-Range Weather Forecasts (ECMWF). Source: www.ecmwf.int. Published under Creative Commons Attribution 4.0 International. Changed here: read at one point, converted to knots and feet, and put on the hour. ECMWF does not accept any liability for errors or omissions in the data, their availability, or any loss or damage arising from their use.`;
const credits=(copy:TripCopy,date:string):Html=>html`<h2>${copy.credits}</h2><p class="small">${copy.creditLines}</p>
<p class="small" lang="en">${ECMWF(date.slice(0,4))} <a href="https://creativecommons.org/licenses/by/4.0/" rel="noopener noreferrer">CC BY 4.0</a></p>`;

/** Everything around the content. No tag carries anything of the trip, so a preview card shows nothing of it. */
function document(view:Pick<PageView,'language'|'head'|'origin'>,content:Html,switchHref:string|null):string{
  const copy=TRIP_COPY[view.language],other=view.language==='es'?'en':'es';
  return html`<!doctype html>
<html lang="${view.language}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="color-scheme" content="dark">
<meta name="robots" content="noindex,nofollow">
<meta name="referrer" content="no-referrer">
<title>${copy.title}</title>
<meta name="description" content="${copy.cardText}">
<meta property="og:type" content="website">
<meta property="og:site_name" content="SkipperCast">
<meta property="og:title" content="${copy.cardTitle}">
<meta property="og:description" content="${copy.cardText}">
<meta property="og:image" content="${view.origin}/skippercast-preview.jpg">
<meta name="twitter:card" content="summary">
${raw(view.head)}
</head>
<body class="coast-readable trip-page">
<a class="skip-link" href="#main">${copy.skip}</a>
<header><a class="brand" href="/">SkipperCast</a>${switchHref?html`<a class="trip-lang" href="${switchHref}" hreflang="${other}" lang="${other}">${copy.other}</a>`:''}</header>
<main id="main">
${content}
</main>
<footer><p>${copy.chart}</p><p><a href="/terms">${copy.terms}</a> · <a href="/privacy">${copy.privacy}</a></p></footer>
</body>
</html>
`.value;
}

const heading=(data:TripPageData,copy:TripCopy,say:ReturnType<typeof words>):Html=>html`<h1>${say.calendar(data.date)}${data.launch===null||data.end===null?'':` · ${copy.span(say.clock(data.launch),say.clock(data.end))}${data.overnight?' '+copy.nextDay:''}`}</h1>
<p>${copy.water}: <strong>${data.water}</strong>${data.water===data.area?'':` · ${data.area}`}</p>`;

export interface TripPageOptions {gate:ResultGate;viewer:'owner'|'signed-out'|'signed-in';signIn:string|null;closes:string;now:number;/** The small card of the offer, for the owner at its moments. */ offer?:Html|null}
export function tripPage(data:TripPageData,view:PageView,{gate,viewer,signIn,closes,now,offer=null}:TripPageOptions):string{
  const copy=TRIP_COPY[view.language],say=words(data.zone,copy),url=`${view.origin}/t/${view.id}`,open=data.state==='early'||data.state==='watching';
  const checked=!open&&!(data.kept&&data.checkedAt!==null)?'':html`<p class="small">${data.checkedAt===null?copy.neverChecked:copy.lastChecked(say.stamp(data.checkedAt))}</p>`;
  const state=data.state==='stopped'?html`<div class="gap"><h2>${copy.stopped}</h2><p>${copy.stoppedText}</p></div>`:data.state==='over'?html`<p class="scope">${copy.over}</p>`
    :data.state==='early'?html`<p class="scope">${copy.early}</p>`:'';
  const notOwn=data.numbersOnly&&data.state!=='stopped'?html`<p class="gap">${data.mode==='kayak'?copy.kayak:copy.notOwnBoat}</p>`:data.carries&&data.state!=='stopped'?html`<p class="gap">${data.carries==='warnings'?copy.warningsOnly:copy.notWatched}</p>`:'';
  // K-08: the "email me a confirm link" button belongs beside the sign-in line, for someone who is not signed in.
  const cancel=!open?'':viewer==='owner'?html`<p><a class="button" href="/t/${view.id}/cancel${view.query}">${copy.stop}</a></p>`
    :viewer==='signed-out'?html`<p class="small">${copy.yourTrip}${signIn?html` <a href="${signIn}">${copy.signIn}</a>`:''}</p>`:'';
  const share=html`<h2>${copy.share}</h2>
<p class="trip-share"><a class="button" href="sms:?&body=${encodeURIComponent(url)}">${copy.shareSms}</a> <a class="button" href="mailto:?body=${encodeURIComponent(url)}">${copy.shareMail}</a></p>
<p><label class="small" for="trip-link">${copy.link}</label><input id="trip-link" class="trip-link" type="url" readonly value="${url}"></p>`;
  const content=html`${heading(data,copy,say)}
${checked}
${state}
${data.state==='stopped'?html`<p>${nwsLink(copy,data.marineZone)}</p>`:html`${warnings(data,copy,say)}
${data.halted&&!data.numbersOnly&&data.state!=='early'?html`<p class="gap"><strong>${copy.halted}</strong></p>`:''}${gate.ticked&&data.withdrawn&&!data.numbersOnly?html`<p class="gap"><strong>${copy.withdrawn}</strong></p>`:''}
${entrance(data,copy,say)}
${season(data,copy,say)}
${conditions(data,copy,say,gate.ticked)}
${result(data,view,copy,say,gate,now)}
${numbers(data,copy,say)}
${notOwn}
${buoy(data,copy,say,now)}`}
${offer??''}
${share}
${cancel}
${credits(copy,data.date)}
<p class="small">${copy.closes(say.calendar(closes))}</p>`;
  return document(view,content,`/t/${view.id}?lang=${view.language==='es'?'en':'es'}`);
}

/** The question before the owner's cancel. Only the button on it changes anything. */
export function cancelPage(data:TripPageData,view:PageView):string{
  const copy=TRIP_COPY[view.language],say=words(data.zone,copy);
  return document(view,html`${heading(data,copy,say)}
<h2>${copy.stopAsk}</h2><p>${copy.stopText}</p>
<form method="post" action="/t/${view.id}/cancel${view.query}"><button type="submit">${copy.stopYes}</button></form>
<p><a class="button" href="/t/${view.id}${view.query}">${copy.keep}</a></p>`,null);
}

/** One plain page with a sentence or two: nothing of any trip, and the same bytes for every reason it is shown. */
export function plainPage(view:Pick<PageView,'language'|'head'|'origin'>,kind:'gone'|'refused'|'failed'):string{
  const copy=TRIP_COPY[view.language];
  const content=kind==='gone'?html`<h1>${copy.gone}</h1><p>${copy.goneText}</p>`:kind==='refused'?html`<h1>SkipperCast</h1><p>${copy.refused}</p>`:html`<h1>SkipperCast</h1><p>${copy.failed}</p>`;
  return document(view,content,null);
}
