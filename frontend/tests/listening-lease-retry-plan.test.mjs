// LISTENLEASE-0105 (H108): what the room does after the first lease request fails.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { INITIAL_LEASE_RETRY_DELAYS_MS, planInitialLeaseRetry } from '../lib/listening-write-lease.mjs';

test('a transient failure backs off with a cap and then gives up', () => {
  const err = Object.assign(new Error('x'), { status: 503 });
  assert.deepEqual(INITIAL_LEASE_RETRY_DELAYS_MS, [3000, 6000, 12000, 24000, 30000]);
  assert.deepEqual(planInitialLeaseRetry(err, 1), { action: 'wait', delayMs: 3000 });
  assert.deepEqual(planInitialLeaseRetry(err, 5), { action: 'wait', delayMs: 30000 });
  assert.deepEqual(planInitialLeaseRetry(err, 6), { action: 'exhausted' });
});

test('offline waits for the online event; final answers stop with a reason', () => {
  assert.deepEqual(planInitialLeaseRetry(new TypeError('offline'), 1, false), { action: 'wait-online' });
  assert.deepEqual(planInitialLeaseRetry({ status: 410 }, 1), { action: 'stop', kind: 'closed' });
  assert.deepEqual(planInitialLeaseRetry({ status: 422 }, 1), { action: 'stop', kind: 'closed' });
  assert.deepEqual(planInitialLeaseRetry({ status: 409, detail: { reason: 'lease_lost' } }, 1), { action: 'stop', kind: 'tab' });
  assert.deepEqual(planInitialLeaseRetry({ status: 403 }, 1), { action: 'stop', kind: 'other' });
  assert.deepEqual(planInitialLeaseRetry({ status: 404 }, 1), { action: 'stop', kind: 'other' });
});
