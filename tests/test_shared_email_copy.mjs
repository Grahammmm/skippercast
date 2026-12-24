// server/shared/ is a copy, unchanged, of the company's email module and of the removal log it imports (business-2027, commit
// 472275d98819660a0461f695ab65a2a55db198a1). Nobody edits it here: a fault is mended there and the files are copied again, with new sums.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readdirSync, readFileSync} from 'node:fs';
import test from 'node:test';

const root = new URL('../', import.meta.url);
const SUMS = {
  'server/shared/email/0001_email.sql': '09aed7a18e70f942f3328f609ba5b8b89ebf45ddfd5fdede161c9242a37dfbd8',
  'server/shared/email/postmark.ts': '42824576726044d52d6fb437563990146a408468d2d66918d2f57a0f5b6e28c0',
  'server/shared/email/restore.ts': 'c41aba0d8eb42dca262f1f41a44bc8e9efa9513adc3dc7cf3c1e811d0af828b9',
  'server/shared/email/send.ts': '835a072201e89f95fe3780a8bf0bfd6a51b305381b814ecc9a287b0e4f034cef',
  'server/shared/email/status.ts': 'cf36a563c4b8d1b29b79f87fc4e54aca2af41a96066a1efc8307a088e2a6f7c8',
  'server/shared/email/unsubscribe.ts': '1b1742b759f7a23e497fe8274aada39b23a096362015094115be8dbee941a219',
  'server/shared/removals/removals.ts': '382e5c0e51e86e7fc2cae97807f1cca0a425eb2e618999f01fca1cdb465e702c',
  'tests/fixtures/shared-email/fake-postmark.ts': '44c43eb74ae4e62dacf9914fe335873120c15bdbbc694f6f7a341d3ebcc18bb0',
};

test('the copied email module is the one that was reviewed, file for file', () => {
  const files = ['server/shared/', 'tests/fixtures/shared-email/'].flatMap(folder => readdirSync(new URL(folder, root), {recursive: true, withFileTypes: true})
    .filter(entry => entry.isFile()).map(entry => `${entry.parentPath}/${entry.name}`.replaceAll('//', '/').slice(root.pathname.length)));
  assert.deepEqual(files.sort(), Object.keys(SUMS).sort());
  for (const [file, sum] of Object.entries(SUMS)) assert.equal(createHash('sha256').update(readFileSync(new URL(file, root))).digest('hex'), sum, `${file} was changed here`);
});
