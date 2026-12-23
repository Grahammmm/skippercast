#!/usr/bin/env node
// Write the small forecast files of the trip checks (server/trip-feed.ts) beside the whole ones, in a published tree.
//   node scripts/trip_feeds.mjs <tree>
// Run it as the last step that writes the tree: a small file names the exact bytes of the whole one it was made of, and the Worker
// uses it only while those are published. A region whose files can't be made loses its small ones, and its trips are checked
// from the whole file. That is announced, and it never holds back the publication (exit 0).
import {createHash} from 'node:crypto';
import {existsSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {TRIP_FEED_VERSION, smallDaily, smallForecast, smallName} from '../server/trip-feed.ts';

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
/** Which whole file of a region has small ones, and how they are made: name to content. */
const MADE = {
  'intelligence.json': (whole, of) => {
    const {head, points} = smallForecast(whole, of, sha256);
    return [...[...points].map(([id, hours]) => [smallName('intelligence.json', id), hours]), [smallName('intelligence.json'), head]];
  },
  // Two shapes share this name: the daily feed has the season rules, the live readings of the other tree don't.
  'latest.json': (whole, of) => whole.regulations ? [[smallName('latest.json'), smallDaily(whole, of)]] : [],
};

function current(folder, name, of) {
  try {
    const head = JSON.parse(readFileSync(join(folder, smallName(name)), 'utf8'));
    return head.version === TRIP_FEED_VERSION && head.of === of && Object.keys(head.parts ?? {}).every(id => existsSync(join(folder, smallName(name, id))));
  } catch { return false; }
}

/** Every region of the tree; returns how many small files were written and which regions have none. */
export function writeTripFeeds(root) {
  const out = {written: 0, failed: []}, regions = join(root, 'regions');
  for (const entry of existsSync(regions) ? readdirSync(regions, {withFileTypes: true}) : []) {
    if (!entry.isDirectory()) continue;
    const folder = join(regions, entry.name);
    for (const [name, make] of Object.entries(MADE)) {
      const bytes = existsSync(join(folder, name)) ? readFileSync(join(folder, name)) : null, of = bytes && sha256(bytes);
      if (of && current(folder, name, of)) continue;
      // The old ones go first, also those of a point that is gone.
      const stem = smallName(name).replace(/\.json$/, '');
      for (const old of readdirSync(folder)) if (old === stem + '.json' || old.startsWith(stem + '-') && old.endsWith('.json')) rmSync(join(folder, old));
      if (!bytes) continue;
      try {
        for (const [file, value] of make(JSON.parse(bytes.toString('utf8')), of)) {
          writeFileSync(join(folder, file + '.tmp'), JSON.stringify(value) + '\n');
          renameSync(join(folder, file + '.tmp'), join(folder, file));
          out.written++;
        }
      } catch (error) { out.failed.push(`${entry.name}/${name}: ${String(error.message).slice(0, 200)}`); }
    }
  }
  return out;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv.length !== 3) { console.error('usage: trip_feeds.mjs <tree>'); process.exit(2); }
  const {written, failed} = writeTripFeeds(process.argv[2]);
  for (const reason of failed) console.log(`::warning title=Small trip forecast::${reason}; trips there are checked from the whole file`);
  console.log(`Small trip forecast files written: ${written}`);
}
