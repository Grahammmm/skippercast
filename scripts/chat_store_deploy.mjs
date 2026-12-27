#!/usr/bin/env node
// Release Chat's storage Worker (release/chat/store.json) before the site.
// It has no public address. Cloudflare refuses a site version that points at a
// missing Worker, so this one has to exist first. See docs/cloudflare.md.
// Usage: node scripts/chat_store_deploy.mjs   (needs WRANGLER and the deploy credentials)
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {liveVersion} from './worker_versions.mjs';

const root = new URL('../release/chat/', import.meta.url);
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const {CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID, GITHUB_RUN_ID, WRANGLER} = process.env;

// One digest for the settings and every module, so an edited copy never ships.
function reviewed() {
  const {files} = JSON.parse(readFileSync(new URL('source.json', root), 'utf8'));
  for (const [name, digest] of Object.entries(files)) {
    if (sha256(readFileSync(new URL(name, root))) !== digest) throw Error(`release/chat/${name} differs from source.json`);
  }
  return sha256(JSON.stringify(files));
}

function wrangler(...args) {
  try {
    return execFileSync(WRANGLER, [...args, '--config', fileURLToPath(new URL('store.json', root))],
      {encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 60000, killSignal: 'SIGKILL'});
  } catch (error) {
    // Name the command and Cloudflare's code. Never forward Wrangler's own output.
    const code = /\[code: (\d+)\]/.exec(`${error.stderr ?? ''}${error.stdout ?? ''}`)?.[1];
    throw Object.assign(Error(`wrangler ${args.join(' ').split(' --')[0]} failed (Cloudflare code ${code ?? 'unknown'})`), {code});
  }
}

function list(what) {
  const text = wrangler(what, 'list', '--json');
  // JSON.parse would quote the text in its own message.
  try { return JSON.parse(text); } catch { throw Error(`wrangler ${what} list did not answer with JSON`); }
}

// The digest in the live version's message, '' when it has none, or null before the first release.
function live() {
  let deployments;
  try {
    deployments = list('deployments');
  } catch (error) {
    // Only "this Worker does not exist" means a first release. Anything else stops.
    if (error.code === '10007') return null;
    throw error;
  }
  const id = liveVersion(deployments);
  const version = id && list('versions').find(v => v.id === id);
  if (!version) throw Error('Cannot tell which Chat storage version is live');
  return /^chat-store ([0-9a-f]{64}) /.exec(version.annotations?.['workers/message'] ?? '')?.[1] ?? '';
}

try {
  const digest = reviewed();
  if (!CLOUDFLARE_API_TOKEN || !CLOUDFLARE_ACCOUNT_ID) {
    console.log('Cloudflare is not configured; Chat storage was not released.');
  } else if (live() === digest) {
    // A new version would restart the storage for nothing.
    console.log(`Chat storage ${digest.slice(0, 12)} is already live.`);
  } else {
    wrangler('deploy', '--message', `chat-store ${digest} run ${GITHUB_RUN_ID ?? 'local'}`);
    if (live() !== digest) throw Error('Cloudflare does not report the new Chat storage version live');
    console.log(`Chat storage ${digest.slice(0, 12)} is live.`);
  }
} catch (error) {
  console.log(`::error title=Chat storage not released::${error.message}`);
  process.exitCode = 1;
}
