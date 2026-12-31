// G09-T11a (ADMINIA-0074 FR-022…FR-024, FR-030, FR-031): learner profile model.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';

import {
  ATTEMPT_SKILLS, ATTEMPT_STATES, CARE_NOTES_UNAVAILABLE_TEXT, CARE_NOTE_SAVED_UNREADABLE_TEXT,
  CARE_NOTE_UNCERTAIN_TEXT,
  LOG_SOURCES, PROFILE_TABS, ROLE_OPTIONS, TAB_PENDING, alertActionTab, alertsView,
  attemptActionLabel, attemptSkillLabel, attemptStateLabel, attemptsFailedText, classifyCareNoteError,
  formatDayMonth, formatLogTime, isCareNoteDue, learnerCreditsSide, logFailedText, logSourceLabel, logUnavailableText,
  normalizeCareNotes, normalizeLearnerAttempts, normalizeLearnerLog, removeConfirmText, roleChangeBlocked,
  roleConfirmText, roleErrorText, roleLabel, roleResultText, vnTodayIso, assignedView, canonicalHref,
  continuityView, failedText, goalConfirmText, goalErrorText, goalSeen, goalView, parseTab, scoresView,
  sideView, tabHref,
} from '../lib/admin-learner-profile-model.mjs';
import { adminRouteFor } from '../lib/admin-nav-registry.mjs';

const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');
const U = 'u-10000000-0000-0000-0000-000000000001';
const S = 's-20000000-0000-0000-0000-000000000002';
const NOW = new Date('2026-11-17T03:00:00Z'); // 10:00 Tuesday 17/11 in Vietnam

describe('tabs in the URL (FR-023)', () => {
  it('has exactly five tabs, Tổng quan without ?tab=', () => {
    assert.deepEqual(PROFILE_TABS.map((t) => t.id), ['tong-quan', 'hoc-tap', 'ghi-chu', 'khoa-va-quyen', 'nhat-ky']);
    assert.equal(tabHref(U, 'tong-quan'), `/admin/learners/${U}`);
    assert.equal(tabHref(U, 'nhat-ky'), `/admin/learners/${U}?tab=nhat-ky`);
    assert.equal(parseTab('?tab=khoa-va-quyen'), 'khoa-va-quyen');
    assert.equal(parseTab('?tab=xoa'), 'tong-quan');
    assert.equal(parseTab(''), 'tong-quan');
    assert.equal(TAB_PENDING['khoa-va-quyen'], undefined);
    assert.equal(TAB_PENDING['hoc-tap'], undefined);
    assert.equal(TAB_PENDING['ghi-chu'], undefined);
    assert.equal(TAB_PENDING['nhat-ky'], undefined);
  });

  it('an s- ref of a person with an account moves to the u- ref and keeps the tab (FR-022)', () => {
    assert.equal(canonicalHref(S, U, 'tab=hoc-tap'), `/admin/learners/${U}?tab=hoc-tap`);
    assert.equal(canonicalHref(U, U, ''), null);
    assert.equal(canonicalHref(U.toUpperCase(), U, ''), null);
  });
});

describe('Tổng quan blocks (FR-024)', () => {
  it('alerts: open ones, those checked off and those a read cannot decide', () => {
    const v = alertsView({ open: [{ code: 'inactive', text: 'Không hoạt động 9 ngày', action: 'Gửi nhắc' }],
      checked_off: ['course_expiring', 'low_credits', 'band_drop'], undecided: ['late_streak'] });
    assert.equal(v?.open.length, 1);
    assert.equal(v?.off, 'Không bật: quyền khoá sắp hết hạn · sắp hết lượt chấm · điểm tụt.');
    assert.equal(v?.undecided, 'Chưa xác định được: nộp trễ liên tiếp.');
    assert.equal(alertsView(null), null);
  });

  it('goal: both sources labelled, the gap in days, and no band estimate without a full mock (FR-030)', () => {
    const goal = { admin: { target_band: 6.5, target_date: '2027-03-20' }, learner: { target_band: 7, exam_date: '2026-11-17' },
      conflict: true, estimated_band: null };
    const v = goalView(goal, NOW);
    assert.deepEqual(v?.rows.map((r) => [r.source, r.band, r.date]), [['Admin nhập', '6.5', '20/03/2027'], ['Học viên khai', '7.0', '17/11/2026']]);
    assert.equal(v?.rows[1].left, 'hôm nay');
    assert.match(v?.rows[0].left ?? '', /^còn \d+ ngày$/);
    assert.equal(v?.conflict, true);
    assert.match(v?.estimated ?? '', /^Chưa có band ước tính/);
    assert.match(goalConfirmText(v, 'learner'), /band 7\.0, ngày thi 17\/11\/2026 \(học viên khai\) vào cả hồ sơ lớp và trang Tài khoản/);
    assert.deepEqual(goalSeen(goal), { admin: { target_band: 6.5, target_date: '2027-03-20' }, learner: { target_band: 7, exam_date: '2026-11-17' } });
    assert.equal(goalView({ ...goal, estimated_band: 6 }, NOW)?.estimated.startsWith('Band ước tính hiện tại: 6.0'), true);
  });

  it('a refused or failed goal write keeps the API sentence and never says saved', () => {
    assert.equal(goalErrorText({ code: 'goal_changed', message: 'Mục tiêu vừa được sửa sau khi trang mở.' }), 'Mục tiêu vừa được sửa sau khi trang mở.');
    // A 5xx (code replaced by internal_error) or a network failure may have
    // committed: never "nothing was written".
    for (const err of [new Error('Network down'), { status: 503, code: 'internal_error', message: 'Lỗi máy chủ.' }, { status: 503, code: 'goal_saved_unreadable', message: 'x' }]) {
      const text = goalErrorText(err);
      assert.match(text, /^Chưa chắc mục tiêu đã được lưu/);
      assert.doesNotMatch(text, /Không có gì được ghi/);
    }
  });

  it('continuity: 8 × 7 grid, future days empty, minutes compared (FR-031)', () => {
    const weeks = Array.from({ length: 8 }, (_, w) => Array.from({ length: 7 }, (_, d) => (w === 7 && d > 1 ? null : d % 2 === 0)));
    const v = continuityView({ weeks, streak_days: 3, minutes_this_week: 65, minutes_last_week: 180 });
    assert.equal(v?.weeks.length, 8);
    assert.deepEqual(v?.weeks[7].cells, ['on', 'off', 'future', 'future', 'future', 'future', 'future']);
    assert.equal(v?.pastDays, 51);
    assert.equal(v?.streak, 'Chuỗi ngày học hiện tại: 3 ngày.');
    assert.equal(v?.minutes, 'Tuần này 65 phút, tuần trước 180 phút (giảm 115 phút).');
  });

  it('assigned work: counts, and undecided lesson items said, not counted', () => {
    const v = assignedView({ on_time: 15, late: 1, missing: 0, undecided: 2, open: [], overdue: [] });
    assert.deepEqual(v?.counts.map((c) => c.value), [15, 1, 0]);
    assert.match(v?.undecided ?? '', /^2 bài của buổi học chưa xác định được/);
  });

  it('scores: one line per series, "Chưa có bài đã trả" when empty, milestones not yet built', () => {
    const v = scoresView({ grammar: [{ at: '2026-11-10T00:00:00Z', pct: 66, lesson_no: 12 }], writing: [{ at: null, band: 6 }],
      speaking: [], mock: [], milestones: null });
    assert.deepEqual(v?.series.map((s) => s.points), ['B12 66%', '6.0', 'Chưa có bài đã trả', 'Chưa có bài đã trả']);
    assert.equal(v?.milestones, 'Mốc giữa kỳ, cuối kỳ: chưa có.');
  });

  it('right column: no source yet reads "chưa có", carried credits get their own end date (FR-056)', () => {
    const empty = sideView({ due_notes: null, courses: null, credits_left: null, credits_carried: null });
    assert.equal(empty.dueNotes, 'Việc đã hẹn: chưa có.');
    assert.match(empty.credits, /^chưa có/);
    assert.equal(empty.carried, '');
    const carried = sideView({ due_notes: [], courses: [], credits_left: 12, credits_carried: { amount: 6, expires_at: '2027-01-20' } });
    assert.equal(carried.credits, '12 lượt');
    assert.equal(carried.carried, 'trong đó 6 lượt chuyển từ khoá trước, dùng tới 20/01/2027');
    assert.doesNotMatch(JSON.stringify(carried), /50%/);
  });

  it('names the blocks that failed', () => {
    assert.equal(failedText(['scores', 'assignments']), 'Chưa đọc được: Điểm theo thời gian, Bài được giao (có bài chưa xác định được). Các khối khác vẫn đúng.');
    assert.equal(failedText([]), '');
  });
});

describe('page wiring', () => {
  it('is a context page of Học viên, 404 with the flag off; the danger zone lives only in Khoá và quyền', () => {
    assert.equal(adminRouteFor('/admin/learners/[ref]')?.kind, 'context');
    const page = read('app/(authed-admin)/(learners)/admin/learners/[ref]/page.tsx');
    assert.match(page, /requireAdminFrameV2\(\);/);
    const view = read('app/(authed-admin)/(learners)/admin/learners/[ref]/admin-learner-profile.tsx');
    assert.doesNotMatch(view, /Vùng nguy hiểm|Thu hồi quyền|Gỡ khỏi lớp|changeUserRole|removeFromCohort/);
    const access = read('app/(authed-admin)/(learners)/admin/learners/[ref]/learner-access-tab.tsx');
    assert.match(access, /Vùng nguy hiểm/);
    // No new write route, and no account lock for learners (the route accepts staff only).
    const api = read('lib/admin-learners-api.ts');
    assert.doesNotMatch(api + access, /\/active'|\/active`|revoke-sessions/);
  });
});

describe('Khoá và quyền (FR-033; G09-T11b)', () => {
  it('offers the three roles the API accepts, and says a self-signed-up account is a learner', () => {
    assert.deepEqual(ROLE_OPTIONS.map((o) => o.value), ['student', 'instructor', 'admin']);
    assert.equal(roleLabel('user'), 'Học viên (tự đăng ký)');
    assert.equal(roleLabel('instructor'), 'Giảng viên');
  });

  it('blocks a role change for no account, oneself and a suspended account', () => {
    const account = { user_id: 'u1', role: 'student', is_active: true };
    assert.equal(roleChangeBlocked(account, 'admin-1'), '');
    assert.match(roleChangeBlocked(null, 'admin-1'), /chưa có tài khoản/);
    assert.match(roleChangeBlocked(account, 'u1'), /chính mình/);
    // is_active is the activation flag for a learner, not a suspension: never a block.
    assert.equal(roleChangeBlocked({ ...account, is_active: false }, 'admin-1'), '');
  });

  it('the confirm says what happens: demotion revokes sessions, admin opens everything', () => {
    assert.match(roleConfirmText('Lan', 'instructor', 'student'), /từ Giảng viên sang Học viên\? Mọi phiên đăng nhập/);
    assert.match(roleConfirmText('Lan', 'student', 'admin'), /toàn bộ khu quản trị/);
    assert.match(roleConfirmText('Lan', 'student', 'instructor'), /nhật ký bảo mật\.$/);
  });

  it('the result is truthful: unchanged, revocation failed, refused', () => {
    const response = { ok: true, id: 'u1', role: 'student' };
    assert.equal(roleResultText({ ...response, changed: false }, 'student', 'u1').text, 'Vai trò đã là Học viên; không có gì thay đổi.');
    assert.equal(roleResultText({ ...response, changed: true, sessions_revoked: false }, 'student', 'u1').kind, 'error');
    // A retried demotion: role already matches but revocation still failed.
    assert.deepEqual(roleResultText({ ...response, changed: false, sessions_revoked: false }, 'student', 'u1'),
      { kind: 'error', text: 'Vai trò đã là Học viên nhưng chưa thu hồi được phiên đăng nhập. Thu hồi phiên ở trang Người dùng.' });
    assert.equal(roleResultText({ ...response, changed: true, sessions_revoked: true }, 'student', 'u1').text, 'Đã đổi vai trò sang Học viên.');
    assert.match(roleErrorText({ code: 'step_up_required' }), /mã hai bước/);
    assert.equal(roleErrorText({ code: 'step_up_required', reason: 'new_factor_cooloff', message: 'Mã hai bước vừa đổi; thử lại sau 23 giờ.' }),
      'Chưa đổi vai trò: Mã hai bước vừa đổi; thử lại sau 23 giờ.');
    assert.equal(roleErrorText({ code: 'last_admin', message: 'Phải còn ít nhất một admin.' }), 'Chưa đổi vai trò: Phải còn ít nhất một admin.');
  });

  it('"Gỡ khỏi lớp" names what stays', () => {
    assert.match(removeConfirmText('Lan', 'Tue–Thu'), /Quyền khoá học và lịch sử bài làm giữ nguyên/);
  });
});

describe('LEARNER-BOUGHT-NOT-STARTED-1 (D-333)', () => {
  it('only the purchase alert opens a tab, the Khoá và quyền tab', () => {
    assert.equal(alertActionTab('bought_not_started'), 'khoa-va-quyen');
    assert.ok(PROFILE_TABS.some((t) => t.id === alertActionTab('bought_not_started')));
    for (const code of ['late_streak', 'inactive', 'band_drop', 'course_expiring', 'low_credits', 'other']) {
      assert.equal(alertActionTab(code), null);
    }
    assert.equal(tabHref(U, alertActionTab('bought_not_started')), `/admin/learners/${U}?tab=khoa-va-quyen`);
  });

  it('labels the new code and its read failure', () => {
    assert.equal(alertsView({ open: [], checked_off: ['bought_not_started'], undecided: [] }).off, 'Không bật: mua khoá, chưa học.');
    assert.match(failedText(['course_access']), /Khoá và quyền \(mua khoá online\)/);
  });
});

describe('Nhật ký hệ thống model (#119 PR 1)', () => {
  it('labels all eight log sources cleanly', () => {
    assert.deepEqual(LOG_SOURCES, ['access_code', 'security', 'class', 'role', 'entitlement', 'credit', 'order', 'goal']);
    for (const source of LOG_SOURCES) {
      const label = logSourceLabel(source);
      assert.ok(label && label !== source, source);
    }
    assert.equal(logSourceLabel(null), 'Không rõ');
  });

  it('normalizes log items, defaults null actor_name to "Không rõ", and formats time in VN timezone', () => {
    const out = normalizeLearnerLog({
      items: [
        { id: '1', at: '2026-11-23T18:30:00.000000Z', actor_name: null, source: 'role', text: 'Đổi vai trò' },
        { id: '2', at: '2026-11-23T04:00:00.000000Z', actor_name: 'Admin A', source: 'class', text: 'Gán lớp' },
      ],
      next_cursor: 'cur-2',
      sources_failed: ['actors', 'security'],
      sources_unavailable: ['entitlement', 'credit', 'order'],
    });
    assert.equal(out.items.length, 2);
    assert.equal(out.items[0].actorName, 'Không rõ');
    assert.equal(out.items[0].sourceLabel, 'Vai trò');
    assert.match(out.items[0].atLabel, /24\/11\/2026/); // 18:30Z -> 01:30 next day VN
    assert.equal(out.items[1].actorName, 'Admin A');
    assert.equal(out.nextCursor, 'cur-2');
    assert.equal(logFailedText(out.sourcesFailed), 'Chưa đọc được: Người thực hiện, Bảo mật.');
    assert.equal(logUnavailableText(out.sourcesUnavailable), 'Chưa có dữ liệu cho: Quyền học, Lượt chấm AI, Đơn đăng ký.');
    assert.doesNotMatch(logUnavailableText(out.sourcesUnavailable), /không có thay đổi/i);
    assert.equal(formatLogTime('invalid'), 'Không rõ');
  });

  it('handles empty/missing payloads without throwing', () => {
    assert.deepEqual(normalizeLearnerLog(null), {
      items: [],
      nextCursor: null,
      sourcesFailed: [],
      sourcesUnavailable: [],
    });
    assert.equal(logFailedText([]), '');
    assert.equal(logUnavailableText([]), '');
  });
});

describe('Học tập model (#119 PR 2)', () => {
  it('labels all five skills, six states, and uses "Mở danh sách chấm" only for mock', () => {
    assert.deepEqual(ATTEMPT_SKILLS, ['speaking', 'writing', 'reading', 'listening', 'mock']);
    assert.deepEqual(ATTEMPT_STATES, ['in_progress', 'submitted', 'done', 'failed', 'abandoned', 'other']);
    for (const skill of ATTEMPT_SKILLS) assert.ok(attemptSkillLabel(skill), skill);
    for (const state of ATTEMPT_STATES) assert.ok(attemptStateLabel(state) && attemptStateLabel(state) !== state, state);
    assert.equal(attemptActionLabel('mock'), 'Mở danh sách chấm');
    for (const skill of ['speaking', 'writing', 'reading', 'listening']) {
      assert.equal(attemptActionLabel(skill), 'Mở');
    }
  });

  it('normalizes attempts and validates open_href through internalHref', () => {
    const out = normalizeLearnerAttempts({
      items: [
        {
          skill: 'reading', kind: 'test', id: 'r1', title: 'Cam 18 Test 1', state: 'done',
          result_text: 'Band 7.0 · 30/40', submitted_at: '2026-11-23T18:30:00.000000Z',
          open_href: '/reading/review?attempt_id=r1&from=admin',
        },
        {
          skill: 'mock', kind: 'sitting', id: 'm1', title: 'Thi thử 11', state: 'submitted',
          result_text: null, submitted_at: null,
          open_href: '/admin/mock-reviews?mock_exam_id=ex1',
        },
        {
          skill: 'writing', kind: 'essay', id: 'w1', title: 'Task 2', state: 'done',
          result_text: 'Band 6.5', submitted_at: '2026-11-22T02:00:00.000000Z',
          open_href: '//evil.com/steal',
        },
        {
          skill: 'speaking', kind: 'practice', id: 's1', title: 'Part 1', state: 'done',
          result_text: 'Band 6.0', submitted_at: '2026-11-22T01:00:00.000000Z',
          open_href: 'https://evil.com/phish',
        },
        {
          skill: 'listening', kind: 'test', id: 'l1', title: 'Listening 1', state: 'done',
          result_text: 'Band 6.5', submitted_at: '2026-11-21T01:00:00.000000Z',
          open_href: 'javascript:alert(1)',
        },
      ],
      next_cursor: 'cur-2',
      writing_repeated_errors: [{ mistake_type: 'Article', count: 3, criterion: 'GRA' }],
      weak_grammar_groups: [{ tag: 'tenses', label_vi: 'Các thì', category: 'verb', occurrence_count: 4, last_seen_at: null }],
      sources_failed: ['listening', 'writing_repeated_errors'],
    });
    assert.equal(out.items[0].openHref, '/reading/review?attempt_id=r1&from=admin');
    assert.equal(out.items[0].actionLabel, 'Mở');
    assert.match(out.items[0].submittedLabel, /24\/11\/2026/);
    assert.equal(out.items[1].openHref, '/admin/mock-reviews?mock_exam_id=ex1');
    assert.equal(out.items[1].actionLabel, 'Mở danh sách chấm');
    assert.equal(out.items[1].resultText, '—');
    assert.equal(out.items[1].submittedLabel, '—');
    assert.equal(out.items[2].openHref, null);
    assert.equal(out.items[3].openHref, null);
    assert.equal(out.items[4].openHref, null);
    assert.equal(out.nextCursor, 'cur-2');
    assert.deepEqual(out.writingRepeatedErrors, [{ mistakeType: 'Article', count: 3, criterion: 'GRA' }]);
    assert.deepEqual(out.weakGrammarGroups, [{ tag: 'tenses', labelVi: 'Các thì', category: 'verb', occurrenceCount: 4, lastSeenAt: null }]);
    assert.equal(attemptsFailedText(out.sourcesFailed), 'Chưa đọc được: Listening, Lỗi lặp lại ở Writing.');
  });

  it('keeps null insights distinct from empty arrays', () => {
    const out = normalizeLearnerAttempts({
      items: [],
      next_cursor: null,
      writing_repeated_errors: null,
      weak_grammar_groups: [],
      sources_failed: [],
    });
    assert.equal(out.writingRepeatedErrors, null);
    assert.deepEqual(out.weakGrammarGroups, []);
    assert.equal(attemptsFailedText([]), '');
  });
});

describe('Ghi chú chăm sóc model (#425)', () => {
  it('computes "Đến hạn" around Vietnam midnight (16:59Z vs 17:00Z)', () => {
    const beforeMidnightVn = new Date('2026-11-23T16:59:59Z'); // 23:59:59 23/11 VN
    const atMidnightVn = new Date('2026-11-23T17:00:00Z');     // 00:00:00 24/11 VN
    assert.equal(vnTodayIso(beforeMidnightVn), '2026-11-23');
    assert.equal(vnTodayIso(atMidnightVn), '2026-11-24');

    const dueTomorrow = { isInitial: false, doneAt: null, dueOn: '2026-11-24' };
    assert.equal(isCareNoteDue(dueTomorrow, beforeMidnightVn), false);
    assert.equal(isCareNoteDue(dueTomorrow, atMidnightVn), true);
    assert.equal(isCareNoteDue({ ...dueTomorrow, doneAt: '2026-11-24T01:00:00Z' }, atMidnightVn), false);
    assert.equal(isCareNoteDue({ ...dueTomorrow, isInitial: true }, atMidnightVn), false);
    assert.equal(formatDayMonth('2026-11-24'), '24/11');
  });

  it('normalizes care notes and keeps initial note non-editable', () => {
    const now = new Date('2026-11-24T02:00:00Z');
    const out = normalizeCareNotes({
      items: [
        {
          id: 'n1', author_name: 'Cô Lan', created_at: '2026-11-23T18:00:00Z',
          body: 'Hẹn gọi lại', next_action: 'Gọi phụ huynh', due_on: '2026-11-24',
          done_at: null, is_initial: false, editable: true,
        },
        {
          id: null, author_name: null, created_at: '2026-11-01T00:00:00Z',
          body: 'Ghi chú ban đầu từ hồ sơ', next_action: null, due_on: null,
          done_at: null, is_initial: true, editable: true,
        },
      ],
    }, now);
    assert.equal(out.items[0].isDue, true);
    assert.equal(out.items[0].dueLabel, '24/11');
    assert.equal(out.items[0].editable, true);
    assert.match(out.items[0].createdLabel, /24\/11\/2026/);
    assert.equal(out.items[1].id, null);
    assert.equal(out.items[1].authorName, 'Không rõ');
    assert.equal(out.items[1].isInitial, true);
    assert.equal(out.items[1].editable, false);
    assert.equal(out.items[1].isDue, false);
  });

  it('classifies 503 unavailable, 503 saved_unreadable, 409, 404, and 422 errors accurately', () => {
    assert.equal(
      classifyCareNoteError({ status: 503, code: 'care_notes_unavailable' }, 'read').text,
      CARE_NOTES_UNAVAILABLE_TEXT,
    );
    assert.equal(
      classifyCareNoteError({ status: 503, code: 'internal_error', detail: { error_code: 'internal_error' } }, 'read').kind,
      'unavailable',
    );
    assert.equal(
      classifyCareNoteError({ status: 503, code: 'care_note_saved_unreadable', message: 'Đã lưu rồi.' }, 'patch').kind,
      'saved_unreadable',
    );
    assert.equal(
      classifyCareNoteError({ status: 503, code: 'care_note_saved_unreadable' }, 'patch').text,
      CARE_NOTE_SAVED_UNREADABLE_TEXT,
    );
    // Unknown write 503s (e.g. internal_error or missing code) are uncertain:
    // keep draft text open, reload GET, and never claim "Đã lưu".
    for (const err of [
      { status: 503, detail: { error_code: 'internal_error' } },
      { status: 503, error_code: 'internal_error' },
      { status: 503 },
    ]) {
      const action = err.error_code ? 'delete' : 'create';
      const out = classifyCareNoteError(err, action);
      assert.equal(out.kind, 'uncertain');
      assert.equal(out.text, CARE_NOTE_UNCERTAIN_TEXT);
      assert.doesNotMatch(out.text, /Đã lưu/);
    }
    assert.equal(
      classifyCareNoteError({ status: 503, code: 'care_notes_unavailable' }, 'create').kind,
      'unavailable',
    );
    assert.deepEqual(
      classifyCareNoteError({ status: 409, code: 'note_locked', message: 'Khoá sau 12 giờ.' }, 'patch'),
      { kind: 'reload', text: 'Khoá sau 12 giờ.', fieldErrors: {} },
    );
    assert.deepEqual(
      classifyCareNoteError({ status: 404, code: 'note_not_found', message: 'Không thấy.' }, 'delete'),
      { kind: 'reload', text: 'Không thấy.', fieldErrors: {} },
    );
    const val = classifyCareNoteError({
      status: 422,
      detail: [{ loc: ['body', 'body'], type: 'string_too_long' }],
    }, 'create');
    assert.equal(val.kind, 'validation');
    assert.ok(val.fieldErrors.body);
  });

  it('reloads on create when the error has no HTTP status (network/timeout)', () => {
    for (const err of [new Error('Network down'), { message: 'Request timed out' }, { status: 0 }, { status: null }]) {
      const classified = classifyCareNoteError(err, 'create');
      assert.equal(classified.kind, 'reload');
      assert.match(classified.text, /Kiểm tra danh sách ghi chú trước khi gửi lại\./);
    }
    assert.equal(classifyCareNoteError(new Error('Network down'), 'read').kind, 'error');
  });
});

describe('learnerCreditsSide (mục 136 · D-474)', () => {
  const UID = '10000000-0000-0000-0000-000000000001';

  it('formats 2 courses with carry line and builds u- href from u- or s- ref', () => {
    const access = {
      items: [
        {
          entitlement_id: 'e1',
          kind: 'online',
          title: 'IELTS 6.5',
          short_title: 'IELTS 6.5',
          state: 'active',
          expires_at: '2027-03-20T00:00:00Z',
          credits: { balance: 8, carry_balance: 3, carry_expires_at: '2027-01-20T00:00:00Z' },
        },
        {
          entitlement_id: 'e2',
          kind: 'repractice',
          title: 'Course 1 luyện lại',
          short_title: 'Course 1',
          state: 'expired',
          expires_at: '2026-10-01T00:00:00Z',
          credits: { balance: 0, carry_balance: 0, carry_expires_at: null },
        },
      ],
    };
    const outU = learnerCreditsSide(access, { balance: 8 }, `u-${UID}`, UID);
    assert.deepEqual(
      outU.courses.map((c) => c.text),
      ['IELTS 6.5 · Còn hiệu lực · 20/03/2027', 'Course 1 · Đã hết hạn · 01/10/2026'],
    );
    assert.equal(outU.creditsText, '8 lượt');
    assert.deepEqual(outU.carried, ['IELTS 6.5: trong đó 3 lượt chuyển, dùng tới 20/01/2027']);
    assert.equal(outU.creditsHref, `/admin/credits?ref=u-${UID}`);

    const outS = learnerCreditsSide(access, { balance: 8 }, S, UID);
    assert.equal(outS.creditsHref, `/admin/credits?ref=u-${UID}`);
    assert.equal(learnerCreditsSide(access, { balance: 8 }, S, null).creditsHref, null);
  });

  it('never turns a legacy class code without a pool into 0', () => {
    const legacyOnly = {
      items: [
        { entitlement_id: null, kind: 'class', course_code: 'C3', title: 'Lớp mã cũ', state: 'active', expires_at: null, credits: null },
      ],
    };
    const out = learnerCreditsSide(legacyOnly, { balance: 0 }, `u-${UID}`, UID);
    assert.equal(out.courses[0].balance, null);
    assert.equal(out.courses[0].balanceText, 'Không có kho lượt');
    assert.equal(out.creditsBalance, null);
    assert.equal(out.creditsText, 'Không có kho lượt');
  });

  it('shows "Không có khoá" for empty access and "0 lượt" when balance is 0 with no legacy-only pool', () => {
    const empty = learnerCreditsSide({ items: [] }, { balance: 0 }, `u-${UID}`, UID);
    assert.equal(empty.courses.length, 0);
    assert.equal(empty.emptyCoursesText, 'Không có khoá');
    assert.equal(empty.creditsBalance, 0);
    assert.equal(empty.creditsText, '0 lượt');
    assert.deepEqual(empty.carried, []);
  });

  it('shows future starts_at/usable_from without changing server total (1007 · D-1291)', () => {
    const startsFuture = '2027-02-04T17:00:00Z'; // 05/02/2027 00:00 VN
    const beforeStart = '2027-02-04T16:59:59Z';
    const access = {
      items: [
        {
          entitlement_id: 'e-old',
          kind: 'online',
          short_title: 'Kỳ cũ',
          state: 'active',
          starts_at: '2026-11-01T00:00:00Z',
          expires_at: '2027-02-04T16:59:59Z',
          credits: { balance: 0, usable_from: '2026-11-01T00:00:00Z', carry_balance: 0, carry_expires_at: null },
        },
        {
          entitlement_id: 'e-new',
          kind: 'online',
          short_title: 'Kỳ mới',
          state: 'active',
          starts_at: startsFuture,
          expires_at: '2027-05-05T10:00:00Z',
          credits: { balance: 40, usable_from: startsFuture, carry_balance: 0, carry_expires_at: null },
        },
        {
          entitlement_id: 'e-nopool',
          kind: 'class',
          short_title: 'Lớp sắp mở',
          state: 'active',
          starts_at: startsFuture,
          expires_at: '2027-05-05T10:00:00Z',
          credits: null,
        },
        {
          entitlement_id: null,
          kind: 'class',
          short_title: 'Mã lớp cũ',
          state: 'active',
          starts_at: null,
          expires_at: null,
          credits: null,
        },
      ],
    };

    const before = learnerCreditsSide(access, { balance: 0 }, `u-${UID}`, UID, beforeStart);
    assert.deepEqual(before.courses.map((c) => c.text), [
      'Kỳ cũ · Còn hiệu lực · 04/02/2027',
      'Kỳ mới · Chưa bắt đầu · dùng được từ 05/02/2027 · 05/05/2027',
      'Lớp sắp mở · Chưa bắt đầu · từ 05/02/2027 · 05/05/2027',
      'Mã lớp cũ · Còn hiệu lực',
    ]);
    assert.equal(before.courses[3].balanceText, 'Không có kho lượt');
    assert.equal(before.creditsText, '0 lượt');

    const atStart = learnerCreditsSide(access, { balance: 40 }, `u-${UID}`, UID, startsFuture);
    assert.equal(atStart.courses[1].text, 'Kỳ mới · Còn hiệu lực · 05/05/2027');
    assert.equal(atStart.courses[2].text, 'Lớp sắp mở · Còn hiệu lực · 05/05/2027');
    assert.equal(atStart.creditsText, '40 lượt');
  });
});
