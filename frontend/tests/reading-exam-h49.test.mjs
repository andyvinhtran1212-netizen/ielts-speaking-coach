// EXAMREAD-0067 H49: pure decisions behind the full-test gate and the automatic-submit retry limit.
import assert from 'node:assert/strict';
import test from 'node:test';

import { AUTO_SUBMIT_RETRY_LIMIT, isFullTestRoom, normalizeReadingBoot } from '../lib/reading-exam-controller.mjs';

test('FR-004: only the server test_type full opens the full-test room', () => {
  assert.equal(isFullTestRoom({ testType: 'full' }), true);
  assert.equal(isFullTestRoom({ testType: 'mini' }), false);
  assert.equal(isFullTestRoom({ testType: null }), false);
  assert.equal(isFullTestRoom({}), false);
  assert.equal(isFullTestRoom(), false);
});

test('FR-004: an embedded mock or an admin preview is never the full-test room', () => {
  assert.equal(isFullTestRoom({ testType: 'full', mockEmbed: true }), false);
  assert.equal(isFullTestRoom({ testType: 'full', adminPreview: true }), false);
});

test('FR-004: the boot payload keeps test_type for the room', () => {
  const boot = normalizeReadingBoot({ test: { test_id: 't1', test_type: 'full', passages: [], questions: [] }, in_progress: null });
  assert.equal(boot.test.test_type, 'full');
});

test('FR-010: an unconfirmed automatic submit is retried at most 3 times', () => {
  assert.equal(AUTO_SUBMIT_RETRY_LIMIT, 3);
});
