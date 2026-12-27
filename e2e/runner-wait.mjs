// How long this machine kept the browser waiting for a processor (AGE-6431, F29).
// Runs as a worker thread so that reading the figures does not hold up the test it is measuring. Linux keeps, for every
// thread, the time it was ready to run but had to queue. An idle browser that waits for an answer or a timer does not
// queue, so time a page wastes is never counted here. Without /proc (macOS, Windows) every figure is 0 and nothing is excused.
import {readdirSync, readFileSync} from 'node:fs';
import {parentPort, workerData} from 'node:worker_threads';

/** @type {Map<string, {file: string, last: number | null}>} */
const threads = new Map();
/** @type {{ts: number, ms: number}[]} */
const samples = [];
let ticks = 0, done = false;

// Only the threads a first frame passes through: each process's main thread, its network and message threads, and the two
// that put a frame together. The thread that slows the processor on purpose always queues, so it must stay out.
const matters = /^(Chrome_(Child)?IO|Compositor$|VizCompositor)/;
/** @param {string} pid */
function find(pid, children = true) {
  try {
    for (const tid of readdirSync(`/proc/${pid}/task`)) {
      const dir = `/proc/${pid}/task/${tid}`;
      if (!threads.has(tid) && (tid === pid || (children && matters.test(readFileSync(`${dir}/comm`, 'utf8'))))) threads.set(tid, {file: `${dir}/schedstat`, last: null});
      if (children) for (const child of readFileSync(`${dir}/children`, 'utf8').split(' ')) if (child.trim()) find(child.trim());
    }
  } catch { /* the thread has ended, or there is no /proc */ }
}

function sample() {
  if (ticks++ % 20 === 0) { find(String(workerData.browser)); find(String(process.pid), false); }
  let ms = 0;
  const ts = Number(process.hrtime.bigint() / 1000n);   // microseconds on the clock the browser's trace uses
  for (const [tid, thread] of threads) try {
    const queued = Number(readFileSync(thread.file, 'utf8').split(' ')[1]) / 1e6;
    // Threads queue side by side, so the longest wait counts, not the sum.
    if (thread.last !== null) ms = Math.max(ms, queued - thread.last);
    thread.last = queued;
  } catch { threads.delete(tid); }
  samples.push({ts, ms});
  if (done) parentPort?.postMessage(samples); else setTimeout(sample, 10);
}
parentPort?.on('message', () => { done = true; });
sample();
parentPort?.postMessage('ready');
