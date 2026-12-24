// Stand-in worker for scripts/n8n-smoke.sh: the real phase list, cycle session and control server
// (backend/src, mounted at /backend/src) around passes that do nothing, so no database, cache or
// provider is involved. Every third cycle one pass fails, as a caught error does. Prints one JSON line per
// answered request.
import diagnostics from 'node:diagnostics_channel';
import { createWorkerCycles } from '/backend/src/workerCycle.js';
import { runN8nOrchestrator } from '/backend/src/workerControl.js';
import { createWorkerPhases } from '/backend/src/workerPhases.js';

diagnostics.subscribe('http.server.response.finish', ({ request, response }) => {
  console.log(JSON.stringify({ call: request.method + ' ' + request.url.replace(/[0-9a-f-]{36}/, '<id>'), status: response.statusCode }));
});

const on = new Proxy({}, { get: (_, key) => (/Mode$/.test(key) ? 'apply' : /Ms$/.test(key) ? 0 : true) });
const config = new Proxy({ syncProviders: ['nguonc', 'kkphim'], mdblistApiKeys: ['none'] }, { get: (own, key) => own[key] ?? on[key] });
const slow = Number(process.env.SMOKE_PASS_MS || 200);
const pass = async () => { await new Promise((resolve) => setTimeout(resolve, slow)); return { slugs: ['smoke'], stats: { checked: 1 } }; };
let summaries = 0;
const passes = new Proxy({
  'review-summaries': async () => { await pass(); return (summaries += 1) % 3 ? {} : { stats: { checked: 8, error: 8, aiError: 'smoke failure' } }; },
  head: async () => ({ imported: 1, failed: 0, skipped: 0, changedSlugs: ['smoke-head'] }),
  backfill: async () => []
}, { get: (own, key) => own[key] ?? pass });

let tail = Promise.resolve();
const lock = { run: (work) => { const run = tail.then(work); tail = run.catch(() => {}); return run; } };
const controller = new AbortController();
for (const name of ['SIGTERM', 'SIGINT']) process.once(name, () => controller.abort());
const isStopping = () => controller.signal.aborted;
const invalidate = async () => {};
const buildSnapshot = async () => {};
const phases = createWorkerPhases({
  config, headProviders: [{ name: 'nguonc' }, { name: 'kkphim' }], passes, isStopping, aiLoopEnabled: () => false, invalidateForSlugs: invalidate, buildSnapshot
});
const cycles = createWorkerCycles({ phases, lock, invalidate, buildSnapshot, isStopping, deadlineMs: 2100000, idleMs: 300000 });
await runN8nOrchestrator({
  cycles, phases, initialize: async () => {}, writeHeartbeat: async () => {}, intervalMs: 900000,
  token: process.env.WORKER_CONTROL_TOKEN, host: process.env.WORKER_CONTROL_HOST, port: 3300, signal: controller.signal
});
