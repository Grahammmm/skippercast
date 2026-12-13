// A launcher and a worker with separate lifetimes, like npx and e2e/worker.mjs.
// No HTTP listener or local database needed. Both time out even on a failing test.
import {spawn} from 'node:child_process';
import {existsSync, writeFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';

setTimeout(() => process.exit(2), 8000);
if (process.argv[2] === 'measure') {
  const {withStartupServer} = await import('../../scripts/measure_startup.mjs');
  await withStartupServer({directory: process.argv[3], port: '9876'}, () => new Promise(() => {}));
} else if (process.argv[2] === 'worker') {
  process.on('SIGTERM', () => {
    writeFileSync('worker.stopped', String(process.pid));
    process.exit(0);
  });
  writeFileSync('worker.started', String(process.pid));
} else {
  spawn(process.execPath, [fileURLToPath(import.meta.url), 'worker'], {stdio: 'ignore'});
  process.on('SIGTERM', () => process.exit(0));
  if (existsSync('exit-early')) setInterval(() => {
    if (existsSync('worker.started')) process.exit(1);
  }, 10);
}
