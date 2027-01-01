// Start from the verified release and the accessible chart. Each reviewed
// guest update adds a small text diff. Keep every published module available
// for tabs that have not yet activated the next service worker.
import {createHash} from 'node:crypto';
import {mkdir, readFile, writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {transform} from 'esbuild';
import {minifySync, parseSync} from 'vite';
import {quickWorker} from './guest-worker.mjs';
import {landZones} from '../release/rebuild-a/server/worker/regions.mjs';

const editions = ['001-trip-outlook.patch','002-cast-eye.patch','004-boat-day.patch','005-week-scores.patch','006-comfort-estimate.patch','007-reef-range.patch','008-trip-return.patch','009-fishing-styles.patch','010-boat-comparison.patch','011-coastal-outlooks.patch','012-map-picker.patch','013-boat-marks.patch','014-reef-relief.patch','015-chart-waypoints.patch','016-reef-drift.patch','017-boat-plan.patch','018-plan-map.patch','019-share-course.patch','020-shore-spots.patch','021-dive-approach.patch','022-reef-context.patch','023-wide-chart.patch','024-offshore-species.patch','025-ocean-zones.patch','026-about.patch','027-trip-windows.patch','028-map-links.patch','029-share-images.patch','029-watch-return.patch','030-preview-links.patch','032-trip-clip.patch','033-chart-ivory.patch','035-charter-day.patch','036-comfort-details.patch','037-nearby-spots.patch','038-map-access.patch','039-coast-search.patch','040-coast-map.patch','041-kayak-launch.patch','042-coast-dive.patch','043-coast-shore.patch','044-open-shared-map.patch','045-whole-day-notice.patch','046-shore-notice.patch','047-scheduled-reef.patch','048-kayak-return.patch','049-pin-start.patch','050-shore-choices.patch','051-spanish-guest.patch','052-return-alerts.patch','053-crew-day.patch','054-browser-language.patch','055-keep-outing.patch','056-crew-order.patch','057-sailing-return.patch','058-backup-bulletins.patch','059-port-forecast.patch','060-same-party.patch','061-stop-notices.patch','062-guest-icons.patch','064-return-hours.patch','065-point-or-plan.patch','066-spot-outlook.patch','067-draft-pictures.patch','068-outer-coast.patch','069-depth-key.patch','070-crab-guide.patch','071-water.patch','072-guest-intro.patch','073-language-name.patch','074-source-lang.patch','075-guest-polish.patch','077-guest-links.patch','076-stale-score.patch','078-shore-alerts.patch','080-us-units.patch','084-weak-signal.patch','082-place-help.patch','083-guest-labels.patch','085-early-files.patch','085-winter-closure.patch','086-withhold-boats.patch','089-gust-below-wind.patch','092-phone-layout.patch','090-early-tap.patch','091-partial-failures.patch','086-higher-model.patch','086-missing-score.patch','109-home-address.patch','101-charter-guide.patch','110-land.patch','110-plain-scores.patch','079-round-24.patch','087-tide-gap.patch','088-tide-fade.patch','110-one-model.patch','111-winter-line.patch','088-lost-launch.patch','093-kayak-surf.patch','118-dive-target.patch','095-open-kayak-plan.patch','119-stale-rules.patch','094-early-reply.patch','120-forecast-backup.patch','121-first-save.patch','122-late-page.patch','123-open-coast.patch','124-ride-check.patch','125-forecast-label.patch','124-lovers-point.patch','126-dive-notices.patch','127-spot-picture.patch','131-saved-charts.patch','132-coastal-list.patch','133-dive-check.patch','135-shore-notices.patch','159-backup-plan.patch','160-current-plan.patch','129-dive-weather.patch','128-downloaded.patch','130-other-tab.patch','134-saved-rain.patch','136-save-directions.patch','137-open-shore.patch','138-pier-search.patch','139-list-return.patch','206-marine-clock.patch','207-trip-gust.patch','208-route-gust.patch','209-trip-size.patch','210-week-warning.patch','140-guide-search.patch','141-carry-trip.patch','142-home-style.patch','143-ventura-notice.patch','215-fishing-copy.patch','144-places-return.patch','216-first-screen.patch','217-saved-runs.patch','218-trip-guide.patch','222-boat-files.patch','219-rain-run.patch','220-kayak-nearby.patch','225-plan-tap.patch','221-coast-source.patch','224-preview-restart.patch','145-look-score.patch','146-port-alias.patch','212-coast-week.patch','227-return-warning.patch','205-save-tap.patch','228-port-spaces.patch','147-ride-age.patch','148-saved-waves.patch','230-restore-trip.patch','149-notice-why.patch','232-hourly-sea.patch','233-visibility.patch','223-map-name.patch'];
// One new public module, from the exact #272 source head and patch. The
// normal source table never contains relief.js, even after this edition.
const relief272 = Object.freeze({
  file:'234-seafloor-detail.patch', head:'8050e8faf8095368a2d1907be3cf57e543b878c4',
  patch:'e5569d5e79f0cb46a1c0cf7ad292aae1bda4f2b67835b420e52c54e0818742c1',
  blob:'c8a59b1f4857454908f05e5b771ed3ac5345475ce1dbcea75374482ab72dab7c'
});
editions.push(relief272.file);
editions.push('235-trip-rules.patch');
const tripLog260 = Object.freeze({
  file:'236-trip-log.patch', merge:'2544f5736bae59d70a618bcbed1eba0bd543a012',
  patch:'c5a4772e0fac610926662865c8e3e6d47f544334b2115c7e730d32f467e71264',
  js:'8b2e26641490f4642c385fcae7a12a68a3c542a22c7a3aa874da93d95a2ad816',
  css:'e2c70fceb0adf31aab73a82fe77fca59410e353d53079d8fa5971b8de037b6dd'
});
editions.push(tripLog260.file);
editions.push('237-surf-names.patch');
const livePosition = Object.freeze({
  file:'238-live-position.patch', merge:'7087b390e4c07b2d43e611c9d6e4cf77eb16912e',
  patch:'95aa1ed5bf164a9f99b36a00d074ab53b8dbe3d8cf52281116c9f1d9eeb71437',
  js:'35caed7805a608f1ae8487e49494eb99f0f4e4a49aab25440aa052cfccf3ab8a'
});
editions.push(livePosition.file);
editions.push('239-slow-forecast.patch');
editions.push('240-chat-ask.patch');
editions.push('241-calendar-access.patch');
editions.push('242-sea-period.patch');
editions.push('244-lost-pin-map.patch');
editions.push('245-warning-details.patch');
editions.push('246-region-map-key.patch');
editions.push('247-buoy-observations.patch');
editions.push('248-missing-script.patch');
editions.push('249-restore-today-warnings.patch');
editions.push('250-open-today-chip.patch');
editions.push('251-late-starter.patch');
editions.push('253-trip-warning-times.patch');
editions.push('254-picture-notices.patch');
editions.push('255-portrait-coast.patch');
editions.push('260-score-help.patch');
editions.push('252-forecast-points.patch');
editions.push('257-hour-headings.patch');
editions.push('266-boat-day-peaks.patch');
editions.push('267-boat-warning-check.patch');
editions.push('269-depth-retry.patch');
editions.push('268-hourly-swell.patch');
editions.push('258-first-forecast.patch');
editions.push('274-return-gust.patch');
editions.push('279-boat-return-alert.patch');
editions.push('286-coastal-surf-alert.patch');
editions.push('287-bulletin-safety.patch');
const boatSurfWarning = '288-boat-surf-warning.patch';
editions.push(boatSurfWarning);
editions.push('289-plain-fishing-outlook.patch');
editions.push('290-shore-county-notices.patch');
editions.push('273-map-notice-name.patch');
const selectedScore = '291-selected-score.patch';
editions.push(selectedScore);
const halibutGuide = '292-halibut-guide.patch';
editions.push(halibutGuide);
editions.push('293-crab-gear-guide.patch');
editions.push('299-dec31-warning-scope.patch');
editions.push('259-shore-hours.patch');
editions.push('263-ventura-pier.patch');
editions.push('283-spot-plan-window.patch');
editions.push('282-readings-wave-links.patch');
editions.push('285-map-panel-large-text.patch');
editions.push('300-town-card-forecast-time.patch');
editions.push('264-return-comparison.patch');
const windLimitReason = '301-wind-limit-reason.patch';
editions.push(windLimitReason);
editions.push('302-picker-result-stability.patch');
editions.push('256-trip-notice.patch');
editions.push('265-dive-gaps.patch');
editions.push('303-plan-source.patch');
editions.push('304-trip-room.patch');
editions.push('305-week-rating.patch');
editions.push('306-warning-reason.patch');
editions.push('262-low-chart.patch');
editions.push('280-picture-model-age.patch');
editions.push('261-forecast-credits.patch');
export const guestEditionOrder = Object.freeze(editions);
// These were published before 124-lovers-point took its place ahead of them. Tabs opened
// then ask for modules without its text, so these editions are also built without it.
const beforeLoversPoint = ['126-dive-notices.patch','127-spot-picture.patch','131-saved-charts.patch'];
// Dependencies before importers. No map data, private features or worker code.
const modules = ['reads', 'spanish', 'source-links', 'ui', 'beaches', 'places', 'coast-names', 'picker', 'connect', 'catalog/fishing-score', 'catalog/fishing-v1', 'catalog/seasons', 'outlook', 'day', 'reasons', 'highlights', 'conditions', 'depth', 'spots', 'views', 'terrain', 'current', 'chart-frame', 'chart-frame-north', 'chart-frame-central', 'plotter', 'transit', 'planned-stops', 'course', 'itinerary', 'spot-info', 'shore-lines', 'shore', 'dive', 'estimated-north', 'estimated-central', 'estimated-south', 'seabed', 'shelf', 'coast-map', 'paddle', 'coast-dive', 'coast', 'ocean-data', 'offshore', 'about', 'share-image', 'sharing', 'map', 'app'];
const additions = new Set(['reads', 'reasons', 'picker', 'spanish', 'coast-names', 'coast-map', 'paddle', 'coast-dive', 'coast', 'conditions', 'spot-info', 'terrain', 'current', 'chart-frame', 'chart-frame-north', 'chart-frame-central', 'plotter', 'transit', 'planned-stops', 'itinerary', 'course', 'shore-lines', 'shore', 'beaches', 'dive', 'estimated-north', 'estimated-central', 'estimated-south', 'seabed', 'shelf', 'ocean-data', 'offshore', 'about', 'sharing', 'share-image']);
// Emit the reviewed reader before resolving the dynamic import in sharing.
modules.splice(modules.indexOf('sharing'), 0, 'trip-pack');
additions.add('trip-pack');
// Loaded by a settings, style or species tap. Pin it in the offline shell
// so those controls also work on a saved trip that has never opened them.
modules.splice(modules.indexOf('views') + 1, 0, 'trip-choices');
additions.add('trip-choices');
// Only the approved edition can supply this reader. After its dependencies,
// before the chart that imports it on a tap. Keep earlier builds untouched.
const withPosition = [...modules];
withPosition.splice(withPosition.indexOf('map'),0,'position');
const optional = ['coast-names','coast-map','paddle','coast-dive','coast','seabed','estimated-north','estimated-central','estimated-south','trip-pack'];
const guide = 'how-we-score.html';
const sheet = 'style.css';
const sha256 = body => createHash('sha256').update(body).digest('hex');
const hash = body => sha256(body).slice(0, 16);
const read = file => readFile(file, 'utf8');
const active = (edition, id) => edition.staticFiles.findLast(f => f.startsWith(id + '.') && f.endsWith('.js'));

function replace(text, old, next) {
  if (text.split(old).length !== 2) throw Error('Recheck guest entry for ' + old);
  return text.replace(old, () => next);
}

// Only exact unified hunks against the in-memory allowlist. No fuzzy matches,
// added files, filesystem paths from the patch or dependency on a git checkout.
export function applyGuestDiff(source, diff) {
  const lines = diff.replace(/\n$/, '').split('\n');
  const fail = () => { throw Error('Guest source does not match the reviewed diff'); };
  while (lines.length) {
    const file = lines.shift().match(/^--- a\/(.+)$/)?.[1];
    if (!Object.hasOwn(source, file) || lines.shift() !== '+++ b/' + file) fail();
    // Patch 086 represents the whole old name table as {}. Check its exact
    // source before removing it here so the builder and the release installer
    // replay the same patch without publishing the names again in its diff.
    let body = source[file];
    if (file === 'highlights.js' && diff.includes('\n-  const boat={}[place.id];\n')) {
      if (hash(body) !== '03a26f88faa8cd25') fail();
      body = withholdBoats(body);
    }
    const text = body.split('\n');
    let offset = 0, end = 0;
    do {
      const header = lines.shift()?.match(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@$/);
      if (!header) fail();
      const [, from, removed = 1, to, added = 1] = header;
      const start = Number(to) - 1;
      if (start < end || start !== Number(from) - 1 + offset) fail();
      const before = [], after = [];
      while (before.length < +removed || after.length < +added) {
        const line = lines.shift();
        if (line === undefined || !/^(?:[ +\-]|$)/.test(line)) fail();
        if (!line.startsWith('+')) before.push(line.slice(1));
        if (!line.startsWith('-')) after.push(line.slice(1));
      }
      if (before.length !== +removed || after.length !== +added ||
          before.some((line, i) => text[start + i] !== line)) fail();
      text.splice(start, before.length, ...after);
      offset += after.length - before.length;
      end = start + after.length;
    } while (lines[0]?.startsWith('@@ '));
    source[file] = text.join('\n');
  }
}

// Editions 004 to 085 named one charter boat per port. No boat is public until
// its owner approves in writing, so those modules keep their addresses for open
// tabs and lose the table. Each then shows its plain link to the charter guide.
// An address still carries the digest of the module as first published.
export function withholdBoats(body) {
  const text = body.replace(/\{\s*['"]morro-bay['"]:\s*\[[^{}]*\}(?=\[)/, '{}');
  if ((text === body) === body.includes('-mini.webp"')) throw Error('Recheck the boats named on Port');
  return text;
}

export function applySeafloorDetail(source, diff, head) {
  if (head !== relief272.head || sha256(diff) !== relief272.patch || Object.hasOwn(source,'relief.js'))
    throw Error('Unexpected #272 guest patch');
  const updated = {'map.js':source['map.js'], 'relief.js':'\n'};
  applyGuestDiff(updated, diff);
  if (sha256(updated['relief.js']) !== relief272.blob) throw Error('Unexpected #272 relief source');
  source['map.js'] = updated['map.js'];
  return updated['relief.js'];
}

export function applyTripLog(source, diff, merge) {
  if (merge !== tripLog260.merge || sha256(diff) !== tripLog260.patch ||
      ['trip-log.js','trip-log.css'].some(name => Object.hasOwn(source,name)))
    throw Error('Unexpected #260 guest patch');
  const updated = {'map.js':source['map.js'],'sharing.js':source['sharing.js'],'trip-log.js':'\n','trip-log.css':'\n'};
  applyGuestDiff(updated,diff);
  const js = updated['trip-log.js'], css = updated['trip-log.css'];
  if (sha256(js) !== tripLog260.js || sha256(css) !== tripLog260.css) throw Error('Unexpected #260 trip log source');
  source['map.js'] = updated['map.js'];
  source['sharing.js'] = updated['sharing.js'];
  return {js,css};
}

export function applyLivePosition(source, diff, merge) {
  if (merge !== livePosition.merge || sha256(diff) !== livePosition.patch || Object.hasOwn(source,'position.js'))
    throw Error('Unexpected #288 guest patch');
  const names = ['app.js','map.js','plotter.js','share-image.js','spot-info.js','style.css','views.js'];
  const updated = Object.fromEntries(names.map(name=>[name,source[name]]));
  updated['position.js'] = '\n';
  applyGuestDiff(updated,diff);
  if (sha256(updated['position.js']) !== livePosition.js) throw Error('Unexpected #288 position source');
  for (const name of names) source[name] = updated[name];
  return updated['position.js'];
}

async function originals(root, edition) {
  // Chart labels are already corrected. Start with logical relative imports
  // for app and map, which addChartNames had wired to those corrected files.
  const source = {[guide]: await read(join(root, guide)), [sheet]: await read(join(root, sheet))};
  for (const id of modules) {
    // Each new module starts as one empty line. Only an exact diff against
    // that allowlisted slot can activate it in this or a later edition.
    if (additions.has(id)) { source[id + '.js'] = '\n'; continue; }
    const name = ['views','spots'].includes(id) ? active(edition,id) : id + '.js';
    source[id + '.js'] = await read(join(root, name));
  }
  return source;
}

// Since 132 the page knows which land zones a region needs, from the server's own
// list. It is written in here, so that no one keeps a second copy by hand. Short
// keys keep the first Trip small.
function coastalList(day) {
  const rows = [...landZones].map(([id,codes]) => {
    if (!codes.length || new Set(codes).size !== codes.length || !codes.every(code => /^CAZ\d{3}$/.test(code))) throw Error('Recheck the land zones of ' + id);
    return [id.slice(0,9),codes.map(code => code.slice(3)).join('')];
  });
  if (new Set(rows.map(([key]) => key)).size !== rows.length) throw Error('Two regions share a short key');
  const list = JSON.stringify(Object.fromEntries(rows));
  // The list is part of published files, which keep their bytes. After a change on
  // the server these editions need the list as it was, and a new edition the new one.
  if (hash(list) !== 'c69d4731d2afccaa') throw Error('The land zones changed: keep the old list for the published editions and add an edition for the new one');
  return replace(day, 'const coastal={};', 'const coastal=' + list + ';');
}

// An older chart's tagged templates come from a different module instance.
// Register that exact prototype on fallback only. Never use a text field,
// a class name or the presence of markup as evidence that it is safe HTML.
function chartTemplates(source) {
  return replace(source, 'if (value instanceof Fragment)', 'if (value instanceof Fragment || (value && savedTypes.has(Object.getPrototypeOf(value))))') + `
const savedTypes = new Set();
export async function useChartTemplates(file) {
  if (!/^ui(?:\\.[0-9a-f]{16})?\\.js$/.test(file)) throw Error('Unknown chart templates');
  const {html:tag} = await import(new URL(file, import.meta.url).href);
  savedTypes.add(Object.getPrototypeOf(tag\`\`));
}
`;
}

// Older scoped workers do not echo the attempt number. Attribute a lone
// reply to its sender. If downloads overlap, let all of them finish and
// ask that same worker once for the latest region, never guess their order.
function saveReplies(app) {
  const start = 'let saveId=0,saveNotice=null;';
  let text = replace(app, start, start + `
const downloads=new WeakMap();
function saveRegion(worker,data){
  let regions=downloads.get(worker);
  if(!regions)downloads.set(worker,regions=new Map());
  const prior=regions.get(data.region);
  regions.set(data.region,{data,count:1+(prior?.count||0),overlap:!!prior});
  worker.postMessage(data);
}
function saveReply(worker,answer){
  if(typeof answer?.ready!=='boolean')return;
  const regions=downloads.get(worker),pending=regions?.get(answer.region);
  if(!pending)return;
  pending.count--;
  if(!pending.count)regions.delete(answer.region);
  if(answer.attempt!=null)return answer.attempt;
  if(!pending.overlap)return pending.data.attempt;
  if(!pending.count && pending.data.attempt===saveId)saveRegion(worker,pending.data);
}`);
  // The page can hand over a survey it already began to read, through a port.
  if (app.includes('worker.postMessage(data,[port2]);')) {
    text = replace(text, 'function saveRegion(worker,data){', 'function saveRegion(worker,data,ports=[]){');
    text = replace(text, '  worker.postMessage(data);\n}', '  worker.postMessage(data,ports);\n}');
    text = replace(text, 'return worker.postMessage(data);', 'return saveRegion(worker,data);');
    text = replace(text, 'worker.postMessage(data,[port2]);', 'saveRegion(worker,data,[port2]);');
  } else text = replace(text, 'active.postMessage(data);', 'saveRegion(active,data);');
  // Since 122 a page also hears the active worker that never took control of it.
  const controller = ['sw.controller', 'ownWorker()'].map(own => 'if(guestOnly && source!==' + own + ')return;').find(line => app.includes(line));
  text = replace(text, controller, controller + '\n    const attempt=saveReply(source,data);');
  return replace(text,
    'if(data.saved===c.pack.saved && (data.attempt!=null || !saveNotice))offlineSave(data.ready===true,data.attempt);',
    'if(data.saved===c.pack.saved && attempt!=null)offlineSave(data.ready,attempt);');
}

// Published files keep their bytes. The first edition that changes both the
// entry and the depth reader also starts to send them smaller.
const isTight = delta => editions.indexOf(delta) >= editions.indexOf('085-early-files.patch');
// From this edition on the chart drops its spaces too, and the entry gets short names.
const isShort = delta => editions.indexOf(delta) >= editions.indexOf('086-higher-model.patch');
// From this edition on the entry gets shorter syntax and lists the earlier charts by their ui module,
// and the season and rating tables are sent minified too.
const isPacked = delta => editions.indexOf(delta) >= editions.indexOf('094-early-reply.patch');
// From this edition on the view and forecast modules are packed closer. Later editions can have lower numbers.
const isCompact = delta => editions.indexOf(delta) >= editions.indexOf('279-boat-return-alert.patch');
const packsSurfDay = delta => editions.indexOf(delta) >= editions.indexOf(boatSurfWarning);
const trimsScoreViews = delta => editions.indexOf(delta) >= editions.indexOf(selectedScore);

// slow-start.js finds the planner's files after "planner=" in the served
// entry, so that name has to stay. esbuild keeps the name of an export if it is
// given no output format.
async function shortEntry(body, minifySyntax) {
  const planner = 'const planner=Promise.all([';
  return (await transform(replace(body, planner, 'export ' + planner), {target:'es2022',charset:'utf8',legalComments:'inline',
    minifyWhitespace:true,minifyIdentifiers:true,minifySyntax})).code;
}

// Keep the entry under the Trip transport budget as it gains references
// to older charts. Strip only standalone JS notes in the generated copy.
// Preserve newlines, directives, legal notices and every string literal.
export function compactEntry(body) {
  const {comments,errors} = parseSync('app.js',body);
  if (errors.length) throw Error('Invalid guest entry');
  let result = '', cursor = 0;
  for (const {type,start,end,value} of comments) {
    if (type !== 'Line' || !value.startsWith(' ') || /[@!#©]|copyright|licen[cs]e|attribution|https?:|SPDX/i.test(value)) continue;
    if (body.slice(start,end) !== '//' + value || body.slice(body.lastIndexOf('\n',start-1)+1,start).trim()) continue;
    result += body.slice(cursor,start);
    cursor = end;
  }
  return result + body.slice(cursor);
}

// Neighbours in the list of earlier charts mostly share a ui module. Name it once,
// then give the 16 characters of each chart's own name. The first chart has none.
function chartsByModule(choices) {
  const groups = [];
  for (const [file,ui] of choices) {
    const name = file.match(/^map(?:\.([a-f0-9]{16}))?\.js$/)[1] || '';
    if (name && groups.at(-1)?.[0] === ui) groups.at(-1)[1] += name;
    else groups.push([ui,name]);
  }
  return groups;
}

function chartLoader(app, edition, templates, packed) {
  // A new tab may go offline while an older worker is still in control.
  // Try the current chart first. Only fall back to a previously shipped
  // chart already on the device. Each chart imports its own matching pins.
  const prior = edition.staticFiles.filter(f => /^map(?:\.[a-f0-9]{16})?\.js$/.test(f)).reverse();
  const choices = templates ? prior.map(file => [file,templates.get(file)]) : prior;
  const onHit = templates ? `{
          const chart = await import(url.href);
          const {useChartTemplates} = await import('./ui.js');
          await useChartTemplates(ui);
          return chart;
        }` : 'return import(url.href);';
  const listed = packed ? `[ui,charts] of ${JSON.stringify(chartsByModule(choices))}) for (const chart of charts.match(/.{16}/g) || ['']`
    : `${templates ? '[file,ui]' : 'file'} of ${JSON.stringify(choices)}`;
  const file = packed ? "'map.'+(chart && chart+'.')+'js'" : 'file';
  // Since 131 the entry has its own loader. It looks in the worker's store, so that the
  // names of all earlier charts are not part of every first Trip.
  const loader = app.includes('async function loadChart(){') ? '' : `async function loadChart() {
  try { return (await Promise.all([import('./map.js'),import('./spots.js')]))[0]; }
  catch (error) {
    if (navigator.serviceWorker?.controller) {
      for (const ${listed}) {
        const url = new URL(${file},import.meta.url);
        if (await caches.match(url.href)) ${onHit}
      }
    }
    throw error;
  }
}`;
  // A chart from before shared plans cannot validate an ordered course.
  // Keep its ordinary pin behaviour, but use the matching chart or the
  // existing reconnect prompt when the guest opened a particular course.
  const needsPlan = app.includes('activePlan(c)?.code');
  // Framed links need the corresponding picker and camera support too.
  const needsFrame = app.includes('framed?.page===page');
  const chart = needsFrame ? "(framed?.page===page || incoming || activePlan(c)?.code ? import('./map.js') : loadChart())"
    : needsPlan ? "(incoming || activePlan(c)?.code ? import('./map.js') : loadChart())" : 'loadChart()';
  const open = replace(app, "import('./map.js').then", chart + '.then');
  const preload = replace(open, "import('./map.js'),import('./spots.js')", 'loadChart()');
  // A cached numbered chart supplies callbacks in pins instead of pick.
  // Install the bridge only after openMap confirms this page is current.
  // Earlier apps retain their original bytes and their own click handler.
  const ready = 'stopMap=map.dispose; zoom=map.zoom;';
  const adapted = app.includes('c.pick=') ? replace(preload, ready, ready + `
        c.pick ??= async key => {
          if (key !== 'list') {
            const spot = c.pins?.[Number(key)]?.();
            if (spot) return {title:'Spot '+spot.number,content:spot.content};
          }
          return {title:'Saved chart',content:c.pins?.length
            ? 'Tap a number for details. Reconnect to compare spots.'
            : 'Reconnect to load nearby spots.'};
        };`) : preload;
  return replace(adapted, 'const planner=Promise.all([', loader + '\nconst planner=Promise.all([');
}

// The saved copy follows the page's own rule for bulletins, from the same
// source text. An answer with the same or older weather can bring a warning,
// and one written last cannot remove it. The page says which bulletins it
// shows, so the worker can send any it lacks and keep any only the page has.
export function keepSavedWarnings(sw, day) {
  // With the land zones it reads, since 132.
  const rule = day.match(/\n(const coastal=[\s\S]*?\nexport function keepWarnings\([\s\S]*?\n\}\n)/)?.[1].replace('\nexport ', '\n');
  if (!rule) throw Error('Recheck the warning rule');
  let text = replace(sw, 'async function acceptForecast(cache,path,response) {', rule + `
const seconds=()=>Math.floor(Date.now()/1000);
const bulletins=data=>JSON.stringify([data?.zones,data?.shore]);
function rewrite(data,response){
  const headers=new Headers(response.headers);
  headers.delete('Content-Length');headers.delete('Content-Encoding');
  return new Response(JSON.stringify(data),{headers});
}
async function keepPageWarnings(cache,path,page){
  if(!Array.isArray(page.zones))return;
  const told=keepWarnings({id:path.slice(6,-5),zones:page.zones,shore:page.shore},null,seconds()); // Judged before the wait.
  await locked(path,async()=>{
    const last=await cache.match(scoped(path));
    if(!await forecastTime(path,last))return;
    const held=await last.clone().json(),kept={...held,...keepWarnings({...told,saved:held.saved},held,seconds()),saved:held.saved};
    if(bulletins(kept)!==bulletins(held))await cache.put(scoped(path),rewrite(kept,last));
  });
}
function locked(path,run){
  return worker.navigator.locks ? worker.navigator.locks.request('forecast:'+scoped(path),run) : queued(path,run);
}
async function acceptForecast(cache,path,response) {
  const at=response.at||seconds(); // Its arrival. The lock can take longer.`);
  text = replace(text, `    if(!incoming || incoming<saved)
      return fallback(saved && last,new Response('No matching forecast',{status:503}));
`, `    if(!incoming)return fallback(saved && last,new Response('No matching forecast',{status:503}));
    { // The first copy too: a check from the future must not count once that time has come.
      const next=await response.clone().json(),held=saved?await last.clone().json():null,older=incoming<saved;
      const kept=keepWarnings(keepWarnings(next,null,at),held,seconds());
      if(bulletins(kept)!==bulletins(older?held:next)){
        const merged=rewrite(kept,older?last:response);
        try { await cache.put(scoped(path),merged.clone()); } catch { /* This answer still carries the warning. */ }
        return older?fallback(merged,undefined):merged;
      }
      if(older)return fallback(last,undefined);
    }
`);
  text = replace(text, "return worker.navigator.locks ? worker.navigator.locks.request('forecast:'+scoped(path),replace) : queued(path,replace);", 'return locked(path,replace);');
  text = replace(text, 'return await acceptForecast(cache,path,response)===response ? response : undefined;',
    "const accepted=await acceptForecast(cache,path,response);\n      return accepted.ok && !accepted.headers.has('X-SC-Saved') ? accepted : undefined;");
  text = replace(text, 'await advance(accepted,accepted===r);', 'await advance(accepted,accepted.ok);');
  text = replace(text, 'displayed=event.data.saved;', 'displayed=event.data.saved,shown=Array.isArray(event.data.zones)?bulletins(event.data):null;');
  text = replace(text, 'if(Number.isSafeInteger(displayed) && time>displayed){', `const body=time?await response.clone().json():null;
      if(Number.isSafeInteger(displayed) && time && (time>displayed || shown && bulletins(body)!==shown)){`);
  text = replace(text, 'update:await response.clone().json(),', 'update:body,');
  text = replace(text, '        displayed=time;\n', '        displayed=Math.max(displayed,time);\n        shown=shown && bulletins(body);\n');
  return replace(text, 'const cache=await caches.open(regions);\n      async function save', `const cache=await caches.open(regions);
      if(Number.isSafeInteger(displayed))await keepPageWarnings(cache,bundle[0],event.data);
      async function save`);
}

// Returns the last entry as it was before it got short names, so that a test
// can find and run one function of it.
export async function addGuestEditions(dist) {
  const entry = join(dist,'server/edition.mjs');
  const edition = JSON.parse((await read(entry)).match(/^export default (.*);\n?$/)[1]);
  if (!/^\/rebuild-a\/[0-9a-f]{20}\/$/.test(edition.scope)) throw Error('Unknown guest scope');
  const root = join(dist,'client',edition.scope);
  // Preserve all previous immutable URLs. The two new sizes are fetched
  // on demand, under the existing same-origin coast image cache policy.
  const {areas,ports} = edition.directory;
  for (const {id} of [...areas, ...ports]) {
    for (const prefix of ['art/coasts/', 'art/coasts/small/']) {
      if (!edition.staticFiles.includes(prefix + id + '.webp')) throw Error('Missing coast ' + id);
      edition.staticFiles.push(prefix + 'ivory-' + id + '.webp');
    }
  }
  // The read-only link helpers now have a versioned URL. Preload that
  // dependency directly. The old placeholder imports the unversioned copy.
  edition.html = replace(edition.html, edition.scope + 'friend.js"', edition.scope + 'source-links.js"');
  const source = await originals(root, edition);
  const oldLinks = source['source-links.js'];
  const oldDepth = source['depth.js'], oldSeasons = source['catalog/seasons.js'];
  // Both original numbered charts predate versioned UI modules.
  const templates = new Map(edition.staticFiles.filter(f => /^map(?:\.[a-f0-9]{16})?\.js$/.test(f)).map(f => [f,'ui.js']));
  const current = {source,edition,templates,style:sheet};
  const publish = async (delta, line) => {
    const {source,edition,templates} = line;
    // The current line writes every file once. The earlier one shares some with it.
    const save = async (name, body) => {
      if (line === current || !current.edition.staticFiles.includes(name)) await writeFile(join(root,name), body, {flag:'wx'});
      edition.staticFiles.push(name);
    };
    const prior = source[sheet];
    const patch = await read(new URL('./guest/' + delta, import.meta.url));
    if (delta === relief272.file) {
      const body = applySeafloorDetail(source, patch, relief272.head);
      line.relief = 'relief.' + hash(body) + '.js';
      await save(line.relief, body);
    } else if (delta === tripLog260.file) {
      line.tripLog = applyTripLog(source, patch, tripLog260.merge);
    } else if (delta === livePosition.file) {
      line.position = applyLivePosition(source,patch,livePosition.merge);
    } else applyGuestDiff(source, patch);
    const names = {}, app = chartLoader(source['app.js'], edition, delta >= '051-' ? templates : null, isPacked(delta));
    // For the new Trip only, pack these modules directly; the scoring and
    // Comfort modules keep their published bytes and URLs.
    const directPack = editions.indexOf(delta) >= editions.indexOf(windLimitReason);
    for (const id of line.position ? withPosition : modules) {
      if (id === 'sharing' && line.tripLog) {
        const {js} = line.tripLog;
        // Public link buttons set display explicitly, overriding the default [hidden] style.
        const css = line.tripLog.css + '\n#trip-log [hidden]{display:none}\n';
        const style = 'trip-log.' + hash(css) + '.css';
        let body = replace(js,"'./trip-log.css'","'./" + style + "'");
        // Geolocation accuracy arrives in meters; match the public chart's feet/miles display.
        body = replace(body,"pos.accuracy+' m':decimal(pos.accuracy/1000)+' km'",
          "Math.round(pos.accuracy/0.3048)+' ft':decimal(pos.accuracy/1609.344)+' mi'");
        for (const dep of ['ui','day','spots']) body = replace(body,"'./" + dep + ".js'","'./" + names[dep] + "'");
        const name = names['trip-log'] = 'trip-log.' + hash(body) + '.js';
        if (!edition.staticFiles.includes(name)) await save(name,body);
        if (!edition.staticFiles.includes(style)) await save(style,css);
        line.tripLogFiles = [name,style];
      }
      // Older charts and trips import the original files. Preserve every
      // byte of those releases until each input first changes.
      if (id === 'source-links' && source['source-links.js'] === oldLinks) continue;
      if (id === 'depth' && source['depth.js'] === oldDepth) continue;
      if (['catalog/fishing-score','catalog/fishing-v1'].includes(id) && !isPacked(delta)) continue;
      if (id === 'catalog/seasons' && source['catalog/seasons.js'] === oldSeasons) continue;
      const previous = active(edition,id);
      let body = id === 'app' ? app : id === 'position' ? line.position : source[id + '.js'];
      if (id === 'map' && line.relief) body = body.replaceAll("'./relief.js'", "'./" + line.relief + "'");
      if (!previous && additions.has(id) && body === '\n') continue;
      if (delta >= '051-' && id === 'app') body = saveReplies(body);
      if (delta >= '064-' && id === 'app') body = compactEntry(body);
      if (delta >= '051-' && id === 'ui') body = chartTemplates(body);
      if (id === 'day' && editions.indexOf(delta) >= editions.indexOf('132-coastal-list.patch')) body = coastalList(body);
      // Drop template indentation, keeping newlines and all older modules intact.
      if ((id === 'views' || id === 'day') && editions.indexOf(delta) >= editions.indexOf('242-sea-period.patch'))
        body = body.replace(/\n +/g, '\n');
      // Keep structural template whitespace out of new view payloads. A paragraph keeps
      // the break after it, so its text does not run into the next one.
      if (id === 'views' && isCompact(delta))
        body = body.replace(/(<\/(?:div|section|h[1-4]|ul|li|details|dl|dt|thead)>|<(?:div|section|ul|details|header|tr|button)\b[^<>]*>)\n(?=<)/g, '$1');
      // Make room for the score by dropping more newlines at block boundaries.
      // Older views retain their bytes; keep whitespace between inline words.
      if (id === 'views' && trimsScoreViews(delta))
        body = body.replace(/\n(?=<\/?(?:div|section|header|ul|ol|dl|details|table|tbody|thead|tr|h[1-6]|nav|article|form|fieldset)\b)/g, '')
          .replace(/(<\/(?:div|section|header|ul|ol|dl|details|table|tbody|thead|tr|h[1-6]|nav|article|form|fieldset)>)\n(?=\$\{)/g, '$1');
      for (const [dep, name] of Object.entries(names)) {
        body = body.replaceAll("'./" + dep + ".js'", "'./" + name + "'");
        // Files in catalog/ name each other without the folder.
        if (isPacked(delta) && id.startsWith('catalog/') && dep.startsWith('catalog/'))
          body = body.replaceAll("'./" + dep.slice(8) + ".js'", "'./" + name.slice(8) + "'");
      }
      // Compact day for the shared-route reader and the view code for
      // the larger coast illustrations. Keep preceding addresses intact.
      // Fit route sharing into the Trip budget. Apply the same UTF-8
      // minification to the outlook only from the new edition onward.
      // Only compact the additional boat modules from this release onward.
      // Older saved plans must still resolve their original script URLs.
      const packSource = directPack && ['views','places','connect','trip-choices'].includes(id);
      if (!packSource && ((['itinerary','transit','plotter'].includes(id) && editions.indexOf(delta) >= editions.indexOf('222-boat-files.patch')) ||
          (id === 'reads' && editions.indexOf(delta) >= editions.indexOf('216-first-screen.patch')) ||
          (delta >= '053-' && id === 'outlook') || (isPacked(delta) && id.startsWith('catalog/')) ||
          (delta >= '051-' && ['source-links','ui','highlights','connect','spanish','reasons'].includes(id)))) {
        body = (await transform(body, {format:'esm',target:'es2022',charset:'utf8',minify:true,legalComments:'inline'})).code;
      } else if (!packSource && ((delta >= '019-' && id === 'day') || (delta >= '033-' && ['views','places'].includes(id)))) {
        body = (await transform(body, {format:'esm',target:'es2022',minify:true,legalComments:'inline'})).code;
      }
      if ((isTight(delta) && ['app','depth'].includes(id)) || (isShort(delta) && id === 'map')) {
        body = (await transform(body, {format:'esm',target:'es2022',charset:'utf8',legalComments:'inline',
          minifyWhitespace:true,minifySyntax:id === 'depth',minifyIdentifiers:id === 'depth'})).code;
      }
      // Compact the alert and forecast modules at the new release boundary.
      // The second pass can fold expressions once their names are shortened.
      // Keep the larger day reader within the existing Trip budget without rewriting older URLs.
      // The halibut link fits the same budget by packing the place reader too,
      // only in new editions; older tabs retain the files they already know.
      if (packSource || (id === 'day' && packsSurfDay(delta)) ||
          (id === 'places' && editions.indexOf(delta) >= editions.indexOf(halibutGuide))) {
        const {code,errors} = minifySync(id+'.js', body, {module:true,compress:{target:'es2022'},codegen:{legalComments:'inline'}});
        if (errors.length) throw Error('Invalid packed guest '+id);
        body = code;
      } else if (isCompact(delta) && ['day','outlook','highlights'].includes(id))
        body = (await transform(body, {format:'esm',target:'es2022',minify:true,treeShaking:true,legalComments:'inline'})).code;
      if (isShort(delta) && id === 'app') body = await shortEntry(line.entryText = body, isPacked(delta));
      const name = names[id] = id + '.' + hash(body) + '.js';
      if (id === 'map') templates.set(name, names.ui);
      if (name === previous) continue;
      await save(name, id === 'highlights' ? withholdBoats(body) : body);
      if (optional.includes(id)) continue;
      if ((!previous && (additions.has(id) || id === 'position')) || (id === 'source-links' && previous === 'source-links.js')) {
        // Preserve the placeholder's original dependency in the offline shell too.
        if (id === 'source-links') edition.html = replace(edition.html, edition.scope + previous + '"', edition.scope + name + '"');
        const pin = "'/how-we-score', '/style.css',";
        edition.sw = replace(edition.sw, pin, pin + " '/" + name + "',");
        continue;
      }
      edition.sw = replace(edition.sw, "'/" + previous + "'", "'/" + name + "'");
      edition.html = edition.html.replaceAll('/' + previous + '"', '/' + name + '"');
    }
    // Guides and the offline fallback documents still load /style.css.
    // Keep it in the shell, and cache one additional sheet for the app.
    // Make room for browser language selection in the first Trip download.
    // Keep the source for later patches and all earlier sheets for saved tabs.
    if (source[sheet] !== prior || delta === '054-browser-language.patch') {
      const css = delta < '054-' ? source[sheet] :
        (await transform(source[sheet], {loader:'css',charset:'utf8',minifyWhitespace:true,legalComments:'inline'})).code;
      const name = 'style.' + hash(css) + '.css';
      // A whitespace-only patch may leave the served sheet unchanged.
      if (name !== line.style) {
        await save(name, css);
        edition.html = replace(edition.html, edition.scope + line.style + '"', edition.scope + name + '"');
        if (line.style === sheet) {
          const guides = "'/how-we-score', '/style.css',";
          edition.sw = replace(edition.sw, guides, guides + " '/" + name + "',");
        } else {
          edition.sw = replace(edition.sw, "'/" + line.style + "'", "'/" + name + "'");
        }
        line.style = name;
      }
    }
    const version = hash(app + names.app + source[guide] + (line.style === sheet ? '' : line.style));
    const old = edition.sw.match(/const name = prefix \+ '[a-f0-9]{16}';/)[0];
    edition.sw = replace(edition.sw, old, "const name = prefix + '" + version + "';");
  };
  let earlier;
  for (const delta of editions) {
    if (delta === '124-lovers-point.patch') earlier = structuredClone(current);
    await publish(delta, current);
  }
  // Only the names and files of the earlier line are kept, not its page or worker. They stand
  // before the files of 124-lovers-point, so the last file of each module is still the current one.
  const start = earlier.edition.staticFiles.length;
  for (const delta of beforeLoversPoint) await publish(delta, earlier);
  edition.staticFiles.splice(start, 0, ...earlier.edition.staticFiles.slice(start).filter(name => !edition.staticFiles.includes(name)));
  // The full fish descriptions now load with score details. Keep them in the offline shell.
  edition.html = replace(edition.html, '<link rel="modulepreload" href="' + edition.scope + 'catalog/art.js">\n', '');
  // Let guest pages pass queued thumbnails. Full-size images, charts and
  // the separate forecast request keep their default priority.
  edition.sw = replace(edition.sw, "fetch(scoped(path), {cache:", String.raw`fetch(scoped(path), {
        priority:/^\/art\/(coasts\/small|fish\/mini)\//.test(path)?'low':'auto',
        cache:`);
  // Both a refresh and Save can wait for the same forecast. The matching
  // reply resolves the pending save message in the selected language.
  edition.sw = replace(edition.sw, 'postMessage({region:id,saved:displayed,ready})',
    'postMessage({region:id,saved:displayed,ready,attempt:event.data.attempt})');
  // No chart opens without its closed areas, which come with the bottom survey.
  // Give them a small copy, for a chart whose survey fails to arrive.
  await mkdir(join(root,'maps'), {recursive:true});
  for (const file of edition.staticFiles.filter(f => /^maps\/[a-z-]+\.habitat\.json$/.test(f))) {
    const {id,step,exclusions} = JSON.parse(await read(new URL('../release/rebuild-a/client' + edition.scope + file, import.meta.url)));
    if (!exclusions?.rings?.length) throw Error('Recheck the closed areas in ' + file);
    const name = file.replace('.habitat.', '.closed.');
    await writeFile(join(root,name), JSON.stringify({id,missing:true,sources:[],step,exclusions,soft:[],rock:[]}), {flag:'wx'});
    edition.staticFiles.push(name);
  }
  // Two charts drew islands and Palos Verdes as water. The corrected ones get names of their own,
  // and the worker their digests, so it saves them with a trip.
  for (const id of ['san-pedro-orange-county','santa-barbara-channel']) {
    const name = 'maps/' + id + '-land.json', body = await readFile(new URL('./guest/' + name, import.meta.url));
    await writeFile(join(root,name), body, {flag:'wx'});
    edition.staticFiles.push(name);
    const old = '"/maps/' + id + '.json":';
    edition.sw = replace(edition.sw, old, '"/' + name + '":"' + createHash('sha256').update(body).digest('base64') + '",' + old);
  }
  edition.sw = replace(edition.sw, "'/maps/'+id+'.json'", "'/maps/'+id+(charts['/maps/'+id+'-land.json']?'-land':'')+'.json'");
  // The starter stands apart from the app, so it still runs when an app file is lost.
  // A page that arrived just before a release still asks for the one it names, so published starters stay.
  for (const published of ['slow-start.7fee980d46b0b7e7.js','slow-start.8738f4bd9e84a486.js','slow-start.1b35aaf10e3abd80.js','slow-start.a9ca1a8fb9c7b55c.js','slow-start.2ec8f5bb1c3e870e.js']) {
    await writeFile(join(root,published), await read(new URL('./guest/' + published, import.meta.url)), {flag:'wx'});
    edition.staticFiles.push(published);
  }
  const starter = (await transform(await read(new URL('./guest/slow-start.js', import.meta.url)), {target:'es2022',charset:'utf8',minify:true,legalComments:'inline'})).code;
  const starterName = 'slow-start.' + hash(starter) + '.js';
  await writeFile(join(root,starterName), starter, {flag:'wx'});
  edition.staticFiles.push(starterName);
  const appTag = '<script type="module" src="' + edition.scope + active(edition,'app') + '"';
  edition.html = replace(edition.html, appTag, '<script async src="' + edition.scope + starterName + '"></script>\n' + appTag);
  // The linked Trip can request its data without a round trip for this file.
  // Pin the reviewed reader. A new reader needs a new decision about inlining it.
  const reader = await read(join(root, active(edition,'reads')));
  if (createHash('sha256').update(reader).digest('hex') !== 'f0853e284beabab7fa05da20577eaf061f929572e85443bda2e882f5ca4bd1c7')
    throw Error('Recheck the linked Trip reader');
  const code = '{' + reader + '}'; // Keep its module variables local to the block.
  edition.tripReader = {code, digest:createHash('sha256').update(code).digest('base64')};
  // Inline the loading rules, including the no-motion and retry states.
  // This frozen sheet contains no visitor data. Keep the full Trip sheet on
  // its own URL for caching and for older tabs.
  const savedCSS = await read(join(root,'style.a32f401c39fb0cba.css'));
  if (hash(savedCSS) !== 'a32f401c39fb0cba') throw Error('Unexpected source for the loading screen');
  const rules = (first, stop) => {
    const start = savedCSS.indexOf(first), end = savedCSS.indexOf(stop, start);
    if (start < 0 || end <= start) throw Error('Missing loading styles for ' + first);
    return savedCSS.slice(start, end);
  };
  const splash = rules('@font-face{', '.arrival{') +
    rules('.primary,.circle,.bare{', '.bare,.circle{') +
    rules('@media(min-width:760px){:root{', '.shell,.welcome{') + '}' +
    rules('.splash:not(:has(', '@media(prefers-reduced-motion:reduce)') +
    // The :has() exclusions on the loading state outrank a plain .splash rule.
    '@media(prefers-reduced-motion:reduce){#root .splash::after,#root .splash p::after{animation:none}}';
  if (splash.includes('<')) throw Error('Unexpected markup in the loading styles');
  // Authorize precisely these bytes. Never allow arbitrary inline style elements.
  const digest = createHash('sha256').update(splash).digest('base64');
  const policy = 'Content-Security-Policy', styles = "style-src-elem 'self'";
  edition.security[policy] = replace(edition.security[policy], styles + ';', styles + " 'sha256-" + digest + "';");
  const full = edition.scope + current.style;
  edition.html = replace(edition.html, '<link rel="stylesheet" href="' + full + '">',
    '<style>' + splash + '</style>\n<link rel="preload" href="' + full + '" as="style">');
  const shellPin = "'/how-we-score', '/style.css',";
  edition.sw = replace(edition.sw, shellPin, shellPin + " '/" + starterName + "',");
  if (current.tripLogFiles) edition.sw = replace(edition.sw,shellPin,
    shellPin + current.tripLogFiles.map(name => " '/" + name + "',").join(''));
  // A phone with bars but no data waits half a minute on a dead request. Give the
  // whole document three seconds, then open the saved copy. The network still comes
  // first, so a connected launch honors a rollback. Never abort the request: that
  // would cut off a page that is still arriving, and without a copy it keeps waiting.
  edition.sw = replace(edition.sw, `    event.respondWith(fetch(req,{cache:'no-store'}).catch(async()=>
      (await (await caches.open(name)).match(scope)) || new Response('Offline',{status:503})));`,
`    event.respondWith((async()=>{
      const live=fetch(req,{cache:'no-store'}).then(async response=>{
        if(response.type==='basic' && response.ok)await response.clone().arrayBuffer();
        return response;
      });
      live.catch(()=>{});
      const saved=await caches.open(name).then(cache=>cache.match(scope)).catch(()=>undefined);
      if(!saved)return live.catch(()=>new Response('Offline',{status:503}));
      let timer;
      const late=new Promise(resolve=>{timer=setTimeout(resolve,3000);});
      const response=await Promise.race([live,late]).catch(()=>undefined);
      clearTimeout(timer);
      return response || saved;
    })());`);
  edition.sw = quickWorker(keepSavedWarnings(edition.sw, coastalList(source['day.js'])), replace);
  // Keep the large directory and estimates out of the Trip install. Like a visited guide,
  // each module can reopen from the current scoped cache after use.
  const paths = optional.map(id => {
    const name = active(edition, id);
    if (!name) throw Error('Missing overlay ' + id);
    return "'/" + name + "'";
  });
  if (current.relief) paths.push("'/" + current.relief + "'");
  const lists = "shell.push('/species',";
  edition.sw = replace(edition.sw, lists, 'const overlays=new Set(['+paths.join(',')+']);\n'
    + 'const hashed = /^\\/(?!highlights\\.).*[.-][0-9a-f]{16}\\.(js|css)$/;\n'+lists);
  edition.sw = replace(edition.sw, 'if (!shell.includes(path) && !regional.test(path)',
    'if (!shell.includes(path) && !overlays.has(path) && !regional.test(path)');

  // Until the next worker takes over, this one also serves the page of a newer
  // release. The same text as the app source, public/sw.js.
  edition.sw = replace(edition.sw, '!speciesPage.test(path)) return;', `!speciesPage.test(path)) {
    // A page from another release asks for that release's scripts.
    if (hashed.test(path))
      event.respondWith(caches.match(scoped(path)).catch(()=>undefined).then(hit=>hit || fetch(req)));
    return;
  }`);
  const svg = "if(path.endsWith('.svg'))";
  edition.sw = replace(edition.sw, svg,
    "if(overlays.has(path))return type==='application/javascript' || type==='text/javascript';\n  "+svg);
  // Guides are no-store documents, also included in the versioned shell.
  await writeFile(join(root,guide), source[guide]);
  await writeFile(entry, 'export default ' + JSON.stringify(edition) + ';\n');
  return {entryText:current.entryText};
}
