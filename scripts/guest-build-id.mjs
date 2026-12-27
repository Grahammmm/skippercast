// Let the guest app count towards the client build id. The id is stamped into the pages, sw.js, precache.json and the
// Worker before the guest app is attached, and the attachment checks those very bytes. So make the guest app once in a
// temporary folder, take the digest of what a browser can get from it, and attach it to the real build afterwards.
import {createHash} from 'node:crypto';
import {copyFile, mkdir, mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {dirname, join} from 'node:path';
import {attachGuest, inputs, sha256} from '../release/rebuild-a/attach-guest.mjs';
import {addChartNames} from './guest-chart-names.mjs';
import {addGuestEditions} from './guest-editions.mjs';
import {addGuestBrand} from './guest-brand.mjs';
import {addGuestBoats} from './guest-boats.mjs';
import {addGuestChat} from './guest-chat.mjs';
import {packLaunch} from './guest-worker.mjs';
import {listGuestFiles} from './guest-files.mjs';

/** Every step from the reviewed kit to the guest app as published. */
export async function addGuest(dist, made) {
  await attachGuest(dist, made);
  await addChartNames(dist);
  await addGuestEditions(dist);
  await addGuestBrand(dist);
  await addGuestBoats(dist);
  await addGuestChat(dist);
  await packLaunch(dist);
  await listGuestFiles(dist);
}

/**
 * SHA-256 of the guest app in `dist` as a browser can get it: its page, its service worker and every listed file, by
 * name and bytes. Server code and the art for link pictures are not in it. Throws when a listed file is missing.
 */
export async function guestDigest(dist) {
  const {scope, html, sw, staticFiles} = JSON.parse((await readFile(join(dist, 'server/edition.mjs'), 'utf8')).match(/^export default (.*);\n?$/)[1]);
  if (!/^\/rebuild-a\/[0-9a-f]{20}\/$/.test(scope) || !html || !sw || !staticFiles?.length) throw Error('Incomplete guest edition');
  const listed = new Set(staticFiles);
  if (listed.size !== staticFiles.length) throw Error('Guest file listed twice');
  for (const [, name] of html.matchAll(/(?:src|href)="\/rebuild-a\/[0-9a-f]{20}\/([^"?#]+\.(?:js|css))"/g))
    if (!listed.has(name)) throw Error('Guest page names an unlisted file ' + name);
  const hash = createHash('sha256').update(JSON.stringify([scope, html, sw]));
  // A name without a dot is a page, stored as NAME.html (worker/front-door.mjs).
  for (const name of [...listed].sort())
    hash.update(JSON.stringify([name, sha256(await readFile(join(dist, 'client', scope, name.includes('.') ? name : name + '.html')))]));
  return hash.digest('hex');
}

/** The digest of the guest app that belongs to the site in `client`, which has no build id yet and is left as it is. */
export async function stagedGuestDigest(client, add = addGuest) {
  const stage = await mkdtemp(join(tmpdir(), 'guest-id-'));
  try {
    for (const name of [...inputs, 'sw.js']) {
      await mkdir(dirname(join(stage, 'client', name)), {recursive: true});
      await copyFile(join(client, name), join(stage, 'client', name));
    }
    // These two do not exist yet. Nothing in the guest app comes from them.
    await mkdir(join(stage, 'server'));
    for (const name of ['client/precache.json', 'server/index.js']) await writeFile(join(stage, name), '');
    const made = {'client/precache.json': sha256(''), 'server/index.js': sha256(''), 'client/sw.js': sha256(await readFile(join(client, 'sw.js')))};
    await add(stage, made);
    return await guestDigest(stage);
  } finally { await rm(stage, {recursive: true, force: true}); }
}
