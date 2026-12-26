// Item 432 (G09-T38 lát 1): /admin/speaking/grading over GET /admin/speaking/mock-queue.
import assert from 'node:assert/strict';
import test, { describe } from 'node:test';

import { examOptions, mockReviewDeskHref, normalizeMockQueue, queueRows, waitedText } from '../lib/admin-speaking-queue-model.mjs';

const EXAM_A = { id: 'e-a', title: 'Mock tháng 12' };
const EXAM_B = { id: 'e-b', title: 'Mock lớp tối' };
const item = (over = {}) => ({
  sitting_id: 's-1', exam: EXAM_A, name: 'Lan', cohort: { id: 'c-1', name: 'Lớp Tue–Thu' },
  submitted_at: '2026-12-21T17:30:00Z', waited_hours: 27, overdue: true, flags: [], claimed_by: null, ...over,
});

describe('normalizeMockQueue', () => {
  test('admin payload: every exam, thresholds read', () => {
    const queue = normalizeMockQueue({ items: [item(), item({ sitting_id: 's-2', exam: EXAM_B, overdue: false, claimed_by: { id: 'u-9', name: 'Andy' } })], overdue_hours: 24 });
    assert.equal(queue.overdueHours, 24);
    assert.equal(queue.dropped, 0);
    assert.deepEqual(queue.items.map((i) => [i.sittingId, i.exam.id, i.exam.title, i.overdue, i.claimedBy?.name ?? null]), [
      ['s-1', 'e-a', 'Mock tháng 12', true, null],
      ['s-2', 'e-b', 'Mock lớp tối', false, 'Andy'],
    ]);
  });

  test('teacher payload: one class, thresholds unreadable → overdue null and no threshold', () => {
    const queue = normalizeMockQueue({ items: [item({ overdue: null, cohort: null })], overdue_hours: null });
    assert.equal(queue.overdueHours, null);
    assert.equal(queue.items[0].overdue, null);
    assert.equal(queue.items[0].cohort, null);
  });

  test('rows without sitting or exam id are dropped and counted; foreign shapes are null', () => {
    const queue = normalizeMockQueue({ items: [item(), item({ sitting_id: '' }), item({ exam: null })], overdue_hours: 24 });
    assert.equal(queue.items.length, 1);
    assert.equal(queue.dropped, 2);
    assert.equal(normalizeMockQueue([]), null);
    assert.equal(normalizeMockQueue({ items: 'x' }), null);
    assert.equal(normalizeMockQueue(null), null);
  });
});

test('waitedText', () => {
  assert.equal(waitedText(0), 'Dưới 1 giờ');
  assert.equal(waitedText(5), '5 giờ');
  assert.equal(waitedText(24), '1 ngày');
  assert.equal(waitedText(27), '1 ngày 3 giờ');
  assert.equal(waitedText(null), null);
  assert.equal(waitedText(-1), null);
});

describe('queueRows', () => {
  const { items } = normalizeMockQueue({ items: [item(), item({ sitting_id: 's-2', overdue: null, claimed_by: { id: 'u-9', name: 'Andy' }, cohort: null })], overdue_hours: 24 });

  test('admin rows link the review desk on that sitting, VN time, chip only when overdue is true', () => {
    const rows = queueRows(items, { canOpen: true });
    assert.equal(rows[0].href, '/admin/mock-reviews?mock_exam_id=e-a&sitting_id=s-1');
    assert.equal(rows[0].submitted, '00:30, 22/12/2026');
    assert.equal(rows[0].waited, '1 ngày 3 giờ');
    assert.equal(rows[0].overdue, true);
    assert.equal(rows[0].claimedBy, 'Chưa ai nhận');
    assert.equal(rows[0].cohort, 'Lớp Tue–Thu');
    assert.equal(rows[1].overdue, false);
    assert.equal(rows[1].claimedBy, 'Andy');
    assert.equal(rows[1].cohort, '—');
  });

  test('a teacher gets the rows without a link', () => {
    assert.deepEqual(queueRows(items, { canOpen: false }).map((r) => r.href), [null, null]);
  });
});

test('examOptions lists each exam once in first-seen order; desk href encodes ids', () => {
  const { items } = normalizeMockQueue({ items: [item({ exam: EXAM_B }), item({ sitting_id: 's-2' }), item({ sitting_id: 's-3', exam: EXAM_B })], overdue_hours: 24 });
  assert.deepEqual(examOptions(items), [{ id: 'e-b', title: 'Mock lớp tối' }, { id: 'e-a', title: 'Mock tháng 12' }]);
  assert.equal(mockReviewDeskHref('a b', 's&1'), '/admin/mock-reviews?mock_exam_id=a+b&sitting_id=s%261');
});
