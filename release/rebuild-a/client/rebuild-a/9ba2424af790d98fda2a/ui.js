import {studio} from './catalog/art.js';

// Only static template literals, SVG paths below and other tagged fragments may contribute markup.
class Fragment {
  constructor(text) { this.text = text; }
  toString() { return this.text; }
}
const entity = {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'};
function escape(value) {
  if (Array.isArray(value)) return value.map(escape).join('');
  if (value instanceof Fragment) return value.text;
  if (value == null || value === false) return '';
  return String(value).replace(/[&<>"']/g, c => entity[c]);
}
export function html(parts,...values) {
  return new Fragment(parts.reduce((result,part,i) => result + part + escape(values[i]), ''));
}
export const guestOnly = typeof document!=='undefined' && document.documentElement.hasAttribute('data-guest-only');
export const screens = { trip:['home','Trip'], port:['port','Port'], map:['map','Map'],
  ...guestOnly ? {} : {chat:['chat','Friend'],alerts:['bell','Notifications']} };
const paths = {
  bookmark:'M6 3h12v18l-6-4-6 4z',
  link:'M9 15l6-6M7 10l-3 3a5 5 0 0 0 7 7l3-3M10 7l3-3a5 5 0 0 1 7 7l-3 3',
  expand:'M3 9V3h6M15 3h6v6M21 15v6h-6M9 21H3v-6',
  shrink:'M9 3v6H3M21 9h-6V3M15 21v-6h6M3 15h6v6',
  Boat:'M2 14h15l5-3-4 7H6zM7 14V9h7l3 5M5 9h10M10 9V4l4 1M2 21q3-2 5 0t5 0 5 0 5 0',
  Shore:'M2 20Q8 14 22 14M7 16q-1-7 4-11M4 6q3-4 7-1 5-2 8 2M6 10q1-4 5-5 4 1 4 5M12 21q2-2 5-1t5-1',
  Kayak:'M2 15q10 2 20 0l-4 4H6zM10 6a2 2 0 1 0 0-4 2 2 0 0 0 0 4ZM8 15l1-6 4 2 3-2M7 7l11 10m-3-3 3 1 2 4',
  Pier:'M2 12h20M3 9h18M4 7v5m5-5v5m6-5v5m5-5v5M6 12v6m12-6v6M2 20q3-2 5 0t5 0 5 0 5 0',
  Charter:'M2 14h14l6-2-4 6H6zM4 14V8h10l3 6M3 8h12M8 8V5h5M7 10v2m4-2v2M10 4V2M2 21q3-2 5 0t5 0 5 0 5 0',
  swell:'M2 17q4 1 7-5t7-7q5 0 6 5-5-2-6 2t6 5M2 21q2-2 5 0t5 0 5 0 5 0',
  home:'M2 14a22 22 0 0 0 20 0m-19 6q3-2 6 0t6 0 6 0M12 3 5 12h7zm3 3v6h5z',
  map:'M3 5l6-2 6 2 6-2v16l-6 2-6-2-6 2zM9 3v16m6-14v16',
  port:'M12 9v12m-8-7a8 8 0 0 0 16 0m-19 3 3-4 4 3m8 0 4-3 3 4M8 10h8M9 5a3 3 0 1 0 6 0 3 3 0 1 0-6 0Z',
  chat:'M20 16a8 8 0 0 0-7-13h-2a8 8 0 0 0-7 13l-1 5 5-2q8 2 12-3ZM7 11h.01M12 11h.01M17 11h.01',
  bell:'M5 9a7 7 0 1 1 14 0v4l2 4H3l2-4zM9 20q3 4 6 0',
  pin:'M20 10q0 5-8 12Q4 15 4 10a8 8 0 1 1 16 0ZM9 10a3 3 0 1 0 6 0 3 3 0 1 0-6 0Z',
  arrow:'M5 12h14m-6-6 6 6-6 6',
  down:'m6 9 6 6 6-6', next:'m9 6 6 6-6 6',back:'M19 12H5m6-6-6 6 6 6',
  close:'m6 6 12 12M6 18 18 6', plus:'M4 12h16M12 4v16',minus:'M4 12h16',
  check:'m4 12 5 5L20 6',
  search:'M17 10a7 7 0 1 1-14 0 7 7 0 1 1 14 0Zm-2 5 6 6',
  clock:'M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0ZM12 6v6l4 2',
  tide:'M3 14q3-3 6 0t6 0 6 0M3 19q3-3 6 0t6 0 6 0M12 10V2m-4 4 4-4 4 4',
  fish:'M6 12Q9 6 15 7q4 1 7 5-3 4-7 5-6 1-9-5ZM6 12l-4-4v8zM17 11h.01M12 7l-3-3v4m3 9-3 3v-4',
  wave:'M2 6q3-3 6.5 0t7 0T22 6M2 12q3-3 6.5 0t7 0T22 12M2 18q3-3 6.5 0t7 0T22 18',
  wind:'M2 8h10a3 3 0 1 0-3-3M2 12h17a3 3 0 1 0-3-3M3 16h10a3 3 0 1 1-3 3',
  info:'M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0ZM12 11v5m0-9v.1',
  warning:'M10.4 4a1.8 1.8 0 0 1 3.2 0l8 14a1.7 1.7 0 0 1-1.5 2.6H3.9A1.7 1.7 0 0 1 2.4 18ZM12 9v4m0 3v.2',
  lock:'M5 10h14v11H5zM8 10V7a4 4 0 0 1 8 0v3m-4 4v3',
  open:'M13 4h7v7m-1-6L9 15M10 5H4v15h15v-6',
  send:'M12 20V4M5 11l7-7 7 7',
  locate:'M12 3v4m0 10v4M3 12h4m10 0h4M19 12a7 7 0 1 1-14 0 7 7 0 1 1 14 0ZM12 12h.01',
  layers:'m2 8 10-5 10 5-10 5zM3 12l9 5 9-5M3 16l9 5 9-5',
  refresh:'M20 9a8 8 0 1 0-.5 7M20 3v6h-6',
  phone:'M7 2h10q2 0 2 2v16q0 2-2 2H7q-2 0-2-2V4q0-2 2-2ZM10 18h4',
  sunrise:'M3 18h18M7 18a5 5 0 0 1 10 0M12 3v5M4 8l3 3m10 0 3-3M5 21h14',
  gear:'M3 7h6m4 0h8M3 17h9m4 0h5M9 5v4h4V5ZM12 15v4h4v-4z',
  book:'M4 3h13a2 2 0 0 1 2 2v16H6a2 2 0 0 1-2-2zm0 16a2 2 0 0 1 2-2h13M8 8h7M8 12h4',
};
export function icon(name,size=21) {
  return html`<svg class="icon" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${paths[name]}"/></svg>`;
}
// 12a Chart Ivory mode symbols and empty-search drawing (AGE-5042, G 12-15 pick): navy outline,
// ivory fill and one orange mark, the same family as the coast pictures. Static markup only.
const symbols = {
  Boat:'<path d="M2 13h14l6-2-4 7H6z" fill="#f1e6d2"/><path d="M7 13V8h7l2 5M11 8V3h3"/><path d="M7 16h10" stroke="#c24c06" stroke-width="2.3"/><path d="M2 21q2-2 5 0t5 0t5 0t5 0"/>',
  Kayak:'<path d="M2 14q10 3 20-1l-3 5H6z" fill="#f1e6d2"/><circle cx="12" cy="5" r="1.8" fill="#12324f"/><path d="M13 9l-3 3v3m-6-9 14 9"/><path d="M2 5l3 2m14 9 2 1.5" stroke="#c24c06" stroke-width="3"/>',
  Shore:'<circle cx="16.5" cy="6.2" r="3.6" fill="#c24c06" stroke="none"/><path d="M2 5q5 1 6 8l4 1 5 4H2z" fill="#f1e6d2"/><path d="M2 21h9m4 0h7M13 12h9"/>',
  Pier:'<path d="M2 9h20M3 6h18M5 4v13M12 4v13M19 4v13"/><path d="M3 9h18" stroke="#c24c06"/><path d="M2 20q2-2 5 0t5 0t5 0t5 0"/>',
  Charter:'<path d="M3 14h18l-3 5H6z" fill="#f1e6d2"/><path d="M5 14V9h12l3 5M11 9v5m-3-5V6h5l2 3M11 6V3"/><path d="M5 9h12" stroke="#c24c06" stroke-width="2.3"/><path d="M2 22h7m3 0h10" stroke-width="1.4"/>'
};
export function symbol(name,size=22) {
  if(!Object.hasOwn(symbols,name))return icon(name,size);
  return html`<svg class="icon chart-symbol" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="#12324f" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${new Fragment(symbols[name])}</svg>`;
}
export const emptyArt = () => new Fragment('<svg class="empty-art" width="224" height="66" viewBox="0 0 224 66" fill="none" aria-hidden="true"><defs><pattern id="empty-grid" width="14" height="14" patternUnits="userSpaceOnUse"><path d="M7 0v14M0 7h14" stroke="#e2d6bf" stroke-width=".6"/></pattern></defs><rect width="224" height="66" rx="11" fill="#f8f2e6"/><rect width="224" height="66" rx="11" fill="url(#empty-grid)"/><g stroke="#183a57" stroke-width="1.6" stroke-linecap="round"><path d="M12 16h8m-4-4v8m186 30h8m-4-4v8"/><path d="M26 33h46M152 33h46" stroke-dasharray="3 4"/><ellipse cx="112" cy="49" rx="32" ry="7" stroke="#8a7a62"/><ellipse cx="112" cy="49" rx="18" ry="3" stroke="#8a7a62"/><path d="M70 20v23m-3-23h6m-6 23h6"/><path d="M112 39v10m-8-18 6-15h4l6 15M112 16V9m-6 12h12"/><path d="M96 30h32l-6 9h-20z" fill="#e0661a"/><circle cx="112" cy="9" r="2.6" fill="#e0661a" stroke="none"/><path d="M139 15q6 5 0 10m4-14q11 9 0 18M85 15q-6 5 0 10m-4-14q-11 9 0 18" stroke="#6e7f8f"/></g></svg>');
export function external(url,label) {
  if (typeof url !== 'string' || !url.startsWith('https://')) return html`<span>${label}</span>`;
  return html`<a class="external" href="${url}" target="_blank" rel="noopener noreferrer">${label} ${icon('open',15)}</a>`;
}
export function brand() {
  return html`<div class="brand"><img src="/rebuild-a/9ba2424af790d98fda2a/art/mark.svg" width="38" height="38" alt="">SkipperCast</div>`;
}
export function button(action,label,name,cls='circle') {
  return html`<button type="button" class="${cls}" data-do="${action}" aria-label="${label}" title="${label}">${icon(name)}</button>`;
}
export function row(action,name,title,note='') {
  if(guestOnly && ['view:chat','account','syncTrip'].includes(action))return '';
  return html`<button class="row" data-do="${action}"><span class="symbol">${icon(name)}</span><span><strong>${title}</strong>${note && html`<small>${note}</small>`}</span>${icon('next',18)}</button>`;
}
export const nice = place => place.name.split(/ · | \/ /)[0];
export const fishName = card => card?.name.split(' (')[0] || 'Select a species';
export const decimal = n => Number.isFinite(n) ? String(Math.round(n*10)/10) : '—';
export function element(id) {
  const node=document.getElementById(id);
  if (!node) throw Error('Missing '+id);
  return node;
}
export const mapName = card => fishName(card).replace(/^(California |Pacific |Barred )/,'').toLowerCase();

// Descriptive copy remains if an optional illustration is missing offline. The coast pictures are artist
// impressions of real places, so every large one carries a visible "Illustration" tag (AGE-5042); the picker
// labels its tiles once in a note below the grid.
export function postcard(id,thumb=false) {
  return html`<img class="scene" src="/rebuild-a/9ba2424af790d98fda2a/art/coasts/${thumb?'small/':''}${id}.webp" width="${thumb?162:648}"
    height="${thumb?72:288}" alt="" decoding="async" loading="${thumb?'lazy':'eager'}" fetchpriority="${thumb?'low':'auto'}">${!thumb && html`<span class="art-tag">Illustration</span>`}`;
}
export function fishArt(id,large=false) {
  if(id && Object.hasOwn(studio,id))return html`<img class="fish-art" src="/rebuild-a/9ba2424af790d98fda2a/art/fish/${large?'studio':'mini'}/${id}.webp"
    width="${large?640:160}" height="${large?360:90}" alt="${studio[id]}" ${!large && html`aria-hidden="true"`}
    loading="lazy" decoding="async">`;
  return id ? html`<img class="fish-art" src="/rebuild-a/9ba2424af790d98fda2a/art/fish/${id}.svg" width="88" height="40" alt="" loading="lazy" decoding="async">`:'';
}
