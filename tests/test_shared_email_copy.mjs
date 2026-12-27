// server/shared/ is a copy, unchanged, of the company's email module and of the removal log it imports (business-2027, commit
// 4180f96213a671a4f2e107d6d2b839cc61fdd161). Nobody edits it here: a fault is mended there and the files are copied again, with new sums.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readdirSync, readFileSync} from 'node:fs';
import test from 'node:test';

const root = new URL('../', import.meta.url);
const SUMS = {
  'server/shared/email/0001_email.sql': '09aed7a18e70f942f3328f609ba5b8b89ebf45ddfd5fdede161c9242a37dfbd8',
  'server/shared/email/0002_lift.sql': '4f91f70655f5c80148faad42a1efebdfdca816b01ebcd159df8960de5446fc14',
  'server/shared/email/postmark.ts': 'd7fbfdf56a71fb39ecd0b80f2db50cd666b49527d02952ecc99e686638b36b45',
  'server/shared/email/restore.ts': '4c1fe995c4a9d20f6cf6847f229d57beabd1f3167e92cf944093e98c4ecb70e1',
  'server/shared/email/send.ts': '5ea2170f8d3d70776f58e9f6420186fc07f2b18ef8930cbdc18264929e0e7f76',
  'server/shared/email/status.ts': '8c67022e4f4bf9d2e486be4d87f3fa040bc880e7a5c343627f9a6c2482fec7e8',
  'server/shared/email/unsubscribe.ts': '1b5b331b85f2167e8a8f28ced8eef100bb1c1f7e1340469898f3833d46f2a091',
  'server/shared/removals/removals.ts': '382e5c0e51e86e7fc2cae97807f1cca0a425eb2e618999f01fca1cdb465e702c',
  'tests/fixtures/shared-email/fake-postmark.ts': '3308c694aafe0b9bfe89da09aa30f5a6fc832d3e103918760d36ca87c497763e',
};

test('the copied email module is the one that was reviewed, file for file', () => {
  const files = ['server/shared/', 'tests/fixtures/shared-email/'].flatMap(folder => readdirSync(new URL(folder, root), {recursive: true, withFileTypes: true})
    .filter(entry => entry.isFile()).map(entry => `${entry.parentPath}/${entry.name}`.replaceAll('//', '/').slice(root.pathname.length)));
  assert.deepEqual(files.sort(), Object.keys(SUMS).sort());
  for (const [file, sum] of Object.entries(SUMS)) assert.equal(createHash('sha256').update(readFileSync(new URL(file, root))).digest('hex'), sum, `${file} was changed here`);
});
