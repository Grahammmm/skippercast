#!/usr/bin/env node
// Fish Brain FB06 PR-C (specs/work-flow/work/SKIPPERCAST/fb06-habitat-footprints-1208.md, AGE-2296; DESIGN-BRAIN.md
// "Sizing target, not a benchmark"): time the spot and week answers on the committed public fixtures only (the frozen day
// and week, the public place index, the habitat index, a synthetic rules table and a synthetic local surf check). No
// request, profile or trace of anyone's use is read. Reports, per answer kind: place-windows checked, warm p50/p95 wall
// and CPU with and without the neutral cache, cold p50/p95 (a fresh node process: imports plus one week answer), and the
// peak incremental heap over the warm runs, against the targets <100 ms warm, <500 ms p95, <16 MiB.
//
//   node scripts/advisor/time-fish-brain.mjs [--reps 200] [--cold 10] [--json]
//
// Early, unproven: a sizing check of this machine and this fixture set, not a benchmark of the live worker.
import {readFileSync} from 'node:fs';
import {execFileSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {cpus} from 'node:os';

const t0 = performance.now();
const read = p => JSON.parse(readFileSync(new URL(`../../${p}`, import.meta.url)));
const INDEX = read('catalog/advisor/fish-brain-spots.json');
const DAY = read('catalog/advisor/fish-brain-day.json');
const WEEK = read('catalog/advisor/fish-brain-week.json');
const HABITAT = read('catalog/advisor/fish-brain-habitat.json');
const {evaluateSpot} = await import('../../server/advisor/fish-brain-spot.ts');
const {weekWindow} = await import('../../server/advisor/fish-brain-week.ts');
const {SPOT_PRESETS} = await import('../../server/advisor/fish-brain-spot-card.ts');
const {ExposureCache} = await import('../../server/advisor/fish-brain-cache.ts');

// Synthetic public fixtures: every preset species checked open, and a 2 ft local surf bound for each shore place.
const RULES = [...new Set(SPOT_PRESETS.flatMap(p => p.request.species))].map(species => ({species, checked: DAY.date}));
const SURF = Object.fromEntries([...new Set(INDEX.shore.map(s => s.habitat_id))].map(place => [place, {source: 'synthetic timing fixture',
  issued_at: DAY.issued_at, hours: Object.values(WEEK.dates).flatMap(d => Object.values(d.points ?? {}).flatMap(p => p.hours.map(h => ({t: h.t, max_ft: 2}))))}]));

const kinds = SPOT_PRESETS.flatMap(p => {
  const {date: _d, ...trip} = p.request;
  return [
    {id: `${p.id}:day`, run: cache => evaluateSpot(p.request, {index: INDEX, day: DAY, rules: RULES, local_surf: SURF, habitat: HABITAT, cache})},
    {id: `${p.id}:week`, run: cache => weekWindow(trip, null, {week: WEEK, index: INDEX, rules: RULES, local_surf: SURF, habitat: HABITAT, cache})},
  ];
});
const checked = r => r.search ? r.search.checked : r.days.reduce((n, d) => n + (d.result?.search?.checked ?? 0), 0);

if (process.argv.includes('--cold-child')) {
  kinds.find(k => k.id === 'cayucos-beach:week').run(undefined);
  process.stdout.write(String(performance.now() - t0));
  process.exit(0);
}

const arg = (name, def) => { const i = process.argv.indexOf(name); return i > 0 ? Number(process.argv[i + 1]) : def; };
const REPS = arg('--reps', 200), COLD = arg('--cold', 10);
const pct = (xs, p) => { const s = [...xs].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.ceil(p / 100 * s.length) - 1)]; };
const r2 = x => Math.round(x * 100) / 100;

function time(run) {
  const wall = [], cpu = [];
  for (let i = 0; i < REPS; i++) {
    const c = process.cpuUsage(), w = performance.now();
    run();
    wall.push(performance.now() - w);
    const d = process.cpuUsage(c);
    cpu.push((d.user + d.system) / 1000);
  }
  return {p50: r2(pct(wall, 50)), p95: r2(pct(wall, 95)), cpu_p50: r2(pct(cpu, 50)), cpu_p95: r2(pct(cpu, 95))};
}

globalThis.gc?.();
const base = process.memoryUsage().heapUsed;
let peak = 0;
const rows = kinds.map(k => {
  const cache = new ExposureCache();
  for (let i = 0; i < 5; i++) { k.run(undefined); k.run(cache); }   // warm the JIT and the cache
  const result = k.run(cache);
  const plain = time(() => k.run(undefined));
  const cached = time(() => { k.run(cache); peak = Math.max(peak, process.memoryUsage().heapUsed - base); });
  return {kind: k.id, decision: result.decision ?? (result.best ? 'go' : 'none'), place_windows: checked(result), cache_entries: cache.size, plain, cached};
});

const self = fileURLToPath(import.meta.url);
const cold = Array.from({length: COLD}, () => Number(execFileSync(process.execPath, [self, '--cold-child'], {encoding: 'utf8'})));
const out = {
  label: 'early, unproven', fixtures: {day: DAY.version, week: WEEK.version, spots: INDEX.version, habitat: HABITAT.version, rules: 'synthetic', local_surf: 'synthetic'},
  machine: {node: process.version, cpu: cpus()[0]?.model ?? 'unknown', cores: cpus().length}, reps: REPS,
  targets: {warm_ms: 100, p95_ms: 500, heap_mib: 16},
  rows, cold_ms: {runs: COLD, p50: r2(pct(cold, 50)), p95: r2(pct(cold, 95))}, peak_heap_mib: r2(peak / 2 ** 20),
};
const warmMax = Math.max(...rows.map(r => r.cached.p95));
out.meets = {warm: warmMax < out.targets.warm_ms, p95: Math.max(warmMax, out.cold_ms.p95) < out.targets.p95_ms, heap: out.peak_heap_mib < out.targets.heap_mib};

if (process.argv.includes('--json')) console.log(JSON.stringify(out, null, 2));
else {
  console.log(`Fish Brain timing (${out.label}; public fixtures; ${out.machine.node}, ${out.machine.cpu}; ${REPS} reps)`);
  console.log('kind | decision | place-windows | cache entries | plain p50/p95 ms | cached p50/p95 ms | cached CPU p50/p95 ms');
  for (const r of rows) console.log(`${r.kind} | ${r.decision} | ${r.place_windows} | ${r.cache_entries} | ${r.plain.p50}/${r.plain.p95} | ${r.cached.p50}/${r.cached.p95} | ${r.cached.cpu_p50}/${r.cached.cpu_p95}`);
  console.log(`cold (fresh process, imports + one week answer): p50 ${out.cold_ms.p50} ms, p95 ${out.cold_ms.p95} ms over ${COLD} runs`);
  console.log(`peak incremental heap during cached runs: ${out.peak_heap_mib} MiB`);
  console.log(`targets: warm <100 ms ${out.meets.warm ? 'met' : 'NOT met'}; p95 <500 ms ${out.meets.p95 ? 'met' : 'NOT met'}; <16 MiB ${out.meets.heap ? 'met' : 'NOT met'}`);
}
