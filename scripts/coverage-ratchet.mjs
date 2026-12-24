#!/usr/bin/env node
// Coverage ratchet: line coverage may not drop by more than TOLERANCE points, in total or per file.
//
//   node scripts/coverage-ratchet.mjs check  [--sides a,b] [--since <epoch ms>]   compare this run with the baseline
//   node scripts/coverage-ratchet.mjs update [--sides a,b] [--since <epoch ms>] [--allow-drop]
//
// Inputs are the json-summary reports of this run (REPORTS): the fast tier writes `backend` (c8) and
// `frontend` (vitest --coverage), the full tier `worker-cycle` (c8 over the spawned worker, src/worker*.js
// only). A missing summary, or one older than --since (the run start), is skipped with a notice, so
// `verify.sh --changed` can skip a side; --sides limits the command to the sides a tier measures.
// The baseline is coverage-baseline.json at the repo root:
//   { "backend": { "total": 71.2, "files": { "backend/src/cache.js": 23.1, ... } }, "frontend": { ... } }
// `update` only ever raises a number unless --allow-drop; commit the baseline only after two
// consecutive runs produced identical summaries.
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const TOLERANCE = 0.5;
/** Side -> its package directory and the directory of its coverage-summary.json. */
export const REPORTS = Object.freeze({
  backend: { dir: 'backend', reports: 'backend/coverage' },
  frontend: { dir: 'frontend', reports: 'frontend/coverage' },
  'worker-cycle': { dir: 'backend', reports: 'backend/coverage/worker-cycle' }
});
export const SIDES = Object.freeze(Object.keys(REPORTS));

const round = (value) => Math.round(value * 100) / 100;

function linePct(entry) {
  const pct = entry?.lines?.pct;
  return typeof pct === 'number' && Number.isFinite(pct) ? round(pct) : null;
}

/**
 * istanbul json-summary -> { total, files: { repoRelativePath: pct } }. Absolute keys are made
 * relative to `root`; relative keys are taken as relative to `sideDir` (the package directory).
 * Files without measurable lines ("Unknown") are left out.
 */
export function normalizeSummary(summary, { root, sideDir }) {
  const files = {};
  for (const [key, entry] of Object.entries(summary || {})) {
    if (key === 'total') continue;
    const pct = linePct(entry);
    if (pct === null) continue;
    const absolute = path.isAbsolute(key) ? key : path.join(sideDir, key);
    files[path.relative(root, absolute).split(path.sep).join('/')] = pct;
  }
  const sorted = Object.fromEntries(Object.entries(files).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
  return { total: linePct(summary?.total) ?? 0, files: sorted };
}

/** Compare one side. Fails on a drop > tolerance of the total or of a file present in both. */
export function compareSide(name, baseline, current, tolerance = TOLERANCE) {
  const failures = [];
  const newFiles = [];
  const drop = (before, after) => round(before - after) > tolerance;
  if (drop(baseline.total, current.total)) {
    failures.push(name + ' total ' + baseline.total + '% -> ' + current.total + '% (-' + round(baseline.total - current.total) + ' pt)');
  }
  for (const [file, pct] of Object.entries(current.files)) {
    if (!(file in baseline.files)) {
      newFiles.push(file + ' ' + pct + '%');
      continue;
    }
    if (drop(baseline.files[file], pct)) {
      failures.push(file + ' ' + baseline.files[file] + '% -> ' + pct + '% (-' + round(baseline.files[file] - pct) + ' pt)');
    }
  }
  return { failures, newFiles };
}

/**
 * New baseline side from the current numbers. Without allowDrop a number never goes down; a drop
 * beyond the tolerance is returned in `refused` so the caller can stop. Removed files disappear.
 */
export function raiseSide(baseline, current, { allowDrop = false, tolerance = TOLERANCE } = {}) {
  const refused = [];
  const keep = (before, after, label) => {
    if (allowDrop || before === undefined || after >= before) return after;
    if (round(before - after) > tolerance) refused.push(label + ' ' + before + '% -> ' + after + '%');
    return before;
  };
  const files = {};
  for (const [file, pct] of Object.entries(current.files)) files[file] = keep(baseline?.files?.[file], pct, file);
  return { side: { total: keep(baseline?.total, current.total, 'total'), files }, refused };
}

function parseArgs(argv) {
  const args = { command: argv[0], since: 0, allowDrop: false, root: null, sides: SIDES };
  for (let index = 1; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--since') args.since = Number(argv[++index]) || 0;
    else if (arg === '--allow-drop') args.allowDrop = true;
    else if (arg === '--root') args.root = argv[++index];
    else if (arg === '--sides') args.sides = String(argv[++index] || '').split(',');
    else throw new Error('unknown argument ' + arg);
  }
  if (!['check', 'update'].includes(args.command)) throw new Error('usage: coverage-ratchet.mjs check|update [--sides a,b] [--since ms] [--allow-drop]');
  for (const name of args.sides) if (!SIDES.includes(name)) throw new Error('unknown side ' + JSON.stringify(name));
  return args;
}

/** This run's summaries, `{ [side]: { total, files } }`, plus notices for skipped ones. */
export function loadCurrent(root, since, sides = SIDES) {
  const current = {};
  const notices = [];
  for (const name of sides) {
    const { dir, reports } = REPORTS[name];
    const file = path.join(root, reports, 'coverage-summary.json');
    if (!existsSync(file)) {
      notices.push(name + ': no coverage summary (' + path.relative(root, file) + '), skipped');
      continue;
    }
    if (since && statSync(file).mtimeMs < since) {
      notices.push(name + ': coverage summary is older than this run, skipped');
      continue;
    }
    current[name] = normalizeSummary(JSON.parse(readFileSync(file, 'utf8')), { root, sideDir: path.join(root, dir) });
  }
  return { current, notices };
}

export function main(argv, { root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'), log = console.log } = {}) {
  const args = parseArgs(argv);
  const repo = args.root || root;
  const baselineFile = path.join(repo, 'coverage-baseline.json');
  const { current, notices } = loadCurrent(repo, args.since, args.sides);
  for (const notice of notices) log('notice: ' + notice);
  const baseline = existsSync(baselineFile) ? JSON.parse(readFileSync(baselineFile, 'utf8')) : null;

  if (args.command === 'check') {
    if (!baseline) {
      log('notice: no coverage-baseline.json yet; nothing to compare (create it with `update`)');
      return 0;
    }
    let failed = false;
    for (const [name, side] of Object.entries(current)) {
      if (!baseline[name]) {
        log('notice: ' + name + ' is not in the baseline yet');
        continue;
      }
      const { failures, newFiles } = compareSide(name, baseline[name], side);
      log(name + ': total ' + side.total + '% (baseline ' + baseline[name].total + '%)');
      for (const file of newFiles) log('  new file (not compared): ' + file);
      for (const failure of failures) log('  DROP > ' + TOLERANCE + ' pt: ' + failure);
      if (failures.length) failed = true;
    }
    return failed ? 1 : 0;
  }

  const next = { ...(baseline || {}) };
  let refusedAny = false;
  for (const [name, side] of Object.entries(current)) {
    const { side: raised, refused } = raiseSide(baseline?.[name], side, { allowDrop: args.allowDrop });
    for (const line of refused) log('  refused drop (use --allow-drop): ' + name + ' ' + line);
    if (refused.length) refusedAny = true;
    next[name] = raised;
    log(name + ': total ' + raised.total + '%, ' + Object.keys(raised.files).length + ' files');
  }
  if (refusedAny) return 1;
  if (!Object.keys(current).length) {
    log('nothing to update: no fresh coverage summary');
    return 1;
  }
  const ordered = Object.fromEntries(SIDES.filter((name) => next[name]).map((name) => [name, next[name]]));
  writeFileSync(baselineFile, JSON.stringify(ordered, null, 2) + '\n');
  log('wrote ' + path.relative(repo, baselineFile));
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 2;
  }
}
