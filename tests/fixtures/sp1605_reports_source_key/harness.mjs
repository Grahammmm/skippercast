// Full real Reports, loader and section modules; only App's UI host and the
// Reports useEffect scheduler are injected. No copied product algorithm.
import {build} from 'esbuild';
import {mkdtemp} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {pathToFileURL, fileURLToPath} from 'node:url';
import {rendererPlugins} from '../../helpers/esbuild-url.mjs';
const ROOT = fileURLToPath(new URL('../../../', import.meta.url));
// Two synthetic regions, each with its own daily evidence feed (K-17: the charter file these tests used is gone).
export const A = 'synthetic-a', B = 'synthetic-b';
export const feedOf = region => `/feeds/data/regions/${region}/latest.json`;
export function evidence(label, region) {
  const now = Date.now();
  return {schema_version: 1, region_id: region, generated_at: new Date(now - 3_600_000).toISOString(), health: {status: 'ok'},
    catch_probability: null, bite_score: null, sources: {}, reports: [{date: new Date(now - 2 * 86_400_000).toISOString().slice(0, 10), boat: label,
      port: 'Synthetic Port', source_url: 'https://reports.example/synthetic',
      catches: [{species: 'lingcod', label: 'Lingcod', count: 6}, {species: 'halibut', label: 'California halibut', count: 1}]}]};
}
export const response = value => new Response(JSON.stringify(value));
export function transport(calls = []) {
  return async url => {
    calls.push(String(url));
    if (url === feedOf(A)) return response(evidence('Synthetic A', A));
    if (url === feedOf(B)) return response(evidence('Synthetic B', B));
    if (String(url).startsWith('/feeds/')) return new Response('unavailable', {status: 503});
    throw new Error(`Unadmitted fixture URL: ${url}`);
  };
}
export async function load() {
  const out = join(await mkdtemp(join(tmpdir(), 'sp1605-module-')), 'entry.mjs');
  await build({entryPoints: [join(ROOT, 'tests/fixtures/sp1605_reports_source_key/entry.ts')],
    bundle: true, format: 'esm', platform: 'node', outfile: out, logLevel: 'silent',
    jsx: 'automatic', jsxImportSource: 'preact', plugins: [
      {name: 'sp1605-offline-ui-host', setup(b) {
        b.onResolve({filter: /(App\.tsx|region-info\.ts)$/}, args => args.importer.endsWith('/Reports.tsx') || args.importer.endsWith('/entry.ts')
          ? {path: 'app-host', namespace: 'sp1605'} : undefined);
        b.onResolve({filter: /^preact\/hooks$/}, args => args.importer.endsWith('/Reports.tsx')
          ? {path: join(ROOT, 'tests/fixtures/sp1605_reports_source_key/effects.ts')} : undefined);
        b.onLoad({filter: /.*/, namespace: 'sp1605'}, () => ({contents:
          "import {signal} from '@preact/signals'; export const regionInfo = signal(null);", resolveDir: ROOT}));
      }}, ...rendererPlugins]});
  return import(pathToFileURL(out).href);
}
export const labels = m => m.reportsData.peek()?.data.evidence?.rows?.map(r => r.boat) ?? null;
export const flush = () => new Promise(resolve => setImmediate(resolve));
