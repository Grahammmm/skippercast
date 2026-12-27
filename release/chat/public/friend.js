import {dateKey, shift, outlook, shortDay, clock, hour, windowLabel, slots, matches, weekday, dayStamp} from './day.js';
import {modes} from './places.js';

export const normalize = text => text.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

import {ruleText,ruleURL,tideReference} from './source-links.js';
export {ruleText,ruleURL,tideReference};

function tripText(r) {
  if(r.forecastGap)return r.warnings.length ? r.reason+' Forecast update failed.'
    : 'Forecast update failed. Check the wind and waves again before leaving.';
  const forecast = r.metrics;
  return r.title + '. ' + r.reason + (forecast
    ? ' Peak wind ' + Math.ceil(forecast.wind) + ' kt, gusts ' + Math.ceil(forecast.gust) + ' kt, seas up to ' + forecast.wave.toFixed(1) + ' ft.'
    : ' No complete forecast for this window.');
}
const has = (line, key) => (' ' + line + ' ').includes(' ' + key + ' ');

// Resolve against the seven California dates in the picker. Keep punctuation
// until we have read calendar dates and clock times. Otherwise "12/15" and
// "9:30" can disappear and quietly return the currently selected departure.
const months='jan feb mar apr may jun jul aug sep oct nov dec'.split(' ');
function requestedWindow(input,ctx) {
  const today=dateKey(ctx.now), days=new Set(), times=new Set();
  const week=Array.from({length:7},(_,i)=>shift(today,i));
  function calendar(m,d,y) {
    days.add(week.find(day=>(!y || day.startsWith(y+'-')) &&
      Number(day.slice(5,7))===Number(m) && Number(day.slice(8))===Number(d)));
    return ' ';
  }
  const raw=input.toLowerCase()
    .replace(/\b(\d{4})-(\d\d?)-(\d\d?)\b/g,(_,y,m,d)=>calendar(m,d,y))
    .replace(/\b(\d\d?)\/(\d\d?)(?:\/(\d{4}|\d\d))?\b/g,(_,m,d,y)=>calendar(m,d,y?.length===2?'20'+y:y))
    .replace(/\b(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\.?\s+(\d\d?)(?:st|nd|rd|th)?\b(?:,?\s+(\d{4})\b)?/g,
      (_,m,d,y)=>calendar(months.indexOf(m.slice(0,3))+1,d,y))
    .replace(/\b(\d\d?)(?::(\d\d))?\s*([ap])\.?\s*m\b\.?/g,(_,h,min,ap)=>{
      times.add(h>=1 && h<=12 && (!min || min==='00') ? h%12+(ap==='p'?12:0) : NaN);
      return ' ';
    });
  const text=normalize(raw);
  if (/\d\s*[:/-]\s*\d/.test(raw) || /\b(?:at|around|on the) \d+\b|\b\d+(?:st|nd|rd|th)\b/.test(text) ||
      /\b(tonight|evening|overnight|yesterday|20\d\d|next week|weekend|next month|noon|midnight)\b/.test(text))return null;
  for(const [term] of text.matchAll(/\b(today|day after tomorrow|tomorrow|sun(?:day)?|mon(?:day)?|tue(?:s|sday)?|wed(?:nesday)?|thu(?:rs|rsday)?|fri(?:day)?|sat(?:urday)?)\b/g)){
    days.add(term==='today'?today:term==='tomorrow'?week[1]:term==='day after tomorrow'?week[2]:
      week.find(day=>weekday(dayStamp(day)).toLowerCase()===term.slice(0,3)));
  }
  const morning=has(text,'morning'), afternoon=has(text,'afternoon');
  if(/\bthis (morning|afternoon)\b/.test(text))days.add(today);
  const day=days.size?[...days][0]:ctx.day;
  const slot=times.size?[...times][0]:afternoon?13:morning?7:ctx.slot;
  if(!day || days.size>1 || times.size>1 || !slots.includes(slot) ||
    (morning && slot>=12) || (afternoon && slot<12))return null;
  const mode=modes.find(m=>has(text,m.toLowerCase())) || ctx.mode;
  return {mode,day,slot,dated:days.size>0,timed:times.size>0,morning,afternoon};
}

function compose(input,ctx,choice) {
  const text = normalize(input);
  if (/\b(emergency|overboard|distress|sinking|rescue|mayday)\b/.test(text)) {
    return 'I cannot contact rescuers. Use local emergency services or the Coast Guard immediately.';
  }
  const {place,guide,now} = ctx;
  const where = ctx.places.ports.concat(ctx.places.areas)
    .find(p => [p.id.replace(/^area-/, ''), ...p.name.split(/ · | \/ /)].some(n => has(text,normalize(n))));
  if (where && where.id !== place.id && (where.region !== place.region || where.point !== place.point)) {
    return 'Switch to ' + where.name + ' in Places first. I only have ' + place.name + ' open.';
  }
  const excluded = /\b(yelloweye|quillback|cowcod|bronzespotted)\b/.test(text);
  const requested = guide.species.find(s => has(text, normalize(s.id)) || has(text,normalize(s.name.split(' (')[0]))
    || (excluded && s.id==='rockfish'));
  const watching=text==='watch' || /my (settings|notifications|watch|limits)/.test(text);
  const target = watching && ctx.rule ? ctx.rule.target : requested?.id || ctx.target;
  if (!choice) {
    const last=shortDay(dayStamp(shift(dateKey(now),6)));
    return 'Pick a day from '+shortDay(now)+' to '+last+' and one time (7 am, 10 am or 1 pm Pacific). Try "Wind tomorrow at 10 am".';
  }
  const {day,slot,mode} = choice;
  const local = {...ctx, mode, day, slot, target};
  const r = outlook(local);
  const label = place.name.split(' · ')[0] + ' · ' + shortDay(r.start) + ', ' + windowLabel(slot) + ' PT. ';
  if (watching) {
    if (!ctx.rule || mode!==ctx.mode) return label + 'Check Notifications for this port and mode.';
    const limits = 'You chose Comfort '+ctx.rule.comfort+'/10'+(ctx.rule.fishing?', Fishing '+ctx.rule.fishing+'/10':' only')+', up to '+ctx.rule.wind+' kt wind and '+ctx.rule.wave+' ft seas. ';
    return label + limits + (matches(r, ctx.rule, mode) ? 'Window matches. ' :
      r.comfort === null ? 'No rated window. ' : 'Outside your limits. ') + r.reason;
  }
  if (excluded || /\b(rule|rules|keep|legal|closures?|open|limits?|regulations?|allowed|take|size|mpa|season)\b/.test(text)) {
    const fish=text.match(/\b(yelloweye|quillback|cowcod|bronzespotted)\b/)?.[0] || requested?.id || '';
    return {text:label + ruleText(r.rules) + ' I can’t confirm it’s legal. See wildlife.ca.gov/Fishing/Ocean',
      link:ruleURL(fish,day,mode),name:'Check the rules'};
  }
  if (/\b(bar|safe|safety|cross|crossing|danger|warning|warnings|alert|alerts|hazard|hazards)\b/.test(text)) {
    return label + 'I can’t clear a crossing or route. ' + tripText(r) + ' Check NWS and local harbor notices.';
  }
  if (/\b(tides?|high water|low water)\b/.test(text)) {
    const ref=tideReference(ctx);
    if(ref && !ctx.pack.tides)return 'Tide update failed. Check NOAA station '+ref.station+' ('+ref.name+').';
    const high=has(text,'high'),low=has(text,'low');
    const kind=high===low?null:high?'H':'L';
    // “Next tide” on a future trip starts at departure. A question about a
    // particular tide or day can include earlier turns that are still ahead.
    const departure=choice.timed || /\b(trip|departure|depart|launch|leave|leaving)\b/.test(text);
    const after=has(text.replace(/\bday after tomorrow\b/g,' '),'after');
    const wholeDay=high || low || choice.dated || choice.morning || choice.afternoon || day===dateKey(now);
    const turns=r.turns.filter(([t,k])=>{
      if(t<now || kind && kind!==k)return false;
      if(choice.morning && hour(t)>=12)return false;
      if(choice.afternoon && (hour(t)<12 || hour(t)>=18))return false;
      if(departure)return has(text,'before')?t<r.start:after?t>r.start:t>=r.start;
      return wholeDay || t>=r.start;
    });
    if(!turns.length){
      const what=kind==='H'?'high tide':kind==='L'?'low tide':'tide time';
      return 'No matching '+what+' listed for '+shortDay(r.start)+'.';
    }
    const station=ctx.pack.tides.name.replace(/^NOAA | reference tide predictions$/g,'');
    return station+' · '+shortDay(r.start)+' PT · '+turns.slice(0,2)
      .map(([t,type,h]) => (type === 'H' ? 'high ' : 'low ') + h + ' ft at ' + clock(t)).join(', ')
      + '. Tide heights don’t predict currents.';
  }
  if (/\b(launch|ramp|access|pier|beach|parking|where (should|can|do|to) (i |we )?(go|fish))\b/.test(text)) {
    const refs = guide.access[place.id];
    const key = has(text,'beach') || mode==='Shore' ? 'beach' : mode === 'Pier' ? 'shore' : mode === 'Kayak' ? 'kayak' : 'launch';
    const ref = refs?.[key];
    return label + (ref ? ref.name + ' (' + (ref.kind || key) + '). Check the operator for current hours, access and restrictions.'
      + (['rental','historic'].includes(ref.kind) ? ' Personal launching is unverified.' : '') : 'No verified access reference here. Try a named port.');
  }
  const fishing=/\b(catch|chances|reports?|biting|bite|fish|fishing|fishability|score|outlook)\b/.test(text) ||
    (requested && /\b(best|compare|when|which time)\b/.test(text));
  const jump=(response,slot,view='trip')=>({text:response,link:['seeDay',view,mode,day,slot,target].join(':'),
    name:view==='map'?'See habitat':'See the day'});
  if (/\b(best|calmest|compare|when|window|windows|week)\b/.test(text) && !fishing) {
    const open = slots.map(h => outlook({...local,slot:h})).filter(w => w.comfort !== null)
      .sort((a,b) => (b.comfort ?? 0) - (a.comfort ?? 0) || (a.metrics?.wave ?? 0) - (b.metrics?.wave ?? 0));
    if (!open.length) return label+'I can’t rate any of these times. '+r.reason;
    return jump(place.name+' · '+shortDay(r.start)+'. '+windowLabel(open[0].slot)+
      ' PT rates highest for comfort offshore. Check the full route and return separately.',open[0].slot);
  }
  if (has(text,'should i go') && fishing && !/\b(when|best|which time)\b/.test(text) && r.card) {
    return jump(label+r.card.name.split(' (')[0]+' Fishing outlook '+r.fishing.score+'/10. '+tripText(r),slot);
  }
  if (!fishing && /\b(weather|forecast|waves?|swell|windy?|seas?|gusts?|go|trip|conditions|comfort|tomorrow|today)\b/.test(text)) {
    return label + mode + ' · ' + tripText(r) + ' This only covers the forecast point.';
  }
  if (fishing) {
    if (!r.card) return label+'Choose a species listed for this coast first.';
    const species=r.card.name.split(' (')[0];
    if (/\b(when|best|compare|which time)\b/.test(text)) {
      const best=slots.map(h=>outlook({...local,slot:h})).filter(w=>w.comfort!==null)
        .sort((a,b)=>b.fishing.score-a.fishing.score || (b.comfort??0)-(a.comfort??0))[0];
      if (!best) return jump(label+species+' Fishing outlook '+r.fishing.score+'/10. I can’t suggest a window. '+r.reason,slot);
      return jump(place.name+' · '+shortDay(best.start)+'. '+windowLabel(best.slot)+' PT has the highest '+species+
        ' outlook among rated windows. Fishing '+best.fishing.score+'/10, Comfort '+best.comfort+'/10. Check local rules and the route.',best.slot);
    }
    const report=r.fishing.reports?'Includes recent reports. ':'No current bite report. ';
    const response=label+species+' Fishing outlook '+r.fishing.score+'/10. '+report+
      (r.comfort===null?r.reason+' ':'')+r.fishing.source+'. Timing is a rough guide.';
    return requested || /score|fishability|outlook/.test(text) ? jump(response,slot) : response;
  }
  if (requested || /\b(habitat|bait|lives|species|bottom|reef|depth|kelp)\b/.test(text)) {
    if (!r.card) return label + 'I don’t have a local species card for that target.';
    const fact = has(text, 'bait') ? r.card.bait : has(text,'depth') ? r.card.depth : r.card.habitat;
    return jump(r.card.name + ' · ' + (fact?.value || 'No checked detail here.') + ' ' +
      (fact ? 'Source checked ' + fact.checked_at + '. ' : '') + 'Fish may use these areas. Bites vary.',slot,'map');
  }
  return 'Try asking “How windy will it be in '+place.name+' tomorrow morning?” I can also help with tides, access, habitat and rules.';
}

// One answer, with a related action in the app. A text client keeps the facts and drops the buttons.
export function answer(input,ctx) {
  const choice=requestedWindow(input,ctx);
  const text=compose(input,ctx,choice);
  if (typeof text!=='string') return text;
  if (/cannot contact rescuers/.test(text)) return {text};
  if (/Switch to /.test(text)) return {text,link:'places',name:'Change port'};
  if (!choice) return {text,link:'window',name:'Choose a time'};
  if (/Fishing outlook/.test(text)) return {text,link:'view:map',name:'See habitat'};
  if (/habitat|species card|Fish may use/.test(text)) return {text,link:'view:map',name:'See habitat'};
  if (/operator|access reference/.test(text)) return {text,link:'view:port',name:'See access'};
  if (/notifications|You chose/i.test(text)) return {text,link:'view:alerts',name:'Change notifications'};
  return {text,link:['seeDay','trip',choice.mode,choice.day,choice.slot].join(':'),name:'See the day'};
}

export const reply=(input,ctx)=>answer(input,ctx).text;
