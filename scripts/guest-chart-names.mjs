// The original release is immutable. Generate a small update on the verified
// output of attachGuest so saved trips stay under the same registration.
import {createHash} from 'node:crypto';
import {readFile, writeFile} from 'node:fs/promises';
import {join} from 'node:path';

const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const moduleName = (id, body) => id + '.' + sha(body).slice(0, 16) + '.js';

function edit(text, before, after) {
  if (text.split(before).length !== 2) throw Error('Recheck guest chart source');
  return text.replace(before, () => after);
}

export async function addChartNames(dist) {
  const file = join(dist, 'server/edition.mjs');
  const data = (await readFile(file, 'utf8')).match(/^export default (.*);\n?$/);
  if (!data) throw Error('Check guest edition format');
  const edition = JSON.parse(data[1]);
  if (!/^\/rebuild-a\/[0-9a-f]{20}\/$/.test(edition.scope)) throw Error('Unknown guest scope');
  const root = join(dist, 'client', edition.scope);
  const ids = ['app', 'views', 'map', 'spots'];
  const [app, views, map, spots] = await Promise.all(
    ids.map(id => readFile(join(root, id + '.js'), 'utf8'))
  );

  // Keep the rendered text as the accessible name in both clock layouts.
  // Descriptions retain the expanded time, phase and full spot information.
  const time = edit(views,
    "  const timeLabel=[shortDay(r.start),windowLabel(ctx.slot)+' PT',phase,warning && 'Check marine notice'].filter(Boolean).join(' · ');",
    "  // Let the rendered hours name the button, even when a narrow layout abbreviates them.\n  const timeLabel=[windowLabel(ctx.slot)+' PT',phase].filter(Boolean).join(' · ');");
  const described = edit(time,
    'aria-label="${timeLabel}"', 'aria-description="${timeLabel}"');
  const clock = edit(described,
    "        ${icon('down',14)}</button>",
    "        ${warning && html`<span class=\"sr\">Check marine notice</span>`}${icon('down',14)}</button>");
  const spotDetail = edit(spots,
    '  // The narrow layout can omit the repeated bottom type. Preserve the\n  // complete button name and any separately named feature.',
    '  // Let the visible number, place and score name the button. Keep the full\n  // description even when the narrow layout omits the repeated bottom type.');
  const pins = edit(spotDetail,
    'aria-label="Spot ${i+1},', 'aria-description="Spot ${i+1},');

  // Stop on drift in the reviewed label changes or their import graph.
  const fingerprint = sha(JSON.stringify([app, clock, map, pins]));
  if (fingerprint !== '163d51a851e3bd7fff31c833977b5f7ae3795731c804929dae08c25a98fdd413') {
    throw Error('Unexpected guest chart modules');
  }
  const updated = {views: clock, spots: pins};
  const names = {views: moduleName('views', clock), spots: moduleName('spots', pins)};
  updated.map = edit(map, "'./spots.js'", "'./" + names.spots + "'");
  names.map = moduleName('map', updated.map);

  // A second window can receive the new page while the first still keeps
  // the old service worker active. Its offline cache has only the old lazy
  // modules. Activation retires that cache when the tabs close.
  const cache = edition.sw.match(/const name = prefix \+ '([0-9a-f]{16})';/);
  if (!cache || !edition.sw.includes("'sc-rebuild-'+scope+'-'")) throw Error('Check guest shell cache');
  const previous = 'sc-rebuild-' + edition.scope + '-' + cache[1];
  const loader = `async function loadChart() {
  try {
    if (navigator.serviceWorker?.controller && await caches.has('${previous}'))
      return (await Promise.all([import('./map.js'),import('./spots.js')]))[0];
  } catch { /* Storage disabled. Use the current chart. */ }
  return (await Promise.all([import('./${names.map}'),import('./${names.spots}')]))[0];
}`;
  const planner = edit(app, "import('./views.js')", "import('./" + names.views + "')");
  const onMap = edit(planner, "import('./map.js').then", "loadChart().then");
  const preload = edit(onMap, "import('./map.js'),import('./spots.js')", "loadChart()");
  updated.app = edit(preload, 'const planner=Promise.all([', loader + '\nconst planner=Promise.all([');
  names.app = moduleName('app', updated.app);

  // The existing preload, the offline shell and the imports must agree.
  for (const id of ids) {
    const name = names[id];
    if (id === 'app' || id === 'views') {
      edition.html = edit(edition.html, '/' + id + '.js"', '/' + name + '"');
    }
    edition.sw = edit(edition.sw, "'/" + id + ".js'", "'/" + name + "'");
    await writeFile(join(root, name), updated[id], {flag: 'wx'});
    edition.staticFiles.push(name);
  }
  const version = sha(updated.app).slice(0, 16);
  edition.sw = edit(edition.sw, cache[0], "const name = prefix + '" + version + "';");
  await writeFile(file, 'export default ' + JSON.stringify(edition) + ';\n');
}
