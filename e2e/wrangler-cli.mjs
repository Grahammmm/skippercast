import {copyFileSync, existsSync, mkdirSync, readFileSync} from 'node:fs';
import {resolve} from 'node:path';

// A fresh CI runner has no npx install. Resolve the pinned CLI and its whole
// dependency tree once from the existing lock, then use it for every local
// command. npm ci only owns the disposable fixture directory, never the
// deployment tools or the web project's node_modules. Keep warm local npx runs.
export function browserWrangler({root, state, pin, ci, run}) {
  if (!ci) return {cli: ['npx', '--yes', pin], worker: ['npx', '--yes', '--package', pin, '--', process.execPath]};

  const tools = resolve(state, 'cli');
  mkdirSync(tools, {recursive: true});
  for (const file of ['package.json', 'package-lock.json'])
    copyFileSync(resolve(root, 'scripts/deploy-tools', file), resolve(tools, file));
  run('npm', ['ci', '--prefix', tools, '--ignore-scripts', '--no-audit', '--no-fund']);

  const pkg = resolve(tools, 'node_modules/wrangler');
  const manifest = JSON.parse(readFileSync(resolve(pkg, 'package.json'), 'utf8'));
  const bin = resolve(tools, 'node_modules/.bin');
  const cli = resolve(pkg, 'bin/wrangler.js');
  if (manifest.name + '@' + manifest.version !== pin || !existsSync(cli) || !existsSync(resolve(bin, 'wrangler')))
    throw Error('Missing or mismatched browser-test CLI, expected ' + pin);
  // The Worker already checks the version next to the first matching bin on PATH.
  return {cli: [process.execPath, cli], worker: [process.execPath], bin};
}
