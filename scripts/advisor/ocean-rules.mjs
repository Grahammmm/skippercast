// Read-only API for private consumers. This catalog is not a D1 activation feed.
// Pass the last local watch.json to lookupRules. Only materialize() exposes raw,
// unscreened fields for import, evidence inspection and change review.
const isDay = day => /^\d{4}-\d\d-\d\d$/.test(day)
  && Number.isFinite(Date.parse(day)) && new Date(day).toISOString().slice(0, 10) === day;
export function pacificDay(now = Date.now()) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Los_Angeles', year: 'numeric', month: '2-digit', day: '2-digit'
  }).formatToParts(now);
  return ['year', 'month', 'day'].map(type => parts.find(part => part.type === type).value).join('-');
}

const membership = (catalog, row) => row.species.flatMap(key =>
  key.startsWith('@') ? catalog.groups[key.slice(1)] : key);
const references = (catalog, row) => [row.source, ...row.also ?? []].map(key => ({key, ...catalog.sources[key]}));
const protectedPlace = row => row.kind === 'mpa' || row.kind === 'access';

export function materialize(catalog, row) {
  const citations = references(catalog, row);
  const {url, retrieved, sha256} = citations[0];
  return {...row, species: membership(catalog, row), area: row.area ?? row.areas.join(', '),
    source_url: url, retrieved, content_hash: sha256, citations};
}

// Unrecognized locations never fall back to the entire coast. A GMA is only a
// discovery index for a named closure. It cannot establish that you're outside it.
function screen(catalog, watch, row, today, extra = []) {
  const sources = [...new Set([row.source, ...row.also ?? [], ...extra])];
  const stale = [], changed = [], dates = [];
  for (const key of sources) {
    const source = catalog.sources[key];
    const seen = watch?.version === 1 ? watch.sources?.[key] : undefined;
    if (seen?.state === 'changed') changed.push(key);
    else if (!source || seen?.state !== 'current' || seen.sha256 !== source.sha256 ||
        !isDay(seen.checked) || seen.checked < source.retrieved || seen.checked > today ||
        Date.parse(today) - Date.parse(seen.checked) > 86400000) stale.push(key);
    else dates.push(seen.checked);
  }
  const status = changed.length ? 'changed - check' : stale.length ? 'check source' : row.review ? 'verify' : 'checked';
  const checked = changed.length || stale.length ? null : dates.sort()[0];
  const cited = references(catalog, row);
  const problems = [...changed, ...stale].map(key => ({key, url: catalog.sources[key]?.url}));
  return {id: row.id, kind: row.kind, area: row.area, water: row.water, section: row.section,
    from: row.effective_from ?? row.date, through: row.effective_through ?? row.through,
    value: checked ? row.value : null, status, checked, problems, citations: cited, source_url: cited[0].url,
    label: checked ? `Rules checked ${checked} · official source` : `${status} · official source`};
}

export function upcoming(catalog, watch, today = pacificDay()) {
  if (!isDay(today)) throw RangeError('Expected a Pacific calendar date');
  return catalog.calendar.filter(event => event.through >= today).map(event => screen(catalog, watch, event, today));
}

export function lookupRules(catalog, watch, {species, area, date, mode, water = 'state'}, today = pacificDay()) {
  if (!isDay(date) || !isDay(today) || !Object.hasOwn(catalog.areas, area) ||
      !['boat', 'shore', 'pier', 'dive'].includes(mode) || !['state', 'federal'].includes(water) ||
      (water === 'federal' && (area === 'sf-bay' || mode === 'shore' || mode === 'pier'))) {
    throw RangeError('Choose a valid Pacific date, method, management area and water type');
  }
  const rows = [], places = [];
  const checks = ['changes', 'commission', 'commission27', area, 'mpaIndex'];
  for (const row of catalog.rules) {
    if (date < row.effective_from || date > row.effective_through || !row.areas.includes(area) ||
        (row.modes && !row.modes.includes(mode))) continue;
    const place = protectedPlace(row);
    if (!place && (row.water !== water && row.water !== 'both' || !membership(catalog, row).includes(species))) continue;
    const card = screen(catalog, watch, row, today, checks);
    if (row.opens_local && date === row.effective_from && card.status === 'checked') card.status = 'verify';
    if (place || row.kind === 'local') places.push(card);
    else rows.push(card);
  }
  // Keep limits from being quoted when an applicable closure or order could
  // have changed. Preserve links and identify all affected sources on the cards.
  const cards = [...rows, ...places];
  const changed = cards.some(card => card.status === 'changed - check');
  const stale = cards.some(card => card.status === 'check source');
  if (changed || stale) for (const card of cards) card.value = null;
  if (rows.some(row => row.kind === 'closure')) {
    for (const card of rows) if (['limit', 'size', 'sublimit'].includes(card.kind)) card.value = null;
  }
  const covered = rows.some(card => ['limit', 'closure', 'sublimit'].includes(card.kind)
    || (card.status === 'verify' && ['season', 'notice'].includes(card.kind)));
  const status = changed ? 'changed - check' : stale ? 'check source' : !covered ? 'incomplete' :
    rows.some(r => r.kind === 'closure') ? 'closure' : cards.some(r => r.status === 'verify') ? 'verify' : 'checked';
  rows.sort((a, b) => Number(b.kind === 'closure') - Number(a.kind === 'closure'));
  return {status, rows, places};
}
