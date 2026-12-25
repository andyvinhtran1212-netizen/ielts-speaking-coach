import test from 'node:test';
import assert from 'node:assert/strict';

import { summarizePartialBulkDeliverFailure } from '../lib/admin-writing-queue-model.mjs';

const page = (ids, overrides = {}) => ({
  rows: ids.map((id) => ({ id })),
  malformedCount: 0,
  total: ids.length,
  totalComplete: true,
  ...overrides,
});

test('reports exact count no longer in Chờ trả, keeps remaining selected, closes confirm, never says đã trả X bài', () => {
  const out = summarizePartialBulkDeliverFailure({
    requestedIds: ['e1', 'e2', 'e3'],
    reloadedPage: page(['e2', 'e3']),
    isReviewedView: true,
    isPageOne: true,
    errorText: '502 Bad Gateway',
  });
  assert.deepEqual(out.remainingIds, ['e2', 'e3']);
  assert.equal(out.closeConfirm, true);
  assert.match(out.text, /1 trong 3 bài không còn ở mục Chờ trả/);
  assert.match(out.text, /2 bài còn lại vẫn chọn sẵn/);
  assert.match(out.text, /502 Bad Gateway/);
  assert.doesNotMatch(out.text, /đã trả \d+ bài/i);
});

test('keeps original error and open confirm when zero essays left Chờ trả', () => {
  const out = summarizePartialBulkDeliverFailure({
    requestedIds: ['e1', 'e2'],
    reloadedPage: page(['e1', 'e2']),
    isReviewedView: true,
    isPageOne: true,
    errorText: 'Mất kết nối',
  });
  assert.equal(out.text, 'Mất kết nối');
  assert.equal(out.closeConfirm, false);
  assert.deepEqual(out.remainingIds, ['e1', 'e2']);
});

test('reports unknown outcome when queue reload fails', () => {
  const out = summarizePartialBulkDeliverFailure({
    requestedIds: ['e1', 'e2'],
    reloadedPage: null,
    isReviewedView: true,
    isPageOne: true,
    errorText: '500 Internal Error',
  });
  assert.equal(out.remainingIds, null);
  assert.equal(out.closeConfirm, true);
  assert.match(out.text, /Chưa rõ kết quả/);
  assert.match(out.text, /500 Internal Error/);
});

test('refuses to count when paginated, incomplete, malformed, or not in Chờ trả lane', () => {
  for (const args of [
    { reloadedPage: page(['e2'], { total: 50 }), isReviewedView: true, isPageOne: true },
    { reloadedPage: page(['e2'], { totalComplete: false }), isReviewedView: true, isPageOne: true },
    { reloadedPage: page(['e2'], { malformedCount: 1 }), isReviewedView: true, isPageOne: true },
    { reloadedPage: page(['e2']), isReviewedView: true, isPageOne: false },
    { reloadedPage: page(['e2']), isReviewedView: false, isPageOne: true },
  ]) {
    const out = summarizePartialBulkDeliverFailure({
      requestedIds: ['e1', 'e2'],
      errorText: 'Lỗi mạng',
      ...args,
    });
    assert.deepEqual(out.remainingIds, ['e2']);
    assert.equal(out.closeConfirm, true);
    assert.match(out.text, /chưa đếm được/);
    assert.match(out.text, /Lỗi mạng/);
  }
});
