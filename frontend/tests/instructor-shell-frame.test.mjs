// ADMINIA-0074 FR-100, FR-101, FR-103, FR-104 (G09-T20 Đợt 1):
// instructor shell frame model & attention model without admin-only rows.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  INSTRUCTOR_ADMIN_SWITCH_TO,
  INSTRUCTOR_SWITCH_TO,
  instructorAttentionEndpoint,
  instructorCurrentHref,
  instructorGradingCount,
  instructorStaffNav,
  instructorSwitchTo,
  instructorTabFromSearch,
  instructorTabHref,
  parseAsInstructorScope,
} from '../lib/admin-frame-model.mjs';
import {
  INSTRUCTOR_QUEUE_ROWS,
  liveHref,
  normalizeAttention,
  summaryText,
  visibleRows,
} from '../lib/admin-todo-model.mjs';

describe('G09-T20 instructor frame model (FR-100..FR-104)', () => {
  it('builds 5 flat sidebar items with Writing + Speaking pending sum and preserves ?as_instructor=', () => {
    assert.equal(instructorGradingCount({ writing_review: 3, speaking_mock_pending: 2 }), 5);
    assert.equal(instructorGradingCount({ writing_review: 3, speaking_mock_pending: null }), null);
    assert.equal(instructorGradingCount({ writing_review: null, speaking_mock_pending: 2 }), null);
    assert.equal(instructorGradingCount({ writing_review: null, speaking_mock_pending: null }), null);

    const nav = instructorStaffNav({ writing_review: 4, speaking_mock_pending: 1 }, '?tab=classes&as_instructor=gv%20a');
    assert.equal(nav.length, 1);
    assert.equal(nav[0].label, undefined);
    assert.deepEqual(
      nav[0].items.map((i) => [i.label, i.href, i.count]),
      [
        ['Việc của tôi', '/instructor?tab=today&as_instructor=gv%20a', null],
        ['Lớp của tôi', '/instructor?tab=classes&as_instructor=gv%20a', null],
        ['Học viên', '/instructor?tab=students&as_instructor=gv%20a', null],
        ['Giao bài', '/instructor?tab=assign&as_instructor=gv%20a', null],
        ['Chấm và duyệt bài', '/instructor?tab=grading&as_instructor=gv%20a', 5],
      ],
    );
  });

  it('matches current sidebar entry for /instructor tabs, /instructor/grade, and /instructor/compare', () => {
    assert.equal(instructorTabFromSearch(''), 'today');
    assert.equal(instructorTabFromSearch('?tab=bogus'), 'today');
    assert.equal(instructorTabFromSearch('?tab=assign'), 'assign');
    assert.equal(instructorTabHref('students', '?tab=today&as_instructor=t1'), '/instructor?tab=students&as_instructor=t1');

    assert.equal(instructorCurrentHref('/instructor', ''), '/instructor?tab=today');
    assert.equal(instructorCurrentHref('/instructor', '?tab=classes&as_instructor=t1'), '/instructor?tab=classes&as_instructor=t1');
    assert.equal(instructorCurrentHref('/instructor/grade', '?essay_id=e1&as_instructor=t1'), '/instructor?tab=grading&as_instructor=t1');
    assert.equal(instructorCurrentHref('/instructor/compare', '?essay_id=e1'), '/instructor?tab=grading');
    assert.equal(instructorCurrentHref('/home', ''), null);
  });

  it('gates switchTo links by server role and fails closed on duplicate or empty as_instructor', () => {
    assert.deepEqual(instructorSwitchTo('instructor'), INSTRUCTOR_SWITCH_TO);
    assert.deepEqual(instructorSwitchTo('admin'), INSTRUCTOR_ADMIN_SWITCH_TO);
    assert.deepEqual(parseAsInstructorScope('?tab=today'), { ok: true, target: null, reason: null });
    assert.deepEqual(parseAsInstructorScope('?as_instructor=gv%201'), { ok: true, target: 'gv 1', reason: null });
    assert.deepEqual(parseAsInstructorScope('?as_instructor='), { ok: false, target: null, reason: 'empty' });
    assert.deepEqual(parseAsInstructorScope('?as_instructor=a&as_instructor=b'), { ok: false, target: null, reason: 'multiple' });
    assert.equal(instructorAttentionEndpoint('?tab=today'), '/instructor/attention');
    assert.equal(instructorAttentionEndpoint('?as_instructor=gv%2F1'), '/instructor/attention?as_instructor=gv%2F1');
    assert.equal(instructorAttentionEndpoint('?as_instructor='), null);
    assert.equal(instructorAttentionEndpoint('?as_instructor=a&as_instructor=b'), null);
  });

  it('normalizes GET /instructor/attention without ops_week and excludes admin-only queue rows (FR-104)', () => {
    const keys = INSTRUCTOR_QUEUE_ROWS.map((r) => r.key);
    assert.deepEqual(keys, [
      'writing_review',
      'speaking_mock_pending',
      'course_tests_awaiting_release',
      'assignments_overdue',
      'regrade_new',
      'care_due_today',
      'entitlements_expiring',
    ]);
    for (const adminKey of ['exams_today', 'enrollments_reported', 'incident_groups_open', 'feedback_open', 'classes_unmetered']) {
      assert.equal(keys.includes(adminKey), false);
    }

    const ok = (count, extra = {}) => ({ count, oldest_at: null, overdue: false, error: false, unavailable: false, ...extra });
    const data = normalizeAttention({
      queues: {
        writing_review: ok(2, { ai_failed: 0 }),
        speaking_mock_pending: ok(null, { unavailable: true }),
        course_tests_awaiting_release: ok(null, { unavailable: true }),
        assignments_overdue: ok(1),
        regrade_new: ok(0),
        care_due_today: ok(null, { unavailable: true }),
        entitlements_expiring: ok(null, { unavailable: true }),
      },
      classes_week: [],
      attention_learners: [],
      sources_failed: [],
      generated_at: '2026-12-03T07:00:00Z',
    }, { role: 'instructor' });

    assert.ok(data);
    assert.equal(data.ops, null);
    assert.equal(visibleRows(data, 'instructor').length, 7);
    assert.equal(summaryText(data, 'instructor'), '2 loại việc đang chờ, 4 nguồn chưa có dữ liệu');
    assert.equal(liveHref('/instructor?tab=classes', 'gv 1'), '/instructor?tab=classes&as_instructor=gv%201');

    const emptyKnownWithUnavailable = normalizeAttention({
      queues: {
        writing_review: ok(0, { ai_failed: 0 }),
        speaking_mock_pending: ok(null, { unavailable: true }),
        course_tests_awaiting_release: ok(null, { unavailable: true }),
        assignments_overdue: ok(0),
        regrade_new: ok(0),
        care_due_today: ok(null, { unavailable: true }),
        entitlements_expiring: ok(null, { unavailable: true }),
      },
      classes_week: [],
      attention_learners: [],
      sources_failed: [],
      generated_at: '2026-12-03T07:00:00Z',
    }, { role: 'instructor' });
    assert.ok(emptyKnownWithUnavailable);
    const summary = summaryText(emptyKnownWithUnavailable, 'instructor');
    assert.equal(summary.includes('Không còn việc nào đang chờ'), false);
    assert.equal(summary, 'Các mục đọc được đều trống, 4 nguồn chưa có dữ liệu');
  });
});
