/**
 * What the worker's alerts watch besides the cycle: free disk space and the age of the offsite backup, which
 * infra/backup/backup.sh reports in ops_state. Read at the end of every cycle; a check that cannot be read says
 * nothing (a dead database already fails the cycle).
 */
import { statfs } from 'node:fs/promises';
import { pool } from './db.js';

const GIB = 1024 ** 3;
const HOUR_MS = 60 * 60 * 1000;
// `docker compose build` of one deploy needs about 2 GiB, and postgres stops on a full disk.
export const DISK_FREE_MIN_BYTES = 4 * GIB;
// The backup runs every 24 h.
export const BACKUP_MAX_AGE_MS = 26 * HOUR_MS;

/** The container's root is on the host's disk, so this is the free space every service shares. */
async function diskSignal(readDisk) {
  const { bavail, bsize } = await readDisk('/');
  const free = bavail * bsize;
  return { key: 'disk', name: 'Dung lượng đĩa', after: 1, detail: free < DISK_FREE_MIN_BYTES ? 'chỉ còn ' + (free / GIB).toFixed(1) + ' GB trống' : null };
}

/** `state`: { value: { status: 'ok'|'failed'|'off', error?, last_success_at? } } or undefined (never reported). */
export function backupDetail(state, now, startedAt) {
  const { status, error, last_success_at: lastSuccessAt } = state?.value ?? {};
  if (status === 'off' && !lastSuccessAt) return undefined;
  if (status === 'paused') return undefined; // BACKUP_ENABLED=false: a decision, not a fault
  if (status === 'failed') return 'lần chạy gần nhất hỏng: ' + (error || 'không rõ lý do');
  const since = lastSuccessAt ? Date.parse(lastSuccessAt) : startedAt;
  if (now - since <= BACKUP_MAX_AGE_MS) return null;
  return lastSuccessAt ? 'bản gần nhất đã ' + Math.round((now - since) / HOUR_MS) + ' giờ' : 'chưa có bản nào được ghi nhận';
}

/** `() => signals` for createAlerts({ watch }). */
export function createOpsWatch({ db = pool, readDisk = statfs, now = Date.now, logger = console } = {}) {
  const startedAt = now();
  async function backupSignal() {
    const state = (await db.query("SELECT value FROM ops_state WHERE key='backup'")).rows[0];
    const detail = backupDetail(state, now(), startedAt);
    return detail === undefined ? null : { key: 'backup', name: 'Sao lưu cơ sở dữ liệu', after: 1, detail };
  }
  return async function watch() {
    const checks = await Promise.allSettled([diskSignal(readDisk), backupSignal()]);
    for (const { reason } of checks) if (reason) logger.warn('[worker] alert check failed', reason.message);
    return checks.map(({ value }) => value).filter(Boolean).map((signal) => ({ ...signal, failed: signal.detail !== null }));
  };
}
