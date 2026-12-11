import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  assignmentAction,
  assignmentSubtitle,
  classOnTimeLabel,
  courseNeedsAction,
  sessionPrefixedTitle,
  nextDue,
  normalizeClassStartResponse,
  normalizeMyClassResponse,
  remainingLabel,
  rhythmDays,
  writingReviewCopy,
} from '../lib/my-class-model.mjs';

const assignment = (overrides = {}) => ({
  item_id: 'item-1',
  state: 'assigned',
  submitted_at: null,
  score: null,
  passed_at: null,
  writing_expected: false,
  is_late: false,
  is_missing: false,
  assignment: {
    id: 'assignment-1',
    title: 'Grammar 2',
    skill: 'course',
    instructions: 'Làm đủ các chặng',
    due_at: '2026-08-17T12:00:00+00:00',
    content_config: { lesson_no: 2, test_title: 'Danh từ và lượng từ' },
  },
  ...overrides,
});

const payload = (overrides = {}) => ({
  has_class: true,
  class: { id: 'class-1', name: 'TUE–FRI', course: { code: 'C1', name: 'IELTS Foundation' } },
  student: { full_name: 'An', student_code: 'S1' },
  assignments: [assignment()],
  lessons: [{
    id: 'lesson-1', title: 'Buổi 2', lesson_no: 2, lesson_date: '2026-08-16',
    body_md: '**Danh từ**', attachments: [{ label: 'Tài liệu', url: 'https://example.com/a.pdf' }],
  }],
  progress: { total: 1, submitted: 0, todo: 1, missing: 0, late: 0, on_time_pct: null },
  ...overrides,
});

test('opens only the canonical assigned Bxx route', () => {
  // LEARNERNAV-0062 FR-012: the new path and the pre-move backend path both
  // open the page at its new URL; anything else is refused.
  const correct = '/course/grammar-lesson?assignment_item=grammar-item';
  for (const sent of [correct, '/grammar-lessons/assigned?assignment_item=grammar-item']) {
    assert.deepEqual(normalizeClassStartResponse({ item_id: 'grammar-item', assignment_id: 'a', skill: 'grammar',
      grammar_lesson_path: sent }, 'grammar-item'), { kind: 'grammar-lesson', url: correct });
  }
  assert.equal(normalizeClassStartResponse({ item_id: 'grammar-item', assignment_id: 'a', skill: 'grammar',
    grammar_lesson_path: '/course/grammar-lesson?assignment_item=other-item' }, 'grammar-item'), null);
  assert.equal(normalizeClassStartResponse({ item_id: 'grammar-item', assignment_id: 'a', skill: 'grammar',
    grammar_lesson_path: 'https://other.example/bad' }, 'grammar-item'), null);
});

test('completed and expired-opened Bxx work remains reviewable from My Class', () => {
  const content = { assignmentType: 'grammar_lesson', grammarLessonId: 'M30-B04',
    grammarLessonTitle: 'Articles' };
  const row = { assignment: { skill: 'grammar', content }, state: 'opened',
    submittedAt: null, isMissing: true };
  assert.deepEqual(assignmentAction(row), { kind: 'review', label: 'Xem bài & chữa lỗi' });
  assert.deepEqual(assignmentAction({ ...row, submittedAt: '2026-10-01T10:00:00Z',
    isMissing: false }), { kind: 'review', label: 'Xem bài & chữa lỗi' });
});

describe('canonical My Class snapshot boundary', () => {
  test('accepts a complete snapshot and preserves server truth', () => {
    const result = normalizeMyClassResponse(payload());
    assert.equal(result.hasClass, true);
    assert.equal(result.assignments[0].assignment.content.lessonNo, 2);
    assert.equal(result.progress.todo, 1);
    assert.deepEqual(result.warnings, []);
  });

  test('preserves two active classes and attributes each task to its class', () => {
    const second = assignment({ item_id: 'item-2', assignment: {
      ...assignment().assignment, id: 'assignment-2', cohort_id: 'class-2',
      cohort_name: 'SAT–SUN',
    } });
    const first = assignment({ assignment: {
      ...assignment().assignment, cohort_id: 'class-1', cohort_name: 'TUE–FRI',
    } });
    const result = normalizeMyClassResponse(payload({
      classes: [
        { id: 'class-1', name: 'TUE–FRI', course: { code: 'C1', name: 'Foundation' } },
        { id: 'class-2', name: 'SAT–SUN', course: { code: 'C2', name: 'Speaking' } },
      ],
      assignments: [first, second],
      progress: { total: 2, submitted: 0, todo: 2, missing: 0, late: 0, on_time_pct: null },
    }));
    assert.deepEqual(result.classes.map((item) => item.id), ['class-1', 'class-2']);
    assert.deepEqual(result.assignments.map((item) => item.assignment.cohortName),
      ['TUE–FRI', 'SAT–SUN']);
  });

  test('no class is an ordinary state', () => {
    assert.deepEqual(normalizeMyClassResponse({ has_class: false }), { hasClass: false });
  });

  test('a summary/list disagreement hides summary numbers instead of lying', () => {
    const result = normalizeMyClassResponse(payload({
      progress: { total: 1, submitted: 1, todo: 0, missing: 0, late: 0, on_time_pct: 100 },
    }));
    assert.equal(result.progress, null);
    assert.ok(result.warnings.includes('progress_contract'));
    assert.equal(result.assignments.length, 1);
  });

  test('one malformed assignment fails the whole assignment block visibly', () => {
    const result = normalizeMyClassResponse(payload({ assignments: [assignment(), { title: 'broken' }] }));
    assert.equal(result.assignments, null);
    assert.equal(result.progress, null);
    assert.ok(result.warnings.includes('assignments_contract'));
  });

  test('contradictory server-derived assignment states fail the whole block', () => {
    for (const broken of [
      assignment({ submitted_at: '2026-08-16T10:00:00Z', is_missing: true }),
      assignment({ submitted_at: null, is_late: true }),
    ]) {
      const result = normalizeMyClassResponse(payload({ assignments: [broken] }));
      assert.equal(result.assignments, null);
      assert.equal(result.progress, null);
      assert.ok(result.warnings.includes('assignments_contract'));
    }
  });

  test('a backend-degraded assignment block stays unknown, never empty', () => {
    const result = normalizeMyClassResponse(payload({
      assignments: [], progress: null, degraded: ['assignments'],
    }));
    assert.equal(result.assignments, null);
    assert.equal(result.progress, null);
    assert.ok(result.warnings.includes('assignments'));
  });

  test('unsafe attachment schemes remain inert even if old data escaped the backend guard', () => {
    const result = normalizeMyClassResponse(payload({
      lessons: [{
        id: 'lesson-1', title: 'Buổi 2', lesson_no: 2, lesson_date: null, body_md: '',
        attachments: [{ label: 'Không an toàn', url: 'javascript:alert(1)' }],
      }],
    }));
    assert.equal(result.lessons[0].attachments[0].url, null);
  });

  test('missing or malformed top-level identity fails closed', () => {
    assert.equal(normalizeMyClassResponse({}), null);
    assert.equal(normalizeMyClassResponse({ has_class: 'yes' }), null);
  });
});

describe('deadline helpers', () => {
  test('countdown formats the server instant without inventing a local deadline', () => {
    assert.equal(remainingLabel((2 * 3600 + 14 * 60) * 1000), '2 giờ 14 phút');
    assert.equal(remainingLabel(40_005), '40 giây');
    assert.equal(remainingLabel(-1), '0 giây');
  });

  test('nearest due excludes submitted and server-classified missing work', () => {
    const result = normalizeMyClassResponse(payload({
      assignments: [
        assignment({ item_id: 'late', is_missing: true, assignment: { ...assignment().assignment, id: 'a-late', due_at: '2026-08-15T12:00:00Z' } }),
        assignment({ item_id: 'next', assignment: { ...assignment().assignment, id: 'a-next', due_at: '2026-08-17T12:00:00Z' } }),
      ],
      progress: { total: 2, submitted: 0, todo: 1, missing: 1, late: 0, on_time_pct: null },
    }));
    assert.equal(nextDue(result.assignments).row.itemId, 'next');
  });

  test('rhythm uses Vietnam calendar days and marks today structurally', () => {
    const normalized = normalizeMyClassResponse(payload({
      assignments: [assignment({ is_missing: true })],
      progress: { total: 1, submitted: 0, todo: 0, missing: 1, late: 0, on_time_pct: null },
    }));
    const days = rhythmDays(normalized.assignments, new Date('2026-08-18T01:00:00Z'));
    assert.equal(days.length, 14);
    assert.equal(days.filter((day) => day.today).length, 1);
    assert.equal(days.find((day) => day.day === '2026-08-17')?.state, 'missing');
  });

  test('rhythm never overrides the canonical missing flag with the browser clock', () => {
    const normalized = normalizeMyClassResponse(payload());
    const days = rhythmDays(normalized.assignments, new Date('2026-08-18T01:00:00Z'));
    assert.equal(days.find((day) => day.day === '2026-08-17')?.state, 'none');
  });
});

describe('assignment start contract', () => {
  test('Grammar assignments open the authenticated diagnostic and completed reports', () => {
    // LEARNERNAV-0062 FR-012: the pre-move and the new grammar_path both open
    // the checkup at its new URL; a path for another item is refused.
    for (const sent of ['/grammar-checkup?assignment_item=grammar-item', '/course/grammar-checkup?assignment_item=grammar-item']) {
      assert.deepEqual(normalizeClassStartResponse({
        item_id: 'grammar-item', assignment_id: 'a', skill: 'grammar', grammar_path: sent,
      }, 'grammar-item'), {
        kind: 'grammar', url: '/course/grammar-checkup?assignment_item=grammar-item',
      });
    }
    assert.equal(normalizeClassStartResponse({
      item_id: 'grammar-item', assignment_id: 'a', skill: 'grammar',
      grammar_path: '/course/grammar-checkup?assignment_item=other-item',
    }, 'grammar-item'), null);
    assert.deepEqual(normalizeClassStartResponse({
      item_id: 'grammar-item', assignment_id: 'a', skill: 'grammar',
      grammar_report_session_id: 'session/1',
    }, 'grammar-item'), {
      kind: 'grammar-report', url: '/course/grammar-checkup?session=session%2F1&view=report',
    });
  });

  test('overdue course work with no receipt is closed instead of a result', () => {
    const normalized = normalizeMyClassResponse(payload({
      assignments: [assignment({ course_action: 'closed', is_missing: true })],
      progress: { total: 1, submitted: 0, todo: 0, missing: 1, late: 0, on_time_pct: null },
    }));
    assert.deepEqual(assignmentAction(normalized.assignments[0]), {
      kind: 'closed', label: 'Đã quá hạn',
    });
    assert.equal(courseNeedsAction(normalized.assignments[0]), false);
  });

  test('a backend "review" for overdue work stays a result, not closed', () => {
    // A timed item that expired after a failed retake has no submitted_at /
    // passed_at receipt, yet the server still serves it read-only and returns
    // course_action "review". Trust that verdict instead of inferring "closed".
    const normalized = normalizeMyClassResponse(payload({
      assignments: [assignment({ course_action: 'review', is_missing: true })],
      progress: { total: 1, submitted: 0, todo: 0, missing: 1, late: 0, on_time_pct: null },
    }));
    assert.deepEqual(assignmentAction(normalized.assignments[0]), {
      kind: 'review', label: 'Xem kết quả',
    });
  });

  test('course subtitle does not repeat a session prefix the title already has', () => {
    const duplicated = normalizeMyClassResponse(payload({
      assignments: [assignment({
        assignment: {
          ...assignment().assignment,
          content_config: { lesson_no: 2, test_title: 'Buổi 2 — Danh từ & lượng từ' },
        },
      })],
    }));
    assert.equal(assignmentSubtitle(duplicated.assignments[0]), 'Buổi 2 — Danh từ & lượng từ');
    assert.equal(assignmentSubtitle(normalizeMyClassResponse(payload()).assignments[0]),
      'Buổi 2 · Danh từ và lượng từ');
    assert.equal(sessionPrefixedTitle(2, 'Buổi 20 — lượng từ'), 'Buổi 2 · Buổi 20 — lượng từ');
  });

  test('on-time tile is — when the class has work but nothing handed in', () => {
    // Zero submissions means no denominator; "0%" would read as a failing
    // discipline rate rather than "no data yet".
    const open = normalizeMyClassResponse(payload());
    assert.equal(classOnTimeLabel(open.assignments), '—');
    assert.equal(classOnTimeLabel([]), '—');
    assert.equal(classOnTimeLabel(null), '—');
  });

  test('a submitted course item remains actionable as a result, not a new attempt', () => {
    const normalized = normalizeMyClassResponse(payload({
      assignments: [assignment({
        state: 'submitted', submitted_at: '2026-08-19T18:23:55Z', score: 50,
      })],
      progress: { total: 1, submitted: 1, todo: 0, missing: 0, late: 0, on_time_pct: 100 },
    }));
    assert.deepEqual(assignmentAction(normalized.assignments[0]), {
      kind: 'review', label: 'Xem kết quả',
    });
  });

  test('a cohort writing give surfaces on the class page and stays navigable', () => {
    // The backend now emits writing gives (from writing_assignments) as skill
    // 'writing' rows so a late joiner sees them on /my-class exactly like an
    // on-time classmate. They must survive the strict boundary and offer an
    // action that routes to the Writing dashboard, not the class-start endpoint.
    const writingGive = {
      item_id: 'w-open', state: 'pending', submitted_at: null, score: null,
      passed_at: null, course_action: null, writing_expected: false,
      is_late: false, is_missing: false,
      assignment: {
        id: 'w-open', cohort_id: 'c1', cohort_name: 'QA Course 1',
        title: 'QA TEST Task 2', skill: 'writing', instructions: null,
        due_at: '2099-01-01T00:00:00+00:00', content_config: {},
      },
    };
    const open = normalizeMyClassResponse(payload({
      assignments: [writingGive],
      progress: { total: 1, submitted: 0, todo: 1, missing: 0, late: 0, on_time_pct: null },
    }));
    assert.equal(open.assignments.length, 1, 'the writing give must not be dropped by the boundary');
    assert.equal(open.assignments[0].assignment.skill, 'writing');
    assert.deepEqual(assignmentAction(open.assignments[0]), { kind: 'start', label: 'Làm bài' });

    const submitted = normalizeMyClassResponse(payload({
      assignments: [{ ...writingGive, item_id: 'w-done', state: 'graded',
        submitted_at: '2026-10-01T10:00:00Z',
        assignment: { ...writingGive.assignment, id: 'w-done' } }],
      progress: { total: 1, submitted: 1, todo: 0, missing: 0, late: 0, on_time_pct: 100 },
    }));
    assert.deepEqual(assignmentAction(submitted.assignments[0]), { kind: 'review', label: 'Xem bài đã nộp' });

    const overdue = normalizeMyClassResponse(payload({
      assignments: [{ ...writingGive, item_id: 'w-late', is_missing: true,
        assignment: { ...writingGive.assignment, id: 'w-late',
          due_at: '2020-01-01T00:00:00+00:00' } }],
      progress: { total: 1, submitted: 0, todo: 0, missing: 1, late: 0, on_time_pct: null },
    }));
    // Not a dead "closed" button: an overdue essay can still be opened/late-submitted.
    assert.deepEqual(assignmentAction(overdue.assignments[0]), { kind: 'review', label: 'Mở bài viết' });
  });

  test('course review intent survives the strict start-response boundary', () => {
    assert.deepEqual(normalizeClassStartResponse({
      item_id: 'item-1', assignment_id: 'a', skill: 'course',
      bank_id: 'bank-1', review_only: true,
    }, 'item-1'), {
      kind: 'course', bankId: 'bank-1', itemId: 'item-1',
      reviewOnly: true, expiryPending: false,
    });
  });

  test('advanced vocabulary course items keep their dedicated renderer identity', () => {
    assert.deepEqual(normalizeClassStartResponse({
      item_id: 'item-adv', assignment_id: 'asg-adv', skill: 'course',
      bank_id: 'bank-adv', runtime: 'advanced_vocab',
    }, 'item-adv'), {
      kind: 'course', bankId: 'bank-adv', itemId: 'item-adv',
      reviewOnly: false, advancedVocabulary: true, expiryPending: false,
    });
  });

  test('pending expiry remains distinct from a persisted course review', () => {
    const normalized = normalizeMyClassResponse(payload({
      assignments: [assignment({ course_action: 'expired_pending' })],
    }));
    assert.deepEqual(assignmentAction(normalized.assignments[0]), {
      kind: 'review', label: 'Đang thu bài',
    });
    assert.deepEqual(normalizeClassStartResponse({
      item_id: 'item-1', assignment_id: 'a', skill: 'course',
      bank_id: 'bank-1', review_only: true, expiry_pending: true,
    }, 'item-1'), {
      kind: 'course', bankId: 'bank-1', itemId: 'item-1',
      reviewOnly: true, expiryPending: true,
    });
  });

  test('submitted expired-pending work stays outstanding without hiding progress', () => {
    const normalized = normalizeMyClassResponse(payload({
      assignments: [assignment({
        state: 'submitted', submitted_at: '2026-08-19T18:23:55Z',
        course_action: 'expired_pending',
      })],
      progress: { total: 1, submitted: 0, todo: 1, missing: 0, late: 0, on_time_pct: null },
    }));
    const row = normalized.assignments[0];
    assert.equal(courseNeedsAction(row), true);
    assert.equal(normalized.progress.todo, 1);
    assert.deepEqual(normalized.warnings, []);
    assert.deepEqual(assignmentAction(row), { kind: 'review', label: 'Đang thu bài' });
  });
  test('an incomplete submitted course item stays in the work queue after extension', () => {
    const normalized = normalizeMyClassResponse(payload({
      assignments: [assignment({
        state: 'graded', submitted_at: '2026-08-19T18:23:55Z',
        course_action: 'continue',
      })],
      progress: { total: 1, submitted: 0, todo: 1, missing: 0, late: 0, on_time_pct: null },
    }));
    const row = normalized.assignments[0];
    assert.equal(courseNeedsAction(row), true);
    assert.equal(normalized.progress.todo, 1);
    assert.deepEqual(normalized.warnings, []);
    assert.deepEqual(assignmentAction(row), { kind: 'start', label: 'Tiếp tục bài' });
    assert.equal(nextDue([row])?.row.itemId, 'item-1');
  });

  test('failed course results expose the exact canonical retry action', () => {
    for (const [courseAction, label] of [
      ['retake', 'Bắt đầu revision'],
      ['retry_full', 'Làm lại toàn bộ'],
    ]) {
      const normalized = normalizeMyClassResponse(payload({
        assignments: [assignment({
          submitted_at: '2026-08-19T18:23:55Z', score: 78,
          course_action: courseAction,
        })],
        progress: { total: 1, submitted: 0, todo: 1, missing: 0, late: 0, on_time_pct: null },
      }));
      assert.deepEqual(assignmentAction(normalized.assignments[0]), {
        kind: 'start', label,
      });
    }
  });

  test('unknown course actions fail the strict assignment boundary', () => {
    const normalized = normalizeMyClassResponse(payload({
      assignments: [assignment({ course_action: 'invented' })],
    }));
    assert.equal(normalized.assignments, null);
    assert.ok(normalized.warnings.includes('assignments_contract'));
  });

  test('active course navigation always carries the canonical class item', () => {
    // The navigation lives in lib/class-assignment-open.ts (shared with Today).
    const source = readFileSync(new URL('../lib/class-assignment-open.ts', import.meta.url), 'utf8');
    assert.match(source, /const item = `&class_item=\$\{encodeURIComponent\(target\.itemId\)\}`/);
    assert.doesNotMatch(source, /target\.reviewOnly \? `&class_item=/);
  });

  test('submitted Reading and Listening remain actionable from My Class', () => {
    for (const skill of ['reading', 'listening']) {
      const normalized = normalizeMyClassResponse(payload({
        assignments: [assignment({
          state: 'submitted', submitted_at: '2026-08-19T18:23:55Z', score: 7,
          assignment: { ...assignment().assignment, skill },
        })],
        progress: { total: 1, submitted: 1, todo: 0, missing: 0, late: 0, on_time_pct: 100 },
      }));
      assert.deepEqual(assignmentAction(normalized.assignments[0]), {
        kind: 'review', label: 'Xem kết quả & chữa bài',
      });
    }
    assert.deepEqual(normalizeClassStartResponse({
      item_id: 'item-1', assignment_id: 'a', skill: 'reading',
      review_attempt_id: 'read/1',
    }, 'item-1'), {
      kind: 'review', url: '/reading/review?attempt_id=read%2F1&from=my-class',
    });
    assert.deepEqual(normalizeClassStartResponse({
      item_id: 'item-1', assignment_id: 'a', skill: 'listening',
      review_attempt_id: 'listen/1',
    }, 'item-1'), {
      kind: 'review', url: '/listening/review?attempt_id=listen%2F1&from=my-class',
    });
  });

  test('Reading review preserves class return paths (Listening Next return paths tested in listening-review-next-behavior)', async () => {
    const { readingReviewBackTarget } = await import('../lib/reading-review-model.mjs');
    assert.equal(readingReviewBackTarget({ from: 'my-class' }).href, '/course/assigned');
    assert.equal(readingReviewBackTarget({ from: 'admin' }).href, '/admin/classes');
  });

  test('completed Speaking sessions go to canonical result, never a historical player', () => {
    assert.deepEqual(normalizeClassStartResponse({
      item_id: 'item-1', assignment_id: 'a', skill: 'speaking',
      result_session_id: 'done/1', renderer_affinity: 'legacy',
    }, 'item-1'), {
      kind: 'result', url: '/result?id=done%2F1',
    });
  });

  test('existing Speaking sessions keep their persisted stable renderer', () => {
    assert.deepEqual(normalizeClassStartResponse({
      item_id: 'item-1', assignment_id: 'a', skill: 'speaking', session_id: 'session-1',
      renderer_affinity: 'legacy',
    }, 'item-1'), {
      kind: 'stable-player', url: '/pages/practice.html?session_id=session-1',
    });
    assert.deepEqual(normalizeClassStartResponse({
      item_id: 'item-1', assignment_id: 'a', skill: 'speaking', session_id: 'session-2',
      renderer_affinity: 'next',
    }, 'item-1'), {
      kind: 'stable-player', url: '/practice/session?session_id=session-2',
    });
  });

  test('an unclaimed fresh Speaking session still asks runtime; N-1 sessions stay Legacy', () => {
    assert.deepEqual(normalizeClassStartResponse({
      item_id: 'item-1', assignment_id: 'a', skill: 'speaking', session_id: 'fresh',
      renderer_affinity: null,
    }, 'item-1'), {
      kind: 'player', surface: 'speaking', query: { session_id: 'fresh' },
    });
    assert.deepEqual(normalizeClassStartResponse({
      item_id: 'item-1', assignment_id: 'a', skill: 'speaking', session_id: 'old-backend',
    }, 'item-1'), {
      kind: 'stable-player', url: '/pages/practice.html?session_id=old-backend',
    });
    assert.equal(normalizeClassStartResponse({
      item_id: 'item-1', assignment_id: 'a', skill: 'speaking', session_id: 'bad',
      renderer_affinity: 'random',
    }, 'item-1'), null);
  });

  test('new Speaking sessions retain the server-authorized class identity', () => {
    assert.deepEqual(normalizeClassStartResponse({
      item_id: 'item-1', assignment_id: 'a', skill: 'speaking',
      session_params: { mode: 'practice', part: 2, topic: 'Home', class_assignment_item_id: 'item-1' },
    }, 'item-1'), {
      kind: 'create-speaking',
      body: { mode: 'practice', part: 2, topic: 'Home', class_assignment_item_id: 'item-1' },
    });
  });

  test('canonical Reading/Listening response semantics enter runtime admission', () => {
    assert.deepEqual(normalizeClassStartResponse({
      item_id: 'item-1', assignment_id: 'a', skill: 'reading',
      player_surface: 'reading_exam',
      player_query: { test_id: 'CAM19-T3', class_item: 'item-1' },
      open_url: '/core-player/launch?surface=reading_exam&test_id=CAM19-T3&class_item=item-1',
    }, 'item-1'), {
      kind: 'admission',
      url: '/core-player/launch?surface=reading_exam&test_id=CAM19-T3&class_item=item-1',
    });
    assert.deepEqual(normalizeClassStartResponse({
      item_id: 'item-1', assignment_id: 'a', skill: 'listening',
      player_surface: 'listening_test',
      player_query: { id: 'test-7', class_item: 'item-1' },
      open_url: '/core-player/launch?surface=listening_test&id=test-7&class_item=item-1',
    }, 'item-1'), {
      kind: 'admission',
      url: '/core-player/launch?surface=listening_test&id=test-7&class_item=item-1',
    });
  });

  test('legacy N-1 Reading/Listening response URLs re-enter runtime admission', () => {
    assert.deepEqual(normalizeClassStartResponse({
      item_id: 'item-1', assignment_id: 'a', skill: 'reading',
      open_url: '/pages/reading-exam.html?test_id=CAM19-T3&class_item=item-1',
    }, 'item-1'), {
      kind: 'admission',
      url: '/core-player/launch?surface=reading_exam&test_id=CAM19-T3&class_item=item-1',
    });
    assert.deepEqual(normalizeClassStartResponse({
      item_id: 'item-1', assignment_id: 'a', skill: 'listening',
      open_url: '/pages/listening-test.html?id=test-7&class_item=item-1',
    }, 'item-1'), {
      kind: 'admission',
      url: '/core-player/launch?surface=listening_test&id=test-7&class_item=item-1',
    });
  });

  test('foreign, mismatched and unrecognized destinations fail closed', () => {
    assert.equal(normalizeClassStartResponse({
      item_id: 'item-1', assignment_id: 'a', skill: 'reading',
      player_surface: 'listening_test',
      player_query: { id: 'test-7', class_item: 'item-1' },
    }, 'item-1'), null);
    assert.equal(normalizeClassStartResponse({
      item_id: 'item-1', assignment_id: 'a', skill: 'reading',
      player_surface: 'reading_exam',
      player_query: { test_id: 'CAM19-T3', class_item: 'other' },
    }, 'item-1'), null);
    assert.equal(normalizeClassStartResponse({
      item_id: 'item-1', assignment_id: 'a', skill: 'reading',
      player_surface: 'reading_exam',
      player_query: { test_id: 'CAM19-T3', class_item: 'item-1', extra: 'unsafe' },
    }, 'item-1'), null);
    assert.equal(normalizeClassStartResponse({
      item_id: 'item-1', assignment_id: 'a', skill: 'reading',
      open_url: 'https://evil.example/pages/reading-exam.html?test_id=x&class_item=item-1',
    }, 'item-1'), null);
    assert.equal(normalizeClassStartResponse({
      item_id: 'other', assignment_id: 'a', skill: 'course', bank_id: 'bank-1',
    }, 'item-1'), null);
  });
});

describe('W-07 / A-S3 — a handed-in writing give says what happened to it', () => {
  const give = (overrides = {}) => ({
    item_id: 'w-1', state: 'submitted', submitted_at: '2026-10-27T15:00:00Z', score: null,
    passed_at: null, course_action: null, writing_expected: false,
    is_late: false, is_missing: false,
    review_state: 'submitted', band: null, result_path: '/writing/result?essay_id=e-1',
    assignment: {
      id: 'w-1', cohort_id: 'c1', cohort_name: null, title: 'QA TEST Task 2',
      skill: 'writing', instructions: null, due_at: '2026-10-27T16:00:00Z', content_config: {},
    },
    ...overrides,
  });
  const parse = (row) => normalizeMyClassResponse(payload({
    assignments: [row],
    progress: { total: 1, submitted: 1, todo: 0, missing: 0,
      late: row.is_late ? 1 : 0, on_time_pct: row.is_late ? 0 : 100 },
  }));

  test('a returned essay reads "Đã trả" with "Đã chấm · Band" and opens its result', () => {
    const snapshot = parse(give({ review_state: 'returned', band: 6.5, state: 'delivered' }));
    const row = snapshot.assignments[0];
    assert.deepEqual(writingReviewCopy(row),
      { state: 'returned', label: 'Đã trả', result: 'Đã chấm · Band 6.5' });
    assert.deepEqual(assignmentAction(row), { kind: 'result', label: 'Xem kết quả' });
    assert.equal(row.resultPath, '/writing/result?essay_id=e-1');
  });

  test('a graded essay the teacher has not returned shows no band', () => {
    const row = parse(give({ review_state: 'graded', state: 'graded' })).assignments[0];
    assert.deepEqual(writingReviewCopy(row),
      { state: 'graded', label: 'Đã chấm, chờ giáo viên trả bài', result: null });
    assert.deepEqual(assignmentAction(row), { kind: 'review', label: 'Xem bài đã nộp' });
  });

  test('a band on an unreturned essay is a contract breach, never rendered', () => {
    for (const state of ['submitted', 'graded']) {
      const snapshot = parse(give({ review_state: state, band: 7 }));
      assert.equal(snapshot.assignments, null, `${state} + band must fail closed`);
      assert.ok(snapshot.warnings.includes('assignments_contract'));
    }
  });

  test('review state must agree with the hand-in and be a known value', () => {
    assert.equal(parse(give({ review_state: 'not_submitted' })).assignments, null);
    assert.equal(parse(give({ review_state: 'approved' })).assignments, null);
  });

  test('only a /writing/result path is followed', () => {
    const foreign = parse(give({ review_state: 'returned', band: 6,
      result_path: 'https://evil.example/writing/result?essay_id=e-1' })).assignments[0];
    assert.equal(foreign.resultPath, null);
    assert.deepEqual(assignmentAction(foreign), { kind: 'review', label: 'Xem bài đã nộp' });
  });

  test('a late hand-in is labelled "Nộp trễ" next to its review state', () => {
    const row = parse(give({ is_late: true, review_state: 'graded' })).assignments[0];
    assert.equal(row.isLate, true);
    const workspace = readFileSync(new URL('../app/(authed-my-class)/course/assigned/my-class-workspace.tsx', import.meta.url), 'utf8');
    assert.match(workspace,
      /\{writing && row\.isLate && <span className="mc-item-state" data-state="late">Nộp trễ<\/span>\}/);
    assert.match(workspace, /: writing \? writing\.label/,
      'the writing pill must come from the server review state, not submittedAt alone');
    const opener = readFileSync(new URL('../lib/class-assignment-open.ts', import.meta.url), 'utf8');
    assert.match(opener, /action\?\.kind === 'result' && row\.resultPath/);
  });

  test('non-writing rows are unaffected', () => {
    assert.equal(writingReviewCopy({ submittedAt: 'x', assignment: { skill: 'speaking' } }), null);
  });
});

describe('native route ownership', () => {
  const workspace = readFileSync(new URL('../app/(authed-my-class)/course/assigned/my-class-workspace.tsx', import.meta.url), 'utf8');
  const page = readFileSync(new URL('../app/(authed-my-class)/course/assigned/page.tsx', import.meta.url), 'utf8');
  const layout = readFileSync(new URL('../app/(authed-my-class)/layout.tsx', import.meta.url), 'utf8');
  const chrome = readFileSync(new URL('../public/js/components/aver-chrome.js', import.meta.url), 'utf8');
  const home = readFileSync(new URL('../app/(authed-home)/home/page-shell.tsx', import.meta.url), 'utf8');
  const course = readFileSync(new URL('../app/(authed)/course/exercises/page-shell.tsx', import.meta.url), 'utf8');
  const ledger = readFileSync(new URL('../../docs/ROUTE_LEDGER.md', import.meta.url), 'utf8');

  test('React owns the route behavior; rollback JS is not mounted', () => {
    assert.match(page, /MyClassWorkspace/);
    assert.doesNotMatch(workspace, /my-class\.js/);
    assert.match(workspace, /normalizeMyClassResponse/);
    assert.match(workspace, /useAuth/);
    assert.match(workspace, /startingItemRef\.current/,
      'the lock must close synchronously before React can rerender two duplicate controls');
    assert.match(workspace, /stateAccount !== accountKey/,
      'an account switch must hide the previous private snapshot before effects run');
    assert.match(workspace, /accountRef\.current !== owner/,
      'a response started by the previous account must never install its snapshot');
    assert.match(workspace, /catch \(caught\) \{\s+if \(accountRef\.current !== owner\) return;/,
      'a failed old-account mutation must not toast into the new account');
    assert.match(layout, /\/js\/toast\.js/,
      'start errors must have the global toast implementation the workspace calls');
    // Overdue next-step copy: rendered in tests/react/learner-teacher-wording.test.tsx.
  });

  test('all canonical inbound links use the clean route', () => {
    for (const source of [chrome, home, course]) assert.match(source, /(?:href=|href_matches: )['"]\/course\/assigned['"]/);
    assert.doesNotMatch(chrome, /href="\/pages\/my-class\.html"/);
  });

  test('player navigation is affinity-aware and the ledger names rollback explicitly', () => {
    // Navigation moved to lib/class-assignment-open.ts (shared with Today, 0063 FR-022).
    const opener = readFileSync(new URL('../lib/class-assignment-open.ts', import.meta.url), 'utf8');
    assert.match(workspace, /openClassAssignment\(row,/);
    assert.match(opener, /admitCorePlayer/);
    assert.match(opener,
      /target\.surface === 'speaking'[\s\S]*?await resolveCorePlayerAdmissionForNavigation/,
      'Next Speaking admission should resolve runtime policy without a document redirect');
    assert.match(opener, /router\.push\(destination\)/,
      'resolved Next Speaking destinations should stay inside the App Router shell');
    assert.match(opener,
      /destination\.startsWith\('\/practice\/session\?\'\)\) router\.push\(destination\);[\s\S]*?else window\.location\.assign\(destination\)/,
      'a runtime rollback decision must still hard-navigate to the Legacy renderer');
    assert.match(opener, /target\.url\.startsWith\('\/practice\/session\?'\)\) router\.push/,
      'a stable Next Speaking session should navigate without a document reload');
    assert.match(opener, /else window\.location\.assign\(target\.url\)/,
      'persisted Legacy affinity must keep the hard-navigation rollback path');
    assert.match(opener, /target\.kind === 'result'[\s\S]*?router\.push\(target\.url\)/,
      'completed class Speaking should reach the native result without a reload');
    assert.match(ledger, /\| `\/course\/assigned` \| `\/pages\/my-class\.html` remains rollback\/parity target/);
  });
});

test('CLASS-REVIEW-NEXT-WR-1 (W1): attaches from=my-class to returned Writing resultPath only when opened from My Class', async () => {
  const { classWritingResultHref } = await import('../lib/my-class-model.mjs');

  const row = normalizeMyClassResponse(payload({
    assignments: [assignment({
      item_id: 'w-ret-1',
      state: 'delivered',
      submitted_at: '2026-10-27T15:00:00Z',
      course_action: null,
      writing_expected: false,
      review_state: 'returned',
      band: 7.0,
      result_path: '/writing/result?essay_id=essay-ret-1',
      assignment: {
        id: 'w-ret-1',
        title: 'Returned Task 2',
        skill: 'writing',
        instructions: null,
        due_at: '2026-10-27T16:00:00Z',
        content_config: {},
      },
    })],
    progress: { total: 1, submitted: 1, todo: 0, missing: 0, late: 0, on_time_pct: 100 },
  })).assignments[0];

  // Raw model resultPath & default assignmentAction (outside My Class) keep clean path without from=my-class.
  assert.equal(row.resultPath, '/writing/result?essay_id=essay-ret-1');
  assert.deepEqual(assignmentAction(row), { kind: 'result', label: 'Xem kết quả' });
  assert.equal(classWritingResultHref('/writing/result?essay_id=essay-ret-1', null), '/writing/result?essay_id=essay-ret-1');
  assert.equal(classWritingResultHref('/writing/result?essay_id=essay-ret-1', 'my-class'), '/writing/result?essay_id=essay-ret-1&from=my-class');
  assert.equal(classWritingResultHref('https://evil.example/writing/result?essay_id=e', 'my-class'), null);

  // Explicit My Class origin adds from=my-class; other origins keep raw path.
  assert.deepEqual(assignmentAction(row, { from: 'my-class' }), {
    kind: 'result',
    label: 'Xem kết quả',
    href: '/writing/result?essay_id=essay-ret-1&from=my-class',
  });
});
