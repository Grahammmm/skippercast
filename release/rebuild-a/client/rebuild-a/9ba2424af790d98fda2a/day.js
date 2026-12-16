import {fishingHour, fishingWindow, prepareFishing} from './outlook.js';
import {weights} from './catalog/fishing-v1.js';

// All times in the wire format are UTC seconds. Windows belong to the California day, even on DST changes.
export {modes,nearest} from './places.js';
export const slots = [7, 10, 13];
const zone = 'America/Los_Angeles';
const dates = new Map();
export function format(t, options) {
  if (!Number.isFinite(t)) return 'Unknown';
  const key = JSON.stringify(options);
  if (!dates.has(key)) dates.set(key, new Intl.DateTimeFormat('en-US', {timeZone:zone, ...options}));
  return dates.get(key).format(t * 1000);
}
export const clock = t => format(t, {hour:'numeric',minute:'2-digit'}).toLowerCase().replace(/\s/g,' ');
export const shortDay = t => format(t, {month:'short',day:'numeric'});
export const weekday = t => format(t, {weekday:'short'});
export const dateKey = t => format(t,{year:'numeric',month:'2-digit',day:'2-digit'}).replace(/(\d+)\/(\d+)\/(\d+)/,'$3-$1-$2');
export const hour = t => Number(format(t,{hour:'2-digit',hourCycle:'h23'}));
export const nowSec = () => Math.floor(Date.now()/1000);
export const fresh = (t, now, hours) => Number.isFinite(t) && t > 0 && t <= now && now - t <= hours * 3600;
export const hourLabel = h => (h % 12 || 12) + (h < 12 ? ' am' : ' pm');
export const windowLabel = h => hourLabel(h) + ' – ' + hourLabel(h+3);
export const dayStamp = day => Date.parse(day+'T12:00:00-08:00')/1000;
export const shift = (day, n) => dateKey(dayStamp(day) + n*86400);
export function windowStart(day, h) {
  // Noon UTC−8 is always noon or 1 pm local. Our windows are after both DST transitions.
  const reference = dayStamp(day);
  return reference + (h - hour(reference))*3600;
}
export function firstWindow(t) {
  const day=dateKey(t), slot = slots.find(h => windowStart(day,h) >= t);
  return {day:slot ? day : shift(day,1), slot:slot || slots[0]};
}

export function notices(rules, area, target, day) {
  const [,south,,north] = area.bounds;
  return rules.flatMap(rule => {
    if (day < rule.valid_from || day < (rule.say_from || rule.valid_from)
        || (rule.species && !rule.species.includes(target))
        || south >= rule.south_of_lat || north <= (rule.north_of_lat ?? -90)) return [];
    const crosses = north > rule.south_of_lat || south < (rule.north_of_lat ?? -90);
    return [{...rule, crosses, expired: day > rule.valid_through}];
  });
}

// An adapter may provide *approved daily aggregates*, never logs or individual trip records.
// The shipped annual charter table is deliberately ineligible. No signal is learned from missing dates.
/** @param {import('../types/model.js').History | undefined} history */
export function fishing(history, selection) {
  if (!history || history.approved !== true || history.complete !== true
      || history.comparableRules !== true || history.includesZeros !== true
      || !['port','target','mode','tripClass'].every(k => !!selection[k] && selection[k] === history[k])
      || !Array.isArray(history.days)) return null;
  const seen = new Set(), months = new Set(), years = new Set();
  let total = 0, month = 0, n = 0;
  for (const d of history.days) {
    if (!d || !/^\d{4}-\d\d-\d\d$/.test(d.day) || !Number.isFinite(dayStamp(d.day))
        || dateKey(dayStamp(d.day)) !== d.day || d.day >= selection.day || seen.has(d.day)
        || !Number.isSafeInteger(d.anglers) || d.anglers <= 0 || !Number.isSafeInteger(d.kept)
        || d.kept < 0 || d.suppressed !== false || d.targeted !== true) return null;
    seen.add(d.day);
    const m = d.day.slice(5,7);
    months.add(m);
    total += d.kept/d.anglers;
    if (m === selection.day.slice(5,7)) {
      if (d.day.slice(0,4) === selection.day.slice(0,4)) return null;
      years.add(d.day.slice(0,4));
      month += d.kept/d.anglers;
      n++;
    }
  }
  if (n < 30 || years.size < 3 || seen.size < 90 || months.size < 6 || !total) return null;
  const baseline = total/seen.size;
  const expected = (month + 5*baseline)/(n+5);
  return {score: Math.round(10*expected/(expected+baseline)), days:n, years:[...years].sort()};
}

/** @param {import('../types/model.js').Area} area @param {import('../types/model.js').Pack | null} pack */
export function checkZones(area, pack, start, now, duration=3) {
  const warnings = [];
  let checked = !!area.zones.length;
  for (const code of area.zones) {
    const zones = pack?.zones?.filter(z => z.zone === code) || [];
    const z = zones[0];
    if (zones.length !== 1 || !fresh(z?.checked,now,6) || !Array.isArray(z?.events)) checked = false;
    for (const e of z?.events || []) {
      if (![e.from,e.until,e.expires].every(Number.isFinite) || e.until <= e.from || !e.name) { checked=false; continue; }
      if (e.from < start + duration*3600 && e.until > start) {
        warnings.push({...e, zone:code, stale:e.expires <= now || !fresh(z.checked,now,6)});
      }
      if (e.expires <= now && e.until > now) checked = false;
    }
  }
  return {warnings,checked};
}

/** @returns {v is number} */
const valid = v => Number.isFinite(v) && v >= 0;
function limits(rows) {
  const all = rows.every(r => [r[1],r[2],r[4],r[5],r[6],r[7],r[8]].every(valid) && r[5]>0 && r[7]>0);
  if (!all) return null;
  return { wind: Math.max(...rows.map(r => r[1])), gust: Math.max(...rows.map(r => r[2])),
    wave: Math.max(...rows.map(r => r[4])), period: Math.min(...rows.map(r => r[5])),
    swell: Math.max(...rows.map(r => r[6])), swellPeriod: Math.max(...rows.map(r => r[7])) };
}

// A reference point only. Never clear a route, a harbor bar, a shore entry or a fishery.
/** @param {import('../types/model.js').Selection} selection */
export function assess({area, place, pack, mode, now, offline = false}, start, duration) {
  const matching = area.region === place.region && pack?.id === place.region ? pack : null;
  const point = matching?.points?.[place.point];
  const bulletin = checkZones(area,matching,start,now,duration);
  const {warnings} = bulletin, checked = !offline && bulletin.checked;
  const rows = (point?.hours || []).filter(r => r[0] >= start && r[0] < start+duration*3600);
  const whole = rows.length === duration && rows.every((r,i) => r[0] === start + i*3600);
  const runs = [point?.windAt,point?.seaAt];
  const recent = runs.every(t => fresh(t,now,18)) && fresh(matching?.saved,now,18);
  const usable = runs.every(t => fresh(t,now,36)) && fresh(matching?.saved,now,36);
  const metrics = whole && usable ? limits(rows) : null;
  const lowVisibility=rows.some(r=>valid(r[8]) && r[8]<weights.visibilityM[1]);
  const rough = rows.some(r => valid(r[1]) && r[1]>10 || valid(r[2]) && r[2]>15 ||
    valid(r[4]) && r[4]>4 || valid(r[6]) && r[6]>4);
  const swell = rows.some(r=>valid(r[4]) && r[4]>=2.5 && valid(r[5]) && r[5]>=15 ||
    valid(r[6]) && r[6]>=2.5 && valid(r[7]) && r[7]>=15);
  let comfort = null, reason, title;
  if (warnings.length) {
    title = !checked || warnings.some(w => w.stale) ? 'Recheck the warning' : 'Marine alert';
    reason = [...new Set(warnings.map(w => w.name))].join(' · ') + '. Check for updates.';
  } else if (mode !== 'Boat') {
    title = mode === 'Charter' ? 'Ask your captain' : 'Check local conditions';
    reason = mode === 'Charter' ? 'The captain makes the call. These readings cover one sea point.'
      : 'Offshore wind and waves cannot assess this ' + mode.toLowerCase() + ' trip.';
  } else if (!recent || !matching) {
    title = matching && point?.hours?.length ? 'Forecast out of date' : 'No current forecast';
    reason = 'A fresh wind and wave forecast is needed.';
  } else if (start < now) {
    title = 'Window started';
    reason = 'Choose a future departure to compare conditions.';
  } else if (lowVisibility) {
    title = 'Low visibility';
    reason = 'Model visibility falls below 3 km. Check local conditions.';
  } else if (rough || swell) {
    title = 'Above comfort limits';
    reason = swell ? 'Long-period seas reach the reference boat limit.' : 'Wind, gusts or seas exceed the reference boat limits.';
  } else if (offline) {
    title = 'Check when online';
    reason = 'This saved copy can’t check for new marine alerts.';
  } else if (!metrics || !checked) {
    title = 'Check before you go';
    reason = !checked ? 'Marine alerts need a fresh check.' : 'Some hours or readings are missing.';
  } else {
    const bumpy = metrics.wind > 7 || metrics.gust > 11 || metrics.wave > 2.5 || metrics.swell > 2.5;
    comfort = bumpy ? 5 : 10;
    title = bumpy ? 'Bumpy at this point' : 'Calmer at this point';
    reason = 'Check warnings, harbor entrance and return route.';
  }
  return {start,warnings,checked,metrics,comfort,title,reason,recent,point,rows:usable?rows:[],matching};
}

// Only summarize exactly the requested hours. The full NOAA rows above
// remain the only source of model inputs for Comfort, Fishing and watches.
function referenceWindow(pack,point,start,now,limit=18){
  if(!point?.backup || !fresh(pack?.saved,now,limit))return null;
  const used=new Set(),peaks={wind:NaN,seas:NaN};
  for(const key of ['wind','seas']){
    const cells=new Map();
    for(const run of point.backup){
      if(run.key!==key || !fresh(run.issued,now,limit) || run.issued>pack.saved)continue;
      for(const [t,value] of run.values){
        if(t<start || t>=start+10800)continue;
        if(!valid(value) || cells.has(t) || t<run.issued)return null;
        cells.set(t,value);
        used.add(run);
      }
    }
    if(cells.size!==3 || ![0,3600,7200].every(offset=>cells.has(start+offset)))return null;
    peaks[key]=Math.max(...cells.values());
  }
  const runs=[...used];
  return runs.some(run=>run.alternate)?{...peaks,runs}:null;
}

function daytime(text,start,day,slot){
  if(!text || start<text.issued-86400 || start>=text.issued+6*86400)return;
  const names=[weekday(start),format(start,{weekday:'long'})];
  if(dateKey(text.issued)===day)names.push('Today','Rest Of Today',slot>=12?'This Afternoon':'This Morning');
  return text.periods.find(p=>names.some(n=>n.toLowerCase()===p.name.toLowerCase()));
}

/** @param {import('../types/model.js').Selection} context */
export function evaluate(context) {
  const {day,slot,now}=context;
  const {matching,...r}=assess(context,windowStart(day,slot),3);
  const forecastGap=!!matching && !r.point?.hours?.length;
  const numeric=r.recent && r.rows.length===3 && r.rows.every(h=>valid(h[1]) && valid(h[4]));
  const current=referenceWindow(matching,r.point,r.start,now);
  const text=matching?.coastal;
  const zone=!numeric && !current && text && text.zone===context.area.zones[0] &&
    fresh(text.issued,now,12) && text.issued<=matching.saved ? text:null;
  const period=daytime(zone,r.start,day,slot);
  const freshPeriod=period && !zone?.heldAt;
  const last=!numeric && !current && !freshPeriod?r.point?.lastBackup:undefined;
  const backup=current || (last && referenceWindow(last,last,r.start,now,36));
  const old=matching && !numeric && !backup && !freshPeriod && r.point?.previous;
  const previous=old && Array.isArray(old.hours) && old.saved<=matching.saved &&
    [old.saved,old.windAt,old.seaAt].every(t=>fresh(t,now,36)) &&
    (!zone || [0,3600,7200].every(dt=>old.hours.some(h=>h[0]===r.start+dt && valid(h[1]) && valid(h[4]))))
    ? old : null;
  const coastal=backup || previous?null:zone;
  const tides = matching?.tides;
  const turns = tides && fresh(tides.checked, now, 36) ? tides.turns.filter(t => dateKey(t[0]) === day) : [];
  if((coastal || previous) && !r.warnings.length && context.mode==='Boat' &&
      ['No current forecast','Forecast out of date'].includes(r.title)){
    r.title=coastal && !coastal.heldAt?'Coastal forecast only':'Saved forecast only';
    r.reason='No current point forecast. Check local conditions and marine bulletins.';
  }
  if(backup && !r.warnings.length && context.mode==='Boat'){
    if(!r.recent){
      r.title=last?'Saved backup forecast':'Backup forecast';
      r.reason='The main forecast is incomplete. Check marine bulletins and local conditions.';
    }
    if((backup.wind>10 || backup.seas>4) && !['Low visibility','Above comfort limits'].includes(r.title)){
      r.title='Above comfort limits';
      r.reason='Backup wind or seas exceed the reference boat limits. Check marine bulletins.';
    }
  }
  return {day,slot,...r,forecastGap:forecastGap || !!previous,previous,backup,backupSaved:last?.saved,coastal,period,turns,
    buoys:matching?.buoys?.filter(b => fresh(b.time,now,6)) || []};
}

export function inputs(context) {
  const {place,guide,target,mode,day}=context;
  const local=fishing(guide?.monthly?.[place.id]?.[target],{port:place.id,target,mode,day,tripClass:'three-hour'});
  return prepareFishing(context,local);
}
function atHour(context,reference,t) {
  const state=assess(context,t,1);
  return {state,fish:fishingHour(reference,state,t)};
}

// Walk actual UTC hours between local midnights. DST days have 23 or 25 observations.
export function timeline(context) {
  let midnight=windowStart(context.day,7);
  while(dateKey(midnight-3600)===context.day) midnight-=3600;
  const day=[], reference=inputs(context);
  for(let t=midnight;dateKey(t)===context.day;t+=3600) {
    const {state,fish}=atHour(context,reference,t);
    day.push({t,h:hour(t),comfort:state.comfort,title:state.title,row:state.rows[0],fishing:fish.score});
  }
  return day;
}

export const watchKey = (place,mode)=>place.id+':'+mode;
export const defaultRule = target=>({target,wind:10,wave:4,comfort:7,fishing:7});
export function validRule(rule) {
  const between=(n,min,max)=>Number.isInteger(n) && n>=min && n<=max;
  return !!rule && typeof rule.target==='string' && !!rule.target &&
    between(rule.wind,4,10) && typeof rule.wave==='number' && between(rule.wave*2,2,8) &&
    between(rule.comfort,1,10) && between(rule.fishing,0,10);
}
export function matches(rating, rule, mode) {
  const m=rating.metrics;
  return validRule(rule) && mode==='Boat' && rating.comfort!==null && rating.comfort>=rule.comfort &&
    (rule.fishing===0 || (rating.fishing?.score ?? -1)>=rule.fishing) &&
    !!m && m.wind<=rule.wind && m.wave<=rule.wave;
}

// Check seven actual Pacific calendar dates even across the hour change.
// Only compare the rated three-hour windows. A lower sea height breaks ties.
export function matchingDays(ctx) {
  const {rule,place,now,mode}=ctx;
  if (!validRule(rule) || ctx.offline || !ctx.pack || !ctx.guide.species.some(
    s=>s.id===rule.target && s.region_groups.includes(place.group))) return [];
  const result=[];
  for (let n=0;n<7;n++) {
    const day=shift(dateKey(now),n);
    const windows=slots.map(slot=>outlook({...ctx,target:rule.target,day,slot}))
      .filter(r=>matches(r,rule,mode))
      .sort((a,b)=>(b.comfort??0)-(a.comfort??0) || (rule.fishing ? b.fishing.score-a.fishing.score : 0)
        || (a.metrics?.wave??0)-(b.metrics?.wave??0));
    if (!windows.length) continue;
    const {start,comfort,fishing}=windows[0];
    result.push({key:watchKey(place,mode)+'@'+day,day,start,comfort,fishing:fishing.score});
  }
  return result;
}

export function newNotices(days,seen,today) {
  const active=new Set(seen.filter(key=>typeof key==='string' && key.split('@')[1]>=today));
  const freshDays=days.filter(d=>{
    if (active.has(d.key)) return false;
    active.add(d.key);
    return true;
  });
  return {freshDays,seen:[...active]};
}

/** @param {import('../types/model.js').Question} context */
export function outlook(context) {
  const {area, place, guide, target, day} = context;
  const state = evaluate(context);
  const card = guide.species.find(s => s.id === target && s.region_groups.includes(place.group));
  const history = guide.history[place.id];
  const rules = notices(guide.rules, area, target, day);
  const reference=inputs(context);
  const hours=[0,1,2].map(i=>atHour(context,reference,state.start+3600*i).fish);
  return {...state,card,history,rules,fishing:fishingWindow(reference,hours)};
}

// A single group drives the legend, survey, score and spot selection.
export const habitats={
  rock:{label:'Reef fish',where:'Rock & kelp',leaders:['rockfish','lingcod','cabezon','kelp-greenling','kelp-bass']},
  soft:{label:'Sandy bottom',where:'Sand & mud',leaders:['halibut','sand-bass']},
  surf:{label:'Surf',where:'Sandy beaches',leaders:['surfperch','corbina','striped-bass']},
  open:{label:'Open water',where:'Offshore',leaders:['salmon','bluefin','yellowtail']}
};
export function substrate(card,mode='') {
  const h=card?.habitat;
  if(!h?.sources?.length || !Object.hasOwn(habitats,h.group) || (mode && h.mode && h.mode!==mode))return null;
  return h.group;
}
export function mapChoices({guide,place,day,mode,target,mapGroup=''}) {
  const cards=[...guide.species,...(guide.mapSpecies||[])].filter(s=>s.region_groups.includes(place.group) && substrate(s));
  const groups=new Map();
  for(const [id,{leaders}] of Object.entries(habitats)){
    const fish=cards.filter(c=>substrate(c)===id);
    if(!fish.length)continue;
    const sorted=leaders.map(key=>fish.find(c=>c.id===key)).filter(Boolean);
    groups.set(id,[...new Set([...sorted,...fish])]);
  }
  const summer=[6,7,8].includes(+day.split('-')[1]);
  const local=guide.history[place.id]?.reported||[];
  const preference=place.id==='morro-bay' && mode==='Boat'?'rock':
    mode==='Shore'?'surf':(summer && local.includes('halibut')) || place.region==='trinidad-klamath'?'soft':
    substrate(cards.find(s=>s.id===target),mode) || 'rock';
  const key=groups.has(mapGroup)?mapGroup:groups.has(preference)?preference:'rock';
  const selected=groups.get(key)||[];
  const names=selected.filter(s=>habitats[key].leaders.includes(s.id));
  // Display all regional matches in the details. Only species with a supported
  // outlook can contribute to the group average.
  const scored=names.filter(s=>guide.species.some(card=>card.id===s.id));
  return {cards,groups,key,selected,names,scored};
}
