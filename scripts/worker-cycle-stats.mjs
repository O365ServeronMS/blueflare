#!/usr/bin/env node
// What the worker's sync cycles looked like over the last hours, from its container log: cycles and the
// gaps between them, each pass's durations, warning types; plus restarts, memory, /api/health and, once
// it runs, n8n's executions. For before/after comparisons of a worker change.
//
// Read-only: docker logs/inspect/stats, one GET, one read-only query of n8n's own SQLite. A deploy
// that recreates the worker discards its old log, so take the "before" right before it.
//
//   node scripts/worker-cycle-stats.mjs [--hours 48] [--compare OLD.json] [--out DIR]
//
// Writes <out>/worker-cycles-<ts>.json and .md (default out: ~/.claude/reports/blueflare).
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

// invalidate-catalog runs once in every cycle that is not cut short, in both modes, and always logs one of these.
const CYCLE = /^\[worker\] (?:resource invalidation changed=|no canonical changes;)/;
const CYCLES_PER_HOUR = 4;

export function percentile(sorted, p) {
  return sorted.length ? sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)] : null;
}
function summary(values) {
  const sorted = [...values].sort((a, b) => a - b);
  return { n: sorted.length, p50: percentile(sorted, 50), p95: percentile(sorted, 95), max: sorted.at(-1) ?? null };
}

/** A warning without its numbers, slugs and tail, so that repeats of one kind count together. */
const warningType = (line) => line
  .replace(/(detail|upsert) failed for \S+.*/, '$1 failed for …')
  .replace(/stale source \S+/, 'stale source …')
  .replace(/\{.*\}/, '{…}')
  .replace(/=\S+/g, '=…')
  .replace(/\d+/g, 'N')
  .slice(0, 100);

/** `out`, `err`: the two streams of `docker logs --timestamps`. */
export function analyzeLog(out, err) {
  const parse = (text) => text.split('\n').map((line) => line.match(/^(\S+Z) (.*)$/)).filter(Boolean).map(([, at, line]) => ({ at: Date.parse(at), line }));
  const all = [...parse(out), ...parse(err)].sort((a, b) => a.at - b.at);
  const cycles = all.filter(({ line }) => CYCLE.test(line)).map(({ at }) => at);
  const durations = {};
  for (const { line } of all) {
    const [, pass, ms] = line.match(/^\[worker\] ([a-z0-9 ]+?) [A-Za-z_]+=.*?\b(?:durationMs|ms)=(\d+)/) ?? [];
    if (pass) (durations[pass] ??= []).push(Number(ms));
  }
  const warnings = {};
  // A cycle without changes logs through console.warn: not a warning.
  for (const { line } of parse(err).filter((entry) => !CYCLE.test(entry.line) && entry.line.startsWith('['))) {
    warnings[warningType(line)] = (warnings[warningType(line)] ?? 0) + 1;
  }
  return {
    firstLineAt: all.length ? new Date(all[0].at).toISOString() : null,
    cycles: cycles.length,
    gapSeconds: summary(cycles.slice(1).map((at, index) => Math.round((at - cycles[index]) / 1000))),
    passes: Object.fromEntries(Object.entries(durations).sort().map(([pass, values]) => [pass, summary(values)])),
    warnings
  };
}

/** The acceptance rules of the n8n rollout: [ok, text]. */
export function compare(before, after) {
  const rows = [];
  const expected = after.hours * CYCLES_PER_HOUR;
  rows.push([Math.abs(after.cycles - expected) <= Math.max(1, expected * 0.05), `cycles ${after.cycles} in ${after.hours} h (expected ${Math.round(expected)} ± 5 %, before ${before.cycles} in ${before.hours} h)`]);
  for (const [pass, old] of Object.entries(before.passes)) {
    const now = after.passes[pass];
    if (!now) rows.push([null, `${pass}: no line (before n=${old.n})`]);
    else rows.push([now.p95 <= Math.max(old.p95 * 1.1, old.p95 + 1000), `${pass}: p95 ${old.p95} -> ${now.p95} ms`]);
  }
  const added = Object.keys(after.warnings).filter((type) => !(type in before.warnings));
  rows.push([added.length === 0, added.length ? 'new warning types: ' + added.join(' | ') : 'no new warning type']);
  rows.push([after.worker.restarts === 0, `worker restarts ${after.worker.restarts}`]);
  rows.push([after.health.status === 'ok', `api/health ${after.health.status}`]);
  rows.push([after.hostAvailableMiB >= 2048, `host MemAvailable ${after.hostAvailableMiB} MiB`]);
  if (after.n8n) {
    const total = Object.values(after.n8n.executions).reduce((sum, count) => sum + count, 0);
    const good = after.n8n.executions.success ?? 0;
    rows.push([total > 0 && good / total >= 0.99, `n8n executions success ${good} of ${total} (a skipped tick is a success)`]);
  }
  return rows;
}

function docker(args) {
  const result = spawnSync('docker', args, { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
  return result.status === 0 ? result : null;
}
const memory = (name) => docker(['stats', '--no-stream', '--format', '{{.MemUsage}}', name])?.stdout.trim() ?? null;

function n8nStats(sinceMs) {
  if (docker(['inspect', '--format', '{{.State.Running}}', 'blueflare-n8n'])?.stdout.trim() !== 'true') return null;
  const since = new Date(sinceMs).toISOString().replace('T', ' ').slice(0, 23); // as n8n stores it (UTC)
  const query = `const { DatabaseSync } = require('node:sqlite');
const db = new DatabaseSync('/home/node/.n8n/database.sqlite', { readOnly: true });
console.log(JSON.stringify(db.prepare('SELECT status, count(*) AS n FROM execution_entity WHERE "startedAt" >= ? GROUP BY status').all(process.argv[1])));`;
  const rows = docker(['exec', 'blueflare-n8n', 'node', '-e', query, since]);
  return { memory: memory('blueflare-n8n'), executions: rows ? Object.fromEntries(JSON.parse(rows.stdout).map((row) => [row.status, row.n])) : {} };
}

async function main(argv) {
  const args = { hours: 48, compare: null, out: path.join(homedir(), '.claude/reports/blueflare') };
  for (let i = 0; i < argv.length; i += 1) {
    const key = { '--hours': 'hours', '--compare': 'compare', '--out': 'out' }[argv[i]];
    if (!key || argv[i + 1] === undefined) {
      console.error('usage: node scripts/worker-cycle-stats.mjs [--hours 48] [--compare OLD.json] [--out DIR]');
      process.exit(2);
    }
    args[key] = argv[++i];
  }
  const now = Date.now();
  const log = docker(['logs', '--timestamps', '--since', new Date(now - args.hours * 3600000).toISOString(), 'blueflare-worker']);
  if (!log) throw new Error('docker logs blueflare-worker failed');
  const stats = analyzeLog(log.stdout, log.stderr);
  if (!stats.firstLineAt) throw new Error('the worker logged nothing in the last ' + args.hours + ' h');
  // A recreated worker has a shorter log than asked for: count from its first line.
  const [restarts, startedAt] = docker(['inspect', '--format', '{{.RestartCount}} {{.State.StartedAt}}', 'blueflare-worker']).stdout.trim().split(' ');
  const health = await fetch('http://127.0.0.1:3200/api/health', { signal: AbortSignal.timeout(10000) }).then((response) => response.json()).catch(() => ({}));
  const report = {
    at: new Date(now).toISOString(),
    hours: Math.round((now - Date.parse(stats.firstLineAt)) / 360000) / 10,
    ...stats,
    worker: { restarts: Number(restarts), startedAt, memory: memory('blueflare-worker') },
    health: { status: health.status ?? 'no answer', driver: health.worker?.heartbeat?.driver ?? 'internal' },
    hostAvailableMiB: Math.floor(Number(readFileSync('/proc/meminfo', 'utf8').match(/MemAvailable:\s+(\d+)/)[1]) / 1024),
    n8n: n8nStats(now - args.hours * 3600000)
  };

  const lines = [
    `# Worker cycles, ${report.hours} h to ${report.at}`, '',
    `- cycles ${report.cycles}; gap p50/p95/max ${report.gapSeconds.p50}/${report.gapSeconds.p95}/${report.gapSeconds.max} s; driver ${report.health.driver}`,
    `- worker restarts ${report.worker.restarts} (up since ${report.worker.startedAt}), memory ${report.worker.memory}; host available ${report.hostAvailableMiB} MiB; api/health ${report.health.status}`,
    `- n8n: ${report.n8n ? `memory ${report.n8n.memory}, executions ${JSON.stringify(report.n8n.executions)}` : 'not running'}`, '',
    '| Pass | n | p50 ms | p95 ms | max ms |', '| --- | --- | --- | --- | --- |',
    ...Object.entries(report.passes).map(([pass, s]) => `| ${pass} | ${s.n} | ${s.p50} | ${s.p95} | ${s.max} |`), '',
    '| Warning type | n |', '| --- | --- |',
    ...Object.entries(report.warnings).sort((a, b) => b[1] - a[1]).map(([type, n]) => `| ${type.replaceAll('|', '\\|')} | ${n} |`)
  ];
  if (args.compare) {
    lines.push('', `## Against ${path.basename(args.compare)}`, '',
      ...compare(JSON.parse(readFileSync(args.compare, 'utf8')), report).map(([ok, text]) => `- ${ok === null ? 'note' : ok ? 'ok' : '**CHECK**'} ${text}`));
  }
  mkdirSync(args.out, { recursive: true });
  const file = path.join(args.out, 'worker-cycles-' + report.at.replace(/[-:]/g, '').slice(0, 15));
  writeFileSync(file + '.json', JSON.stringify(report, null, 2) + '\n');
  writeFileSync(file + '.md', lines.join('\n') + '\n');
  console.log(lines.join('\n') + '\n\n' + file + '.json');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main(process.argv.slice(2));
