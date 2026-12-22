// Original, reviewed vessel art and public trip examples. No activity, passenger
// lists, catch reports, bookings, owner data, contacts or real-time availability.
import {createHash} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {html,external,icon} from '../../release/rebuild-a/client/rebuild-a/9ba2424af790d98fda2a/ui.js';

const read=file=>readFile(new URL(file,import.meta.url));
const digest=bytes=>createHash('sha256').update(bytes).digest('hex');
const list='/boats/';
const back=port=>'/?place='+port+'&view=port#boats';
const area=id=>list+'near-'+id;

const gear='https://morrobaylanding.com/services-sportfishing/';

function page(title,body,assets,image,returnTo,label){
  return html`<!doctype html><html lang="en"><head><meta charset="utf-8">
    <meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
    <meta name="theme-color" content="#f5f7f2"><meta name="robots" content="noindex">
    <meta name="referrer" content="no-referrer">
    <title>${title} · SkipperCast</title><link rel="icon" href="/art/mark.svg">
    <meta property="og:title" content="${title} · SkipperCast">
    <meta property="og:image" content="${image}">
    <meta property="og:description" content="See the boat, plan the day and check costs with the operator.">
    <meta name="twitter:card" content="summary_large_image">
    <script src="${assets.links}"></script>
    <link rel="stylesheet" href="${assets.css}"><script type="module" src="${assets.js}"></script>
    </head><body><header><nav aria-label="Boat guide">
      <a href="${returnTo}">${icon('back',20)}<img alt="SkipperCast" width="30" height="30" src="/art/mark.svg">${label}</a>
      <button id="share" hidden>${icon('link',18)} Share</button></nav></header>
    <main>${body}</main><div role="status" id="status"></div></body></html>`;
}

// Upper bounds from the listed boat operators (Dec 17, 2026).
// An individual trip can take fewer. Do not infer available seats.
const limits={endeavor:40,avenger:49,'bent-rod':6,'black-pearl':25,
  'city-of-long-beach':80,'flying-fish':25,patriot:39,'patriot-newport':76,
  'rita-g':25,starfire:25,'sunny-day':4};

const pricedGear=b=>b.booking==='https://morrobaylanding.fishingreservations.net/sales/';
// A listing can include gear on one trip and rent it on another. Read that
// from the reviewed wording, so the trip, the quote and the list all agree.
// Any other boat without published rental prices stays unconfirmed. A link
// can hold the first three trips.
export function gearTrips(b){
  if(!b.trips.some(name=>/\b(rods?|tackle|gear|rentals?)\b/i.test(name)))return null;
  const trips=b.trips.map(name=>{
    const [time,terms]=name.split(' · '),trip=time.toLowerCase(),checked=' Checked '+b.checked+'. ';
    if(terms==='Rods and tackle included')return {name,time,tag:'Gear included',
      request:' requested · included with the '+trip.replace(' ','\u00a0'),
      advice:'The '+trip+' is listed with rods and tackle.'+checked+'Confirm there’s enough for your group.'};
    if(terms==='Rentals available')return {name,time,tag:'Rental gear',
      request:' · '+trip.replace(' ','-')+' rental · price unknown · excluded',
      advice:'The '+trip+' is listed with rentals. We don’t have a price.'+checked+'Ask the crew.'};
  });
  if(b.examples || pricedGear(b) || trips.length>3 || !trips.every(Boolean))throw Error('Check gear terms for '+b.id);
  return trips;
}
// Name the trips without their terms until the address picks one.
const tripTimes=trips=>trips.map((t,i)=>i?t.time.toLowerCase():t.time).join(' or ');
function estimate(b,withGear,trips){
  const example=b.examples?.[0];
  const seat=example?.[3];
  // Trip buttons take a row of the first screen. On those boats both cautions
  // follow the quote, so the booking bar doesn't cover the price or who it's for.
  const caution='Confirm seats, fees and changes with the operator.';
  const sizeNote=html`<p id="group-note" class="small">${trips?caution+' ':''}${limits[b.id]?'Estimate limit · '+limits[b.id]+' adults. ':''}Confirm your group size with the operator.</p>`;
  const perAdult=b.id==='patriot-newport';
  return html`<div data-pending>
    <div><h2>Trip estimate</h2>
      <p>Confirm the date, group size and rental costs with ${b.desk}.</p></div>
    <p class="small">If the estimate doesn’t appear, reload with JavaScript enabled.</p>
  </div>
  <section class="quote" aria-label="Trip estimate" data-ready hidden>
    ${example && html`<div class="options" role="group" aria-label="Example trips">${b.examples.map(([day,start,minutes,price])=>
      html`<button type="button" data-day="${day}" data-start="${start}" data-duration="${minutes}" data-cents="${price}"
        aria-pressed="false"><span>${minutes/60} hours<br><small>Dec ${day}</small></span></button>`)}</div>`}
    ${trips && html`<div class="options" role="group" aria-label="Trip length">${trips.map((t,i)=>
      html`<button type="button" data-trip="${i}" aria-pressed="false"><span>${t.time}<br><small>${t.tag}</small></span></button>`)}</div>`}
    <div class="bill"><div><h2 id="estimate">Estimate your cost</h2>
      <span id="each"></span></div>
      <output id="total" aria-live="polite">Ask for fare</output></div>
    <p id="unpriced" hidden></p>
    <p class="small" id="split" hidden></p>
    ${!trips && html`<p class="small">${seat?html`<span id="sample"></span> fare example. `:'Listed trips vary. '}${caution}</p>`}
    <details id="edit" ${seat?'':'open'}><summary>${seat?withGear?'Edit seats & gear':'Edit seats & extras':'Enter a quote'}</summary>
    ${b.id==='bent-rod' && html`<label class="entry">Length
      <select id="program"><option value="6">6 or 8 hours</option><option value="5">10 hours</option><option value="4">12 hours</option></select></label>`}
    <div class="seats"><label for="party">Adults</label>
      <div><button aria-label="One fewer adult" id="less">−</button>
        <input id="party" type="number" min="1" max="${limits[b.id]||99}" step="1" value="2" inputmode="numeric">
        <button aria-label="One more adult" id="more">+</button></div></div>
    ${!trips && sizeNote}
    ${withGear && html`<div class="extras" role="group" aria-label="Rental gear">
      <label><input id="rod" type="checkbox"> Rod &amp; reel <b>+$15 each</b></label>
      <label class="entry" hidden>Rod rentals<select id="rods"></select></label>
      <label><input id="tackle" type="checkbox"> Tackle <b>+$10 each</b></label>
      <label class="entry" hidden>Tackle kits<select id="kits"></select></label></div>`}
    ${!seat && html`<label class="entry"><span>Quote in USD<br><small id="basis">${perAdult?'for each adult':'for your group'}</small></span>
        <input type="number" min="0" step=".01" id="price" placeholder="Enter price" inputmode="decimal"></label>
      <label class="entry">Quoted for
        <select id="unit"><option value="boat">Your group</option><option value="adult" ${perAdult?'selected':''}>Each adult</option></select></label>`}
    ${trips && sizeNote}
    ${!withGear && html`<p id="terms">Check gear availability and prices with the crew.</p>
      <button type="button" id="drop" hidden>Remove ${trips?'gear':'rental'} request</button>`}
    <label class="entry">Other costs for the group
      <input type="number" min="0" max="1000000" step=".01" id="extras" placeholder="USD" inputmode="decimal"></label>
    <p class="small">Entered amounts stay on this page. They won’t follow a link.${trips && ' Each trip keeps its own.'}</p>

      <p>Ask about license costs, parking, food, fish cleaning and tips. Only selected items are included above.</p>
      ${withGear && external(gear,'Rod and tackle prices')}</details>
  </section>`;
}

function day(b,trips){
  const e=b.examples?.[0];
  return html`<section class="story"><div class="scene"><img src="/art/coasts/${b.port}.webp" alt="" loading="lazy" width="648" height="300"></div>
    <div class="inset"><p class="eyebrow">${b.place} · Example plan</p>
      <h2 id="duration">Your fishing day</h2>
      <ol>
        <li><b>Before</b><div><h3>Check in</h3><p>Ask the operator for the meeting point, parking and arrival time. Pick up any ${trips?'gear you need':'rental gear'}.</p></div></li>
        <li><b id="start">Depart</b><div><h3>Leave ${b.place}</h3><p>Ask how long the ride to the fishing grounds usually takes.</p></div></li>
        <li><b>On site</b><div><h3>Fish with the crew</h3><p>The trip includes travel both ways. Ask how much time you’ll have to fish.</p></div></li>
        <li><b id="end">Return</b><div><h3>Back at the dock</h3><p>Leave room for delays. Check fish cleaning costs before unloading.</p></div></li>
      </ol>
      ${e && html`<details class="travel" data-ready hidden><summary>How much time is left to fish?</summary>
        <label class="entry">Ride each way
          <select id="ride"><option value="0">Choose time</option>
          ${[30,45,60,75,90,120].map(n=>html`<option value="${n}">${n} min</option>`)}
          </select></label>
        <p id="remaining" aria-live="polite">Ask the crew for an estimate. Allow extra time for moving between spots.</p></details>`}
      <p class="note">The captain decides whether to sail and where to fish.</p>
    </div></section>`;
}

function profile(b,assets){
  const withGear=pricedGear(b),trips=gearTrips(b);
  const hero=list+b.id+'-boat.webp';
  return page(b.name+' · '+b.place,html`<div class="columns"><div class="overview">
    <section class="vessel">
      <img class="render" src="${hero}" alt="Illustration of ${b.name}" width="1000" height="500" fetchpriority="high">
      <div class="inset"><p class="eyebrow">${b.place} · ${b.desk}</p>
        <h1>${b.name}</h1>
        ${b.examples?html`<p data-ready hidden><strong id="window"></strong> · <span id="length"></span></p>`:
          trips?html`<p id="trip" data-trips="${JSON.stringify(trips.map(t=>[t.name,t.request,t.advice]))}">${tripTimes(trips)}</p>`:
          html`<p>${b.id==='bent-rod'?'6–12 hours · Private charter':b.trips[0]}</p>`}
        ${estimate(b,withGear,trips)}
      </div>
    </section>
    <div class="action"><a class="primary" rel="noopener noreferrer" target="_blank" href="${b.booking}">Check trips with the operator ${icon('open',18)}</a>
    <span>Confirm dates, seats and the final price on their site.</span></div>
    </div><div class="more">
    ${day(b,trips)}
    <section class="inset info">
      <h2>Before you book</h2>
      <details><summary>Trip options</summary>
      ${b.id==='endeavor' && html`<p>The landing lists a galley and a capacity of 40. Ask about food and the passenger limit on your trip.</p>`}
      ${b.id==='avenger' && html`<p>The landing lists a 65 ft boat with a capacity of 49. Ask about the limit for your trip.</p>`}
      <ul>${b.trips.map(t=>html`<li>${t}</li>`)}</ul>
      <p>Options change with the season. Checked ${b.checked}.</p>${external(b.boatSource,'About '+b.name)}</details>
      <details><summary>Boarding and access</summary>
        <p>Use only the questions that matter to your group.</p>
        <div id="questions" role="group" aria-label="Boarding and access questions">${[
          'Are there steps or a steep ramp to board?',
          'Is there seating under cover and a restroom I can reach?',
          'What are the minimum age and child life jacket options?',
          'How many anglers are on this trip? Is rail space assigned?'
        ].map(q=>html`<label><input type="checkbox" data-ready hidden> ${q}</label>`)}</div>
        <button id="copy" disabled data-ready hidden>Copy selected questions</button><textarea id="manual" hidden readonly aria-label="Questions to copy"></textarea>
      </details>
      <details><summary>If plans change</summary><p>Ask about minimum passenger numbers, weather cancellations, refunds and how late you can reschedule.</p></details>
      <a class="row" href="${back(b.port)}">Port forecast ${icon('next',18)}</a>
      <button type="button" id="share-trip" hidden>Share boat and forecast</button>
      <a class="row" href="${area(b.port)}">Explore more boats ${icon('next',18)}</a>
    </section>
    </div></div>`,assets,hero,area(b.port),b.place+' boats');
}

// Official landing and operator pages for ports without a reviewed boat render.
// Checked December 17, 2026. No schedule, price or seat is inferred here.
const landings={
  'san-diego':[
    ['Seaforth Sportfishing','Boat options and charter rates','https://www.seaforthlanding.com/'],
    ['Point Loma Sportfishing','Trip schedule','https://www.pointlomasportfishing.com/'],
    ['H&M Landing','Local half-day trips','https://www.hmlanding.com/trip/half-day-fishing'],
  ],
  'crescent-city':[
    ['Crescent City Fishing Charters','Fishing trips and rates','https://www.crescentcityfishing.com/fishing-crescent.html'],
  ],
  'humboldt-bay':[
    ['Humboldt Charter Company','Eureka trips and rates','https://www.humboldtchartercompany.com/fishing'],
  ],
  'shelter-cove':[
    ['Sea Hawk Sportfishing','Shelter Cove charters','https://seahawksportfishing.com/'],
  ],
  'noyo-harbor':[
    ['Noyo Fishing Charters','Fort Bragg trips','https://www.noyofishing.com/'],
  ],
  'bodega-bay':[
    ['Bodega Bay Sportfishing','Boat and fishing trips','https://www.bodegacharters.com/'],
  ],
  'pillar-point':[
    ['Queen of Hearts','Half Moon Bay fishing trips','https://bluefin.fishing/'],
  ],
  'santa-cruz':[
    ['Stagnaro Sport Fishing','Private charters and rates','https://stagnaros.com/charters.html'],
  ],
  'monterey':[
    ['Chris’ Sport Fishing','Trips and rates','https://chrissfishing.com/'],
  ],
  'santa-barbara':[
    ['Santa Barbara Landing','Trip schedule','https://sblanding.fishingreservations.net/sales/'],
  ],
  'ventura':[
    ['Ventura Sportfishing','Schedule and rates','https://venturasportfishing.com/'],
  ],
};
function localCharters(p,assets){
  const image='/art/coasts/'+p.id+'.webp';
  const heading=p.name+' charters';
  return page(heading,html`<div class="browse local">
    <div class="scene"><img src="${image}" alt="" width="820" height="240"></div>
    <p class="eyebrow">SkipperCast · Local operators</p>
    <h1>${heading}</h1>
    <p>We don’t list individual ${p.name} boats yet. Book through one of these local operators instead.</p>
    <p>Check the operator’s site for your date. Confirm the check-in time, gear and full fare before you pay.</p>
    <div class="grid">${landings[p.id].map(([name,detail,url])=>{
      const u=new URL(url);
      if(u.protocol!=='https:'||u.username||u.password||u.port||u.search||u.hash)throw Error('Check landing page');
      return html`<a class="card" href="${url}" rel="noopener noreferrer" target="_blank"><div>
        <h2>${name}</h2><small>${detail}</small><p>${u.hostname.replace(/^www\./,'')}</p></div>${icon('open',18)}</a>`;
    })}</div>
    <a class="all" href="/boats/all">See boats in other ports ${icon('arrow',16)}</a>
  </div>`,assets,image,back(p.id),p.name);
}

function collection(boats,p,assets,targets){
  const label=p?p.name+' area':'Charter boats';
  return page(label,html`<div class="browse"><p class="eyebrow">SkipperCast · Charter guide</p>
    <h1>${label}</h1>
    <p><span data-pending>Browse the full list. If your group or fares don’t appear, reload with JavaScript enabled.</span>
      <span data-ready hidden>Fare examples can be for different days. Check your date with the operator.</span></p>
    ${!p && html`<label class="entry" id="port-filter" hidden>Show boats at
      <select><option value="">All ports</option>${[...new Set(boats.map(b=>b.place))].sort().map(name=>html`<option>${name}</option>`)}</select></label>`}
    ${p && html`<a class="all" href="/boats/all">See all ports ${icon('arrow',16)}</a>`}
    <div class="grid">${boats.map(b=>[b,gearTrips(b)]).map(([b,trips])=>html`<a class="card" data-place="${b.place}" data-port="${b.port}"
      data-targets="${targets.get(b.port)}" href="/boats/${b.id}">
      <img alt="" loading="lazy" src="/boats/${b.id}-mini.webp" width="240" height="120">
      <div><h2>${b.name}</h2><p>${b.place} · ${b.desk}</p>
      <small>${b.examples?'Check dates with the operator':trips?tripTimes(trips):b.trips[0]}</small>
      <small hidden data-cents="${b.examples?.[0][3]||0}" data-examples="${JSON.stringify(b.examples||[])}"
        ${trips && html`data-trips="${JSON.stringify(trips.map(t=>[t.name,t.request]))}"`}
        data-max="${limits[b.id]||99}" data-gear="${pricedGear(b)?1:0}"></small></div>
      ${icon('next',18)}</a>`)}</div></div>`,assets,list+boats[0].id+'-boat.webp',p?back(p.id):'/?view=places',p?p.name:'Choose port');
}

export async function boatPages(ports,set,species,calculator){
  const targets=new Map(ports.map(p=>[p.id,species.filter(s=>s.region_groups.includes(p.group)).map(s=>s.id).join(' ')]));
  const boats=JSON.parse((await read('list.json')).toString());
  const ids=new Set(),assets={};
  for(const ext of ['css','js']){
    const bytes=ext==='js'?calculator:await read('day.css');
    assets[ext]=list+'day-'+digest(bytes).slice(0,16)+'.'+ext;
    set(assets[ext],'.'+ext,bytes);
    if(ext!=='js')continue;
    // The calculator is a deferred module. Load its link rules on their own
    // before the first link, so an early choice keeps the group and forecast.
    const parts=bytes.toString().split(/^\/\/ links:(?:start|end)\n/m);
    if(parts.length!==3)throw Error('Check boat link rules');
    const links='(()=>{\n'+parts[1]+'})();\n';
    assets.links=list+'links-'+digest(links).slice(0,16)+'.js';
    set(assets.links,'.js',Buffer.from(links));
  }
  for(const b of boats){
    if(!/^[a-z][a-z0-9-]{1,47}$/.test(b.id)||ids.has(b.id)||!ports.some(p=>p.id===b.port))throw Error('Check vessel ID');
    ids.add(b.id);
    for(const value of [b.boatSource,b.booking]){
      const u=new URL(value);
      if(u.protocol!=='https:'||u.username||u.password||u.port||u.search||u.hash)throw Error('Check operator page');
    }
    for(const kind of ['mini','boat']){
      const name=b.id+'-'+kind+'.webp',bytes=await read('art/'+name);
      if(digest(bytes)!==b.assets[kind])throw Error('Review illustration '+name);
      set(list+name,'.webp',bytes);
    }
    set(list+b.id,'.html',String(profile(b,assets)));
  }
  for(const p of ports){
    const nearby=boats.filter(b=>b.port===p.id);
    if(!nearby.length && !landings[p.id]?.length)throw Error('Add a local operator for '+p.id);
    const guide=nearby.length?collection(nearby,p,assets,targets):localCharters(p,assets);
    set(area(p.id),'.html',String(guide));
  }
  set(list+'all','.html',String(collection(boats,null,assets,targets)));
}
