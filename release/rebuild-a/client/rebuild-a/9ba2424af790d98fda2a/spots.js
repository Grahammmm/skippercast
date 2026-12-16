// Map rankings use exactly the Trip formulas. Adjacent cells often share one
// public forecast. Equal displayed scores stay equal, with explicit tie breaks.
import {outlook,timeline,dateKey,shortDay,hourLabel,windowLabel,habitats} from './day.js';
import {html,mapName,nice,external,icon} from './ui.js';
import {nearLine,depthLabel,overlap} from './depth.js';

const mean=a=>Math.round(a.reduce((acc,n)=>acc+n,0)/a.length*10)/10;
const compass=['N','NE','E','SE','S','SW','W','NW'];
const groundfish='https://wildlife.ca.gov/Fishing/Ocean/Regulations/Groundfish-Summary';
const WORLD=256*2**11;
export const latitude=y=>180/Math.PI*Math.atan(Math.sinh(Math.PI*(1-2*y/WORLD)));
const metresPerPixel=y=>40075016.686/WORLD*Math.cos(latitude(y)*Math.PI/180);
const forecastNote='Spots share the nearest forecast in this region. Ties favor more of this bottom, then a shorter distance.';

export function groupScore(context,targets) {
  if(!targets.length)return null;
  const members=targets.map(target=>{
    const {fishing,reason,warnings}=outlook({...context,target});
    return {target,fishing,reason,warnings};
  });
  const score=mean(members.map(m=>m.fishing.score));
  const factors={};
  for(const name of ['base','tide','light','reports','cost'])factors[name]=mean(members.map(m=>m.fishing[name]));
  return {score,members,factors,cap:Math.min(...members.map(m=>m.fishing.cap)),station:context.place.station};
}

function bestHours(context,targets,day){
  const bySpecies=targets.map(target=>timeline({...context,target,day}));
  const hours=bySpecies[0].map(({t,h,row},i)=>({t,h,row,score:mean(bySpecies.map(list=>list[i].fishing))}));
  return hours.sort((a,b)=>Number(!!b.row)-Number(!!a.row) || b.score-a.score || a.t-b.t)[0];
}

// The June 2026 CDFW table does not clear individual spots. Withhold vessel
// rankings in closed seasons and where a waypoint test would be needed.
export function holdReef(day,lat) {
  return day<'2026-04-01' || day>'2026-12-31' || (day>='2026-07-01' && lat<=34.45);
}

export function makeSpots(ctx,group,habitat,frame,origin,position) {
  const {key,scored}=group;
  const samples=habitat?.exclusions && (key==='rock'||key==='soft') && habitat[key];
  const ref=ctx.place;
  if (key==='open')return {note:'No offshore schools mapped here.'};
  if (key==='surf')return {note:ctx.mode==='Shore' ?
    ctx.guide.access[ref.id]?.beach?.name || 'No beach survey here.' : 'Choose Shore for beach access.'};
  if (!samples?.length)return {note:'No survey for this bottom here.'};
  if (ctx.mode==='Shore' || ctx.mode==='Pier')return {note:'Boat survey · shore access unknown.'};
  if (!scored.length)return {note:'No species outlook here.'};
  const targets=scored.map(c=>c.id);
  const refs=[...new Map([ref,...ctx.places.ports,...ctx.places.areas].filter(p=>p.region===ref.region)
    .map(p=>[p.point,{...p,at:position(p.xy)}])).values()];
  const ratings=new Map();
  const ratingFor=p=>{
    if(!ratings.has(p.point)) {
      const context={...ctx,place:{...ref,station:p.station,point:p.point,xy:p.xy}};
      ratings.set(p.point,{context,...groupScore(context,targets)});
    }
    return ratings.get(p.point);
  };
  const [a,b]=origin, bottom=key==='rock'?'Reef':'Sand';
  const cells=[];
  for(let i=0;i<samples.length;i+=4) {
    const y=samples[i+1]+1;
    if(key==='rock' && holdReef(ctx.day,latitude(frame[1]+y+1)))continue;
    const scale=metresPerPixel(frame[1]+(y+b)/2);
    for(let k=0;k<samples[i+2];k++){
      const x=samples[i]+2*k+1;
      let nearest,dist=Infinity;
      for(const station of refs){
        const d=(x-station.at[0])**2+(y-station.at[1])**2;
        if(d<dist){dist=d;nearest=station;}
      }
      const rating=ratingFor(nearest);
      const distance=Math.hypot(x-a,y-b)*scale;
      cells.push({x,y,rank:samples[i+3],distance,rating,score:rating.score});
    }
  }
  if(!cells.length)return {note:'Check the groundfish season.'};
  cells.sort((a,b)=>b.score-a.score || b.rank-a.rank || a.distance-b.distance);
  // A private reference decorates a ranked cell. It never promotes a point
  // or modifies the set of eligible cells, their coordinates or their score.
  const references=['Boat','Charter'].includes(ctx.mode)?habitat.references?.[ref.id]?.[key]:null;
  const reference=c=>references?.[c.y*frame[2]+c.x];
  const prefix=bottom+' · ';
  const offset=c=>{
    const direction=compass[(Math.round(Math.atan2(c.x-a,b-c.y)*4/Math.PI)+8)%8];
    return prefix+(c.distance/1609.344).toFixed(1)+' mi '+direction;
  };
  const name=c=>reference(c)?.feature || offset(c);
  function describe(cell,lines,samples){
    const {x,y,rating,distance}=cell;
    const context=rating.context;
    const nearest=nearLine(lines,x,y,2.5);
    const today=dateKey(ctx.now);
    const best=bestHours(context,targets,ctx.day);
    const now=ctx.day===today?best:bestHours(context,targets,today);
    return {...cell,name:offset(cell),reference:reference(cell),best,now,sample:samples.get(y*frame[2]+x),depth:nearest && depthLabel(nearest.metres),
      run:Math.ceil(distance/1852/12*60),origin:ref.center?nice(ref):ref.station};
  }
  return {cells,describe,name,prefix};
}

// Choose from the actual water cells in view. Greedy, score-first separation
// avoids three copies of one patch. All text has a reserved collision box.
export function placePins(spots,view,w=140,h=44) {
  if(!spots?.cells)return [];
  const {width,height,left,top,scale,occupied,wide}=view;
  const pins=[];
  // Leave a focus outline around enlarged labels without losing the last
  // readable cell between the restriction key and the scale on a short phone.
  const gap=h>44 && width<2*w?5:8;
  const spread=Math.max(74,Math.min(width,height)*.16);
  for(const cell of spots.cells){
    const x=(cell.x-left)*scale,y=(cell.y-top)*scale;
    if(x<9||y<12||x>width-9||y>height-12 ||
        pins.some(p=>Math.hypot(x-p.x,y-p.y)<spread) ||
        occupied.some(r=>overlap(r,{x:x-6,y:y-6,w:12,h:12})))continue;
    const side=x<width*.55?1:-1;
    for (const sign of [side,-side]){
      const rect={x:Math.round(sign===1?x-14:x-w+14),y:Math.round(y-h/2),w,h};
      if(rect.x<6 || rect.x+w>width-6 || rect.y<5 || rect.y+h>height-5 ||
          occupied.some(r=>overlap(rect,r,gap)))continue;
      occupied.push(rect);
      const name=spots.name(cell);
      pins.push({x,y,rect,sign,name,cell,prefix:spots.prefix});
      break;
    }
    if(pins.length===(wide?5:3))break;
  }
  return pins;
}

export function pinButtons(pins) {
  // The narrow layout can omit the repeated bottom type. Preserve the
  // complete button name and any separately named feature.
  const caption=(name,prefix)=>prefix && name.startsWith(prefix)?
    html`<span>${prefix}</span>${name.slice(prefix.length)}`:name;
  return html`${pins.map(({name,cell,sign,prefix},i)=>html`<button class="spot-pin ${sign===1?'east':'west'}" data-do="pin:${i}"
    aria-label="Spot ${i+1}, ${name}, Fishing ${cell.score} out of 10">
    <b>${i+1}</b><span><span class="spot-name">${caption(name,prefix)}</span><strong>${cell.score}<small>/10</small></strong></span></button>`)}`;
}

export function spotInfo(ctx,spot) {
  const {name,origin,rating,sample,depth,run,rank,best,now}=spot;
  const {members,factors:f,cap,station,score}=rating;
  const warning=members.find(m=>m.warnings.length)?.reason;
  const cards=members.map(m=>ctx.guide.species.find(s=>s.id===m.target));
  const advisory=warning || (ctx.offline?'Saved copy. Check marine alerts when you reconnect.':null);
  const ref=spot.reference;
  return html`${ref && html`<h3>${ref.feature}</h3>
    <p>${external(ref.link,ref.kind==='inventory'?'Historical reef record':ref.kind==='charted'?'Chart name':'USGS place name')} · ${ref.checked}</p>
    <small>Nearby reference only. ${ref.kind==='inventory'?'Structure may have changed. ':''}
      ${ref.sanctuary?'Check sanctuary rules. ':''}Check current closures before going.</small>`}
    <h3>${name} of ${origin}</h3>
    <p>${sample?'About '+sample+' ft deep':depth?'Near the '+depth+' contour':'No nearby depth estimate'}${ctx.place.center && ['Boat','Charter'].includes(ctx.mode)?' · about '+run+' min at 12 kt':''}</p>
    <small>${sample?'USGS estimate. No tide correction. ':''}Straight-line distance. Allow for the harbor and your actual route. Not for navigation.</small>
    ${advisory && html`<p class="score-cap">${advisory}</p>`}
    <div class="outlook-top"><h3>${habitats[ctx.mapGroup].label} · ${ctx.mode}</h3><b>${score}/10</b></div>
    <p>${shortDay(ctx.r.start)} · ${windowLabel(ctx.slot)} PT · ${station} forecast</p>
    <h3>Highest Fishing outlook</h3>
    <p>Today · ${hourLabel(now.h)} PT · ${now.score}/10${now.row?now.t+3600<=ctx.now?' (past)':'':' · weather missing'}
      ${best!==now && html`<br>${shortDay(best.t)} · ${hourLabel(best.h)} PT · ${best.score}/10${!best.row?' · weather missing':''}`}</p>
    <h3>Why this spot</h3>
    <p>${rank===2?'Most':'Some'} of this patch has ${ctx.mapGroup==='rock'?'rocky':'soft'} bottom. ${forecastNote}</p>
    <details class="spot-score"><summary>How we got ${score}/10</summary>
      <p>Average of ${cards.map((c,i)=>mapName(c)+' '+members[i].fishing.score).join(', ')}. Each hour is capped before we average it.</p>
      <dl class="factors">${[['Season',f.base],['Tide',f.tide],['Light',f.light],['Recent reports',f.reports],['Conditions',-f.cost]].map(([label,n])=>
        html`<div><dt>${label}</dt><dd>${n>0?'+':''}${n}</dd></div>`)}</dl>
      ${cap<10 && html`<p>Fishing capped at ${cap}/10. ${warning?'Marine alert in this window.':'Some conditions are unknown.'}</p>`}
    </details>
    <p>Check ${external(groundfish,'current groundfish rules')} and ${external('https://wildlife.ca.gov/Conservation/Marine/MPAs/','protected areas')}. No spot guarantees access or a catch.</p>
    <button class="primary" data-do="mapTrip">Check trip conditions ${icon('next',16)}</button>`;
}
