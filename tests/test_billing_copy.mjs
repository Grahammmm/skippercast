// The billing module is a copy that nobody edits here: server/billing/COPY.md names its commit and the checksum of every file.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFileSync, readdirSync} from 'node:fs';
import test from 'node:test';

const root = new URL('../', import.meta.url), read = path => readFileSync(new URL(path, root));

test('every file of the billing module is the one that was copied', () => {
  const note = String(read('server/billing/COPY.md')), lines = [...note.matchAll(/^([0-9a-f]{64}) {2}(\S+)$/gm)].map(([, sum, path]) => ({sum, path}));
  assert.match(note, /`[0-9a-f]{40}`/, 'the full commit');
  assert.equal(lines.length, 6);
  for (const {sum, path} of lines) assert.equal(createHash('sha256').update(read(path)).digest('hex'), sum, `${path} was changed here: change the original and copy it again`);
  const here = readdirSync(new URL('server/billing/', root)).filter(name => name !== 'COPY.md').map(name => 'server/billing/' + name).sort();
  assert.deepEqual(here, lines.map(line => line.path).filter(path => path.startsWith('server/billing/')).sort(), 'and nothing stands beside them');
});
