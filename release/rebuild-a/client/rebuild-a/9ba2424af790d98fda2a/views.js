import { html, screens, guestOnly, icon, button, external, nice, fishName, mapName, postcard, fishArt, decimal, row } from './ui.js';
import { shift, dateKey, shortDay, windowLabel, weekday, hourLabel, dayStamp, fresh, slots, modes,
  clock, format, outlook, matchingDays, defaultRule, timeline, mapChoices, habitats } from './day.js';
import { ruleText, ruleURL, topics, tideReference } from './friend.js';
import {originalMap} from './source-links.js';
import {highlights,spotlight} from './highlights.js';

const nws = 'https://www.weather.gov/marine/';
const rulesURL = 'https://wildlife.ca.gov/Fishing/Ocean';
const mpa = 'https://wildlife.ca.gov/Conservation/Marine/MPAs/';
const stamp = sec => shortDay(sec)+' at '+clock(sec)+' PT';

function sameTrip(ctx,t) {
  return t && t.place===ctx.place.id && t.mode===ctx.mode && t.day===ctx.day && t.slot===ctx.slot && t.target===ctx.target;
}
export function top(ctx) {
  const saved=ctx.member?ctx.member.trips.some(t=>sameTrip(ctx,t)):sameTrip(ctx,ctx.pin);
  return html`<header class="top">
    <button class="place" data-do="places" aria-label="Change place, ${ctx.place.name}"><img src="/rebuild-a/9ba2424af790d98fda2a/art/mark.svg" width="36" height="36" alt="">
    <span>${nice(ctx.place)}</span> ${icon('down',17)}</button>
    <div class="tools">${ctx.offline && html`<span class="offline">Offline</span>`}
      ${ctx.view==='trip' && html`<button class="bare" data-do="saveTrip" aria-label="${saved?'View saved trip':'Save trip'}"
        aria-pressed="${String(!!saved)}">${icon('bookmark')}</button>`}
      ${button('settings','Trip settings','gear','bare')}</div></header>`;
}
export function tabs(ctx) {
  return html`<nav class="tabs" aria-label="Main">${Object.entries(screens).map(([s,[name,label]]) =>
    html`<button data-do="view:${s}" aria-current="${ctx.view===s?'page':'false'}">${icon(name,23)}
      ${s==='alerts'?html`<span class="full-tab">${label}</span><span class="short-tab">Alerts</span>`:label}</button>`)}</nav>`;
}
function dates(ctx) {
  const start = dateKey(ctx.now);
  return html`<div class="days" role="group" aria-label="Departure date">${Array.from({length:7},(_,i) => {
    const day = shift(start,i), t=dayStamp(day);
    const name = i===0 ? 'Today' : weekday(t);
    return html`<button data-do="day:${day}" aria-description="${format(t,{month:'long',day:'numeric',year:'numeric'})}" aria-pressed="${String(day===ctx.day)}"><span>${name}</span> <b>${Number(day.slice(-2))}</b></button>`;
  })}</div>`;
}
function controls(ctx) {
  return html`<div class="chips">
    <button data-do="mode">${icon(ctx.mode,18)}${ctx.mode} ${icon('down',15)}</button>
    <button data-do="target">${fishArt(ctx.r.card?.id)}${fishName(ctx.r.card)} ${icon('down',15)}</button>
    <button class="time" data-do="window">${icon('clock',16)}${hourLabel(ctx.slot)} ${icon('down',15)}</button>
  </div>`;
}
function score(label, n, detail) {
  return html`<button class="score" data-do="scores"><span>${label} ${icon('info',14)}</span>
    <span class="number">${n ?? '—'}<em>/10</em></span><small>${detail}</small></button>`;
}
function forecastIssue({pack,r,offline}) {
  if (!pack) return 'No saved forecast';
  if (r.backup) return offline || r.backupSaved?'Saved backup forecast':'Backup forecast';
  if (r.coastal) return offline || r.coastal.heldAt?'Saved coastal forecast':'Coastal forecast only';
  if (r.forecastGap) return 'Forecast update failed';
  if (!r.recent) return 'Forecast out of date';
  return offline ? 'Offline forecast' : '';
}
export function forecastResult(text) {
  return html`<strong>${text}</strong> ${external(nws,'Current marine forecast')}`;
}
function snapshot(ctx, inDecision=false) {
  const {pack,r} = ctx;
  const result=html`<div class="forecast-next" role="status"></div>`;
  if (!pack) return html`<div class="strip">${icon('warning',18)} No saved forecast here.
    <button data-do="refresh">${icon('refresh',16)} Retry</button></div>${result}`;
  const issue = forecastIssue(ctx), held = !!issue;
  const oldest=Math.min(r.point?.windAt,r.point?.seaAt);
  const showIssue = held && !inDecision && !(ctx.view==='port' && issue===r.title);
  return html`<div class="snapshot ${held?'held':''}" data-saved="${String(ctx.regionReady)}">
    <button data-do="sources">
      <span>${icon(held?'warning':'clock',16)} <span class="stamp">
        ${showIssue && html`<strong>${issue}</strong>`}
        ${r.forecastGap?'Checked':held?'Saved':'Forecast ·'} ${shortDay(pack.saved)} <time>${clock(pack.saved)} PT</time>
        ${!r.backup && oldest>0 && oldest<=ctx.now && html`<br>NOAA GFS · oldest run ${age(oldest,ctx.now)}`}
        <b class="ready-note">Trip &amp; map saved offline</b></span></span>
      ${icon('info',16)}
    </button>
    ${held && html`<button data-do="refresh">${icon('refresh',16)} Check again</button>`}
    <button data-do="retrySave" aria-label="Retry saving the trip and map offline">${icon('refresh',16)} Retry save</button>
  </div>${result}`;
}
export function metrics(r) {
  return html`<div class="measures">
    ${[['wind','Wind',r.metrics?.wind,'kt'],['wind','Gusts',r.metrics?.gust,'kt'],['swell','Seas',r.metrics?.wave,'ft'],['clock','Period',r.metrics?.period,'s']].map(([i,k,n,u])=>
      html`<div><small>${icon(i,15)}${k}</small><strong>${decimal(n)} <em>${u}</em></strong></div>`)}
  </div>`;
}
// An alert or a stale file can take the headline even after the departure.
function windowPhase(r,now) {
  return now>=r.start+10800?'Window ended':now>r.start?'Window started':'';
}
function windowSummary(r,now,text=r.title) {
  const phase=windowPhase(r,now);
  return text==='Window started'?phase:[phase,text].filter(Boolean).join(' · ');
}
function decision(ctx) {
  const {r} = ctx;
  const phase=windowPhase(r,ctx.now);
  const hazard = r.warnings.length>0 || r.title==='Above comfort limits';
  const issue = forecastIssue(ctx);
  return html`<section class="decision">${postcard(ctx.place.id)}
    <div class="hero-top">${issue && issue!==r.title ? html`<strong class="data-warning">${issue}</strong>` : html`<span class="eyebrow">Should I go?</span>`}
      <button data-do="window" class="when"><span>${windowLabel(r.slot)} PT${phase && r.title!=='Window started' && html`<br>${phase}`}</span> ${icon('down',14)}</button></div>
    <h1>${r.title==='Window started'?phase:r.title}</h1>
    <button class="why ${hazard?'warn':''}" data-do="warnings">${icon(hazard?'warning':'info',19)}<span>${r.reason}</span>${icon('next',15)}</button>
    <div class="scores">
      ${score('Fishing outlook',r.fishing.score,ctx.offline?'Offline guide':r.fishing.partial?'Limited data':'Guide only')}
      ${score('Comfort',r.comfort,r.comfort ? 'Offshore only' : r.warnings.length ? 'Alert on file' : ctx.mode!=='Boat'?'Boat only':'No rating')}
    </div></section>`;
}
// Each bin represents one actual hour. Break the Comfort line wherever a rating is absent.
function lines(day,key,x,y) {
  let d='',previous=null;
  for (const [i,h] of day.entries()) {
    const n=h[key];
    if (n!==null) {
      if (key==='comfort')d+=(previous===null ? 'M'+x(i)+' '+y(n) : 'V'+y(n))+'H'+x(i+1);
      else d+=(i?'L':'M'+x(0)+' '+y(n)+'L')+x(i+.5)+' '+y(n)+(i===day.length-1?'H'+x(i+1):'');
    }
    previous=n;
  }
  return html`<g class="curve ${key}">${d && html`<path d="${d}" class="rated"/>`}</g>`;
}

function chart(ctx) {
  const {r}=ctx;
  const day=timeline(ctx);
  const x=i=>+(29+i*274/day.length).toFixed(1), y=n=>+(99-n*8.7).toFixed(1);
  const highlight=day.findIndex(h=>h.t===r.start);
  const noRating=day.every(h=>h.comfort===null);
  return html`<section class="card readings">
    <div class="section-line"><h2>Day outlook</h2><button class="link" data-do="hours">Hourly ${icon('next',15)}</button></div>
    <div class="chart-key">${!noRating && html`<span>Comfort</span>`}<span class="fish-key">Fishing</span><span>${shortDay(r.start)} PT</span></div>
    <svg class="plot" viewBox="0 0 322 130" role="img" aria-label="${shortDay(r.start)} Pacific time. ${windowLabel(r.slot)} shaded. ${noRating?'No rated comfort hours.':'Hourly comfort out of ten.'} Fishing outlook for all ${day.length} hours. See Hourly for details.">
      ${highlight>=0 && html`<rect x="${x(highlight)}" width="${x(highlight+3)-x(highlight)}" y="3" height="102" rx="5" fill="#d9f0e9"/>`}
      ${[0,5,10].map(n=>html`<line x1="29" y1="${y(n)}" x2="303" y2="${y(n)}" stroke="#d6e1de"/>
        <text x="17" y="${y(n)+4}" text-anchor="end">${n}</text>`)}
      ${[0,6,12,18,24].map(h=>html`<text x="${x(h===24?day.length:day.findIndex(a=>a.h===h))}" y="123" text-anchor="middle">${h===12?'Noon':h===24?'12a':hourLabel(h).replace(' ','').slice(0,-1)}</text>`)}
      ${lines(day,'comfort',x,y)} ${lines(day,'fishing',x,y)}
      ${highlight>=0 && html`<circle cx="${x(highlight+.5)}" cy="${y(day[highlight].fishing)}" r="4" stroke="white" stroke-width="1.5" fill="#b44a16"/>`}
    </svg>
    <div class="chart-note"><span>${windowLabel(r.slot)} PT</span><span>${noRating?'Comfort unavailable':day.some(h=>h.comfort===null)?'Comfort gaps · see Hourly':'Each score out of 10'}</span></div>
    <h2 class="station">${ctx.place.station}</h2>
    ${r.backup ? html`<p>See the backup forecast for this window. The chart uses the main forecast only.</p>` : r.metrics ? html`${metrics(r)}
      <p class="caption">Peak wind and seas · shortest period</p>
      <p class="caption">Peak swell ${decimal(r.metrics.swell)} ft · up to ${decimal(r.metrics.swellPeriod)} s</p>`:
      html`<p>${r.rows.length?'Incomplete forecast checks. See Hourly for available readings.':'No complete wind and sea readings for these hours.'}
        ${r.previous?'See Hourly for the earlier forecast.':''}</p>`}
  </section>`;
}
function tideLink(ctx,ref) {
  const date=format(ctx.r.start,{month:'short',day:'numeric',year:'numeric'});
  return html`<div class="tide-check">${external(ref.url,'NOAA tide predictions')}
    <small>Choose ${date} on the station page.</small></div>`;
}
function missingTide(ctx,fallback) {
  const ref=tideReference(ctx);
  if(!ref)return html`<p>${fallback}</p>`;
  return html`<p>${ctx.pack.tides?fallback:'Tide update failed.'}</p>
    <p class="caption">${ref.name} · Station ${ref.station}</p>${tideLink(ctx,ref)}`;
}
export function tides(ctx) {
  const {pack,r} = ctx;
  return html`<section class="card inset">
    <div class="section-line"><h2>Tide turns</h2>${icon('tide')}</div>
    ${r.turns.length ? html`<p class="caption">${pack.tides.name.replace(/^NOAA | reference tide predictions$/g,'')} · ft MLLW</p>
      <div class="turns">${r.turns.map(([t,kind,v])=>html`<div><small>${kind==='H'?'High':'Low'}</small><strong>${v.toFixed(1)} ft</strong><small>${clock(t)}</small></div>`)}</div>
      <p class="caption">Tide heights don’t predict current.</p>` : missingTide(ctx,'No current tide prediction for this day.')}</section>`;
}
export function catchNote(ctx) {
  const {r,guide} = ctx;
  const note = r.history;
  return html`<section class="card inset catch" id="catch"><div class="section-line"><h2>What’s been caught?</h2>${icon('fish')}</div>
    ${note ? html`<p>${note.group} · ${note.year} top tracked species<br>${note.reported.slice(0,3).map(id=>fishName(guide.species.find(s=>s.id===id))).join(', ')}</p>
      <p class="caption">Charter fleet · kept catch. Effort varies.</p>
      ${external(note.url,note.year+' fleet summary')}` : html`<p>No verified charter history for this location.</p>`}
    ${r.card?.season && html`<h3 id="tripSeason" tabindex="-1">${fishName(r.card)} · season</h3><p>${r.card.season.value}</p>${external(r.card.season.sources[0],'Species reference')}`}</section>`;
}
export function rules(ctx) {
  return html`<section class="card inset"><div class="section-line"><h2>Rules &amp; closures</h2>${icon('book')}</div>
    ${ctx.target==='dungeness' && html`<div class="health-check">
      <strong>Dungeness crab</strong>
      <a href="/rebuild-a/9ba2424af790d98fda2a/species/dungeness">Health closure in the dated guide</a>
      ${external(rulesURL+'/Health-Advisories','Latest health notices at CDFW')}
    </div>`}
    <a class="rule-lookup" href="${ruleURL(ctx.target,ctx.day,ctx.mode)}">Check by species and area ${icon('next',15)}</a>
    <p>${ruleText(ctx.r.rules)}</p>
      ${ctx.r.rules.map(r=>html`<p>${external(r.source_url,r.title)} <small>${r.regulation} · saved ${r.checked}</small></p>`)}
    ${external(rulesURL,'Current ocean rules')} · ${external(mpa,'Protected areas')}</section>`;
}
export function comparison({before,check}){
  const same=before.file===check.file;
  const unchanged=before.wind===check.wind && before.sea===check.sea;
  const newer=check.file>before.file;
  const notes=[];
  if(check.gap){
    const file=same?'This file':newer?'The newer file':'This older file';
    notes.push(file+' has no wind and sea forecast for this point.');
  }else{
    notes.push(same?'Same forecast time.':newer?'Newer forecast file.':'This forecast file is older.');
    if(!same && unchanged && check.wind && check.sea)notes.push('Wind and sea times are unchanged.');
    else if(!unchanged)notes.push('Wind or sea times changed.');
  }
  if(check.offline)notes.push('Offline. Check again when connected.');
  else if(before.checked && !check.checked)notes.push('The marine check needs an update.');
  else if(!before.checked && check.checked)notes.push('The marine check is available again.');
  else if(before.recent && !check.recent && !check.gap)notes.push('The forecast is now out of date.');
  if(check.score!==before.score)notes.push('Fishing outlook changed from '+before.score+' to '+check.score+'/10.');
  return html`<strong>Since your last look · ${stamp(before.at)}</strong><p>${notes.join(' ')}</p>`;
}
const age=(at,now)=>now-at<3600?'under 1h old':Math.floor((now-at)/3600)+'h old';
export function forecastClock(r,now){
  const oldest=Math.min(r?.point?.windAt,r?.point?.seaAt);
  const main=oldest>0?age(oldest,now):'';
  if(r?.backup)return (r.backupSaved||'')+r.backup.runs.map(run=>run.name+age(run.issued,now)).join();
  if(r?.coastal)return main+'coastal'+age(r.coastal.issued,now);
  if(r?.previous)return main+'saved'+age(Math.min(r.previous.windAt,r.previous.seaAt),now);
  return main;
}
export function forecastReference({r,now,offline=false}){
  const c=r.coastal,old=r.previous;
  if(c){
    const match=r.period;
    const period=match || c.periods[0];
    return html`<section class="card inset">
    <h3>${offline || c.heldAt?'Saved NWS outlook':'NWS coastal outlook'} · ${c.zone}</h3>
    ${c.heldAt && html`<p>Forecast update failed. Saved ${stamp(c.heldAt)}.</p>`}
    <p class="caption">Issued ${stamp(c.issued)} · ${age(c.issued,now)}</p>
    ${!match && html`<p><strong>No matching daytime period for ${shortDay(r.start)}.</strong> First period as issued</p>`}
    <p><strong>${period.name}${match?', '+shortDay(r.start):''}</strong> · ${period.text}</p>
    <p>Broad zone forecast. Check the date, hours and waters for your trip.</p>
    ${external('https://marine.weather.gov/MapClick.php?zoneid='+c.zone,'Current NWS forecast')}</section>`;
  }
  if(old){
    const rows=old.hours.filter(h=>h[0]>=r.start && h[0]<r.start+10800);
    const complete=rows.length===3 && rows.every((h,i)=>h[0]===r.start+3600*i && Number.isFinite(h[1]) && Number.isFinite(h[4]));
    return html`<section class="card inset"><h3>Saved forecast · reference only</h3>
      <p>NOAA GFS and GFS-Wave · oldest run ${age(Math.min(old.windAt,old.seaAt),now)}.
        Saved ${stamp(old.saved)}.</p>
      <p>${complete?html`${shortDay(r.start)} · ${windowLabel(r.slot)} PT<br>
        Peak wind ${decimal(Math.max(...rows.map(h=>h[1])))} kt · Seas up to ${decimal(Math.max(...rows.map(h=>h[4])))} ft`
        :'The saved hours do not cover this whole window.'}</p>
      <p>Forecast update failed. Check current marine bulletins before leaving.</p></section>`;
  }
  const b=r.backup;
  if(!b)return '';
  return html`<section class="card inset">
    <h3>${offline || r.backupSaved?'Saved backup forecast':'Backup forecast'}</h3>
    ${r.backupSaved && html`<p>Forecast update failed. Saved ${stamp(r.backupSaved)}.</p>`}
    <p>${shortDay(r.start)} · ${windowLabel(r.slot)} PT<br>
    Peak wind ${decimal(b.wind)} kt · Seas up to ${decimal(b.seas)} ft</p>
    ${b.runs.map(run=>html`<p class="caption">${run.name} · ${stamp(run.issued)} · ${age(run.issued,now)}</p>`)}
    <p>For reference only. Backup values don’t count toward either score. Check current marine bulletins.</p>
    <details><summary>ECMWF credit and limits</summary>
      <p>This service is based on data and products of the European Centre for Medium-Range Weather Forecasts (ECMWF).
      SkipperCast samples forecast points, converts units and shows peak values.
      ${external('https://www.ecmwf.int/en/forecasts/datasets/open-data','ECMWF open data')} ·
      ${external('https://creativecommons.org/licenses/by/4.0/','CC BY 4.0')}.</p>
      <p>ECMWF accepts no liability for errors, omissions, availability or losses from use.
      ${external('https://apps.ecmwf.int/datasets/licences/general/','Full terms')}</p>
    </details></section>`;
}
export function trip(ctx) {
  return html`<div class="trip-head">${dates(ctx)}${controls(ctx)}
    <button class="skip" data-do="tripActions">Jump to Change place and Save trip</button>
    <button class="skip" data-do="mainTabs">Jump to main tabs</button>
    ${decision(ctx)}${snapshot(ctx,true)}<aside class="since-look" aria-live="polite" hidden></aside></div>
    <div class="stack">${forecastReference(ctx)}${chart(ctx)}${tides(ctx)}${catchNote(ctx)}${rules(ctx)}
    <div class="card">${row('view:chat','chat','Ask Fishing Friend')}
      ${row('sources','info','Sources & limits')}</div></div>`;
}
export function access(ctx) {
  const refs = ctx.guide.access[ctx.place.id];
  const names = {Boat:'launch',Kayak:'kayak',Shore:'beach',Pier:'shore',Charter:'launch'};
  const keys = [...new Set([names[ctx.mode],'launch','shore','beach','kayak'])];
  return html`<section class="card inset access"><div class="section-line"><h2 id="access" tabindex="-1">Access</h2>${icon('port')}</div>
    ${refs ? html`<p class="caption">Checked ${ctx.guide.checked} · confirm before leaving</p>
      ${keys.map(key => {
        const a = refs[key];
        const title = {launch:'Boat', shore:'Pier or jetty', beach:'Beach', kayak:'Kayak'}[key];
        return html`<div class="access-row"><b>${title}</b>
          <div>${a ? external(a.url,a.name) : 'No data'}
            ${a?.kind && html`<small>${a.kind}${['rental','historic'].includes(a.kind) ? ' · personal launch unverified' : ''}</small>`}</div></div>`;
      })}
      ${refs.entrance && html`<p>${refs.entrance.caution==='south'?'Confirm approach conditions with the harbor.':refs.entrance.caution==='bar'?'Check the harbor bar before crossing.':'Check the entrance with the harbor.'}</p>${external(refs.entrance.url,'Harbor guide')}`}
      ${refs.shore && html`<p>${external('https://wildlife.ca.gov/Fishing/Ocean/Beach-Fishing#freefishing','CDFW pier and jetty directory')}</p>`}
      ${refs.protected && html`<p>Check restrictions near ${refs.protected.name}. ${external(mpa,'View boundaries')}</p>`}` :
      html`<p>No verified facilities for this region. Choose a named port for access references.</p>${row('choosePort','pin','Choose a port')}`}</section>`;
}
export function charterExamples({guide,place}) {
  const boats=guide.examples?.filter(b=>b.port===place.id);
  if (!boats?.length) return '';
  return html`<section id="boats" class="card inset boat-list">
    <div class="section-line"><h2>Charters in this area</h2><small>Private preview</small></div>
    ${boats.map(b=>html`<a href="/charters/${b.id}">
      <img alt="" loading="lazy" width="112" height="56" src="/illustration/${b.id}-small.webp">
      <div><strong>${b.name}</strong><small>${b.description}</small></div>${icon('next',17)}</a>`)}
  </section>`;
}
export function port(ctx) {
  const boats=charterExamples(ctx);
  return html`<section class="port-lead">${postcard(ctx.place.id)}<h1>${ctx.place.name}</h1>
    <div class="port-links"><p>${ctx.place.group} Coast · California</p>
      <button class="jump" data-do="access" aria-controls="access">Access ${icon('down',15)}</button>
      ${boats && html`<button class="jump" data-do="charters">Charter boats ${icon('down',14)}</button>`}</div></section>
    <div class="stack port-stack">
    <button class="notice" data-do="warnings">${shortDay(ctx.r.start)} · ${windowSummary(ctx.r,ctx.now,ctx.r.warnings.length?ctx.r.reason:ctx.r.title)} ${icon('next',15)}</button>
    ${forecastReference(ctx)}${highlights(ctx)}${access(ctx)}${boats}${!ctx.guide.access[ctx.place.id] && catchNote(ctx)}
    ${ctx.places.ports.some(p=>p.id===ctx.place.id) && html`<a class="port-questions card" href="/rebuild-a/9ba2424af790d98fda2a/ports/${ctx.place.id}#questions">
      ${icon('book',23)}<span>${nice(ctx.place)} fishing guide<small>Seasonal questions · Checked Dec 11, 2026</small></span>
      ${icon('next',17)}</a>`}
    <section class="card inset summary"><div class="section-line"><h2>${shortDay(ctx.r.start)} · ${windowLabel(ctx.slot)}</h2><button class="link" data-do="view:trip">Trip ${icon('next',15)}</button></div>
      <button class="link outlook-link" data-do="scores">Fishing outlook ${ctx.r.fishing.score}/10 · ${fishName(ctx.r.card)} ${icon('info',16)}</button>${!ctx.r.backup && metrics(ctx.r)}<p class="caption">${ctx.place.station} · wind and sea forecast</p></section>
    ${tides(ctx)}${rules(ctx)}
    <div class="card">${row('view:map','map','Explore this coast')}
      ${['surfperch','striped-bass'].includes(ctx.target) && ctx.r.card?.season &&
        row('tripSeason','fish',fishName(ctx.r.card)+' season on Trip','No field guide for this species.')}
      <a class="row" href="/rebuild-a/9ba2424af790d98fda2a/species"><span class="symbol">${icon('book')}</span>
        <span><strong>34 California species guides</strong></span>${icon('next',18)}</a>
      ${row('sources','info','Sources & limits')}</div></div>`;
}

export function mapView(ctx) {
  const {heat,mode,r}=ctx;
  const phase=windowPhase(r,ctx.now);
  const hours=windowLabel(ctx.slot).replace(' am – 10 am','–10 am').replace(' pm – 4 pm','–4 pm').replace(' – ','–');
  const warning=r.warnings.length>0 && icon('warning',15);
  const timeLabel=[shortDay(r.start),windowLabel(ctx.slot)+' PT',phase,warning && 'Check marine notice'].filter(Boolean).join(' · ');
  const group=mapChoices(ctx);
  const beach=heat && mode==='Shore' && group.key==='surf' && ctx.guide.access[ctx.place.id]?.beach?.name;
  const alternate=group.key==='rock'?'soft':'rock';
  const species=group.groups.get(alternate)?.[0];
  const shortcut=heat && species && (alternate==='rock' || species.id==='halibut');
  return html`<section class="map-page">
    <h1 class="sr">${ctx.area.name} map</h1>
    <div class="map-tools">
      <button class="map-mode" data-do="mode">${icon(mode,19)} ${mode}</button>
      <button class="map-clock" data-do="window" aria-label="${timeLabel}">
        ${phase?html`<span class="map-time"><span>${warning}${shortDay(r.start)}</span> <span class="map-hours">${hours}</span>
          <strong><span>Window </span>${phase.replace('Window ','')}</strong></span>`:html`${warning}${shortDay(r.start)} · ${hours}`}
        ${icon('down',14)}</button>
      <button class="base-choice" data-do="layer:${heat?'base':'species'}" aria-pressed="${String(!heat)}">${icon('layers',17)} ${heat?'Relief':'Fish'}</button>
    </div>
    <div id="ocean">
      <canvas id="chart" tabindex="0" aria-label="${ctx.area.name} shaded seafloor. Use arrow keys to pan and plus or minus to zoom."></canvas>
      <div class="north"><b>N</b><span></span></div>
      <div class="map-buttons">${button('zoom:in','Zoom in','plus')}${button('zoom:out','Zoom out','minus')}${button('zoom:reset','Fit region','locate')}</div>
      <div class="scale"><span id="scale"></span></div>
      <span class="nav-warning">Not for navigation</span>
      <span class="area-key">Red · check restrictions</span>
      <div id="spots" role="group" aria-label="Ranked fishing spots"></div>
    </div>
    <section id="key-panel" class="map-sheet">
      <p id="map-detail" role="status"></p>
      <div class="map-actions">
        <button class="species-choice" id="legend" data-do="layers" aria-haspopup="dialog">Opening map…</button>
        ${shortcut && html`<button class="swap-bottom" data-do="switchBottom:${alternate}"
          aria-label="Switch to ${alternate==='rock'?'reef fish':'sandy bottom for halibut'}">
          ${fishArt(species.id)} ${alternate==='rock'?'Reef fish':'Halibut'}</button>`}
        <button class="bare" id="map-info" data-do="${heat?'habitat':'sources'}" aria-label="Map sources and limits">${icon('info',19)}</button>
        <button class="link" data-do="mapTrip">Conditions ${icon('next',15)}</button>
      </div>
      ${beach && html`<button class="beach-access" data-do="access">
        <span>${beach}</span>Access ${icon('next',15)}</button>`}
    </section>
  </section>`;
}

export const friendStamp=ctx=>!ctx.pack?'No saved forecast':ctx.r?.forecastGap?'Forecast update failed':'Forecast · '+stamp(ctx.pack.saved);

// Keep offline replies after the last shared exchange seen on this device.
// The server retains 12 exchanges, and several turns may share a second.
export function conversation(shared,local) {
  if(!shared?.length)return local;
  if(!local.length)return shared;
  const messages=shared.slice();
  for(let i=local.length-1;i>=0;i--) {
    const {after}=local[i];
    const index=after?.count ? shared.slice(0,after.count).findLastIndex(m=>m.at===after.at)+1 : 0;
    messages.splice(index,0,local[i]);
  }
  return messages;
}

export function chat(ctx,docked=false,expanded=false) {
  const messages=conversation(ctx.member?.messages,ctx.messages);
  const place=nice(ctx.place);
  const here=ctx.pageName || ({trip:'Trip',alerts:'Notifications',port:'Port guide',map:'Fishing map',places:'California'})[ctx.view];
  return html`<section class="friend">
    <div class="friend-head"><img class="avatar" alt="" width="50" height="50" src="/rebuild-a/9ba2424af790d98fda2a/art/skipper.svg"><div><h1>Fishing Friend</h1>
      <p>${docked?place+' · '+(here||'Trip'):friendStamp(ctx)}</p></div>
      ${docked?html`<div class="dock-controls">${button('expand',expanded?'Restore chat':'Full screen',expanded?'shrink':'expand','bare')}
        ${button('hideFriend','Close chat','close','bare')}</div>`:button('friendInfo','About Fishing Friend','info','bare')}</div>
    <div class="friend-tools">
      <button class="chat-context" data-do="window">${icon('clock',16)} ${shortDay(ctx.r.start)} · ${windowLabel(ctx.slot)} · ${ctx.mode} ${icon('down',14)}</button>
      <button class="link" data-do="account">${ctx.member?'My trips':'Sign in'}</button>
    </div>
    <div class="messages" role="log" aria-label="Conversation" aria-live="polite">
      <div class="bubble them">${ctx.greeting || 'Ask me about the tide, the weather or where to fish near '+place+'.'}</div>
      ${messages.map(m=>html`<div class="bubble ${m.side}">
        ${m.side==='me' && m.channel==='sms' && html`<small>By text</small>`}
        ${m.side==='me' && m.after && html`<small>On this screen only</small>`}${m.text}
        ${m.link && (!m.place || m.place===ctx.place.id) && (m.link.startsWith('/rebuild-a/9ba2424af790d98fda2a/rules?') ?
          html`<a href="${m.link}" class="link">${m.name} ${icon('next',15)}</a>` :
          html`<button class="link" data-do="${m.link}">${m.name} ${icon('next',15)}</button>`)}</div>`)}
    </div>
    ${ctx.member && html`<small class="local-questions" ${ctx.offline?'':'hidden'}>Offline · New questions stay on this screen.</small>`}
    <div class="prompts">${topics.map(q=>html`<button data-do="ask:${q}">${q}</button>`)}</div>
    <form id="ask"><input type="text" id="question" maxlength="320" required autocomplete="off" aria-label="Ask Fishing Friend" placeholder="Ask about this trip…"><button aria-label="Ask">${icon('send',20)}</button></form>
  </section>`;
}

function slider(rule,key,label,min,max,step,unit) {
  const n=(rule || defaultRule(''))[key];
  const value=n===0?'Off':n+unit;
  if(!rule)return html`<div class="preview-limit">${label} <b id="${key}-out">${value}</b></div>`;
  return html`<label><span>${label} <output id="${key}-out">${value}</output></span>
    <input type="range" name="${key}" min="${min}" max="${max}" step="${step}" value="${n}" aria-label="${label}" aria-valuetext="${value}"></label>`;
}
export function alerts(ctx) {
  const {rule,place,mode,r}=ctx;
  const days=matchingDays(ctx);
  const target=ctx.guide.species.find(s=>s.id===(rule?.target || ctx.target));
  const status=ctx.offline?'Reconnect to check conditions':
    mode!=='Boat'?'Comfort is only rated for boats':
    !r.recent?'We need a newer forecast':days.length?'Your days this week':'No match in the forecast';
  return html`<section class="alert-page">
    <div class="alert-heading">${postcard(place.id)}<h1>Notifications</h1>
      <p>${nice(place)} · ${mode} · ${fishName(target)}</p></div>
    <div class="stack">
      <section class="card inset watch">
        <div class="section-line"><h2>${rule?'Watch is on':'Notifications are off'}</h2>
          <button role="switch" aria-label="Notify me about good days" aria-describedby="watch-help" aria-checked="${String(!!rule)}" class="switch" data-do="watch"><span></span></button></div>
        <div id="watch-help">
          <p><strong>7 days starting today (PT).</strong> Only Boat trips can match. ${mode==='Charter' && 'Ask your captain about this sailing.'}</p>
          <p>One notice per matching date here or on Trip while the app is open and online. No background alerts or forecast texts.</p>
          ${!rule && html`<p class="caption">Preview only. ${ctx.member?'Turn on the watch':'Sign in and turn on the watch'} to adjust these limits.</p>`}
        </div>
        <div class="sliders">${slider(rule,'comfort','Comfort at least',1,10,1,'/10')}
          ${slider(rule,'fishing','Fishing at least',0,10,1,'/10')}</div>
        ${rule && html`<div class="watch-state ${days.length?'hit':''}">${icon(days.length?'check':'clock',19)}
          <div><strong>${status}</strong>
          ${mode==='Boat' && html`<small>For Comfort alone, slide Fishing to Off.</small>`}
          ${days.map(d=>html`<small>${shortDay(d.start)} at ${clock(d.start)} PT · Comfort ${d.comfort}/10${rule.fishing?' · Fishing '+d.fishing+'/10':''}</small>`)}</div></div>`}
        <button class="link limits" data-do="limits" aria-expanded="${String(ctx.showLimits)}">
          My wind and wave limits ${icon('down',15)}</button>
        ${ctx.showLimits && html`<div class="sliders">${slider(rule,'wind','Wind up to',4,10,1,' kt')}${slider(rule,'wave','Seas up to',1,4,.5,' ft')}</div>`}
      </section>
      <section class="card inset bulletin"><h2>Marine warnings</h2>
        <p>${r.warnings.length?r.reason:r.checked?'No matching warning saved for these hours. Check for updates.':'Check for new warnings.'}</p>
        <button class="link" data-do="warnings">Check ${shortDay(r.start)} at ${hourLabel(ctx.slot)} ${icon('next',16)}</button></section>
      <button class="link" data-do="view:trip">See the forecast ${icon('next',15)}</button>
    </div></section>`;
}
export function shell(ctx) {
  const view = {trip, port, map:mapView, chat, alerts}[ctx.view];
  return html`<div class="shell screen-${ctx.view}">${top(ctx)}
    <main id="main">${ctx.view!=='trip' && !['map','chat'].includes(ctx.view) && snapshot(ctx)}
    ${['trip','alerts'].includes(ctx.view) && html`<div role="status" id="notices"></div>`}
    ${view(ctx)}</main>${tabs(ctx)}</div>`;
}

export function sheet(title, content) {
  return html`<div class="sheet-top"><h2 id="sheet-title">${title}</h2>${button('dismiss','Close','close','bare')}</div>
    <div class="sheet-content">${content}</div>`;
}
function options(rows,key,current) {
  return rows.map(([value,label,note])=>html`<button class="option" data-do="${key}:${value}" aria-pressed="${String(value===current)}">
    ${key==='setTarget' && fishArt(value)}${key==='setMode' && icon(value,23)}<span>${label}${note && html`<small>${note}</small>`}</span>${value===current && icon('check')}</button>`);
}
export function warnings(ctx) {
  const r=ctx.r, phase=windowPhase(r,ctx.now);
  return html`<h3>${ctx.area.name}</h3><p>${shortDay(r.start)} · ${windowLabel(r.slot)} PT${phase && html` · <strong>${phase}</strong>`}</p>
    <p>${r.reason}</p>
    <div class="marine-check">${external(nws,'View the current marine forecast')}</div>
    ${!r.checked && html`<p><strong>Marine bulletins need a fresh check.</strong></p>`}
    ${(ctx.pack?.zones||[]).map(z=>html`<div class="zone"><strong>${z.zone}</strong> · ${z.checked?'Checked '+stamp(z.checked):'No data'}
      ${z.events.length ? z.events.map(e=>html`<p><strong>${e.name}</strong><br>
        Listed event from ${stamp(e.from)} <span>to ${stamp(e.until)}.</span><br>
        ${e.expires<=ctx.now?html`<strong>Bulletin expired ${stamp(e.expires)}.</strong> Recheck.`:'Bulletin expires '+stamp(e.expires)+'.'}</p>`)
        : html`<p>${fresh(z.checked,ctx.now,6)?'No alert in this snapshot.':'Check the current bulletin.'}</p>`}</div>`)}
    <p>Check local harbor conditions, access and the full return route. These are regional readings, not clearance to leave.</p>`;
}
function sources(ctx) {
  const r = ctx.r, ref=tideReference(ctx);
  return html`<h3>${ctx.area.name}</h3><p>All times are Pacific. ${ctx.pack ? (r.forecastGap?'Last check ':'Saved ')+stamp(ctx.pack.saved)+'.' : 'No saved data.'}</p>
    <p>${ctx.regionReady?'This trip and map are saved for offline use. Recheck conditions online for Comfort.':'The trip and map are not yet saved together on this device.'}</p>
    ${forecastReference(ctx)}
    <h3>Wind and seas</h3><p>${ctx.place.station} · NOAA NCEP GFS wind ${r.point?.windAt?stamp(r.point.windAt):'unavailable'} and GFS-Wave ${r.point?.seaAt?stamp(r.point.seaAt):'unavailable'}. Trip checks use one model family. SkipperCast forecast tiles.</p>
    ${external(nws,'National Weather Service')} · ${external('https://open-meteo.com/','Open-Meteo format')}
    <h3>Tides and observations</h3>
    ${ctx.pack?.tides && ref ? html`<p>${ctx.pack.tides.name} · ${ctx.pack.tides.station} · ${stamp(ctx.pack.tides.checked)}. ${!fresh(ctx.pack.tides.checked,ctx.now,36) && html`<strong>Tide predictions out of date.</strong>`} Predictions above mean lower low water.</p>
      ${tideLink(ctx,ref)}` : missingTide(ctx,'No reference tide data.')}
    ${r.buoys.length ? r.buoys.map(b=>html`<p>NDBC ${b.station} · ${stamp(b.time)}<br>Wind ${decimal(b.knots)} kt · Waves ${decimal(b.feet)} ft · Water ${decimal(b.fahrenheit)} °F</p>`) : html`<p>No recent buoy observation. ${ctx.pack?.buoys?.length?'Saved observations are out of date.':''}</p>`}
    ${external('https://www.ndbc.noaa.gov/','Buoy observations')}
    <h3>Maps &amp; habitat</h3><p>NOAA NGS CUSP shoreline. Approximate near river mouths. Historical surveys at mixed resolutions. Blank or striped areas can lack depth data. Not for navigation.</p>
    ${ctx.mapData?.survey.map(s=>html`<p>${s.credit} · ${s.dates.join(', ')} · ${s.datum}. ${external(s.terms,s.license)}</p>`)}
    ${ctx.mapData && mapSources(ctx.mapData)}
    ${!ctx.mapData && row('view:map','map','Open map for regional credits')}
    ${ctx.habitat?.sources.map(s=>html`<p>USGS · ${external(s.url,s.name)} · published ${s.published}. Survey date varies.</p>`)}
    ${ctx.habitat?.exclusions && html`<h3>Historical restrictions</h3>
      <p>${external('https://www.arcgis.com/home/item.html?id=117a99c8745a48c6a48bac70005b1b11','California Marine Protected Areas [ds582]')} · CDFW Marine Region GIS Lab,
      ${external('https://creativecommons.org/licenses/by/4.0/','CC BY 4.0')}. Described as of January 2019. Retrieved Dec 11, 2026. Clipped and simplified for display. No warranty.</p>
      <p>Includes eight ${external('https://www.fisheries.noaa.gov/west-coast/sustainable-fisheries/west-coast-groundfish-closed-areas','NOAA groundfish exclusion areas')} in the southern source, checked ${ctx.habitat.exclusions.geaChecked}.
      We screen whole habitat cells with a margin around these historical polygons. Absence of a line never establishes access.
      ${external(mpa,'Verify current protections')}</p>`}
    <h3>Catch and species</h3><p>Fishing uses regional season patterns. The separate charter summary covers annual kept catch. No private logs.</p>
    ${external(ctx.guide.historyURL,'CDFW charter report')} · <a href="/rebuild-a/9ba2424af790d98fda2a/how-we-score">How we score</a>
    ${r.card && Object.entries(r.card).filter(([,v])=>v?.sources).map(([k,v])=>html`<p>${k} · checked ${v.checked_at} · ${v.sources.map((url,i)=>external(url,'Reference '+(i+1)))}</p>`)}
    ${external(rulesURL,'Current CDFW rules')} · ${external(mpa,'Protected areas')}
    <h3>Type</h3>DM Sans · <a href="/rebuild-a/9ba2424af790d98fda2a/art/OFL.txt">SIL Open Font License</a>`;
}

export function fishingDetails(ctx) {
  const {r,place,pack,mode}=ctx, f=r.fishing;
  const previous=ctx.fishChoices?.previous;
  const other=previous && outlook({...ctx,target:previous});
  const compare=r.card && other?.card && other.fishing.cap===f.cap;
  const change=n=>n>0?'+'+n:n<0?'−'+Math.abs(n):'0';
  const factor=(label,value,detail)=>html`<div><dt>${label}<small>${detail}</small></dt><dd>${value}</dd></div>`;
  const station=pack?.tides?.name?.replace(/^NOAA | reference tide predictions$/g,'');
  const limit=r.warnings.length ? r.reason : !r.checked?'Check for new marine alerts.':
    f.missingSurf?'No local surf height.':f.partial?'Missing or older conditions.':'';
  const result=(rating,label)=>html`<div>
    <dt>${fishArt(rating.card.id)}<span><small>${label}</small><strong>${fishName(rating.card)}</strong></span></dt>
    <dd>${rating.fishing.score}/10</dd></div>`;
  const basis=html`<p>Based on season, tides, light and conditions. A guide, not a guarantee.</p>`;
  return html`<div class="outlook-top"><h3>Fishing outlook</h3>${!compare && html`<b>${f.score}/10</b>`}</div>
    ${!compare && basis}
    <p class="caption">${nice(place)} · ${!compare && fishName(r.card)+' · '}${mode}<br>${shortDay(r.start)} · ${windowLabel(r.slot)} PT</p>
    ${compare && html`<dl class="fish-pair">${result(r,'Selected')}${result(other,'Also checked')}</dl>`}
    ${f.cap<10 && html`<p class="score-cap">${limit} ${compare?html`<strong>Limit ${f.cap}/10 for both.</strong>`:html`Limit ${f.cap}/10.`}</p>`}
    ${compare && html`<h3>${fishName(r.card)} details</h3>${basis}`}
    <dl class="factors">
      ${factor('Season',f.base,f.source)}
      ${factor('Tide timing',change(f.tide),f.hasTide?station+' · height changes only':'Missing tide times for some hours')}
      ${factor('First and last light',change(f.light),f.sun?'Sunrise about '+clock(f.sun[0])+' · sunset '+clock(f.sun[1]):'No light times')}
      ${factor('Recent reports',change(f.reports),f.reports?'Local trend over 10 days':'No recent adjustment')}
      ${factor('Conditions',change(-f.cost),[f.missingSurf?'Local surf unknown':mode==='Pier'||mode==='Shore'?'Wind and surf':'Wind and seas',
        f.fog?'low visibility':f.visibility?'visibility':'visibility unknown'].join(' · '))}
    </dl>
    <p>We average three hourly scores. Each hour stays between 0 and 10. The lowest alert limit applies to the whole trip.</p>
    <p>${f.kind==='survey'?'Regional catch patterns include effort and closures. ':''}Timing bonuses are rules of thumb. Tide heights can’t tell you the current.</p>
    <a class="link" href="/rebuild-a/9ba2424af790d98fda2a/how-we-score">How we score ${icon('next',15)}</a>`;
}

function hourCells(row){
  return [1,4,6].map(i=>html`<td>${decimal(row?.[i])}<br>${decimal(row?.[i+1])}</td>`);
}

const tripSummary=(name,start,slot,mode,card)=>html`<h3>${name} · ${shortDay(start)}</h3>
    <p>${windowLabel(slot)} PT · ${mode} · ${fishName(card)}</p>`;
function guestSave(ctx){
  const {pin,r}=ctx, saved=sameTrip(ctx,pin);
  return sheet(saved?'Saved on this device':'Save trip',html`
    ${tripSummary(nice(ctx.place),r.start,ctx.slot,ctx.mode,r.card)}
    <p>One trip per browser, visible to anyone using it. ${r.start>=ctx.now && 'Reopens until departure.'}</p>
    <div class="plan-actions">
      ${!saved && r.start>=ctx.now && html`<button class="primary" data-do="pinTrip">${icon('bookmark',18)}${pin?'Replace saved trip for '+shortDay(pin.start):'Save on this device'}</button>`}
      <button data-do="tripLink">${icon('link',18)}Get trip link</button>
    </div>
    ${r.start<ctx.now && html`<p>Choose a future departure to save on this device.</p>`}
    ${pin && html`<div class="${saved?'':'card inset'}">
      ${!saved && html`<strong>${pin.start<ctx.now?'Past trip':'Saved on this device'}</strong>
        ${tripSummary(pin.name,pin.start,pin.slot,pin.mode,ctx.guide.species.find(s=>s.id===pin.target))}
        ${pin.start>=ctx.now && row('openPin','bookmark','Open saved trip')}`}
      <button class="link" data-do="forgetPin">Forget saved trip</button>
    </div>`}
    <p class="caption">Saving a plan doesn’t update the forecast or turn on notifications.</p>
    ${row('syncTrip','phone','Save across devices','Sign in by text to save this trip to an account')}`);
}

export function panel(key,ctx) {
  const {r,guide,place}=ctx;
  if (key.startsWith('spotlight:')) {
    const id=key.split(':')[1], card=guide.species.find(s=>s.id===id);
    return sheet(fishName(card),spotlight(ctx,id));
  }
  switch (key) {
    case 'saveTrip': return guestSave(ctx);
    case 'tripLink': {
      // Start clean. Never carry forward account indices, messages or other parameters.
      const url=new URL('/rebuild-a/9ba2424af790d98fda2a/',location.origin);
      url.searchParams.set('place',place.id);
      url.hash=['seeDay','trip',ctx.mode,ctx.day,ctx.slot,ctx.target].join(':');
      return sheet('Trip link',html`
        ${tripSummary(nice(place),r.start,ctx.slot,ctx.mode,r.card)}
        <textarea id="trip-link" aria-labelledby="sheet-title" rows="3" readonly>${url.href}</textarea>
        <p>Use Copy on your device. Anyone with the link can see these choices. Conditions can change.</p>
        <button class="link" data-do="selectLink">Select whole link</button>`);
    }
    case 'linkDate': return sheet('Check the departure',html`
      <p>The linked date is outside the seven-day planner. Here’s the next departure instead.</p>
      ${tripSummary(nice(place),r.start,ctx.slot,ctx.mode,r.card)}
      ${row('window','clock','Choose a date and time')}`);
    case 'linkMissing': return sheet('Check the trip link',html`
      <p>We couldn’t match all the choices in this link. Check the departure and species before planning.</p>
      ${row('dismiss','bookmark','Review this trip')}`);
    case 'settings': return sheet('Trip settings',html`<div class="card">
        ${row('places','pin',place.name,'Starting place')}
        ${row('mode',ctx.mode,ctx.mode,'Fishing from')}
        ${row('target','fish',fishName(r.card),'Target species')}
        ${row('window','clock',shortDay(r.start)+' · '+windowLabel(ctx.slot),'California time')}
        ${!ctx.member && row('tripLink','link','Get trip link','Place, date, time, style and species')}
        ${row('sources','book','Sources & limits')}
        ${row('refresh','refresh','Check for new data','Keep this departure and check the forecast')}
        ${row('account','phone',ctx.member?'My SkipperCast':'Sign in by text',ctx.member?'Saved trips, sign out or delete my data':'Sync trips, chat and notifications')}
      </div><p>This browser remembers the place, style and target you choose. Opening a link keeps your usual place. ${guestOnly?'Saved trips stay on this device.':ctx.member?'We save up to 12 questions and replies across app and text.':'Guest chats disappear when you close the page.'}</p>
      ${guestOnly && html`<p>Comfort checks one point. <a href="${originalMap(place)}">Open the original map</a> for the full trip check.</p>
        <p><a href="/privacy">Privacy</a> · <a href="/terms.html">Terms</a> · <a href="/licenses.html">Licenses</a></p>`}
      <p>To install, use Add to Home Screen or Install in your browser menu.</p>`);
    case 'mode': return sheet('Fishing from',html`${options(modes.map(mode=>[mode,mode]),'setMode',ctx.mode)}
      <p>The boat rating applies only at the forecast point. Shore, pier and kayak conditions need local checks. A charter captain makes the call.</p>`);
    case 'target': return sheet('Target species',html`<p>Regional reference cards. Check rules for your exact location.</p>
      ${options(guide.species.filter(s=>s.region_groups.includes(place.group)).map(s=>[s.id,s.name]),'setTarget',ctx.target)}`);
    case 'window': return sheet('Departure window',html`${dates(ctx)}
      ${options(slots.map(h=>{
        const w = outlook({...ctx,slot:h});
        return [h,windowLabel(h),windowSummary(w,ctx.now)+' · Fishing '+w.fishing.score+'/10'+(w.comfort===null?'':' · Comfort '+w.comfort+'/10')];
      }),'slot',ctx.slot)}
      <p>Three-hour windows at ${place.station}, Pacific time. Include time for your return.</p>`);
    case 'hours': return sheet(r.previous?'Earlier forecast':'Hourly forecast',html`
      <h3>${place.station}</h3>
      <div class="selected-hours">${shortDay(r.start)} · ${windowLabel(r.slot)} PT</div>
      ${forecastReference(ctx)}
      ${r.backup && html`<p>The hourly table below shows only the main forecast.</p>`}
      ${r.previous && html`<p><strong>Forecast update failed.</strong> Wind and waves saved ${stamp(r.previous.saved)}.
        For reference only. These readings don’t count toward either score.</p>`}
      <div class="hourly-table" tabindex="0" role="region" aria-label="Hourly readings in Pacific time. Scroll for other hours and scores.">
        <table><thead><tr><th scope="col">PT</th><th scope="col">Wind<br>Gust · kt</th><th scope="col">Sea<br>ft / s</th><th scope="col">Swell<br>ft / s</th><th scope="col">Comfort<br>/10</th><th scope="col">Fishing<br>/10</th></tr></thead>
        <tbody>${timeline(ctx).map(h=>html`<tr class="${h.t>=r.start && h.t<r.start+10800?'chosen':''}">
          <th scope="row">${format(h.t,{hour:'numeric',timeZoneName:'short'}).replace(' ','').replace('AM','am').replace('PM','pm')}</th>
          ${hourCells(r.previous?r.previous.hours.find(row=>row[0]===h.t):h.row)}
          <td>${r.previous?'—':h.comfort ?? '—'}</td><td>${r.previous?'—':h.fishing}</td></tr>`)}</tbody></table></div>
      <p><strong>—</strong> Missing reading or no Comfort rating. A zero shows as 0.</p>
      <p>Pacific time. Wind in knots, including gusts. Combined seas and swell show height in feet, then period in seconds. Period is the time between wave crests passing the same point.</p>
      ${snapshot(ctx)}${row('scores','info','How scores work')}`);
    case 'scores': return sheet('Reading the scores',html`${fishingDetails(ctx)}
      <h3>Comfort /10</h3><p>Three hours at ${place.station} for a reference boat. Up to 7 kt wind, 11 kt gusts and 2.5 ft seas and swell scores 10. A bumpier spell within 10 kt, 15 kt and 4 ft scores 5. These are planning preferences.</p>
      <p>We skip a rating if seas or swell reach 2.5 ft with a period of 15 seconds or longer in any hour. We also skip periods with visibility under 3 km, missing readings, older data, unresolved marine alerts or readings above the limits. A point score cannot clear the route, launch, bar or return. Check current notices and local rules.</p>
      ${row('warnings','warning','Marine bulletins')}${row('sources','book','Sources & limits')}`);
    case 'warnings': return sheet(windowPhase(r,ctx.now)?'Recheck conditions':'Check before leaving',warnings(ctx));
    case 'sources': return sheet('Sources & limits',sources(ctx));
    case 'friendInfo': return sheet('Fishing Friend',html`<p>I use the forecast, port guide and species notes saved on this device. I can misunderstand a question or miss a warning.</p>
      <p>This chat can’t call for help. Check official notices before leaving.</p>
      ${row('account','phone',ctx.member?'My SkipperCast':'Sign in by text',ctx.member?'Sign out or delete my data':'Save my chat')}
      ${row('sources','info','Sources & limits')}`);
    case 'spot': return sheet('Spot '+ctx.spot.number,ctx.spot.content);
    case 'layers': {
      const {groups,key:active}=mapChoices(ctx);
      return sheet('Choose a habitat',html`<div class="card">
        ${[...groups].map(([key,cards])=>html`<button class="option habitat-group ${key}"
          data-do="habitatGroup:${key}" aria-pressed="${String(ctx.heat && active===key)}">
          ${fishArt(cards[0].id)}<span><b>${habitats[key].label}</b><small>${cards.filter(c=>habitats[key].leaders.includes(c.id)).map(mapName).join(', ')}</small>
          ${key==='open' && html`<small>Offshore schools aren’t mapped. Check salmon closures.</small>`}
          ${key==='surf' && html`<small>Shore access only. Check the beach first.</small>`}</span>
          ${icon(ctx.heat && key===active?'check':'next',18)}</button>`)}
        </div>${row('layer:base','layers','Seafloor only')}${row('habitat','info','About these spots')}`);
    }
    case 'habitat': return sheet('About this map',html`
      <div class="map-limits">
        <p><strong>Not for navigation.</strong> We can’t assess shore access or dive conditions.</p>
        <p><strong>Blank water</strong> can lack survey data. It doesn’t mean fishing is allowed.</p>
        <p><strong class="boundary-key">Red outlines</strong> show historical restrictions. Some protections or changes may be missing.</p>
        <div>${external(mpa,'Check marine protected areas')}${external(rulesURL,'Current CDFW rules')}</div>
      </div>
      <h3>Habitat &amp; spots</h3>
      <p>${ctx.habitat?.sources?.length?'USGS seafloor surveys · published '+[...new Set(ctx.habitat.sources.map(s=>s.published))].sort().join(', '):'No habitat survey available here.'}</p>
      <p>Historical survey squares are about 120 m wide. Dots mean a 25–74% match for the selected bottom. Solid color means at least 75%.</p>
      <p>We omit cells near historical restrictions. Check current rules and boundaries separately.</p>
      <p>Spots use the group’s average Fishing outlook, then the amount of matching bottom and distance. The same area can share one forecast.</p>
      <p>Each fish has one main habitat here. Sand includes mud. Surf means a sandy beach. Check shore access. We don’t have live locations of offshore fish.</p>
      ${ctx.mapData && mapSources(ctx.mapData)}
      ${mapChoices(ctx).selected.map(card=>html`<h3>${fishName(card)}</h3>
        <p>${card.habitat.value} ${card.depth?.value}</p>
        ${card.habitat.sources.map((url,i)=>external(url,'Habitat source '+(i+1)))} · checked ${card.habitat.checked_at}
        ${card.notice && html`<p>${card.notice.value} ${external(card.notice.url,'CDFW')} · checked ${card.notice.checked_at}</p>`}`)}
      ${row('sources','info','Survey credits')}`);
    default: throw Error('Unknown panel');
  }
}

function mapSources(map) {
  const {depth,native,trial,waterBound}=map;
  return html`<h3>Depth &amp; relief</h3>
    <p>${native?(trial?'Morro Bay private trial · 1 m source grids where available.':'Regional relief · local detail tiles.'):'Regional overview · fine tiles unavailable at this view.'}
    ${native?'Some areas may still show the overview. Source spacing is finer than the display.':''}</p>
    <p>${depth?.set==='m-v1'?'Morro Bay trial contours from 1 m grids. Steps of 1 m to 10 m, then 5 m where covered. The harbor window uses '+depth.harbor+' public grids.':
      depth?'Regional contours at the published intervals in feet.':depth===null?'Contours unavailable. Shading is relative depth.':'Loading contour credits…'}
    ${map.missingFine?'Close-up lines are unavailable. Reopen the map when online.':'Zoom in for more lines.'} Depth labels are in feet. Tap near a line for detail.</p>
    <p>Depths are estimates. Survey reference levels can differ or be unverified. No tide correction. Stripes mark gaps. Not for navigation.</p>
    <p>${waterBound && !(native && trial)?'The shoreline matches the regional relief.':'The shoreline is a separate overlay. Edges can disagree.'}</p>
    ${depth?.sources.map(s=>html`<p>${external(s.url,s.credit)} · ${s.datum}</p>`)}`;
}
