// LEARNERCORE-0063 FR-060 / FR-061 / FR-077 / FR-087: pure helpers of /account and /progress.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';

import {
  carryLine,
  classesFromClassMe,
  contentVisibleLine,
  courseCreditsLine,
  courseTimeLine,
  creditSkillLine,
  formatDelta,
  formatRenewalStart,
  formatVnDayMonth,
  normalizeCreditPage,
  normalizeMyCourses,
} from '../lib/account-model.mjs';
import {
  goalFromMe,
  grammarRow,
  isContentExpired,
  isFeatureDisabled,
  listeningRow,
  mockOverallLine,
  readingRow,
  speakingRow,
  vocabRow,
  writingRow,
} from '../lib/progress-model.mjs';

const item = (over) => ({ course_code: 'X', title: 'X', kind: 'online', state: 'active', days_left: 5, expires_at: null, credits: {}, ...over });

describe('account model', () => {
  test('not G04 shape → null (the page falls back, never prints 0)', () => {
    assert.equal(normalizeMyCourses(null), null);
    assert.equal(normalizeMyCourses({ detail: 'Not Found' }), null);
  });

  test('groups by kind; active by fewest days first (unlimited last), then expired newest first; revoked dropped', () => {
    const c = normalizeMyCourses({ items: [
      item({ course_code: 'old', state: 'expired', expires_at: '2026-01-01T00:00:00Z' }),
      item({ course_code: 'unl', days_left: null }),
      item({ course_code: 'new', state: 'expired', expires_at: '2026-10-01T00:00:00Z' }),
      item({ course_code: 'soon', days_left: 2 }),
      item({ course_code: 'rev', state: 'revoked' }),
      item({ course_code: 'cls', kind: 'class' }),
      item({ course_code: 'rep', kind: 'repractice' }),
      item({ course_code: 'mem', kind: null, source: 'class_membership', days_left: 30 }),
      item({ course_code: 'leg', kind: undefined, source: 'legacy_access_code', days_left: null }),
    ], credits: { total: 3, by_kind: { online: 2, class: 1 } } });
    assert.deepEqual(c.online.map((x) => x.code), ['soon', 'unl', 'new', 'old']);
    assert.deepEqual(c.classes.map((x) => x.code), ['cls', 'rep', 'mem', 'leg']);
    assert.equal(c.total, 3);
  });

  test('noCreditSource: only when the total is 0 and every row says kind null and credits null (item 1177)', () => {
    const member = item({ kind: null, credits: null });
    const of = (items, total = 0) => {
      const c = normalizeMyCourses({ items, credits: { total } });
      assert.equal(c.total, total); // The Progress and Library pages read the same total.
      return c.noCreditSource;
    };
    assert.equal(of([member, member]), true);
    assert.equal(of([member], 3), false);
    assert.equal(of([]), false);
    assert.equal(of([member, item({ credits: { balance: 0 } })]), false);
    assert.equal(of([member, item({ state: 'revoked', credits: { balance: 0 } })]), false);
    assert.equal(of([item({ kind: null })]), false);
    const { kind: _kind, ...noKind } = member;
    const { credits: _credits, ...noCredits } = member;
    assert.equal(of([noKind]), false);
    assert.equal(of([noCredits]), false);
    assert.equal(normalizeMyCourses({ items: [member], credits: {} }).noCreditSource, false);
  });

  test('normalizeCourse trims titles and falls back cleanly for blank legacy_access_code and generic courses', () => {
    const c = normalizeMyCourses({
      items: [
        item({ course_code: null, short_title: null, title: '  ', kind: null, source: 'legacy_access_code' }),
        item({ course_code: null, short_title: null, title: null, kind: 'online', source: 'order' }),
        item({ course_code: 'I1', title: '  IELTS Foundation  ', kind: 'online' }),
      ],
    });
    assert.equal(c.classes[0].title, 'Mã kích hoạt');   // ACCOUNT-LEGACY-CODE-LABEL-1: no features → no "cũ" (contract changed on purpose)
    assert.equal(c.online[0].title, 'Khoá học');
    assert.equal(c.online[1].title, 'IELTS Foundation');
  });

  test('a legacy activation code names the skills it opens, in a fixed order (ACCOUNT-LEGACY-CODE-LABEL-1)', () => {
    const legacy = (features) => normalizeMyCourses({ items: [
      item({ course_code: null, short_title: null, title: null, kind: null, source: 'legacy_access_code', ...(features === undefined ? {} : { features }) }),
    ] }).classes[0].title;
    assert.equal(legacy(['speaking']), 'Mã kích hoạt · Speaking');
    assert.equal(legacy(['writing', 'speaking']), 'Mã kích hoạt · Speaking + Writing');
    assert.equal(legacy(['listening', 'reading', 'writing', 'speaking']), 'Mã kích hoạt · Speaking + Writing + Reading + Listening');
    assert.equal(legacy(undefined), 'Mã kích hoạt');
    assert.equal(legacy([]), 'Mã kích hoạt');
    assert.equal(legacy(['mock']), 'Mã kích hoạt');
    assert.equal(legacy(['mock', 'flashcard', 'writing']), 'Mã kích hoạt · Writing');
    assert.equal(legacy('writing'), 'Mã kích hoạt');
    assert.equal(legacy([null, 7, 'speaking']), 'Mã kích hoạt · Speaking');
    for (const features of [undefined, [], ['mock'], ['speaking', 'writing']]) assert.doesNotMatch(legacy(features), /cũ/);
  });

  test('rows that already have a title keep it, features or not', () => {
    const [product] = normalizeMyCourses({ items: [
      item({ course_code: 'I1', title: 'IELTS Foundation', kind: 'online', features: ['speaking', 'writing'] }),
    ] }).online;
    assert.equal(product.title, 'IELTS Foundation');
    const [legacyTitled] = normalizeMyCourses({ items: [
      item({ title: 'Lớp cô Lan', kind: null, source: 'legacy_access_code', features: ['speaking'] }),
    ] }).classes;
    assert.equal(legacyTitled.title, 'Lớp cô Lan');
    // A product row with no title keeps "Khoá học", even with features.
    const [untitled] = normalizeMyCourses({ items: [
      item({ course_code: null, short_title: null, title: null, kind: 'online', source: 'order', features: ['speaking'] }),
    ] }).online;
    assert.equal(untitled.title, 'Khoá học');
  });

  test('time line, carry line and cut-off line print only what G04 sent', () => {
    const [a] = normalizeMyCourses({ items: [item({ days_left: 12 })] }).online;
    assert.equal(courseTimeLine(a), 'Còn 12 ngày');
    assert.equal(courseTimeLine({ ...a, daysLeft: null }), null);
    assert.equal(courseTimeLine({ ...a, state: 'expired', expiresAt: '2026-11-01T03:00:00Z' }), 'Đã hết hạn ngày 01/11/2026');
    assert.equal(carryLine({ ...a, carryBalance: 0 }), null);
    assert.equal(carryLine({ ...a, carryBalance: null }), null);
    assert.equal(carryLine({ ...a, carryBalance: 3, carryExpiresAt: '2027-01-30T16:59:59Z' }), 'Trong đó 3 lượt chuyển từ kỳ trước, dùng đến hết 30/01/2027.');
    assert.equal(contentVisibleLine({ contentVisibleUntil: null }), null);
    assert.equal(contentVisibleLine(null), null);
  });

  test('courseCreditsLine formats future usable_from in Vietnam DD/MM and keeps plain count otherwise (RENEW-CREDITS-USABLE-FROM-1)', () => {
    const nowMs = Date.parse('2026-11-23T10:00:00Z');
    // 17:30Z = 00:30+07 next day in Vietnam -> 29/11, never 28/11 UTC.
    assert.equal(formatVnDayMonth('2026-11-28T17:30:00Z'), '29/11');
    assert.equal(formatVnDayMonth('2026-11-28'), '28/11');
    assert.equal(formatVnDayMonth(null), null);

    const [futureCourse, activeCourse, zeroFuture, noCredits] = normalizeMyCourses({
      items: [
        item({ course_code: 'FUT', days_left: 95, credits: { balance: 10, usable_from: '2026-11-28T17:30:00Z' } }),
        item({ course_code: 'NOW', days_left: 5, credits: { balance: 4, usable_from: '2026-11-01T00:00:00Z' } }),
        item({ course_code: 'Z0', days_left: 90, credits: { balance: 0, usable_from: '2026-11-28T17:30:00Z' } }),
        item({ course_code: 'NONE', days_left: 10, credits: null }),
      ],
    }).online.sort((a, b) => ['FUT', 'NOW', 'Z0', 'NONE'].indexOf(a.code) - ['FUT', 'NOW', 'Z0', 'NONE'].indexOf(b.code));

    assert.equal(courseCreditsLine(futureCourse, nowMs), '10 lượt chấm AI · dùng được từ 29/11');
    assert.equal(courseCreditsLine(activeCourse, nowMs), '4 lượt chấm AI');
    assert.equal(courseCreditsLine(zeroFuture, nowMs), '0 lượt chấm AI');
    assert.equal(courseCreditsLine(noCredits, nowMs), null);
  });

  test('formatRenewalStart adds 1s before VN time (mig 518) and normalizeMyCourses hides covered expired terms (611)', () => {
    const nowMs = Date.parse('2027-02-01T03:00:00Z');
    const midnight = formatRenewalStart('2027-02-05T23:59:59.999999+07:00');
    assert.deepEqual(midnight, {
      dayMonth: '06/02',
      fullDate: '06/02/2027',
      short: '06/02',
      full: '06/02/2027',
      isMidnight: true,
    });
    const midday = formatRenewalStart('2027-02-04T15:30:00+07:00');
    assert.deepEqual(midday, {
      dayMonth: '04/02',
      fullDate: '04/02/2027',
      short: '15:30, ngày 04/02',
      full: '15:30, ngày 04/02/2027',
      isMidnight: false,
    });

    const courses = normalizeMyCourses({
      items: [
        item({ course_code: 'W', state: 'expired', expires_at: '2026-12-01T00:00:00Z', can_renew: false }),
        item({ course_code: 'W', title: 'Kỳ mới', state: 'active', starts_at: '2027-02-05T23:59:59.999999+07:00', expires_at: '2027-05-06T00:00:00Z', days_left: 95, credits: { balance: 40, usable_from: '2027-02-05T23:59:59.999999+07:00' } }),
        item({ course_code: 'W', title: 'Kỳ đang chạy', state: 'active', starts_at: '2026-11-01T00:00:00Z', expires_at: '2027-02-05T23:59:59.999999+07:00', days_left: 5, credits: { balance: 2 } }),
        item({ course_code: 'OLD', state: 'expired', expires_at: '2027-01-01T00:00:00Z', can_renew: true }),
      ],
    }, nowMs);
    assert.deepEqual(courses.online.map((c) => c.title), ['Kỳ đang chạy', 'Kỳ mới', 'X']);
    assert.equal(courseTimeLine(courses.online[1], nowMs), 'Bắt đầu 06/02/2027');
    assert.equal(courseCreditsLine(courses.online[1], nowMs), '40 lượt chấm AI · dùng được từ 06/02');
  });

  test('creditSkillLine shows Writing/Speaking breakdown only when they differ (D-311)', () => {
    const split = normalizeMyCourses({
      items: [],
      credits: { total: 120, by_kind: { online: 120, class: 0 }, by_skill: { writing: 30, speaking: 90 } },
    });
    assert.equal(creditSkillLine(split), 'Writing: 30 · Speaking: 90');

    const shared = normalizeMyCourses({
      items: [],
      credits: { total: 80, by_kind: { online: 80, class: 0 }, by_skill: { writing: 80, speaking: 80 } },
    });
    assert.equal(creditSkillLine(shared), null);

    const legacy = normalizeMyCourses({
      items: [],
      credits: { total: 80, by_kind: { online: 80, class: 0 } },
    });
    assert.equal(creditSkillLine(legacy), null);
  });

  test('credit page keeps label_vi and balance_after verbatim; rows without a label are dropped', () => {
    const page = normalizeCreditPage({ items: [
      { at: '2026-11-20T00:00:00Z', delta: -1, label_vi: 'Chấm bài', balance_after: 9 },
      { at: '2026-11-19T00:00:00Z', delta: 4, reason: 'grant', balance_after: 10 },
    ], next_cursor: 'n' });
    assert.deepEqual(page.items, [{ at: '2026-11-20T00:00:00Z', label: 'Chấm bài', delta: -1, balanceAfter: 9 }]);
    assert.equal(page.nextCursor, 'n');
    assert.equal(normalizeCreditPage({}), null);
    assert.equal(formatDelta(4), '+4');
    assert.equal(formatDelta(-2), '−2');
  });

  test('class fallback lists named classes only', () => {
    assert.deepEqual(classesFromClassMe({ has_class: false }), []);
    assert.deepEqual(
      classesFromClassMe({ has_class: true, classes: [{ id: 1, name: ' Lớp A ', course: { name: 'IELTS' } }, { id: 2, name: null }] }),
      [{ id: '1', name: 'Lớp A', course: 'IELTS' }],
    );
  });
});

describe('progress model (FR-077)', () => {
  test('Speaking: reads canonical attempts_count and latest_band from /sessions/stats summary', () => {
    assert.deepEqual(speakingRow({ sessions: [], summary: { attempts_count: 4, latest_band: 6.0 } }), { done: '4 buổi đã chấm', result: 'Band 6.0' });
    assert.deepEqual(speakingRow({ sessions: [], summary: { attempts_count: 0, latest_band: null } }), { done: 'Chưa có buổi nào', result: null });
    assert.deepEqual(speakingRow({ sessions: [], summary: { attempts_count: 1, latest_band: null } }), { done: '1 buổi đã chấm', result: 'Chưa có band' });
    assert.equal(speakingRow({ sessions: [], summary: { attempts_count: null, latest_band: null } }), null);
    assert.equal(speakingRow({ detail: 'x' }), null);
  });

  test('Writing: band from a delivered essay; pending essays say "Đang chấm"', () => {
    assert.deepEqual(writingRow({ essays: [{ status: 'submitted' }] }), { done: '1 bài đã nộp', result: 'Đang chấm' });
    assert.deepEqual(writingRow({ essays: [{ status: 'delivered', overall_band_score: 6 }] }), { done: '1 bài đã nộp', result: 'Band 6.0' });
    assert.deepEqual(writingRow({ essays: [] }), { done: 'Chưa nộp bài nào', result: null });
    assert.equal(writingRow(null), null);
  });

  test('Writing (PROGRESS-WRITING-PENDING-STATUS-1): which essays are "Đang chấm"', () => {
    const result = (...essays) => writingRow({ essays }).result;
    const banded = { status: 'delivered', overall_band_score: 6.5 };
    // Mock exam, waiting for the teacher; the last one comes from a server without the new field.
    assert.equal(result({ status: 'pending', grading_skipped: false }), 'Đang chấm');
    assert.equal(result({ status: 'pending' }), 'Đang chấm');
    assert.equal(result(banded, { status: 'pending', grading_skipped: false }), 'Band 6.5 · 1 bài đang chấm');
    // Not to be graded, told only after the release; before it the server says false.
    assert.equal(result({ status: 'pending', grading_skipped: true }), 'Chưa có band');
    assert.equal(result(banded, { status: 'pending', grading_skipped: true }), 'Band 6.5');
    assert.equal(result({ status: 'pending', grading_skipped: false, result_sealed: true }), 'Đang chấm');
    // Graded and sent back, but the exam's results are not public yet.
    assert.equal(result({ status: 'delivered', overall_band_score: null, result_sealed: true }), 'Đang chấm');
    assert.equal(result({ status: 'delivered', overall_band_score: null, result_sealed: false }), 'Chưa có band');
    assert.equal(result({ status: 'delivered', overall_band_score: null }), 'Chưa có band');
    // A flagged essay is never waiting, whatever its status.
    for (const status of ['pending', 'submitted', 'grading', 'graded', 'reviewed', 'delivered']) {
      assert.equal(result({ status, is_flagged: true, result_sealed: true }), 'Chưa có band', status);
    }
    assert.equal(result({ status: 'failed' }), 'Chưa có band');
  });

  test('Writing (MOCK-WRITING-NO-MORE-GRADING-1): a released mock exam left the essay without feedback', () => {
    const result = (...essays) => writingRow({ essays }).result;
    const banded = { status: 'delivered', overall_band_score: 6.5 };
    for (const status of ['pending', 'grading', 'graded', 'reviewed']) {
      const mock = { status, mock_sitting_id: 'm1', delivered_at: null, grading_skipped: false };
      assert.equal(result(mock), 'Chưa có band', status);
      assert.equal(result(banded, mock), 'Band 6.5', status);
      // Sent back before and being marked again; not released yet; an older server.
      assert.equal(result({ ...mock, delivered_at: '2026-12-20T01:00:00Z' }), 'Đang chấm', status);
      assert.equal(result({ ...mock, mock_sitting_id: null }), 'Đang chấm', status);
      assert.equal(result({ status }), 'Đang chấm', status);
    }
    assert.equal(result({ status: 'pending', mock_sitting_id: null, grading_skipped: true }), 'Chưa có band');
  });

  test('Writing (PROGRESS-WRITING-TASK-LABEL-1): aggregates latest band per Task 1 / Task 2 group', () => {
    // Both groups present with Task 1 submitted AFTER Task 2: Task 1 no longer hides Task 2.
    assert.deepEqual(
      writingRow({
        essays: [
          { id: 't1-new', status: 'delivered', task_type: 'task1_academic', overall_band_score: 5.0, created_at: '2026-12-12T10:00:00Z' },
          { id: 't2-prev', status: 'delivered', task_type: 'task2', overall_band_score: 6.5, created_at: '2026-12-05T10:00:00Z' },
        ],
      }),
      { done: '2 bài đã nộp', result: 'Task 2 Band 6.5 · Task 1 Band 5.0' },
    );

    // Single task group: Task 2 only and Task 1 (task1_general) only.
    assert.deepEqual(
      writingRow({
        essays: [{ id: 't2-only', status: 'delivered', task_type: 'task2', overall_band_score: 6.0, created_at: '2026-12-10T08:00:00Z' }],
      }),
      { done: '1 bài đã nộp', result: 'Band 6.0 (Task 2)' },
    );
    assert.deepEqual(
      writingRow({
        essays: [{ id: 't1g-only', status: 'delivered', task_type: 'task1_general', overall_band_score: 5.5, created_at: '2026-12-10T08:00:00Z' }],
      }),
      { done: '1 bài đã nộp', result: 'Band 5.5 (Task 1)' },
    );

    // Longest combined copy with pending essays ("· N bài đang chấm") + draft ignored.
    assert.deepEqual(
      writingRow({
        essays: [
          { id: 'd0', status: 'draft', task_type: 'task2' },
          { id: 'p1', status: 'submitted', task_type: 'task2', created_at: '2026-12-14T09:00:00Z' },
          { id: 'p2', status: 'reviewed', task_type: 'task1_general', created_at: '2026-12-13T09:00:00Z' },
          { id: 't1', status: 'delivered', task_type: 'task1_general', overall_band_score: 5.0, created_at: '2026-12-12T09:00:00Z' },
          { id: 't2', status: 'delivered', task_type: 'task2', overall_band_score: 6.5, created_at: '2026-12-11T09:00:00Z' },
        ],
      }),
      { done: '4 bài đã nộp', result: 'Task 2 Band 6.5 · Task 1 Band 5.0 · 2 bài đang chấm' },
    );

    // Reversing order of essays within the same group still picks the newest created_at
    // (including across task1_academic and task1_general inside Task 1).
    const olderT2 = { id: 't2-old', status: 'delivered', task_type: 'task2', overall_band_score: 5.5, created_at: '2026-12-01T10:00:00Z' };
    const newerT2 = { id: 't2-new', status: 'delivered', task_type: 'task2', overall_band_score: 6.5, created_at: '2026-12-10T10:00:00Z' };
    const olderT1 = { id: 't1-old', status: 'delivered', task_type: 'task1_academic', overall_band_score: 5.0, created_at: '2026-12-02T10:00:00Z' };
    const newerT1 = { id: 't1-new', status: 'delivered', task_type: 'task1_general', overall_band_score: 6.0, created_at: '2026-12-11T10:00:00Z' };
    assert.deepEqual(
      writingRow({ essays: [newerT2, olderT2] }),
      { done: '2 bài đã nộp', result: 'Band 6.5 (Task 2)' },
    );
    assert.deepEqual(
      writingRow({ essays: [olderT2, newerT2] }),
      { done: '2 bài đã nộp', result: 'Band 6.5 (Task 2)' },
    );
    assert.deepEqual(
      writingRow({ essays: [olderT2, olderT1, newerT2, newerT1] }),
      { done: '4 bài đã nộp', result: 'Task 2 Band 6.5 · Task 1 Band 6.0' },
    );

    // Missing/unknown task_type falls back to legacy single-band copy without hiding newer untyped essays,
    // and delivered rows without a band (e.g. sealed mock essays) fall back to "Chưa có band".
    assert.deepEqual(
      writingRow({
        essays: [
          { id: 'u-new', status: 'delivered', overall_band_score: 7.0, created_at: '2026-12-15T10:00:00Z' },
          olderT2,
        ],
      }),
      { done: '2 bài đã nộp', result: 'Band 7.0' },
    );
    assert.deepEqual(
      writingRow({
        essays: [{ id: 'sealed', status: 'delivered', task_type: 'task2', overall_band_score: null }],
      }),
      { done: '1 bài đã nộp', result: 'Chưa có band' },
    );
  });

  test('Writing (PROGRESS-HIDDEN-BAND-FALLBACK-1): the newest essay without a band never falls back to an older band', () => {
    const essay = (id, task_type, overall_band_score, day) => ({
      id, status: 'delivered', task_type, overall_band_score, created_at: `2026-12-${day}T10:00:00Z`,
    });
    const t2Hidden = essay('t2-new', 'task2', null, '12');
    const t2Old = essay('t2-old', 'task2', 6.5, '05');
    const t1Hidden = essay('t1-new', 'task1_general', null, '11');
    const t1Banded = essay('t1-band', 'task1_academic', 6.0, '10');
    const t2Banded = essay('t2-band', 'task2', 6.5, '13');
    const waiting = [{ status: 'submitted', task_type: 'task2' }, { status: 'grading', task_type: 'task2' }];
    const cases = [
      ['both have a band', [t2Banded, t1Banded], 'Task 2 Band 6.5 · Task 1 Band 6.0'],
      ['only Task 2 lacks one', [t2Hidden, t1Banded, t2Old], 'Task 2 chưa có band · Task 1 Band 6.0'],
      ['only Task 1 lacks one', [t2Banded, t1Hidden, t1Banded], 'Task 2 Band 6.5 · Task 1 chưa có band'],
      ['both lack one', [t2Hidden, t1Hidden, t2Old, t1Banded], 'Chưa có band'],
      ['one group, newest lacks one', [t2Hidden, t2Old], 'Chưa có band'],
      ['one group with a band', [t2Banded, t2Old], 'Band 6.5 (Task 2)'],
      ['untyped newest lacks one', [essay('u', undefined, null, '14'), t2Old], 'Chưa có band'],
      ['Task 2 lacks one, two waiting', [...waiting, t2Hidden, t1Banded, t2Old], 'Task 2 chưa có band · Task 1 Band 6.0 · 2 bài đang chấm'],
      ['nothing to show, two waiting', [...waiting, t2Hidden, t2Old], 'Đang chấm'],
    ];
    for (const [name, essays, result] of cases) {
      const row = { done: `${essays.length} bài đã nộp`, result };
      assert.deepEqual(writingRow({ essays }), row, name);
      assert.deepEqual(writingRow({ essays: [...essays].reverse() }), row, `${name}, reversed`);
    }
  });

  test('Listening (skill-hub full+mini) and vocabulary: band only when history carries one, else "Đúng a trên b câu"', () => {
    // Updated from /api/listening/overview to /api/student/skill-hub?skill=listening (PROG-LISTENING-ROW-1)
    // so full + mini Listening tests are counted consistently with the Reading row.
    assert.deepEqual(listeningRow({
      skill: 'listening',
      catalog: [
        { group: 'full', label: 'Đề đầy đủ', count: 10, done: 3, href: '/listening' },
        { group: 'mini', label: 'Đề ngắn', count: 5, done: 2, href: '/listening/mini-test' },
      ],
      history: [{ title: 'L1', result: { band: 6.5, correct: 28, total: 40, pending: false }, href: '/listening/result?attempt_id=l1' }],
      degraded: [],
    }), { done: '5 bài đã làm', result: 'Band 6.5' });
    assert.deepEqual(listeningRow({
      skill: 'listening',
      catalog: [{ group: 'mini', label: 'Đề ngắn', count: 5, done: 1, href: '/listening/mini-test' }],
      history: [{ title: 'LM1', result: { band: null, correct: 5, total: 8, pending: false }, href: '/listening/result?attempt_id=l2' }],
      degraded: ['history'],
    }), { done: '1 bài đã làm', result: 'Đúng 5 trên 8 câu', warning: 'Một phần số liệu Listening chưa tải được, số trên có thể thiếu.' });
    assert.equal(listeningRow({ skill: 'listening', catalog: [], history: [], degraded: ['catalog'] }), null);
    assert.deepEqual(listeningRow({
      skill: 'listening',
      catalog: [{ group: 'full', label: 'Đề đầy đủ', count: 10, done: 0, href: '/listening' }],
      history: [],
      degraded: [],
    }), { done: 'Chưa làm bài nào', result: null });
    // D-110 (PROG-SKILL-ROW-COPY-1): done=0 with non-catalog history (e.g. class/private attempts without scores) must explain library-vs-other without counting history.length.
    assert.deepEqual(listeningRow({
      skill: 'listening',
      catalog: [{ group: 'full', label: 'Đề đầy đủ', count: 10, done: 0, href: '/listening' }],
      history: [
        { title: 'Class L1', result: { band: null, correct: null, total: null, pending: false }, href: '/listening/review?attempt_id=lp1' },
        { title: 'Class L2', result: { band: null, correct: null, total: null, pending: false }, href: '/listening/review?attempt_id=lp2' },
      ],
      degraded: [],
    }), { done: 'Chưa làm đề nào trong Kho bài luyện · đã có lượt làm bài khác', result: null });
    assert.equal(listeningRow(null), null);
    assert.deepEqual(vocabRow({ totals: { sessions: 0 }, recent_sessions: [] }), { done: 'Chưa có phiên Quick Check nào', result: null });
    assert.deepEqual(vocabRow({ totals: { sessions: 9 }, recent_sessions: [] }), { done: '9 phiên Quick Check', result: null });
    assert.equal(vocabRow({}), null);
    assert.deepEqual(grammarRow({ totals: { sessions: 3 }, recent_sessions: [{ total_questions: 10, total_correct: 8 }] }), {
      done: '3 lượt luyện',
      result: 'Đúng 8 trên 10 câu',
    });
    assert.deepEqual(grammarRow({ totals: { sessions: 0 }, recent_sessions: [] }), { done: 'Chưa luyện lượt nào', result: null });
    assert.equal(grammarRow({}), null);
    assert.deepEqual(readingRow({
      skill: 'reading',
      catalog: [{ group: 'test', label: 'Đề đầy đủ', count: 10, done: 3, href: '/reading/test' }],
      history: [{ title: 'T1', result: { band: 7.0, correct: 31, total: 40, pending: false }, href: '/reading/review?attempt_id=1' }],
      degraded: [],
    }), { done: '3 bài đã làm', result: 'Band 7.0' });
    assert.deepEqual(readingRow({
      skill: 'reading',
      catalog: [{ group: 'mini', label: 'Đề ngắn', count: 5, done: 1, href: '/reading/mini-test' }],
      history: [{ title: 'M1', result: { band: null, correct: 11, total: 13, pending: false }, href: '/reading/review?attempt_id=2' }],
      degraded: ['history'],
    }), { done: '1 bài đã làm', result: 'Đúng 11 trên 13 câu', warning: 'Một phần số liệu Reading chưa tải được, số trên có thể thiếu.' });
    assert.deepEqual(readingRow({
      skill: 'reading',
      catalog: [],
      history: [{ title: 'T1', result: { band: 7.0, correct: 31, total: 40, pending: false }, href: '/reading/review?attempt_id=1' }],
      degraded: ['catalog'],
    }), {
      done: 'Chưa đọc được số bài đã làm',
      result: 'Band 7.0',
      warning: 'Một phần số liệu Reading chưa tải được, số trên có thể thiếu.',
    });
    // D-110 (PROG-SKILL-ROW-COPY-1): replaced "Chưa làm bài công khai nào" with clearer copy distinguishing Kho bài luyện from other attempts.
    assert.deepEqual(readingRow({
      skill: 'reading',
      catalog: [{ group: 'test', label: 'Đề đầy đủ', count: 10, done: 0, href: '/reading/test' }],
      history: [{ title: 'Private class paper', result: { band: 7.0, correct: 31, total: 40, pending: false }, href: '/reading/review?attempt_id=1' }],
      degraded: [],
    }), {
      done: 'Chưa làm đề nào trong Kho bài luyện · đã có lượt làm bài khác',
      result: 'Band 7.0',
    });
    assert.deepEqual(readingRow({
      skill: 'reading',
      catalog: [{ group: 'test', label: 'Đề đầy đủ', count: 10, done: 0, href: '/reading/test' }],
      history: [],
      degraded: [],
    }), {
      done: 'Chưa làm bài nào',
      result: null,
    });
    assert.equal(readingRow({ skill: 'reading', catalog: [], history: [], degraded: ['catalog'] }), null);
    assert.equal(readingRow(null), null);
  });

  test('goal, kill switch and content_expired detection', () => {
    assert.deepEqual(goalFromMe({ target_band: 7, exam_date: '2027-03-20' }), { band: '7.0', examDate: '2027-03-20' });
    assert.deepEqual(goalFromMe(null), { band: '', examDate: '' });
    assert.equal(isFeatureDisabled({ status: 503, detail: { error_code: 'feature_disabled' } }), true);
    assert.equal(isFeatureDisabled({ status: 503, detail: null }), false);
    assert.equal(isContentExpired({ status: 410, detail: { error_code: 'content_expired' } }), true);
    assert.equal(isContentExpired({ status: 410, detail: 'content_expired' }), true);
    assert.equal(isContentExpired({ status: 404, detail: 'content_expired' }), false);
  });
});

test('classMeIncomplete: degraded, unnamed rows or no list are a warning; a real "no class" is not', async () => {
  const { classMeIncomplete } = await import('../lib/account-model.mjs');
  assert.equal(classMeIncomplete({ has_class: true, degraded: ['class'], classes: [{ id: 'k', name: 'Lớp tối' }] }), true);
  assert.equal(classMeIncomplete({ has_class: true, classes: [{ id: 'k', name: null }] }), true);
  assert.equal(classMeIncomplete({ has_class: true }), true);
  assert.equal(classMeIncomplete({ has_class: true, classes: [{ id: 'k', name: 'Lớp tối' }] }), false);
  assert.equal(classMeIncomplete({ has_class: false }), false);
  assert.equal(classMeIncomplete(null), false);
});

test('mockOverallLine: selects by released_at, hides incomplete/missing, and compares target_band only when both exist', () => {
  assert.equal(mockOverallLine(null, { target_band: 7.0 }), null);
  assert.equal(mockOverallLine({ sittings: [] }, { target_band: 7.0 }), null);
  assert.equal(mockOverallLine({
    sittings: [{ sitting_id: 's1', title: 'Thi thử 1', released: true, overall: 6.5, banded_skill_count: 3, overall_min_skills: 4, released_at: '2026-12-10T03:00:00Z' }],
  }, { target_band: 7.0 }), null);

  const sittings = {
    sittings: [
      { sitting_id: 'older-release', title: 'Thi thử tháng 11', released: true, overall: 6.0, banded_skill_count: 4, overall_min_skills: 4, released_at: '2026-12-01T03:00:00Z' },
      { sitting_id: 'newer-release', title: 'Thi thử tháng 12', released: true, overall: 6.5, banded_skill_count: 4, overall_min_skills: 4, released_at: '2026-12-10T03:00:00Z' },
    ],
  };
  assert.deepEqual(mockOverallLine(sittings, { target_band: 7.5 }), {
    sittingId: 'newer-release',
    overall: 6.5,
    summary: 'Band 6.5 · thi thử Thi thử tháng 12, 10/12/2026',
    goalNote: 'còn thiếu 1.0 band so với mục tiêu 7.5',
  });
  assert.equal(mockOverallLine(sittings, { target_band: 6.5 })?.goalNote, 'đã đạt mục tiêu');
  assert.equal(mockOverallLine(sittings, null)?.goalNote, null);
});
