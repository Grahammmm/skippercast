// A stand-in for the R2 bucket that holds the feed releases: strong reads, and writes that depend on what is there (onlyIf), as R2 has them.
// `before(action, key)` runs before every call and may wait or throw. Not a test file itself.
import {createHash} from 'node:crypto';

export const sha256 = data => createHash('sha256').update(data).digest('hex');
const etagOf = bytes => createHash('md5').update(bytes).digest('hex');

export function feedStore(objects = new Map(), before = async () => {}) {
  const object = (key, bytes) => ({key, size: bytes.length, etag: etagOf(bytes), httpEtag: `"${etagOf(bytes)}"`, text: async () => bytes.toString(), json: async () => JSON.parse(bytes.toString()),
    arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.length), get body() { return new Response(bytes).body; }});
  return {
    objects,
    /** The same bucket, seen by somebody else. */
    as: other => feedStore(objects, other),
    async get(key) { await before('get', key); const bytes = objects.get(key); return bytes ? object(key, bytes) : null; },
    async head(key) { await before('head', key); const bytes = objects.get(key); return bytes ? object(key, bytes) : null; },
    async put(key, value, {onlyIf} = {}) {
      await before('put', key);
      const there = objects.get(key);
      if (onlyIf instanceof Headers ? onlyIf.get('If-None-Match') === '*' && there : onlyIf && (!there || etagOf(there) !== onlyIf.etagMatches)) return null;
      const bytes = Buffer.from(value);
      objects.set(key, bytes);
      return object(key, bytes);
    },
  };
}

/** Put a release there as a host does, without making it live: every file under its hash, then the list. Returns its generation. */
export function upload(objects, prefix, files, runs) {
  const list = {};
  for (const [name, content] of Object.entries(runs ? {...files, 'model-runs.json': JSON.stringify({schema_version: 1, runs})} : files)) {
    list[name] = sha256(content);
    objects.set(`${prefix}/.r2-objects/${list[name]}`, Buffer.from(content));
  }
  const text = JSON.stringify({files: list, schema_version: 1}), generation = sha256(text);
  objects.set(`${prefix}/.r2-releases/${generation}.json`, Buffer.from(text));
  return generation;
}
export const pointerKey = prefix => `${prefix}/.r2-current.json`;
export const live = (objects, prefix) => { const bytes = objects.get(pointerKey(prefix)); return bytes ? JSON.parse(bytes.toString()) : null; };
/** What GitHub's build left behind: a live release whose pointer names no lease. */
export function goLive(objects, prefix, generation) { objects.set(pointerKey(prefix), Buffer.from(JSON.stringify({schema_version: 1, generation}))); return generation; }
