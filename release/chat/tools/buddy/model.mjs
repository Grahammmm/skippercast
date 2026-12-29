// Local conversation only. Resolve choices against the current guest
// directory every time, including on the final tap after the date changes.
import {dateKey,dayStamp,hourLabel,shift,shortDay,slots,weekday,windowStart} from '../../public/day.js';
import {launches} from '../../public/itinerary.js';
import {targetOptions} from '../../public/places.js';

const field=(field,text,options)=>({field,text,options});
const option=(value,label,also=[])=>({value,label,also});
const name=t=>t.name.split(' (')[0];
const normal=s=>s.trim().toLowerCase().replace(/[.,]/g,'').replace(/\s+/g,' ');

export function coastalRating({state,showScore,hideScore},offline){
  const visible=showScore && !hideScore && !offline && state.recent && state.checked &&
    !state.warnings.some(w=>w.stale);
  return visible?state:{...state,chatHidden:true,fishing:{...state.fishing,score:null},
    comfort:null,comfortScore:null,estimate:null};
}

// The date reader knows English. Without this, "mañana" would show the
// readings for the selected day.
const days=[[/\b(days?|weeks?|months?) from (today|tomorrow|tmrw|this \w+|(?:mon|tues|wednes|thurs|fri|satur|sun)day)\b/g,'$1 from now'],[/\b(rn|currently|at the moment|atm)\b/g,'right now'],[/\b(tmrw?|tmw|tomm?orr?ow)\b/g,'tomorrow'],[/pasado ma[ñn]ana/g,'day after tomorrow'],[/(por|en|de) la ma[ñn]ana/g,'morning'],[/ma[ñn]ana/g,'tomorrow'],[/\bhoy\b/g,'today'],[/\bahora\b/g,'now'],
  [/(por|en|de) la tarde/g,'afternoon'],[/(esta|por la|en la|de) noche/g,'tonight'],[/fin de semana/g,'weekend'],
  [/\bdomingo\b/g,'sunday'],[/\blunes\b/g,'monday'],[/\bmartes\b/g,'tuesday'],[/\bmi[ée]rcoles\b/g,'wednesday'],
  [/\bjueves\b/g,'thursday'],[/\bviernes\b/g,'friday'],[/\bs[áa]bado\b/g,'saturday']];
export const englishDays=text=>days.reduce((s,[from,to])=>s.replace(from,to),text.normalize('NFC').toLowerCase());

// The date reader skips a time it doesn't know and keeps the selected
// window. After a refusal that would show the wrong readings, or a window
// that is already over. Return nothing, so Chat asks for a time instead.
const number='(?:one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve)';
// "Ten days out" and "last summer" are times too.
const distant=/\b\w+ (days?|weeks?|months?) (out|away|ahead|from now|later)\b|\blast (week|weekend|month|year|season|spring|summer|fall|winter|night|time|\w+day)\b/;
export const relative=/\b(day after that|same time|that (day|morning|afternoon|time)|(tides?|winds?|swells?|waves?|it|like|there|look) then)\b/;
const unlisted=[relative,distant,/\b(soon|later|early|first (thing|light)|dawn|sunrise|sunup|midday|lunch|sunset|dusk|night|dark|christmas|new years?)\b/,/\bafter (work|school|lunch|dinner|hours)\b|\bday \d+\b/,
  /\bin (\w+ ){1,4}(minutes?|hours?|days?|weeks?|months?)\b/,/\b(in|this|next) (month|year|season|spring|summer|fall|winter)\b/,
  /\b(january|february|april|june|july|august|september|october|november|december)\b(?! \d)|\b(in|until|by|\d+) (march|may)\b/,
  new RegExp('\\b(?:at|around|by) '+number+'\\b|\\b'+number+' ?(?:[ap]\\.?m|o.?clock)\\b')];
const counted=/\bin (\w+ ){1,4}(days?|weeks?|months?|years?)\b|\b(this|next|every) (month|year)\b/;
// Another day altogether. Tides cover the whole day, so only this needs a note.
export const farOff=text=>[relative,distant,counted].some(rule=>rule.test(text));
export function askedWindow(text,choice,now){
  if(!choice || unlisted.some(rule=>rule.test(text)))return;
  const ahead=({day,slot})=>windowStart(day,slot)+3*3600>now;
  // "Right now" is the window under way, never the selected day.
  if(/\bnow\b/.test(text) && !choice.dated && !choice.timed)return slots.map(slot=>({...choice,day:dateKey(now),slot}))
    .find(w=>windowStart(w.day,w.slot)<=now && ahead(w));
  return ahead(choice)?choice:undefined;
}

// The port helper needs a full name. "Avila" or "the Noyo River" is still
// another place, and must not get this one's readings.
const common=new Set('area beach cape central channel city coast county cove fort half harbor island islands long marina moon nearshore north northern orange outer peninsula pillar point port river santa shelter south southern'.split(' '));
export function otherPlace(text,{place,places}){
  const words=p=>[p.id,p.name,p.region,p.point].join(' ').toLowerCase().split(/[^a-z]+/).filter(w=>w.length>3 && !common.has(w));
  const all=[...places.ports,...places.areas],same=p=>p.region===place.region && p.point===place.point;
  // A full name first: "Monterey, not Santa Cruz" is about Monterey, although
  // both ports share Monterey Bay.
  const flat=s=>s.toLowerCase().replace(/[^a-z]+/g,' ').trim(),titles=p=>p.name.split(/ · | \/ /).map(flat);
  const said=' '+flat(text)+' ',own=[place,...all.filter(same)].flatMap(titles);
  const named=places.ports.find(p=>p.id!==place.id && !same(p) && titles(p).some(n=>said.replaceAll(' '+n+' bay ',place.region.includes(n+'-bay')?' ':' '+n+' bay ').includes(' '+n+' ') && !own.some(o=>o.includes(n))));
  if(named)return named;
  const here=new Set([place,...all.filter(same)].flatMap(words)),asked=new Set(text.toLowerCase().replace(/\b(la|de|en) arena\b/g,' ').split(/[^a-z]+/));
  return all.find(p=>words(p).some(w=>asked.has(w) && !here.has(w)));
}

// An answer for another time or place has to say so first. Otherwise
// "wind after work" gets tomorrow morning, and Portland gets Monterey.
const states=/\b(alaska|arizona|baja|canada|ensenada|florida|hawaii|maine|mexico|nevada|new york|oregon|texas|washington|seattle|portland|miami|lakes?|reservoir|fresno|bakersfield|sacramento|stockton|modesto|redding|visalia|merced|palm springs|riverside|san bernardino|las vegas|reno|tahoe|yosemite)\b/i;
export function placeNote(text,ctx,known){
  const here=ctx.place.name.split(' · ')[0],away=!states.test(text) && otherPlace(text,ctx);
  if(away)return 'You asked about '+away.name+'. I only have '+here+' open. Switch in Places first.';
  // Port San Luis and Olde Port Beach have the same readings. Say so.
  const flat=s=>' '+s.toLowerCase().replace(/[^a-z]+/g,' ').trim()+' ',twin=ctx.places.ports.filter(p=>p.id!==ctx.place.id && p.region===ctx.place.region && p.point===ctx.place.point).flatMap(p=>p.name.split(' · ')).find(n=>flat(text).includes(flat(n)) && !flat(ctx.place.name).includes(flat(n)));
  if(twin)return twin+' and '+here+' share one forecast point.';
  // A capital marks a name. In a forecast question so does an unknown word
  // after "in" or "near".
  const water=/\b(winds?|windy|swells?|tides?|waves?|surf|forecast|weather|ramps?|fishing)\b/i.test(text);
  const named=[...text.matchAll(/\b(?:in|at|near|around|off|for|to) ((?:[A-Z][\p{L}'’]+ ?)+)/gu),...water?text.matchAll(/\b(?:in|at|near|off) (?!(?:the|a|an|my|our|your|plain|home|off|on|out|over|from|two|three|four|five|six|seven|eight|nine|ten|twelve|few|\d+)\b)([\p{L}'’]+(?: [\p{L}'’]+)?)/giu):[]].map(m=>m[1].trim());
  // "The wind for our Astoria charter" has no "in" or "near".
  if(water)for(const [,n] of text.matchAll(/[\p{Ll},] ((?:[A-Z]\p{Ll}{2,} ?)+)/gu))if(!/\b(small|craft|advisory|gale|warning|watch|coast|guard|pacific|california|fishing|friend|chat|skippercast)\b/i.test(n))named.push(n.trim());
  if(!states.test(text) && !named.some(n=>!known(n)))return '';
  return 'I may not have the place you asked about. This is for '+here+'.';
}
export function timeNote(asked,choice,shown,selected){
  if(!asked)return 'I can’t show the time you asked about. This is for '+shown+'.';
  if(!choice.dated && !choice.timed && selected)return 'This is for your selected trip, '+shown+', not the time we last talked about.';
  return '';
}
// "Check the advisory before leaving" and "a poor time until you check"
// sound like a yes once that is done.
export const noGo=text=>text.replace(/ (?:before (?:leaving|traveling|going(?: to the shore| out)?)|until you check for updates)\b/g,'');

// A go or no-go question gets a refusal first, then the dated readings to
// judge it by. Leave out the scores. A high one would read as permission, and
// so does the planner's advice, "confirm the sailing with your captain".
export function departure(refusal,{place,mode},r){
  const {wind,gust,wave}=r.metrics??{};
  const alerts=[...new Set((r.warnings??[]).map(w=>w.name))].join(' · ');
  const current=r.recent && !r.chatHidden && [wind,gust,wave].every(Number.isFinite);
  return [refusal,[place+' only',mode,shortDay(r.start),hourLabel(r.slot)+' PT'].join(' · '),
    alerts?alerts+'. A poor time to head out.':!r.checked && 'Check marine alerts.',
    current?'Peak wind '+Math.ceil(wind)+' kt, gusts '+Math.ceil(gust)+' kt, seas up to '+wave.toFixed(1)+' ft at one forecast point. That doesn’t show breaking waves or the harbor entrance.':
      'No current wind and sea reading for this window.'].filter(Boolean).join('\n');
}

export function resolveOption(prompt,text){
  const input=normal(text);
  return prompt?.options?.find(o=>[o.label,...o.also].some(s=>normal(s)===input));
}

export function conversation(ctx,draft){
  const {now,mode,place}=ctx;
  const {day,slot,target,launch,back,speed}=draft;
  const days=Array.from({length:7},(_,i)=>shift(dateKey(now),i));
  const future=d=>slots.filter(s=>windowStart(d,s)>=now);
  if(!days.includes(day) || !future(day).length){
    const choices=days.filter(d=>future(d).length).map(d=>{
      const t=dayStamp(d),index=days.indexOf(d);
      const when=index===0?'Today':index===1?'Tomorrow':weekday(t);
      return option(d,when+' · '+shortDay(t),[d,when,weekday(t),shortDay(t)]);
    });
    return field('day','Which day? I’ll only offer departures still ahead.',choices);
  }
  if(!future(day).includes(slot))return field('slot','When would you like to start? All times are Pacific.',
    future(day).map(h=>option(h,hourLabel(h),[hourLabel(h).replace(' ','')])));
  const available=targetOptions(ctx.guide.species,place);
  const chosen=available.find(t=>t.id===target);
  if(!chosen){
    const priority=t=>t.id===ctx.target?0:1;
    return field('target','What are you fishing for?',available.toSorted((a,b)=>priority(a)-priority(b)).map(t=>option(t.id,name(t))));
  }
  const common=shortDay(dayStamp(day))+' at '+hourLabel(slot)+' PT · '+name(chosen);
  if(ctx.coastalPlan)return {destination:'coast',text:common+'. '+(mode==='Kayak'?
    'Check the launch, wind and return conditions in the kayak planner.':'Review this spot and the latest conditions in the planner.')};
  if(mode==='Charter')return {destination:'port',text:common+'. Compare the fleet and confirm times with the operator.'};
  const ramps=launches(place.id);
  if(mode!=='Boat' || !['rock','soft'].includes(chosen.habitat?.group) || !ramps.length)
    return {destination:'spots',text:common+'. I’ll open the map to compare the available spots.'};
  const ramp=ramps.find(r=>r.id===launch);
  if(!ramp)return field('launch','Where will you launch?',ramps.map(r=>option(r.id,r.name)));
  if(!Number.isInteger(back) || back<slot+2 || back>19)return field('back','When do you want to be back? I’ll keep 30 minutes in reserve.',
    Array.from({length:18-slot},(_,i)=>i+slot+2).map(h=>option(h,hourLabel(h),[hourLabel(h).replace(' ','')])));
  if(![8,12,18].includes(speed))return field('speed','What cruising speed should I plan for?',[8,12,18].map(n=>option(n,n+' kt',[String(n),n+' knots'])));
  return {destination:'plan',text:common+' · '+ramp.name+' · '+speed+' kt · back by '+hourLabel(back)+' PT. The route is a planning sketch, not for navigation.'};
}
