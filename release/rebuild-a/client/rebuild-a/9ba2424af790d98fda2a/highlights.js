import {html,external,icon,fishName,fishArt,nice} from './ui.js';
import {outlook,shortDay,substrate,windowLabel} from './day.js';
import {districtFor,peakMonths} from './outlook.js';

const round=n=>n.toLocaleString('en-US');
const names={halibut:'Halibut','kelp-bass':'Calico bass','kelp-greenling':'Greenling','white-seabass':'White seabass'};
const short=card=>names[card.id] || fishName(card);
const labels={ramp:'ramp',pier:'pier',launch:'kayak launch',jetty:'jetty',tractor:'tractor launch',hoist:'hoist'};

export function listedAccess(refs) {
  const types=new Map();
  for (const entry of [refs?.launch,refs?.shore,refs?.kayak]) {
    if (!entry?.name || !labels[entry.kind]) continue;
    const list=types.get(entry.kind) || new Set();
    list.add(entry.name);
    types.set(entry.kind,list);
  }
  return [...types].map(([kind,set])=>set.size+' '+labels[kind]).join(' · ');
}

export function runExample(ground,knots=12) {
  if (!ground || !(knots>0) || !Number.isFinite(knots)) return '';
  const minutes=ground.nauticalMiles.map(m=>Math.round(m/knots*60));
  return ground.name+' · '+minutes.join('–')+' min at '+knots+' kt';
}

export function leaders({place,guide}) {
  const annual=guide.history[place.id], local=guide.survey?.[place.id];
  const relevant=guide.species.filter(card=>card.region_groups.includes(place.group));
  return (annual?.reported || [local?.species,'rockfish','lingcod','halibut'])
    .map(id=>relevant.find(card=>card.id===id)).filter(Boolean).slice(0,3);
}

// Public totals never become a score or a ranking of today's bite.
// The same graphic is static text in the guide served before any JavaScript.
export function highlights(ctx,interactive=true) {
  const {place,guide}=ctx, annual=guide.history[place.id], local=guide.survey?.[place.id];
  const refs=guide.access[place.id], facilities=listedAccess(refs);
  if (!refs) return '';
  const origin=annual?.url || local?.url;
  return html`<section class="card inset highlights">
    <div class="section-line"><h2>Port highlights</h2>
      ${origin && external(origin,annual?'CDFW '+annual.year:'RecFIN '+local.year)}</div>
    ${annual ? html`<p class="fleet-area">${annual.group} area</p>
      <div class="annual"><span><strong>≈${round(annual.kept)}</strong> kept on charters</span>
        <span><strong>${annual.boats}</strong> boats reported</span></div>` :
      local ? html`<p>About <b>${round(local.estimate)} cabezon</b> caught across the ${local.district} district, including releases.</p>
        <small>All fishing styles · no port fleet count</small>` : html`<p>No annual estimate for this port.</p>`}
    <div class="peak-label">${annual?'Top tracked species':'Species to explore'} · ${districtFor(place)} district peaks</div>
    <div class="species-tiles">${leaders(ctx).map(card=>{
      const inner=html`${fishArt(card.id)}<b>${short(card)}</b><span>${peakMonths(place,card.id) || 'Months unknown'}</span>`;
      return interactive?html`<button data-do="spotlight:${card.id}">${inner}</button>`:html`<div>${inner}</div>`;
    })}</div>
    ${facilities && html`<p class="port-fact">${icon('pin',16)}<span>${facilities} listed</span></p>`}
    ${refs.ground && html`<p class="port-fact">${icon('clock',16)}<span>Example · ${runExample(refs.ground)}</span></p>`}
    <details><summary>What’s included</summary>
      ${annual ? html`<p>${annual.year} · ${annual.group}. CDFW counts kept landings by charter and party boat groups. The total covers all reported categories and can include trips into Mexico. Boats reported that year. Check with the operator for trips now.</p>
        <p>We show leaders among the species we cover, using only published categories. Some totals are withheld. ${annual.year<2025?'This area has no public 2025 total in our table.':''}</p>` :
        html`<p>The survey estimates catches across a district. We don’t have a separate charter total for this port.</p>`}
      <p>Peak months are the highest seasonal bands in 2021–25 ocean surveys. Fishing effort and closures affect them. Check current rules. <a href="/rebuild-a/9ba2424af790d98fda2a/how-we-score">How we score</a></p>
      <p>Access counts cover the listings below. ${refs.ground?html`The time assumes ${refs.ground.nauticalMiles.join('–')} nautical miles at 12 kt after the breakwater. Allow for the harbor, weather and actual route separately.`:'We have no verified run distance here.'}</p>
    </details>
  </section>`;
}

export function spotlight(ctx,id) {
  const card=leaders(ctx).find(c=>c.id===id);
  if (!card) return null;
  const r=outlook({...ctx,target:id}), months=peakMonths(ctx.place,id);
  return html`<div class="species-hero">${fishArt(card.id,true)}</div><p class="caption">${nice(ctx.place)} · ${ctx.mode} · ${shortDay(r.start)} · ${windowLabel(r.slot)} PT</p>
    <div class="outlook-top"><h3>Fishing outlook</h3><b>${r.fishing.score}/10</b></div>
    <p>${r.fishing.source} · guide only</p>
    ${r.comfort===null && html`<p class="score-cap">${r.reason}</p>`}
    <h3>${months?'Peak months · '+months:'Regional season'}</h3>
    <p>${months?districtFor(ctx.place)+' district, 2021–25. Check openings and local rules.':'Too few local estimates to compare months.'}</p>
    <h3>Habitat</h3><p>${card.habitat.value} ${card.depth?.value}</p>
    ${external(card.habitat.sources[0],'Habitat source')}
    ${substrate(card,ctx.mode)?html`<button class="primary" data-do="focusLayer:${id}">See habitat map ${icon('map',19)}</button>`:
      html`<p>No mapped bottom preference for this species.</p>`}
    <button class="link" data-do="planFor:${id}">Plan for ${fishName(card)} ${icon('next',16)}</button>
    ${!['striped-bass','surfperch'].includes(id) && html`<a class="link" href="/rebuild-a/9ba2424af790d98fda2a/species/${id}">Read the full species guide ${icon('next',16)}</a>`}`;
}
