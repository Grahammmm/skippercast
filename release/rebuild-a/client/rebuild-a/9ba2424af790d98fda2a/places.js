// The first visit needs the directory before it needs any forecasts.
import {html,brand,icon,symbol,emptyArt,button,nice,postcard,fishName,guestOnly} from './ui.js';

export const modes = ['Boat','Kayak','Shore','Pier','Charter'];
const coasts = ['North','Central','South'];

// One position, on demand. Return the public directory entry and nothing else.
export function nearest(ports, {latitude,longitude}) {
  if (!Number.isFinite(latitude) || !Number.isFinite(longitude) ||
      Math.abs(latitude)>90 || Math.abs(longitude)>180) return null;
  const rad=Math.PI/180;
  let best=null, distance=Infinity;
  for (const p of ports) {
    if (!p.center) continue;
    const [lon,lat]=p.center;
    const a=Math.sin((lat-latitude)*rad/2)**2 +
      Math.cos(latitude*rad)*Math.cos(lat*rad)*Math.sin((lon-longitude)*rad/2)**2;
    if (a<distance) {distance=a;best=p;}
  }
  return best;
}

/** @param {import('../types/model.js').Directory} places
 * @param {string[] | undefined} groups */
export function supportedPlaces(places,groups) {
  if(!groups)return places;
  const offered=p=>groups.includes(p.group);
  return {ports:places.ports.filter(offered),areas:places.areas.filter(offered)};
}

export function directory(ctx) {
  const {list, search, coast, place, planTarget}=ctx;
  const places=supportedPlaces(ctx.places,planTarget?.region_groups);
  const q=search.toLowerCase().trim();
  const ports=list==='ports';
  const matches=text=>text.toLowerCase().includes(q);
  const region=p=>p.region.replaceAll('-',' ');
  const group=coasts.find(g=>g.toLowerCase()===q);
  const items=q ? [...places.ports,...places.areas].filter(p=>group?p.group===group:
    [p.name,p.station,p.group,region(p)].some(matches))
    .sort((a,b)=>Number(matches(b.name))-Number(matches(a.name))) :
    places[list].filter(p=>!ports || p.group===coast);
  return html`<div class="directory-head">
    <span role="status">${q?'Results':ports?coast+' coast':'All regions'} · ${items.length}</span>
    ${q?html`<button class="link" data-do="clearSearch">Clear search</button>`:
      html`<button class="link" data-do="list:${ports?'areas':'ports'}">${ports?'All '+places.areas.length+' regions':'Back to ports'} ${icon('next',15)}</button>`}
    </div><div class="port-grid">${items.map(p=>{
      const port=places.ports.includes(p);
      const name=port?nice(p):p.name;
      const alias=p.name.slice(name.length).replace(/^ [·/] /,'');
      const detail=[alias,p.station].find(matches) || (matches(p.group)?p.group+' coast':
        places.areas.find(area=>area.region===p.region)?.name);
      return html`<button data-do="choose:${p.id}" class="port-button">
        ${postcard(p.id,true)}<span><b>${name}
        ${q && html`<small>${port?'Port':'Region'}${!matches(name) && detail?' · '+detail:''}</small>`}</b>
        ${icon(p.id===place?.id?'check':'next',15)}</span></button>`;
    })}</div>
    ${items.length>0 && html`<p class="art-note">Place pictures are illustrations, not photographs.</p>`}
    ${!items.length && html`<div class="empty">${emptyArt()}<h3>No matching place</h3>
      <p>${planTarget?'Try another port or clear the species filter.':'Try a nearby harbor or browse the coast by region.'}</p>
      <button class="link" data-do="list:areas">Browse all ${places.areas.length} regions ${icon('next',15)}</button></div>`}`;
}

export function welcome(ctx) {
  const {place, list, search, planTarget} = ctx;
  const groups=planTarget?.region_groups;
  return html`<main id="main" class="welcome">
    <section class="welcome-art">
      <div class="brandline">${brand()} ${place ? button('cancel','Back','close','circle ghost') : html`<span class="edition">California</span>`}</div>
      <img class="coast" alt="" fetchpriority="high" width="882" height="392" src="/rebuild-a/9ba2424af790d98fda2a/art/coasts/pacific.webp">
    </section>
    <section class="choose">
      <h1>${planTarget?'Plan for '+fishName(planTarget):place?'Change your spot':'Plan a fishing trip'}</h1>
      ${planTarget?html`<div class="section-line guide-target">
        <p>${groups.length===3?'Outlooks on all coasts':'Outlooks on the '+groups.join(' and ')+(groups.length===1?' Coast':' coasts')}</p>
        <button class="link" data-do="clearTarget">Clear species ${icon('close',14)}</button></div>`:
        html`<p>Pick a place to compare wind, waves and fishing times over the next 7 days.</p>`}
      <div class="seg" role="group" aria-label="Coast">${coasts.map(group=>html`
        <button data-do="coast:${group}" ${planTarget && !planTarget.region_groups.includes(group) && html`disabled`}
          aria-pressed="${String(ctx.coast===group && list==='ports' && !search.trim())}">${group}</button>`)}</div>
      <div class="depart" role="group" aria-label="Fishing from">${modes.map(m=>html`
        <button data-do="setMode:${m}" aria-pressed="${String(ctx.mode===m)}">${symbol(m,22)}${m}</button>`)}</div>
      <label class="search">${icon('search')}<input id="search" type="search" aria-label="Search by port or region" aria-controls="directory" autocomplete="off" spellcheck="false" placeholder="Find a port or region" value="${search}"></label>
      <div id="directory">${directory(ctx)}</div>
      <div class="find-port">
        <button class="nearby" data-do="locate">${icon('locate',18)} Use my location</button>
        <small>Nearest port · location stays on this device</small>
      </div>
      <a class="guide-link" href="/rebuild-a/9ba2424af790d98fda2a/coverage">California port guides ${icon('next',17)}</a>
      ${guestOnly && html`<p>Free to use. No account needed. <a href="/map">Open the original map</a> for the full trip check.</p>
        <p><a href="/privacy">Privacy</a> · <a href="/terms.html">Terms</a> · <a href="/licenses.html">Licenses</a> · <a href="/sources">Sources</a></p>`}
    </section></main>`;
}
