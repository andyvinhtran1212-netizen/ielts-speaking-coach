import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  buildExamCreatePayload,
  configuredSections,
  customExamNotes,
  examContentStatusLabel,
  filterContentByLevel,
  legacyExamContentPage,
  formatVietnamDateTime,
  mergeRetestCandidates,
  nextExamSection,
  normalizeAssignments,
  normalizeExamContent,
  normalizeExamList,
  normalizeProgress,
  normalizeRetestSummary,
  pickerRowDetail,
  retakeServableSkills,
  vietnamDateIn,
  vietnamDateTimeIn,
  vietnamLocalToIso,
} from '../lib/admin-mock-exams-model.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (...parts) => readFileSync(join(ROOT, ...parts), 'utf8');
const PAGE = read('app', '(authed-admin)/(mock-exams)', 'admin', 'mock-exams', 'page.tsx');
const COMPONENT = read('app', '(authed-admin)/(mock-exams)', 'admin', 'mock-exams', 'admin-mock-exams.tsx');
const ASSIGN = read('app', '(authed-admin)/(mock-exams)', 'admin', 'mock-exams', 'retake-assignment-dialog.tsx');
const CONTENT = read('app', '(authed-admin)/(mock-exams)', 'admin', 'mock-exams', 'exam-content-library.tsx');
const CREATE = read('app', '(authed-admin)/(mock-exams)', 'admin', 'mock-exams', 'exam-create-form.tsx');
const CSS = read('public', 'css', 'admin-mock-exams-next.css');
const LEDGER = read('..', 'docs', 'ROUTE_LEDGER.md');
const WORKFLOW = read('..', '.github', 'workflows', 'next-native-browser.yml');

const examRaw = {
  id: 'exam-1', code: 'M1', title: 'Mock 1', status: 'published', exam_mode: 'sequential',
  is_open: true, active_section: 'listening', cohort_id: 'class-1', listening_test_id: 'lis-1',
  reading_test_id: 'read-1', writing_task1_prompt_id: 'w1', writing_task2_prompt_id: 'w2',
};

describe('Admin Mock Exams native model', () => {
  test('keeps canonical exam identity and rejects duplicate or invalid contract rows', () => {
    const result = normalizeExamList({ exams: [examRaw, examRaw, { id: 'bad', status: 'mystery' }, { title: 'missing id' }] });
    assert.equal(result.rows.length, 1);
    assert.equal(result.malformedCount, 3);
    assert.equal(normalizeExamList({ items: [examRaw] }), null);
  });

  test('derives configured sequence without opening absent L/R sections', () => {
    const exam = normalizeExamList({ exams: [examRaw] }).rows[0];
    assert.deepEqual(configuredSections(exam), ['not_started', 'listening', 'reading', 'writing', 'done']);
    assert.equal(nextExamSection(exam, 'listening'), 'reading');
    // A custom exam without a Writing prompt goes straight from Reading to the end.
    assert.deepEqual(configuredSections({ readingTestId: 'r' }), ['not_started', 'reading', 'done']);
    assert.equal(nextExamSection({ readingTestId: 'r' }, 'reading'), 'done');
    assert.deepEqual(configuredSections({ readingTestId: 'r', writingTask2PromptId: 'w' }), ['not_started', 'reading', 'writing', 'done']);
    // A room that already opened Writing keeps the step.
    assert.deepEqual(configuredSections({ readingTestId: 'r', writingStartedAt: '2026-01-01T00:00:00Z' }), ['not_started', 'reading', 'writing', 'done']);
    assert.deepEqual(retakeServableSkills({ readingTestId: 'r' }), ['reading', 'writing']);
  });

  test('requires canonical create fields and sequential cohort', () => {
    assert.deepEqual(buildExamCreatePayload({ code: '', title: '' }), { ok: false, error: 'Nhập mã đề và tiêu đề.' });
    assert.equal(buildExamCreatePayload({ code: 'M1', title: 'One', examMode: 'sequential' }).ok, false);
    // 1250 (D-1646): invalid minutes are rejected instead of silently defaulting to 60/150.
    assert.deepEqual(buildExamCreatePayload({ code: 'R1', title: 'Retake', examMode: 'retake', readingMinutes: 60, writingMinutes: 60, totalMinutes: 0 }), {
      ok: false, error: 'Nhập số phút từ 1 đến 180.',
    });
    assert.deepEqual(buildExamCreatePayload({ code: 'R1', title: 'Retake', examMode: 'retake', readingMinutes: '', writingMinutes: 60, totalMinutes: 150 }), {
      ok: false, error: 'Nhập số phút từ 1 đến 180.',
    });
    assert.deepEqual(buildExamCreatePayload({ code: 'R1', title: 'Retake', examMode: 'retake', readingMinutes: '20.5', writingMinutes: 60, totalMinutes: 150 }), {
      ok: false, error: 'Nhập số phút từ 1 đến 180.',
    });
    assert.deepEqual(buildExamCreatePayload({ code: 'R1', title: 'Retake', examMode: 'retake', readingMinutes: 181, writingMinutes: 60, totalMinutes: 150 }), {
      ok: false, error: 'Nhập số phút từ 1 đến 180.',
    });
    const retake = buildExamCreatePayload({ code: 'R1', title: 'Retake', examMode: 'retake', readingMinutes: 20, writingMinutes: 40, totalMinutes: 60 });
    assert.equal(retake.ok, true);
    assert.equal(retake.value.cohort_id, null);
    assert.equal(retake.value.reading_minutes, 20);
    assert.equal(retake.value.writing_minutes, 40);
    assert.equal(retake.value.total_minutes, 60);
    const visible = buildExamCreatePayload({ code: 'R2', title: 'Visible', examMode: 'retake', readingTestId: 'r1', readingIsPublic: true, readingMinutes: 60, writingMinutes: 60, totalMinutes: 150 });
    assert.equal(visible.value.private_content_copy, true);
    assert.equal(visible.value.reading_is_public, false);
    assert.equal(visible.value.web_explanation_mode, 'disabled');
    assert.equal(visible.value.listening_is_public, null);
  });

  test('normalizes progress, assignments and retest candidates', () => {
    assert.deepEqual(normalizeProgress({ active_section: 'reading', sections: { reading: { submitted: 4, total: 7 } } }).sections.reading, { submitted: 4, total: 7 });
    assert.equal(normalizeProgress({ active_section: 'invented' }), null);
    assert.deepEqual(normalizeAssignments({ assignments: [{ user_id: 'u1', student_name: 'An', skills: ['reading', 'bad'] }] })[0].skills, ['reading']);
    assert.deepEqual(normalizeRetestSummary({ students: [{ user_id: 'u2', skills: ['writing'] }] })[0].skills, ['writing']);
    assert.deepEqual(mergeRetestCandidates(normalizeRetestSummary({ students: [
      { user_id: 'u2', student_name: 'An', skills: ['reading'] },
      { user_id: 'u2', student_name: 'An', skills: ['writing'] },
    ] }), ['reading', 'writing']), [{ userId: 'u2', studentName: 'An', skills: ['reading', 'writing'] }]);
  });

  test('normalizes cross-library content and preserves explicit empty-level filter', () => {
    const result = normalizeExamContent({
      items: [
        { id: 'r1', kind: 'reading', code: 'R1', course_level: 'C1', cohort_ids: ['c1'], exam_only: true, is_public: false, publish_ready: true, readiness_reason: '', web_explanation_ready: true, web_explanation_state: 'ready', web_explanation_count: 40, web_explanation_ready_count: 40, mock_exams: [{ id: 'm1', code: 'M1', status: 'draft' }] },
        { id: 'w1', kind: 'writing', title: 'Task', course_level: '', cohort_ids: [], exam_only: false },
        { id: '', kind: 'listening' },
      ],
      levels: ['C1'], levels_complete: false, failed_level_kinds: ['listening', 'bad'], failed_kinds: ['listening', 'bad'], total: 12,
    });
    assert.equal(result.rows.length, 2);
    assert.deepEqual(result.failedKinds, ['listening']);
    assert.deepEqual(result.failedLevelKinds, ['listening']);
    assert.equal(result.levelsComplete, false);
    assert.equal(result.rows[0].isPublic, false);
    assert.equal(result.rows[0].mockExams[0].code, 'M1');
    assert.equal(result.rows[0].publishReady, true);
    assert.equal(result.rows[0].webExplanationReady, true);
    assert.equal(result.rows[0].webExplanationReadyCount, 40);
    assert.equal(result.total, 12);
    assert.deepEqual(filterContentByLevel(result.rows, '').map((row) => row.id), ['w1']);
    assert.equal(filterContentByLevel(result.rows, null).length, 2);
  });

  test('legacy catalog fallback searches literally and sorts tied rows before paging', () => {
    const raw = { items: [
      { id: 'w-b', kind: 'writing', title: 'A_%', course_level: 'C2', status: 'published', cohort_ids: [], mock_exams: [] },
      { id: 'w-a', kind: 'writing', title: 'A_%', course_level: 'C2', status: 'published', cohort_ids: [], mock_exams: [] },
      { id: 'w-c', kind: 'writing', title: 'Other', course_level: 'C2', status: 'published', cohort_ids: [], mock_exams: [] },
    ], levels: ['C2'], failed_kinds: [] };
    const first = legacyExamContentPage(raw, new URLSearchParams('q=a_%&limit=1&offset=0'));
    const second = legacyExamContentPage(raw, new URLSearchParams('q=A_%&limit=1&offset=1'));
    assert.deepEqual([first.items[0].id, second.items[0].id], ['w-a', 'w-b']);
    assert.equal(first.total, 2);
    assert.equal(first.total_complete, false);
    assert.equal(normalizeExamContent(first).levelsComplete, false);
    assert.equal(legacyExamContentPage(raw, new URLSearchParams('q=not-found')).total, 0);
  });

  test('localizes every canonical content status and fails closed on unknown values', () => {
    assert.equal(examContentStatusLabel('draft'), 'Bản nháp');
    assert.equal(examContentStatusLabel('published'), 'Đã publish');
    assert.equal(examContentStatusLabel('archived'), 'Đã lưu trữ');
    assert.equal(examContentStatusLabel('future-state'), 'Không rõ trạng thái');
  });

  test('retake windows are Vietnam wall time whatever the browser zone is', () => {
    // 2026-01-01 23:30 UTC is already 2026-01-02 06:30 in Vietnam.
    assert.equal(vietnamDateTimeIn(1, Date.parse('2026-01-01T23:30:00Z')), '2026-01-03T06:30');
    assert.equal(vietnamDateTimeIn(0, Date.parse('2026-01-01T17:00:00Z')), '2026-01-02T00:00');
    assert.equal(vietnamLocalToIso('2026-01-02T08:05'), '2026-01-02T08:05:00+07:00');
    assert.equal(Date.parse(vietnamLocalToIso('2026-01-02T08:05')), Date.parse('2026-01-02T01:05:00Z'));
    assert.equal(vietnamLocalToIso('2026-01-02T08:05:30'), '2026-01-02T08:05:30+07:00');
    for (const bad of ['', '  ', 'not-a-date', '2026-01-02', '2026-01-02T08:05Z', null, undefined]) {
      assert.equal(vietnamLocalToIso(bad), null);
    }
  });

  test('stored UTC window instants display in Vietnam time', () => {
    const shown = formatVietnamDateTime('2026-01-01T17:30:00Z');
    assert.match(shown, /00:30/);
    assert.match(shown, /02\/01\/2026/);
    assert.equal(formatVietnamDateTime('2026-01-02T00:30:00+07:00'), shown);
    assert.equal(formatVietnamDateTime(''), '');
    assert.equal(formatVietnamDateTime('garbage'), '');
  });

  test('defaults assignment dates from the Vietnam calendar day', () => {
    const justAfterVietnamMidnight = Date.parse('2026-08-02T17:30:00Z');
    assert.equal(vietnamDateIn(7, justAfterVietnamMidnight), '2026-08-10');
  });
});

describe('/admin/mock-exams native ownership and mutation truth', () => {
  test('owns the clean route while preserving a named rollback target', () => {
    assert.match(PAGE, /AdminAccessGate/);
    assert.match(PAGE, /embed=\{embed \? '' : undefined\}/);
    assert.ok(existsSync(join(ROOT, 'public', 'pages', 'admin', 'mock-exams', 'index.html')));
    assert.match(LEDGER, /`\/admin\/mock-exams`[^\n]+\(authed-admin\)\/\(mock-exams\)[^\n]+native React ownership/);
  });

  test('forces canonical reconciliation and preserves irreversible guards', () => {
    for (const token of ['loadExams(false, true)', 'loadExams(true, true)', 'from_section: current', 'active === \'not_started\'', 'Thu bài và chuyển phần tại Phòng thi trực tiếp', 'document.visibilityState', '15_000']) assert.ok(COMPONENT.includes(token), token);
    for (const token of ['open_until: until', 'retakeServableSkills', 'mergeRetestCandidates', 'refresh_failed', 'assignmentRequestRef', 'assignmentError', 'Không xác nhận được assignment sau khi ghi']) assert.ok(ASSIGN.includes(token), token);
    for (const token of ['getAdminExamContentPage(query)', "query.set('limit'", "query.set('offset'", "query.set('q'", 'deferredQuery', 'if (totalComplete && page > pageCount) setPage(pageCount)', 'failedKinds', 'cohort_ids: cohortDraft', 'is_public: true', 'admin_preview=1', 'Xem chữa bài', 'Giao cho lớp', 'levelEditor', 'Lưu cấp khóa', 'mex-pagination', 'mex-quick-filters', 'assignmentWebExplanationMode', 'public_practice_enabled', 'post_test_capture_required', 'examContentStatusLabel(row.status)']) assert.ok(CONTENT.includes(token), token);
    for (const token of ['SearchablePicker', 'type="search"', 'Không có nội dung phù hợp']) assert.ok(CREATE.includes(token), token);
    assert.doesNotMatch(CONTENT, /onBlur=.*saveLevel/);
    assert.doesNotMatch(CONTENT, /web_explanation_mode:\s*'disabled'/);
    assert.doesNotMatch(CONTENT, /row\.cohortIds\.includes\(assignmentCohort\)/);
    assert.doesNotMatch(`${COMPONENT}\n${ASSIGN}\n${CONTENT}`, /dangerouslySetInnerHTML|http:\/\/localhost:8000|railway\.app/);
  });

  test('pins responsive evidence in CI', () => {
    for (const token of ['min-height:44px', '@media(max-width:600px)', ':focus-visible', '@media(prefers-reduced-motion:reduce)']) assert.ok(CSS.includes(token), token);
    for (const token of ['frontend/app/(authed-admin)/(mock-exams)/**', 'frontend/lib/admin-mock-exams-model.mjs', 'verify-admin-mock-exams-flow.mjs', 'node tooling/verify-admin-mock-exams-flow.mjs']) assert.ok(WORKFLOW.includes(token), token);
  });
});

test('create form: a non-IELTS combination gets notes, never an error; the full set gets none', () => {
  const full = { listening: { test_type: 'full' }, reading: { test_type: 'full' }, writing1: { task_type: 'task1_academic' }, writing2: { task_type: 'task2' } };
  assert.deepEqual(customExamNotes(full), []);
  assert.deepEqual(customExamNotes({}), []);
  const notes = (picked) => customExamNotes(picked).join('\n');
  assert.match(notes({ reading: { test_type: 'mini' } }), /Reading là đề ngắn.*không quy đổi band/);
  assert.match(notes({ reading: { test_type: 'mini' } }), /Không có phần Listening, Writing/);
  assert.match(notes({ ...full, writing2: { task_type: 'task1_general' } }), /chỉ có Task 1.*giám khảo nhập band/);
  assert.match(notes({ writing1: { task_type: 'task2' } }), /chỉ có Task 2/);
});

test('create form: options name the size of a short paper and the type of a prompt', () => {
  assert.equal(pickerRowDetail({ test_type: 'mini', passage_count: 2, total_questions: 27 }), 'đề ngắn (2 passage, 27 câu)');
  assert.equal(pickerRowDetail({ test_type: 'mini' }), 'đề ngắn');
  assert.equal(pickerRowDetail({ test_type: 'full', total_questions: 40 }), '');
  assert.equal(pickerRowDetail({ task_type: 'task2' }), 'Task 2');
});
