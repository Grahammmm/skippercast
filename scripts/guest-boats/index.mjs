// charterPages builds the public pages: local contacts for each port, no boats.
// boatPages builds the withheld profiles for tests and private drafts. A profile
// returns to the public pages only after its owner approves it in writing.
import {createHash} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {html,external,icon} from '../../release/rebuild-a/client/rebuild-a/9ba2424af790d98fda2a/ui.js';

const read=file=>readFile(new URL(file,import.meta.url));
const digest=bytes=>createHash('sha256').update(bytes).digest('hex');
const list='/boats/';
const back=port=>'/?place='+port+'&view=port#boats';
const area=id=>list+'near-'+id;

const gear='https://morrobaylanding.com/services-sportfishing/';

function page(title,body,assets,image,returnTo,label,about='See the boat, plan the day and check costs with the operator.',guide=false){
  return html`<!doctype html><html lang="en"><head><meta charset="utf-8">
    <meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
    <meta name="theme-color" content="#f5f7f2"><meta name="robots" content="noindex">
    <meta name="referrer" content="no-referrer">
    <title>${title} · SkipperCast</title><link rel="icon" href="/art/mark.svg">
    <meta property="og:title" content="${title} · SkipperCast">
    <meta property="og:image" content="${image}">
    <meta property="og:description" content="${about}">
    <meta name="twitter:card" content="summary_large_image">
    <link rel="stylesheet" href="${assets.css}"><script type="module" src="${assets.js}"></script>
    </head><body><header><nav aria-label="Charter guide">
      <a href="${returnTo}">${icon('back',20)}<img alt="SkipperCast" width="30" height="30" src="/art/mark.svg">${label}</a>
      <button id="share"${guide && html` aria-describedby="share-note"`} hidden>${icon('link',18)} Share${guide && '\u00a0guide'}</button></nav></header>
    <main>${body}</main><div role="status" id="status"></div></body></html>`;
}

// Upper bounds from the listed boat operators (Dec 17, 2026).
// An individual trip can take fewer. Do not infer available seats.
const limits={endeavor:40,avenger:49,'bent-rod':6,'black-pearl':25,
  'city-of-long-beach':80,'flying-fish':25,patriot:39,'patriot-newport':76,
  'rita-g':25,starfire:25,'sunny-day':4};

const pricedGear=b=>b.booking==='https://morrobaylanding.fishingreservations.net/sales/';
function estimate(b,withGear){
  const example=b.examples?.[0];
  const seat=example?.[3];
  return html`<div data-pending>
    <div><h2>Trip estimate</h2>
      <p>Confirm the date, group size and rental costs with ${b.desk}.</p></div>
    <p class="small">If the estimate doesn’t appear, reload with JavaScript enabled.</p>
  </div>
  <section class="quote" aria-label="Trip estimate" data-ready hidden>
    ${example && html`<div class="options" role="group" aria-label="Example trips">${b.examples.map(([day,start,minutes,price])=>
      html`<button type="button" data-day="${day}" data-start="${start}" data-duration="${minutes}" data-cents="${price}"
        aria-pressed="false"><span>${minutes/60} hours<br><small>Dec ${day}</small></span></button>`)}</div>`}
    <div class="bill"><div><h2 id="estimate">Estimate your cost</h2>
      <span id="each"></span></div>
      <output id="total" aria-live="polite">Ask for fare</output></div>
    <p id="unpriced" hidden></p>
    <p class="small" id="split" hidden></p>
    <p class="small">${seat?html`<span id="sample"></span> fare example. `:'Listed trips vary. '}Confirm seats, fees and changes with the operator.</p>
    <details id="edit" ${seat?'':'open'}><summary>${seat?withGear?'Edit seats & gear':'Edit seats & extras':'Enter a quote'}</summary>
    ${b.id==='bent-rod' && html`<label class="entry">Length
      <select id="program"><option value="6">6 or 8 hours</option><option value="5">10 hours</option><option value="4">12 hours</option></select></label>`}
    <div class="seats"><label for="party">Adults</label>
      <div><button aria-label="One fewer adult" id="less">−</button>
        <input id="party" type="number" min="1" max="${limits[b.id]||99}" step="1" value="2" inputmode="numeric">
        <button aria-label="One more adult" id="more">+</button></div></div>
    <p id="group-note" class="small">${limits[b.id]?'Estimate limit · '+limits[b.id]+' adults. ':''}Confirm your group size with the operator.</p>
    ${withGear && html`<div class="extras" role="group" aria-label="Rental gear">
      <label><input id="rod" type="checkbox"> Rod &amp; reel <b>+$15 each</b></label>
      <label class="entry" hidden>Rod rentals<select id="rods"></select></label>
      <label><input id="tackle" type="checkbox"> Tackle <b>+$10 each</b></label>
      <label class="entry" hidden>Tackle kits<select id="kits"></select></label></div>`}
    ${!seat && html`<label class="entry">Quote in USD <input type="number" min="0" step=".01" id="price" placeholder="Enter price" inputmode="decimal"></label>
      <label class="entry">Quoted for
        <select id="unit"><option value="boat">Your group</option><option value="adult" ${b.id==='patriot-newport'?'selected':''}>Each adult</option></select></label>`}
    ${!withGear && html`<p>Check gear availability and prices with the crew.</p>
      <button type="button" id="drop" hidden>Remove rental request</button>`}
    <label class="entry">Other costs for the group
      <input type="number" min="0" max="1000000" step=".01" id="extras" placeholder="USD" inputmode="decimal"></label>
    <p class="small">Entered amounts stay on this page. They won’t follow a link.</p>

      <p>Ask about license costs, parking, food, fish cleaning and tips. Only selected items are included above.</p>
      ${withGear && external(gear,'Rod and tackle prices')}</details>
  </section>`;
}

function day(b){
  const e=b.examples?.[0];
  return html`<section class="story"><div class="scene"><img src="/art/coasts/${b.port}.webp" alt="" loading="lazy" width="648" height="300"></div>
    <div class="inset"><p class="eyebrow">${b.place} · Example plan</p>
      <h2 id="duration">Your fishing day</h2>
      <ol>
        <li><b>Before</b><div><h3>Check in</h3><p>Ask the operator for the meeting point, parking and arrival time. Pick up any rental gear.</p></div></li>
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
  const withGear=pricedGear(b);
  const hero=list+b.id+'-boat.webp';
  return page(b.name+' · '+b.place,html`<div class="columns"><div class="overview">
    <section class="vessel">
      <img class="render" src="${hero}" alt="Illustration of ${b.name}" width="1000" height="500" fetchpriority="high">
      <div class="inset"><p class="eyebrow">${b.place} · ${b.desk}</p>
        <h1>${b.name}</h1>
        ${b.examples?html`<p data-ready hidden><strong id="window"></strong> · <span id="length"></span></p>`:
          html`<p>${b.id==='bent-rod'?'6–12 hours · Private charter':b.trips[0]}</p>`}
        ${estimate(b,withGear)}
      </div>
    </section>
    <div class="action"><a class="primary" rel="noopener noreferrer" target="_blank" href="${b.booking}">Check trips with the operator ${icon('open',18)}</a>
    <span>Confirm dates, seats and the final price on their site.</span></div>
    </div><div class="more">
    ${day(b)}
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

// Official landing and operator pages. No schedule, price or seat is inferred
// here. List a business that runs trips or the harbor, never a single boat or a
// business that shares a withheld boat's name. Checked December 17, 2026, or
// taken from the landings in regions/CA/fleet.json and harbor links in guide.json.
const landings={
  'morro-bay':[
    ['Morro Bay Landing','Local charter landing','https://morrobaylanding.com/'],
    ['Virg’s Landing','Local charter landing','https://www.virgslanding.com/'],
  ],
  'port-san-luis':[
    ['Port San Luis Harbor District','Boating at the harbor','https://www.portsanluis.com/2202/Boating-and-Watersports'],
  ],
  'marina-del-rey':[
    ['Marina Del Rey Sportfishing','Local charter landing','https://marinadelreysportfishing.com/'],
  ],
  'long-beach':[
    ['Pierpoint Landing','Long Beach charter landing','https://www.pierpoint.net/'],
    ['22nd Street Landing','San Pedro charter landing','https://www.22ndstreet.com/'],
  ],
  'newport-beach':[
    ['Newport Landing','Local charter landing','https://www.newportlanding.com/'],
    ['Davey’s Locker','Local charter landing','https://daveyslocker.com/'],
  ],
  'dana-point':[
    ['Dana Wharf Sportfishing','Local charter landing','https://danawharf.com/'],
  ],
  'oceanside':[
    ['Oceanside Sea Center','Local charter landing','https://www.oceansideseacenter.com/'],
  ],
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
    ['Half Moon Bay Sportfishing','Local charter landing','https://www.fishingboat.com/'],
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
const about='Find local charter contacts for your port, then check dates and costs with the operator.';
// Share on these pages is anonymous, and says so before anyone taps it.
const shareNote=html`<p class="small" id="share-note">Share guide sends only this page, never a trip or date.</p>`;
function localCharters(p,assets,targets){
  const image='/art/coasts/'+p.id+'.webp';
  const heading=p.name+' charters';
  return page(heading,html`<div class="browse local">
    <div class="scene"><img src="${image}" alt="" width="820" height="240"></div>
    <p class="eyebrow">SkipperCast · Charter guide</p>
    <h1>${heading}</h1>
    <p>We don’t list individual ${p.name} boats. Start with a local contact below.</p>
    <p>Check your date with the operator. Confirm the check-in time, gear and full fare before you pay.</p>
    ${shareNote}
    <div class="grid">${landings[p.id].map(([name,detail,url])=>{
      const u=new URL(url);
      if(u.protocol!=='https:'||u.username||u.password||u.port||u.search||u.hash)throw Error('Check landing page');
      return html`<a class="card" href="${url}" rel="noopener noreferrer" target="_blank"><div>
        <h2>${name}</h2><small>${detail}</small><p>${u.hostname.replace(/^www\./,'')}</p></div>${icon('open',18)}</a>`;
    })}</div>
    <section class="card" id="trip" aria-labelledby="trip-invite" data-port="${p.id}" data-targets="${targets.get(p.id)}" hidden><div>
      <h2 id="trip-invite">Inviting a friend?</h2>
      <p><strong>${p.name} · <span id="trip-when"></span></strong></p>
      <p>This is the departure you have open. To send it, open the trip and choose Share there. Your friend gets the same port, day, time, style and fish.</p>
      <a class="all" href="/?place=${p.id}">Open trip to share ${icon('arrow',16)}</a></div></section>
    <a class="all" href="/boats/all">See charters in other ports ${icon('arrow',16)}</a>
  </div>`,assets,image,back(p.id),p.name,about,true);
}
function charterPorts(ports,assets,targets){
  return page('Charters by port',html`<div class="browse local"><p class="eyebrow">SkipperCast · Charter guide</p>
    <h1>Charters by port</h1>
    <p>Choose a port to find local charter contacts. We don’t list individual boats.</p>
    ${shareNote}
    <div class="grid">${ports.map(p=>html`<a class="card" data-port="${p.id}"
      data-targets="${targets.get(p.id)}" href="${area(p.id)}"><div><h2>${p.name}</h2><small>${p.group} Coast</small></div>${icon('next',18)}</a>`)}</div>
  </div>`,assets,'/art/coasts/'+ports[0].id+'.webp','/?view=places','Choose port',about,true);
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
    <div class="grid">${boats.map(b=>html`<a class="card" data-place="${b.place}" data-port="${b.port}"
      data-targets="${targets.get(b.port)}" href="/boats/${b.id}">
      <img alt="" loading="lazy" src="/boats/${b.id}-mini.webp" width="240" height="120">
      <div><h2>${b.name}</h2><p>${b.place} · ${b.desk}</p>
      <small>${b.examples?'Check dates with the operator':b.trips[0]}</small>
      <small hidden data-cents="${b.examples?.[0][3]||0}" data-examples="${JSON.stringify(b.examples||[])}"
        data-max="${limits[b.id]||99}" data-gear="${pricedGear(b)?1:0}"></small></div>
      ${icon('next',18)}</a>`)}</div></div>`,assets,list+boats[0].id+'-boat.webp',p?back(p.id):'/?view=places',p?p.name:'Choose port');
}

const targetsFor=(ports,species)=>new Map(ports.map(p=>[p.id,species.filter(s=>s.region_groups.includes(p.group)).map(s=>s.id).join(' ')]));
async function addAssets(set,script){
  const assets={};
  for(const [id,ext] of [['day','css'],[script,'js']]){
    const bytes=await read(id+'.'+ext);
    assets[ext]=list+id+'-'+digest(bytes).slice(0,16)+'.'+ext;
    set(assets[ext],'.'+ext,bytes);
  }
  return assets;
}

export async function charterPages(ports,set,species=[]){
  const assets=await addAssets(set,'charters'),targets=targetsFor(ports,species);
  for(const p of ports){
    if(!landings[p.id]?.length)throw Error('Add a local contact for '+p.id);
    set(area(p.id),'.html',String(localCharters(p,assets,targets)));
  }
  set(list+'all','.html',String(charterPorts(ports,assets,targets)));
}

export async function boatPages(ports,set,species=[]){
  const targets=targetsFor(ports,species);
  const boats=JSON.parse((await read('list.json')).toString());
  const ids=new Set(),assets=await addAssets(set,'day');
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
    if(nearby.length)set(area(p.id),'.html',String(collection(nearby,p,assets,targets)));
  }
  set(list+'all','.html',String(collection(boats,null,assets,targets)));
}
