import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

// Call inside a test. Register cleanup before the first build, write or import can fail.
export async function testDirectory(test, prefix) {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  test.after(() => rm(dir, {recursive: true}));
  return dir;
}
