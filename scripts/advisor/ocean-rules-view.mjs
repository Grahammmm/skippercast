#!/usr/bin/env node
// Private, offline review copy. No network reads, account state or publication.
// node scripts/advisor/ocean-rules-view.mjs [watch.json [ocean-rules.json]] > rules.html
import {readFileSync} from 'node:fs';

const read = file => readFileSync(file, 'utf8');
const embed = data => JSON.stringify(data).replaceAll('<', '\\u003c');
const catalog = JSON.parse(read(process.argv[3] ?? new URL('../../catalog/advisor/ocean-rules.json', import.meta.url)));
const watch = process.argv[2] ? JSON.parse(read(process.argv[2])) : null;
const reader = read(new URL('ocean-rules.mjs', import.meta.url));
// Only the per-source public digests, dates and states belong in this copy.
const sources = Object.fromEntries(Object.keys(catalog.sources).map(key => {
  const {checked, sha256, state} = watch?.sources?.[key] ?? {};
  return [key, {checked, sha256, state}];
}));

process.stdout.write(`<!doctype html>
<html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<title>California ocean rules · SkipperCast</title>
<style>
*{box-sizing:border-box}body{background:#f4f5ef;color:#15333d;margin:0;font:16px/1.52 system-ui,sans-serif}
header{background:#103642;color:#fffcf3;padding:1.5rem 0 2.8rem}header p{color:#cbe2df;max-width:66ch}
main,header>div{width:min(1110px,92%);margin:auto}main{padding-bottom:4rem}p{margin:.4rem 0}
b,label,small{font-size:.85rem;font-weight:650}header b{letter-spacing:.13em;color:#8cdcc8}h1,h2{font-family:Georgia,serif;line-height:1.15;font-weight:500;margin:.6em 0 .3em}
h1{font-size:clamp(2rem,5vw,3.6rem)}h2{font-size:1.65rem}a{color:#006759;text-underline-offset:3px}
#filters{display:grid;grid-template-columns:1.4fr 1.1fr 1fr 1fr 1.15fr;gap:.85rem;padding:1rem;background:white;border:1px solid #cfdbd5;border-radius:14px;margin-top:-1.5rem}
input,select{display:block;min-width:0;width:100%;background:#fff;border:1px solid #a5b8b8;border-radius:.45rem;padding:.6rem;color:inherit;font:inherit;font-size:1rem;margin-top:.3rem}
label,section,aside{min-width:0}#layout{display:grid;grid-template-columns:1.7fr 1fr;gap:2rem}
#notice{padding:.8rem 1rem;margin:1.2rem 0 .5rem;border-left:4px solid #087967;background:#e2f3ec}
#notice.warn{border-color:#ad441a;background:#ffead8}article{border-top:1px solid #c7d5d2;padding:1rem .1rem;overflow-wrap:anywhere}
article small{color:#47636b;font-variant-numeric:tabular-nums}article strong{display:block}
article.alert{border-left:3px solid #ad441a;padding-left:.8rem}article a{font-size:.94rem}
details{margin:.4rem 0}summary{cursor:pointer;color:#36585f;font-size:.93rem}
#places{max-height:32rem;overflow:auto;margin-top:.7rem}#boundary{color:#405e64}
@media(max-width:900px){#filters{grid-template-columns:1fr 1fr}#layout{display:block}#filters label:first-child{grid-column:span 2}}
@media(max-width:420px){#filters{padding:.8rem;gap:.6rem}input,select{padding:.52rem .25rem}}
</style>
<header><div><b>SKIPPERCAST &nbsp; / &nbsp; PRIVATE PREVIEW</b>
<h1>California ocean rules</h1>
<p>Recreational fishing in 2026 and selected upcoming changes. Check the official rules for your exact location, method and landing before fishing.</p></div></header>
<main><div id="filters">
<label>Species<select id="species"></select></label><label>Area<select id="area"></select></label>
<label>Method<select id="mode"><option value="boat">Boat or kayak</option><option value="shore">Shore</option><option value="pier">Public pier</option><option value="dive">Dive or spear</option></select></label>
<label>Waters<select id="water"><option value="state">California</option><option value="federal">Federal</option></select></label>
<label>Pacific date<input id="date" type="date" required></label></div>
<div role="status" id="notice"></div><p id="boundary"></p>
<div id="layout"><section><h2>Rules for this trip</h2><div id="rules"></div></section>
<aside><h2>Protected areas</h2><p>Check every place you enter. A management area alone cannot tell you if a closure applies.</p>
<a id="map">Check CDFW boundaries</a>
<label><input type="search" id="place" aria-label="Find a protected area" placeholder="Find a reserve or closure"></label>
<div id="places" tabindex="0" aria-label="Named areas"></div>
<h2>Coming up</h2><p>Meetings and assessments do not change a limit by themselves.</p><div id="events"></div></aside></div>
</main><script type="module">
${reader}
const catalog = ${embed(catalog)};
const watch = ${embed({version: watch?.version, sources})};
const get = id => document.getElementById(id);
const names = {halibut:'California halibut', lobster:'California spiny lobster',
  'spotted-bass':'Spotted sand bass','sand-bass':'Barred sand bass', 'kelp-bass':'Kelp bass',
  'sf-bay':'SF Bay district',dungeness:'Dungeness crab', whitefish:'Ocean whitefish', sanddab:'Pacific sanddab',
  scorpionfish:'California scorpionfish', sheephead:'California sheephead',barracuda:'California barracuda',
  'rockfish':'Rockfish (unidentified)', 'bonito':'Pacific bonito', 'salmon':'Chinook salmon'};
for (const key of ['black','blue','copper','canary','gopher','vermilion','yelloweye','bronzespotted','quillback']) names[key]=key+' rockfish';
for (const key of ['bluefin','yellowfin','bigeye','albacore','skipjack']) names[key]=key+' tuna';
const label = key => (names[key] ?? key.replaceAll('-', ' ')).replace(/^./, x => x.toUpperCase());
const params = new URLSearchParams(location.hash.slice(1));
function options(id, keys, fallback) {
  for (const key of keys) get(id).add(new Option(label(key), key));
  get(id).value = keys.includes(params.get(id)) ? params.get(id) : fallback;
}
options('species', [...new Set(catalog.rules.flatMap(r => membership(catalog, r)))].filter(k => k !== '*')
  .sort((a,b) => label(a).localeCompare(label(b))), 'lingcod');
options('area', Object.keys(catalog.areas), 'central');
get('date').value = pacificDay();
get('map').href = catalog.sources.mpaIndex.url;
function append(parent, tag, value, url) {
  const el = document.createElement(tag);
  el.textContent = value;
  if (url) {el.href = url; el.target='_blank'; el.rel='noreferrer';}
  parent.append(el);
  return el;
}
function show(id, cards) {
  const list = get(id);
  list.replaceChildren();
  if (!cards.length) append(list,'p','No matching entries. Check the official sources.');
  for (const row of cards) {
    const panel = append(list,'article','');
    if (row.kind === 'closure' || row.status !== 'checked' || row.kind === 'local') panel.className='alert';
    append(panel,'strong', row.area ?? label(row.kind));
    append(panel,'small',row.from + (row.from === row.through ? '' : ' – ' + row.through));
    if (row.value) append(panel,'p',row.value);
    append(panel,'p',row.section);
    append(panel,'a',row.label,row.source_url);
    for (const issue of row.problems) append(append(panel,'p',''),'a','Check '+catalog.sources[issue.key].title,issue.url);
    if (row.citations.length > 1) {
      const detail = append(panel,'details','');
      append(detail,'summary','Related sources');
      for (const src of row.citations.slice(1)) append(append(detail,'p',''),'a',src.title,src.url);
    }
  }
}
const messages = {
  'changed - check':'An official source changed. Limits are hidden pending review.',
  'check source':'A current check is missing. Limits are hidden. Open the official source.',
  'verify':'Check the exception, boundary or conflicting text with the agency.',
  'closure':'A prohibition applies. Read its scope and exceptions first.',
  'incomplete':'Coverage is incomplete for this selection. Do not assume an open season.',
  'checked':'Sources checked. Local closures, separate limits and landing rules still apply.'
};
function refresh() {
  const q = Object.fromEntries(['species','area','mode','water','date'].map(k => [k,get(k).value]));
  const stateOnly = q.area === 'sf-bay' || ['shore','pier'].includes(q.mode);
  if (stateOnly) get('water').value=q.water='state';
  get('water').disabled=stateOnly;
  get('boundary').textContent=catalog.areas[q.area];
  const notice = get('notice');
  notice.className='warn';
  if (!isDay(q.date)) {
    notice.textContent='Select a valid trip date.';
    for (const id of ['rules','places']) get(id).replaceChildren();
    return;
  }
  const result = lookupRules(catalog, watch, q);
  notice.textContent = result.status + ' · ' + messages[result.status] +
    (q.water === 'federal' ? ' Check California rules separately for transit and landing.' : '');
  if (result.status === 'checked') notice.className='';
  const local = result.places.filter(r => r.kind === 'local');
  show('rules', [...result.rows.filter(r => r.kind === 'closure'), ...local, ...result.rows.filter(r => r.kind !== 'closure')]);
  const search = get('place').value.trim().toLowerCase();
  show('places', result.places.filter(r => r.kind !== 'local' && r.area.toLowerCase().includes(search)));
  show('events', upcoming(catalog, watch));
}
get('filters').addEventListener('input', refresh);
get('place').addEventListener('input', refresh);
window.addEventListener('pageshow', refresh);
document.addEventListener('visibilitychange', refresh);
setInterval(refresh, 30 * 60 * 1000);
refresh();
</script></html>`);
