// LEARNERCORE-0063 T14: pure logic of the new Today page.
import assert from 'node:assert/strict';
import test from 'node:test';

import {
  accessBannerView, assignedRows, creditRows, creditTotalLabel, creditsUpcomingCopy, emptyDay, emptyDayOnlineOnly, goalCopy, hasAssignedWork, headingCopy, lessonActionCopy, noCourseLead, normalizeToday, returningNextAction, safePath, todayCount, vnDayMonthCopy,
} from '../lib/today-v2-model.mjs';

const base = { state: 'learning', student: { name: 'An' } };

test('only the four server states and four banners pass the boundary (FR-019)', () => {
  assert.equal(normalizeToday({ ...base, state: 'guessing' }), null);
  assert.equal(normalizeToday({ ...base, banner: 'soon' }), null);
  assert.equal(normalizeToday({ ...base, banner: 'expired' }).banner, 'expired');
  assert.equal(normalizeToday({ ...base, banner: 'credits_upcoming' }).banner, 'credits_upcoming');
  assert.equal(normalizeToday(null), null);
});

test('links are same-origin paths only', () => {
  assert.equal(safePath('/writing/result?essay_id=1'), '/writing/result?essay_id=1');
  for (const bad of ['https://evil.example/x', '//evil.example', 'javascript:alert(1)', '/\\evil']) {
    assert.equal(safePath(bad), null, bad);
  }
  const today = normalizeToday({ ...base, resume: [{ kind: 'reading', title: 'T', href: 'https://x.example' }] });
  assert.deepEqual(today.resume, []);
});

test('N and the heading (FR-020)', () => {
  const today = normalizeToday({ ...base, assigned_due_soon: 6, next_lesson: { title: 'L', href: '/c' } });
  assert.equal(todayCount(today), 7);
  assert.equal(headingCopy('An', 7), 'Chào An. Hôm nay bạn có 7 việc.');
  assert.equal(headingCopy('An', 0), 'Hôm nay không có bài đến hạn.');
});

test('goal line with and without exam date (FR-070)', () => {
  assert.equal(goalCopy({ targetBand: 6.5, weeksLeft: 17 }), 'Mục tiêu 6.5 · còn 17 tuần tới ngày thi');
  assert.equal(goalCopy({ targetBand: 7, weeksLeft: null }), 'Mục tiêu 7.0');
  assert.equal(goalCopy(null), null);
  assert.equal(normalizeToday({ ...base, goal: { target_band: null } }).goal, null);
});

test('lesson action resumes from a whole minute (FR-021)', () => {
  assert.equal(lessonActionCopy({ resumeSeconds: 250 }), 'Học tiếp từ phút 4');
  assert.equal(lessonActionCopy({ resumeSeconds: 30 }), 'Bắt đầu bài');
  assert.equal(lessonActionCopy({ resumeSeconds: null }), 'Bắt đầu bài');
});

test('credits: null hides, two sources give two rows (FR-024)', () => {
  assert.equal(normalizeToday({ ...base, credits: null }).credits, null);
  assert.equal(normalizeToday({ ...base, credits: { total: -1 } }).credits, null);
  const rows = creditRows(normalizeToday({ ...base, credits: { total: 5, by_kind: { online: 3, class: 2 } } }).credits);
  assert.deepEqual(rows.map((r) => [r.kind, r.remaining]), [['online', 3], ['class', 2]]);
});

test('overdue uses the server rule: missing or past deadline (FR-022)', () => {
  const now = Date.parse('2026-11-23T03:00:00Z');
  const rows = assignedRows([
    { isMissing: true, assignment: { dueAt: '2026-11-22T00:00:00Z' } },
    { isMissing: false, assignment: { dueAt: '2026-11-23T02:00:00Z' } },
    { isMissing: false, assignment: { dueAt: '2026-11-24T02:00:00Z' } },
    null,
  ], now);
  assert.deepEqual(rows.map((r) => r.overdue), [true, true, false]);
});

test('completed_course normalizes safely and hides when next_lesson is present', () => {
  const done = normalizeToday({
    ...base,
    next_lesson: null,
    completed_course: { course_code: 'W1', course_name: 'Khoá Writing nền tảng', lesson_count: 12, href: 'https://evil.example' },
  });
  assert.deepEqual(done.completedCourse, {
    courseCode: 'W1', courseName: 'Khoá Writing nền tảng', lessonCount: 12, href: '/course',
  });
  const active = normalizeToday({
    ...base,
    next_lesson: { title: 'Bài 1', href: '/course/learn/C2/B01' },
    completed_course: { course_code: 'W1', course_name: 'Khoá Writing nền tảng', lesson_count: 12, href: '/course?course=W1' },
  });
  assert.equal(active.completedCourse, null);
});

test('noCourseLead selects copy matching only live routes (TODAY-NOCOURSE-COPY-1)', () => {
  assert.equal(
    noCourseLead({ courses: true, activate: true, practice: true, library: true }),
    'Bắt đầu một khoá để có lộ trình và lượt chấm AI, hoặc nhập mã kích hoạt nếu giáo viên đã gửi cho bạn.',
  );
  assert.equal(
    noCourseLead({ courses: true, activate: false, practice: true, library: true }),
    'Bắt đầu một khoá để có lộ trình và lượt chấm AI.',
  );
  assert.equal(
    noCourseLead({ courses: false, activate: true, practice: true, library: true }),
    'Nếu giáo viên đã gửi mã kích hoạt, nhập mã để mở khoá học của lớp.',
  );
  assert.equal(
    noCourseLead({ courses: false, activate: false, practice: true, library: true }),
    'Trong lúc này, bạn vẫn luyện tập được và đọc thư viện miễn phí.',
  );
  assert.equal(
    noCourseLead({ courses: false, activate: false, practice: true, library: false }),
    'Trong lúc này, bạn vẫn luyện tập được.',
  );
  assert.equal(
    noCourseLead({ courses: false, activate: false, practice: false, library: true }),
    'Trong lúc này, bạn vẫn đọc thư viện miễn phí được.',
  );
  assert.equal(
    noCourseLead({ courses: false, activate: false, practice: false, library: false }),
    null,
  );
});

test('assigned_overdue_old defaults to 0 and rejects negative integers (TODAY-OVERDUE-OLD-1)', () => {
  assert.equal(normalizeToday({ ...base }).overdueOld, 0);
  assert.equal(normalizeToday({ ...base, assigned_overdue_old: -2 }).overdueOld, 0);
  assert.equal(normalizeToday({ ...base, assigned_overdue_old: 4 }).overdueOld, 4);
});

test('hasAssignedWork and emptyDay cover empty class vs real/degraded/non-learning states (TODAY-EMPTY-DAY-ACTIONS-1)', () => {
  const emptyLearning = normalizeToday({
    ...base,
    assigned: [{ bad: 'row-without-id-or-skill' }],
  });
  assert.equal(hasAssignedWork(emptyLearning), false);
  assert.equal(emptyDay(emptyLearning), true);
  assert.equal(emptyDay(normalizeToday({ ...base, state: 'first_day' })), true);

  assert.equal(emptyDay(normalizeToday({ ...base, next_lesson: { title: 'B1', href: '/course/1' } })), false);
  assert.equal(emptyDay(normalizeToday({
    ...base,
    completed_course: { course_code: 'W1', course_name: 'Writing', lesson_count: 8, href: '/course' },
  })), false);

  const withValidAssigned = normalizeToday({
    ...base,
    assigned: [{
      item_id: 'item-1',
      state: 'assigned',
      submitted_at: null,
      score: null,
      passed_at: null,
      is_late: false,
      is_missing: false,
      writing_expected: null,
      assignment: {
        id: 'a-1',
        cohort_id: 'c-1',
        title: 'Speaking Part 1',
        skill: 'speaking',
        due_at: null,
        content_config: {},
      },
    }],
  });
  assert.equal(hasAssignedWork(withValidAssigned), true);
  assert.equal(emptyDay(withValidAssigned), false);

  assert.equal(hasAssignedWork(normalizeToday({ ...base, assigned_due_later: 2 })), true);
  assert.equal(emptyDay(normalizeToday({ ...base, assigned_due_later: 2 })), false);
  assert.equal(emptyDay(normalizeToday({ ...base, assigned_overdue_old: 1 })), false);
  assert.equal(emptyDay(normalizeToday({
    ...base,
    mock_exams: [{ title: 'Thi thử 1', href: '/mock/1', state: 'open' }],
  })), false);
  assert.equal(emptyDay(normalizeToday({ ...base, degraded: ['assigned'] })), false);
  assert.equal(emptyDay(normalizeToday({ ...base, state: 'no_course' })), false);
  assert.equal(emptyDay(normalizeToday({ ...base, state: 'order_pending' })), false);
});

test('the access banner names the year when it is not this year, in Vietnam time (item 1073)', () => {
  const headline = (expiresAt, now) => accessBannerView(normalizeToday({
    ...base, state: 'no_course', banner: 'expired',
    access: [{ kind: 'online', state: 'expired', title: 'IELTS 6.0', product_slug: null, expires_at: expiresAt, days_left: 0, can_renew: true }],
  }), Date.parse(now)).headline;
  const [before, after] = ['2026-12-31T23:40:00+07:00', '2027-01-01T00:10:00+07:00'];
  assert.equal(headline('2026-12-31T23:30:00+07:00', before), 'Khoá IELTS 6.0 đã hết hạn ngày 31/12.');
  assert.equal(headline('2026-12-31T23:30:00+07:00', after), 'Khoá IELTS 6.0 đã hết hạn ngày 31/12/2026.');
  assert.equal(headline('2027-01-01T00:30:00+07:00', before), 'Khoá IELTS 6.0 đã hết hạn ngày 01/01/2027.');
  assert.equal(headline('2027-01-01T00:30:00+07:00', after), 'Khoá IELTS 6.0 đã hết hạn ngày 01/01.');
  assert.equal(headline('2026-12-31', after), 'Khoá IELTS 6.0 đã hết hạn ngày 31/12/2026.');
  assert.equal(headline('không phải ngày', after), 'Khoá IELTS 6.0 đã hết hạn.');
});

test('vnDayMonthCopy and accessBannerView format VN date, pick soonest course, exclude revoked, and guard renewHref (TODAY-ACCESS-RENEW-1)', () => {
  const NOV = Date.parse('2026-11-22T03:00:00Z');
  // 17:30Z = 00:30+07 next day in Vietnam -> 29/11, never 28/11 UTC.
  assert.equal(vnDayMonthCopy('2026-11-28T17:30:00Z'), '29/11');
  assert.equal(vnDayMonthCopy('2026-11-28'), '28/11');
  assert.equal(vnDayMonthCopy('not-a-date'), null);

  const expiringMulti = normalizeToday({
    ...base,
    banner: 'expiring',
    access: [
      { kind: 'online', state: 'active', title: 'Khoá muộn hơn', product_slug: 'later', expires_at: '2026-12-05T10:00:00Z', days_left: 13, can_renew: true },
      { kind: 'online', state: 'active', title: 'Writing 6.5', product_slug: 'writing-65', expires_at: '2026-11-28T17:30:00Z', days_left: 6, can_renew: true },
      { kind: 'online', state: 'active', title: 'Khoá còn xa', product_slug: 'far', expires_at: '2027-02-01T10:00:00Z', days_left: 70, can_renew: false },
      { kind: 'online', state: 'revoked', title: 'Khoá hoàn tiền', product_slug: 'refunded', expires_at: '2026-11-24T10:00:00Z', days_left: 2, can_renew: true },
    ],
  });
  assert.deepEqual(accessBannerView(expiringMulti, NOV), {
    headline: 'Khoá Writing 6.5 hết hạn ngày 29/11 (còn 6 ngày) và 1 khoá khác.',
    body: 'Đăng ký lại trước ngày hết hạn để giữ tiến độ và lượt chấm.',
    renewHref: '/courses/writing-65/enroll',
  });

  const missingSlug = normalizeToday({
    ...base,
    state: 'no_course',
    banner: 'expired',
    access: [
      { kind: 'online', state: 'expired', title: 'IELTS 6.0', product_slug: null, expires_at: '2026-11-20T17:30:00Z', days_left: 0, can_renew: true },
    ],
  });
  assert.deepEqual(accessBannerView(missingSlug, NOV), {
    headline: 'Khoá IELTS 6.0 đã hết hạn ngày 21/11.',
    body: 'Đăng ký lại để học tiếp bài trong lộ trình.',
    renewHref: null,
  });

  const degradedAccess = normalizeToday({
    ...base,
    banner: 'expiring',
    degraded: ['access'],
    access: [
      { kind: 'online', state: 'active', title: 'Writing 6.5', product_slug: 'writing-65', expires_at: '2026-11-28T17:30:00Z', days_left: 6, can_renew: true },
    ],
  });
  assert.equal(accessBannerView(degradedAccess), null);

  const upcoming = normalizeToday({
    ...base,
    banner: 'credits_upcoming',
    credits: {
      total: 0,
      by_kind: { online: 0 },
      upcoming_balance: 10,
      upcoming_from: '2026-11-28T17:30:00Z',
    },
  });
  assert.equal(upcoming.credits.upcomingBalance, 10);
  assert.equal(upcoming.credits.upcomingFrom, '2026-11-28T17:30:00Z');
  assert.equal(creditsUpcomingCopy(upcoming.credits), 'Lượt của kỳ mới (10) dùng được từ 29/11.');

  const expiredWithArchivedOlder = normalizeToday({
    ...base,
    state: 'no_course',
    banner: 'expired',
    access: [
      { kind: 'online', state: 'expired', title: 'Khoá cũ đã đóng', product_slug: 'archived-old', expires_at: '2026-10-01T10:00:00Z', days_left: 0, can_renew: false },
      { kind: 'online', state: 'expired', title: 'Reading 7.0', product_slug: 'reading-70', expires_at: '2026-11-20T17:30:00Z', days_left: 0, can_renew: true },
    ],
  });
  assert.deepEqual(accessBannerView(expiredWithArchivedOlder, NOV), {
    headline: 'Khoá Reading 7.0 đã hết hạn ngày 21/11 và 1 khoá khác.',
    body: 'Đăng ký lại để học tiếp bài trong lộ trình.',
    renewHref: '/courses/reading-70/enroll',
  });
});

test('emptyDayOnlineOnly needs has_class false and a live online course (TODAY-ONLINE-NO-LESSONS-1)', () => {
  const online = { kind: 'online', state: 'active', title: 'IELTS 6.5' };
  assert.equal(normalizeToday({ ...base, has_class: false }).hasClass, false);
  assert.equal(normalizeToday({ ...base, has_class: true }).hasClass, true);
  assert.equal(normalizeToday({ ...base }).hasClass, null);
  assert.equal(normalizeToday({ ...base, has_class: 'yes' }).hasClass, null);
  assert.equal(emptyDayOnlineOnly(normalizeToday({ ...base, has_class: false, access: [online] })), true);
  assert.equal(emptyDayOnlineOnly(normalizeToday({ ...base, has_class: false, access: [{ ...online, state: 'expiring' }] })), true);
  assert.equal(emptyDayOnlineOnly(normalizeToday({ ...base, has_class: false, access: [{ ...online, state: 'expired' }] })), false);
  assert.equal(emptyDayOnlineOnly(normalizeToday({ ...base, has_class: true, access: [online] })), false);
  assert.equal(emptyDayOnlineOnly(normalizeToday({ ...base, access: [online] })), false);
  assert.equal(emptyDayOnlineOnly(normalizeToday({ ...base, has_class: false, access: [{ ...online, kind: 'class' }] })), false);
  // D-337 HOLD: a failed lesson read is not "no lesson" — no empty day at all.
  assert.equal(emptyDay(normalizeToday({ ...base, has_class: false, access: [online], degraded: ['course_state'] })), false);
  assert.equal(emptyDayOnlineOnly(normalizeToday({ ...base, has_class: false, access: [online], degraded: ['course_state'] })), false);
  // Not an empty day (a lesson is waiting): no online-empty copy either.
  assert.equal(emptyDayOnlineOnly(normalizeToday({
    ...base, has_class: false, access: [online], next_lesson: { title: 'B1', href: '/course/1' },
  })), false);
});

test('creditTotalLabel distinguishes single skill vs multi-skill balances (D-311)', () => {
  const spkOnly = normalizeToday({
    ...base,
    credits: { total: 120, by_kind: { online: 120 }, by_skill: { writing: 0, speaking: 120 }, skill_total: 120 },
  });
  assert.equal(creditTotalLabel(spkOnly.credits), '120 lượt Speaking');

  const wrOnly = normalizeToday({
    ...base,
    credits: { total: 45, by_kind: { online: 45 }, by_skill: { writing: 45, speaking: 0 }, skill_total: 45 },
  });
  assert.equal(creditTotalLabel(wrOnly.credits), '45 lượt Writing');

  const multi = normalizeToday({
    ...base,
    credits: { total: 120, by_kind: { online: 120 }, by_skill: { writing: 50, speaking: 70 }, skill_total: null },
  });
  assert.equal(creditTotalLabel(multi.credits), '120 lượt (tổng)');

  assert.equal(creditTotalLabel(normalizeToday({ ...base, credits: { total: 0, by_kind: { online: 0 }, by_skill: { writing: 0, speaking: 0 } } }).credits), null);
  assert.equal(creditTotalLabel(normalizeToday({ ...base, credits: { total: 10, by_kind: { online: 10 } } }).credits), null);
});

test('returningNextAction skips assigned CTA when assigned is degraded (Set or Array)', () => {
  const assignedItem = {
    id: 'hw-1', kind: 'writing', title: 'Task 1', due_at: '2026-12-25T12:00:00+00:00', href: '/writing/1',
  };
  const resumeItem = { kind: 'reading', title: 'Passage 1', href: '/reading/1' };

  const healthy = normalizeToday({ ...base, assigned: [assignedItem], resume: [resumeItem] });
  assert.equal(returningNextAction(healthy).kind, 'assigned');
  assert.equal(returningNextAction(healthy).label, 'Làm bài được giao');

  const degradedSet = normalizeToday({
    ...base, assigned: [assignedItem], resume: [resumeItem], degraded: ['assigned'],
  });
  assert.equal(degradedSet.degraded instanceof Set, true);
  assert.deepEqual(returningNextAction(degradedSet), {
    kind: 'link', label: 'Tiếp tục bài đang dở', href: '/reading/1',
  });

  const degradedArray = {
    assigned: [assignedItem],
    resume: [resumeItem],
    degraded: ['assigned'],
  };
  assert.deepEqual(returningNextAction(degradedArray), {
    kind: 'link', label: 'Tiếp tục bài đang dở', href: '/reading/1',
  });
});
