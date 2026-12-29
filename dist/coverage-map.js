// The public coverage page reads the published index and reviewed relief pointers, never tiles.
import {resolveRelief} from '../web/map/relief-data.ts';
import {publicPageText, readPublicPageLanguage} from './public-page-language.js';
import {pageReader} from './public-page-data.js';
const t = (id, lang, vars) => publicPageText('coverage.' + id, lang, vars);
const text = value => String(value ?? '').replace(/[&<>"']/g, c => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'}[c]));
// Open the current guest app, not the legacy map (F15). Each region below has a
// guest area "area-<region>" in release/rebuild-a; tests/test_coverage_map.mjs
// keeps this list equal to that directory. Any other region opens the place list.
// Carry the language this page shows (lang=en|es) so the guest opens in it too;
// the guest front door accepts lang on both link shapes.
const guestAreas = new Set(['big-sur-coast', 'bodega-point-reyes', 'cambria-san-simeon', 'channel-islands-north',
  'crescent-city', 'fort-bragg-point-arena', 'humboldt-bay-cape-mendocino', 'monterey-point-sur', 'morro-bay',
  'outer-islands-borderland', 'point-arena-bodega', 'point-arguello-conception', 'point-reyes-pigeon', 'san-diego',
  'san-pedro-orange-county', 'santa-barbara-channel', 'santa-cruz-monterey-bay', 'santa-monica-palos-verdes',
  'shelter-cove-north-mendocino', 'south-big-sur-san-simeon', 'trinidad-klamath']);
const languages = new Set(['en', 'es']);
export const link = (row, lang) => (guestAreas.has(row.id) ? `/?place=area-${row.id}&view=map` : '/?view=places') +
  (languages.has(lang) ? '&lang=' + lang : '');
const color = status => status === 'active' ? 'var(--mint)' : 'var(--amber)';

export function coverageModel(index) {
  if (!index || typeof index !== 'object' || Array.isArray(index) || !Array.isArray(index.regions)) {
    return {rows: [], error: 'unreadable'};
  }
  const rows = [];
  const firstById = new Map();
  const conflictingIds = new Set();
  let skipped = 0;
  for (const region of index.regions) {
    const b = region?.fishing_bounds;
    if (typeof region?.id !== 'string' || !/^[a-z0-9-]+$/.test(region.id) ||
        typeof region.name !== 'string' || !region.name.trim() || !['active', 'preview'].includes(region.status) ||
        !Array.isArray(b) || b.length !== 4 || !b.every(Number.isFinite) ||
        b[0] < -180 || b[2] > 180 || b[1] < -90 || b[3] > 90 || b[0] >= b[2] || b[1] >= b[3]) {
      skipped++;
      continue;
    }
    const row = {id: region.id, name: region.name, status: region.status, bounds: [...b]};
    const first = firstById.get(row.id);
    if (!first) firstById.set(row.id, row);
    else if (first.name !== row.name || first.status !== row.status ||
        row.bounds.some((value, i) => value !== first.bounds[i])) {
      conflictingIds.add(row.id);
    }
    rows.push(row);
  }
  // A conflict invalidates every row for that ID, including earlier matches.
  // Identical duplicates for all other IDs keep their existing behavior.
  const visible = rows.filter(row => !conflictingIds.has(row.id));
  visible.sort((a, b) => b.bounds[3] - a.bounds[3]);
  return {rows: visible, skipped: skipped + (rows.length - visible.length)};
}

export function renderMap(model, {width = 360, lang = 'en'} = {}) {
  if (model.error || !model.rows.length) return '';
  const rows = model.rows;
  const south = Math.min(...rows.map(r => r.bounds[1])) - 0.25;
  const north = Math.max(...rows.map(r => r.bounds[3])) + 0.25;
  const west = Math.min(...rows.map(r => r.bounds[0]));
  const east = Math.max(...rows.map(r => r.bounds[2]));
  const scale = (width - 100) / ((east - west) * Math.cos((north + south) / 2 * Math.PI / 180));
  const x = lon => 65 + (lon - west) * Math.cos((north + south) / 2 * Math.PI / 180) * scale;
  const y = lat => 50 + (north - lat) * scale;
  const height = y(south) + 15;
  const ticks = [];
  for (let lat = Math.ceil(south); lat <= Math.floor(north); lat++) {
    ticks.push(`<line x1="60" x2="${width - 25}" y1="${y(lat)}" y2="${y(lat)}" stroke="var(--muted)" stroke-width="0.5"/><text x="5" y="${y(lat) + 4}" fill="var(--text)">${lat}°N</text>`);
  }
  const boxes = rows.map(r => `<rect class="cov-${r.status}" x="${x(r.bounds[0])}" y="${y(r.bounds[3])}" width="${x(r.bounds[2]) - x(r.bounds[0])}" height="${y(r.bounds[1]) - y(r.bounds[3])}" fill="${color(r.status)}" fill-opacity="0.65" stroke="${color(r.status)}"><title>${text(r.name)} — ${text(lang === 'es' ? t(r.status, lang) : r.status)}</title></rect>`).join('');
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="${width}" aria-hidden="true" focusable="false"><rect x="5" y="5" width="12" height="12" fill="${color('active')}"/><text x="22" y="16" fill="var(--text)">${text(t('active', lang))}</text><rect x="125" y="5" width="12" height="12" fill="${color('preview')}"/><text x="142" y="16" fill="var(--text)">${text(t('preview', lang))}</text>${ticks.join('')}${boxes}</svg>`;
}

export function renderList(model, lang = 'en', {checkDepth = true} = {}) {
  if (model.error) return `<p>${text(t('unreadable', lang))}</p>`;
  const list = model.rows.length ? `<ul>${model.rows.map(r => {
    const depth = checkDepth ? ` — <span data-depth-region="${r.id}">${text(t('depthChecking', lang))}</span>` : '';
    return `<li><a href="${text(link(r, lang))}">${text(r.name)} — ${text(t(r.status + 'Detail', lang))}</a>${depth}</li>`;
  }).join('')}</ul>` : model.skipped ? '' : `<p>${text(t('empty', lang))}</p>`;
  return list + (model.skipped ? `<p>${text(t('skipped', lang, {n: model.skipped}))}</p>` : '');
}

function reliefInventory(raw) {
  if (!raw?.startsWith('v1:')) return null;
  const ids = raw.length === 3 ? [] : raw.slice(3).split(',');
  const unique = new Set(ids);
  return unique.size === ids.length && ids.every(id => id.length <= 64 && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(id)) ? unique : null;
}

async function depthState(region, inventory, development, load) {
  if (!development && !inventory) return 'status.state.unavailable';
  if (inventory && !inventory.has(region)) return 'coverage.depthNotYet';
  // Same deployed pointer and selection as the Chart, without opening the archive.
  const result = await load(`/catalog/relief/${encodeURIComponent(region)}.json`, {redirect: 'error'}, async response => {
    if (development && response.status === 404) return 'coverage.depthNotYet';
    if (response.ok && resolveRelief(region, await response.json()).status === 'ready') return 'coverage.depthLive';
  });
  return result ?? 'status.state.unavailable';
}

async function main() {
  const lang = await readPublicPageLanguage(document, 'coverage');
  const load = pageReader();
  const model = coverageModel(await load('/regions/index.json'));
  document.getElementById('coverage-map').innerHTML = renderMap(model, {lang});
  const list = document.getElementById('coverage-list');
  // Keep only the labelled build copy if the index could not be read. A readable
  // index, even an empty one, always replaces it. Never reuse a previous depth result.
  const saved = model.error && list.querySelector?.('[data-saved-regions]');
  list.innerHTML = renderList(model, lang);
  if (saved?.querySelector('li > a')) list.append(saved);
  if (!model.rows.length) return;
  const rawInventory = list.dataset?.reliefInventory;
  const inventory = reliefInventory(rawInventory);
  const development = rawInventory === 'development';
  const checks = new Map();
  for (const label of list.querySelectorAll('[data-depth-region]')) {
    const region = label.dataset.depthRegion;
    if (!checks.has(region)) checks.set(region, depthState(region, inventory, development, load));
    checks.get(region).then(key => {
      const message = publicPageText(key, lang);
      if (key === 'coverage.depthLive') {
        label.innerHTML = `${text(message)} — <a href="/sources#region-${text(region)}">${text(publicPageText('status.nav.sources', lang))}</a>`;
      } else {
        label.textContent = message;
      }
    });
  }
}
if (typeof document !== 'undefined' && document.getElementById('coverage-map') && document.getElementById('coverage-list')) main();
