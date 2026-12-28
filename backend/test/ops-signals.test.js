import assert from 'node:assert/strict';
import test from 'node:test';
import { BACKUP_MAX_AGE_MS, backupDetail, createOpsWatch } from '../src/opsSignals.js';

const T0 = Date.parse('2026-12-28T00:00:00Z');
const HOUR = 60 * 60 * 1000;
const GIB = 1024 ** 3;
const ok = (at) => ({ value: { status: 'ok', last_success_at: new Date(at).toISOString() } });

test('backup: fresh, late, failed, off, paused and never reported', () => {
  const detail = (state, startedAt = T0) => backupDetail(state, T0, startedAt);
  assert.equal(detail(ok(T0 - 25 * HOUR)), null);
  assert.equal(detail(ok(T0 - 30 * HOUR)), 'bản gần nhất đã 30 giờ');
  assert.match(detail({ value: { status: 'failed', error: 'offsite upload failed', last_success_at: new Date(T0).toISOString() } }), /hỏng: offsite upload failed/);
  assert.equal(detail({ value: { status: 'off' } }), undefined, 'never configured');
  assert.equal(detail({ value: { status: 'paused', last_success_at: new Date(T0 - 99 * HOUR).toISOString() } }), undefined, 'switched off on purpose');
  assert.match(detail({ value: { status: 'off', last_success_at: new Date(T0 - 99 * HOUR).toISOString() } }), /99 giờ/, 'the keys went missing');
  assert.equal(detail(undefined), null, 'the worker just started');
  assert.match(detail(undefined, T0 - BACKUP_MAX_AGE_MS - 1), /chưa có bản nào/);
});

test('watch: one signal per check; a check that cannot be read says nothing', async () => {
  const watch = (free, state) => createOpsWatch({
    now: () => T0, logger: { warn() {} },
    readDisk: async () => (free === null ? Promise.reject(new Error('x')) : { bavail: free / 4096, bsize: 4096 }),
    db: { query: async () => (state === null ? Promise.reject(new Error('down')) : { rows: state ? [state] : [] }) }
  })();
  const brief = (signals) => signals.map(({ key, failed, after }) => [key, failed, after]);
  assert.deepEqual(brief(await watch(7 * GIB, ok(T0))), [['disk', false, 1], ['backup', false, 1]]);
  const [disk] = await watch(3.5 * GIB, ok(T0));
  assert.deepEqual([disk.failed, disk.detail], [true, 'chỉ còn 3.5 GB trống']);
  assert.deepEqual(brief(await watch(null, { value: { status: 'paused' } })), []);
  assert.deepEqual(brief(await watch(7 * GIB, null)), [['disk', false, 1]]);
});
