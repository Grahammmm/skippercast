import {calendar,districts,weights as w} from './catalog/fishing-v1.js';
import {profileFor} from './catalog/fishing-score.js';
import {seasons} from './catalog/seasons.js';

const bound=(v,hi=1)=>Math.max(0,Math.min(hi,v));
const round=n=>Math.round(n*10)/10;
const available=n=>Number.isFinite(n) && n>=0;
const recent=(issued,now,hours)=>issued>0 && issued<=now && now-issued<=3600*hours;

// NOAA General Solar Position Calculations. Local calendar date and public place only.
// Return UTC seconds, including sunsets after UTC midnight.
export function daylight(day,xy) {
  if (!xy || !xy.every(Number.isFinite)) return null;
  const [lon,lat]=xy, midnight=Date.parse(day+'T00:00:00Z')/1000, y=+day.slice(0,4);
  const jan=Date.UTC(y,0)/1000, days=(Date.UTC(y+1,0)/1000-jan)/86400;
  const angle=2*Math.PI*((midnight-jan)/86400)/days, rad=Math.PI/180;
  const c=Math.cos,s=Math.sin;
  const offset=229.18*(.000075+.001868*c(angle)-.032077*s(angle)-.014615*c(2*angle)-.040849*s(2*angle));
  const decl=.006918-.399912*c(angle)+.070257*s(angle)-.006758*c(2*angle)+.000907*s(2*angle)
    -.002697*c(3*angle)+.00148*s(3*angle);
  const half=Math.acos(c(90.833*rad)/(c(lat*rad)*c(decl))-Math.tan(lat*rad)*Math.tan(decl))/rad*240;
  const noon=midnight+(720-4*lon-offset)*60;
  return Number.isFinite(half+noon)?[noon-half,noon+half]:null;
}

export const districtFor=place=>Object.keys(districts).find(g=>districts[g].includes(place.region));
export function peakMonths(place,target) {
  const district=districtFor(place);
  const curve=district && seasons[target]?.[district];
  if (!curve) return null;
  const months=['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
  const peak=months.filter((_,i)=>Number(curve[i])>=6);
  if (peak.length>=3 && months.indexOf(peak[peak.length-1])-months.indexOf(peak[0])===peak.length-1)
    return peak[0]+'–'+peak.at(-1);
  return peak.join(' · ') || null;
}

function season(place,target,day,local) {
  const index=Number(day.slice(5,7))-1;
  if (local) return {base:round(w.seasonMax*local.score/10),source:'Comparable trips at this port',kind:'port'};
  const group=districtFor(place);
  for (const district of [group || 'California','California']) {
    const value=Number(seasons[target]?.[district]?.[index]);
    if (available(value)) return {base:bound(value,w.seasonMax),source:district==='California'?
      'California coast · district data thin':district+' district · no port series',kind:'survey'};
  }
  const key=target==='dungeness' && (group==='Wine'||group==='Redwood')?'northern-crab':target;
  const value=Number(calendar[key]?.[index]);
  if (available(value))return {base:value,source:'California calendar · no monthly estimate',kind:'calendar'};
  return {base:w.neutral,source:'California midpoint · too little seasonal data',kind:'neutral'};
}

// The shared module calculates an hour. Coverage and trip policies live here.
export {fishingHour,tideCue,reportBonus} from './catalog/fishing-score.js';

export function prepareFishing(ctx,local) {
  const {place,target,day,mode,pack,now,area,guide}=ctx;
  const data=place.region===area.region && pack?.id===place.region?pack:null;
  return {
    ...season(place,target,day,local),mode,now,offline:ctx.offline,
    sun:daylight(day,place.center || place.xy),profile:profileFor(target),
    turns:recent(data?.tides?.checked,now,36)?data.tides.turns:[],
    report:guide?.reports?.[place.id]?.[target],
    surf:data?.surf?.[place.id]
  };
}



// The same three hours as the chart. An alert affecting one hour caps the whole card.
export function fishingWindow(input,hours) {
  const avg=key=>round(hours.reduce((sum,h)=>sum+h[key],0)/hours.length);
  const cap=Math.min(...hours.map(h=>h.cap));
  return {
    score:Math.min(cap,avg('score')),base:input.base,source:input.source,kind:input.kind,
    tide:avg('tide'),light:avg('light'),reports:avg('reports'),cost:avg('cost'),cap,sun:input.sun,
    hasTide:hours.every(h=>h.hasTide),missingSurf:hours.some(h=>h.missingSurf),
    fog:hours.some(h=>h.fog),visibility:hours.every(h=>h.visibility),partial:hours.some(h=>h.partial)
  };
}
