import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  EXPLANATION_NONE_MESSAGE,
  assignmentSummary,
  defaultVietnamDueDate,
  dueParts,
  homeworkDraft,
  isOverdueAssignment,
  normalizeActionLog,
  normalizeAssignmentsPayload,
  normalizeCatalog,
  normalizeQuestions,
  openDuplicateOf,
  selectAssignments,
  validateHomeworkDraft,
} from '../lib/admin-class-homework-model.mjs';
import { studentArtifactHref } from '../lib/admin-class-student-work-model.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (...parts) => readFileSync(join(ROOT, ...parts), 'utf8');
const UI = read('app', '(authed-admin)/(classes)', 'admin', 'classes', '[cohortId]', 'admin-class-homework.tsx');
const TYPES = read('app', '(authed-admin)/(classes)', 'admin', 'classes', '[cohortId]', 'admin-class-homework-types.ts');
const SUBMISSIONS = read('app', '(authed-admin)/(classes)', 'admin', 'classes', '[cohortId]', 'admin-class-submissions.tsx');
const CSS = read('public', 'css', 'admin-class-homework-next.css');
const LAYOUT = read('app', '(authed-admin)', 'layout.tsx') + read('app', '(authed-admin)', '(classes)', 'layout.tsx');
const LEDGER = read('..', 'docs', 'ROUTE_LEDGER.md');
const WORKFLOW = read('..', '.github', 'workflows', 'next-native-browser.yml');

const catalog = [{ id: 'bank-1', title: 'Grammar 2', ready: true, already_given: false, single_attempt_ready: true }];

describe('admin class homework model — canonical truth', () => {
  test('a course bank already given to the class is a NOTE with its date, not a block', () => {
    const banks = normalizeCatalog({ items: [
      { id: 'b-regive', title: 'Buổi 2', ready: true, already_given: true, can_regive: true,
        last_given_at: '2026-11-20T18:30:00+00:00', single_attempt_ready: true },
      { id: 'b-speaking-like', title: 'Buổi 3', ready: true, already_given: true,
        last_given_at: '2026-11-20T02:00:00+00:00' },
    ] }, 'course');
    // 18:30Z ngày 20 là 01:30 ngày 21 giờ Việt Nam.
    assert.equal(banks[0].reason, 'Đã giao ngày 21/11/2026 · giao lại được');
    assert.equal(banks[0].can_regive, true);
    assert.equal(banks[1].reason, 'Đã giao cho lớp này ngày 20/11/2026');
    assert.equal(banks[1].can_regive, false);
    const draft = { ...homeworkDraft(new Date('2026-11-25T03:00:00Z')), skill: 'course', title: 'Ôn buổi 2' };
    assert.equal(validateHomeworkDraft({ ...draft, contentId: 'b-regive' }, banks).ok, true);
    assert.equal(validateHomeworkDraft({ ...draft, contentId: 'b-speaking-like' }, banks).ok, false);
    assert.match(UI, /item\.already_given && !item\.can_regive/);
    assert.match(UI, /Lớp này đã được giao bài này ngày/);
    // Bấm lại cùng thao tác (mất phản hồi) gửi lại CÙNG mã yêu cầu; đóng form thì mã mới.
    assert.match(UI, /editor\.skill === 'grammar_lesson' \|\| editor\.skill === 'course'/);
  });
  test('explains when a valid clip has a different voice from the topic group', () => {
    const topics = normalizeCatalog({ items: [
      { id: 'mixed', title: 'Hometown', ready: false, missing_audio: false, voice_conflict: true },
    ] }, 'speaking');
    assert.equal(topics[0].reason, 'Cần đồng bộ giọng đọc của chủ đề');
    const missing = normalizeCatalog({ items: [
      { id: 'missing', title: 'Hometown', ready: false, missing_audio: true, voice_conflict: false },
    ] }, 'speaking');
    assert.equal(missing[0].reason, 'Chủ đề chưa đủ bản đọc đề');
    const questions = normalizeQuestions({ questions_per_give: 2, items: [
      { id: 'q1', question_text: 'Where?', giveable: false, blocked_by: 'voice' },
      { id: 'q2', question_text: 'When?', giveable: false, blocked_by: 'audio' },
    ] });
    assert.deepEqual(questions.items.map((row) => [row.id, row.ready, row.blocked_by]), [
      ['q1', false, 'voice'], ['q2', false, 'audio'],
    ]);
    assert.match(UI, /Cần đồng bộ giọng đọc của chủ đề/);
  });
  test('preview uses generated API types and drops stale bank responses', () => {
    assert.match(TYPES, /components\['schemas'\]\['CourseBankPreviewResponse'\]/);
    assert.match(UI, /coursePreviewSequence/);
    assert.match(UI, /requestId !== coursePreviewSequence\.current/);
    assert.match(UI, /selectedContentId = editor\.contentId/);
  });
  test('keeps unreadable progress unknown and exposes ledger reconciliation failure', () => {
    const payload = normalizeAssignmentsPayload({ reconcile_failed: true, assignments: [
      { id: 'a1', title: 'Bài một', skill: 'course', due_at: null, progress: null },
      { id: 'a2', title: 'Bài hai', skill: 'speaking', timed_started_at: '2026-09-15T01:00:00Z', progress: { assigned: '3', submitted: '1', late: 0, missing: 0 } },
      { id: 'a3', title: 'Bài ba', skill: 'listening', progress: {} },
      { id: '', skill: 'course' },
    ] });
    assert.equal(payload.reconcile_failed, true);
    assert.equal(payload.assignments.length, 3);
    assert.equal(payload.assignments[0].progress, null);
    assert.deepEqual(payload.assignments[1].progress, { assigned: 3, submitted: 1, late: 0, missing: 0, no_account: 0, left: 0 });
    assert.equal(payload.assignments[1].timed_started_at, '2026-09-15T01:00:00Z');
    assert.equal(payload.assignments[2].progress, null);
    assert.equal(normalizeAssignmentsPayload({ assignments: null }), null);
  });

  test('started timed assignments expose archive rather than destructive delete', () => {
    assert.match(UI, /progress\.submitted > 0 \|\| assignment\.timed_started_at/);
  });

  test('counts operational states and folds Vietnamese search text', () => {
    const now = Date.parse('2026-08-12T00:00:00Z');
    const rows = [
      { id: '1', title: 'Ngữ pháp', status: 'published', due_at: '2026-08-13T00:00:00Z', skill: 'course', content_config: {} },
      { id: '2', title: 'Đề nghe', status: 'published', due_at: '2026-08-10T00:00:00Z', skill: 'listening', content_config: {} },
      { id: '3', title: 'Đã đóng', status: 'archived', due_at: null, skill: 'speaking', content_config: {} },
    ];
    assert.deepEqual(assignmentSummary(rows, now), { open: 1, dueSoon: 1, overdue: 1, closed: 1 });
    assert.deepEqual(selectAssignments(rows, { search: 'ngu phap' }, now).map((row) => row.id), ['1']);
    assert.deepEqual(selectAssignments(rows, { status: 'due-soon' }, now).map((row) => row.id), ['1']);
    assert.deepEqual(selectAssignments(rows, { status: 'overdue' }, now).map((row) => row.id), ['2']);
    assert.equal(isOverdueAssignment({ status: 'archived', due_at: '2026-08-10T00:00:00Z' }, now), false);
    assert.equal(isOverdueAssignment({ status: 'published', due_at: null }, now), false);
    assert.equal(isOverdueAssignment({ status: 'published', due_at: 'not-a-date' }, now), false);
    assert.equal(isOverdueAssignment({ status: 'published', due_at: '2026-08-11T23:59:59Z' }, now), true);
    assert.equal(isOverdueAssignment({ status: 'published', due_at: '2026-08-12T00:00:00Z' }, now), false);
    assert.equal(assignmentSummary([{ status: 'published', due_at: '2026-08-12T00:00:00Z' }], now).dueSoon, 1);
  });

  test('uses the 19:00 Vietnam cutoff and round-trips a Vietnam due time', () => {
    assert.equal(defaultVietnamDueDate(new Date('2026-08-12T11:59:00Z')), '2026-08-12');
    assert.equal(defaultVietnamDueDate(new Date('2026-08-12T12:01:00Z')), '2026-08-13');
    assert.deepEqual(dueParts('2026-08-12T12:30:00Z'), { date: '2026-08-12', time: '19:30' });
  });

  test('builds exact class/subset payloads and enforces course mastery rules', () => {
    const draft = { ...homeworkDraft(new Date('2026-08-12T01:00:00Z')), skill: 'course', title: 'Grammar 2', contentId: 'bank-1', recipientScope: 'subset', studentIds: ['s1'], passPct: '75', retakeSize: '20', timeLimitMinutes: '135' };
    const valid = validateHomeworkDraft(draft, catalog);
    assert.equal(valid.ok, true);
    assert.deepEqual(valid.body.student_ids, ['s1']);
    assert.equal(valid.body.pass_pct, 75);
    assert.equal(valid.body.retake_size, 20);
    assert.equal(valid.body.completion_mode, 'mastery');
    assert.equal(valid.body.time_limit_minutes, 135);
    assert.equal(validateHomeworkDraft({ ...draft, studentIds: [] }, catalog).ok, false);
    assert.equal(validateHomeworkDraft({ ...draft, passPct: '49' }, catalog).ok, false);
    assert.equal(validateHomeworkDraft({ ...draft, retakeSize: '4' }, catalog).ok, false);
    assert.equal(validateHomeworkDraft({ ...draft, timeLimitMinutes: '721' }, catalog).ok, false);
    assert.equal(validateHomeworkDraft({ ...draft, dueDate: '2026-99-31' }, catalog).ok, false);
    assert.equal(validateHomeworkDraft({ ...draft, dueTime: '25:90' }, catalog).ok, false);
    const whole = validateHomeworkDraft({ ...draft, recipientScope: 'class', studentIds: [] }, catalog);
    assert.equal(whole.body.student_ids, null);
  });

  test('builds one-sitting course assignments without mastery retry controls', () => {
    const draft = {
      ...homeworkDraft(), skill: 'course', title: 'Midterm', contentId: 'bank-1',
      completionMode: 'single_attempt', passPct: 'not-a-score', retakeSize: '0',
      timeLimitMinutes: '60',
    };
    const result = validateHomeworkDraft(draft, catalog);
    assert.equal(result.ok, true);
    assert.equal(result.body.completion_mode, 'single_attempt');
    assert.equal(result.body.time_limit_minutes, 60);
    assert.equal(Object.hasOwn(result.body, 'pass_pct'), false);
    assert.equal(Object.hasOwn(result.body, 'retake_size'), false);
  });

  test('rejects one-sitting mode for hybrid course banks before submit', () => {
    const hybridCatalog = [{
      id: 'hybrid-1', title: 'Hybrid lesson', ready: true, already_given: false,
      single_attempt_ready: false,
    }];
    const result = validateHomeworkDraft({
      ...homeworkDraft(), skill: 'course', title: 'Hybrid', contentId: 'hybrid-1',
      completionMode: 'single_attempt',
    }, hybridCatalog);
    assert.equal(result.ok, false);
    assert.match(result.error, /trắc nghiệm thuần/);
    assert.match(UI, /single_attempt_ready === true \? '' : ' is-disabled'/);
    assert.match(UI, /disabled=\{selectedCatalogItem\?\.single_attempt_ready !== true\}/);
  });

  test('builds Grammar Diagnostic assignments without a fake score contract', () => {
    const grammarCatalog = [{ id: 'master30-full', title: 'Full Grammar Diagnostic', ready: true, already_given: false }];
    const result = validateHomeworkDraft({
      ...homeworkDraft(), skill: 'grammar', title: 'Grammar diagnostic', contentId: 'master30-full',
    }, grammarCatalog);
    assert.equal(result.ok, true);
    assert.equal(result.body.skill, 'grammar');
    assert.equal(result.body.content_id, null);
    assert.equal(result.body.grammar_length, 'FULL');
    assert.equal(result.body.grammar_mode, 'REVIEW');
    assert.equal(Object.hasOwn(result.body, 'pass_pct'), false);
  });

  test('assigns a reviewed Bxx lesson without reusing diagnostic options', () => {
    const rows = [
      { id: 'M30-B04', title: 'Articles', ready: true, already_given: false },
      { id: 'M30-B02', title: 'Support-only', ready: false, already_given: false, reason: 'Chưa có bài luyện' },
    ];
    const draft = { ...homeworkDraft(), skill: 'grammar_lesson', title: 'Ôn B04',
      contentId: 'M30-B04', recipientScope: 'subset', studentIds: ['student-1'] };
    const result = validateHomeworkDraft(draft, rows);
    assert.equal(result.ok, true);
    assert.equal(result.body.skill, 'grammar');
    assert.equal(result.body.grammar_lesson_id, 'M30-B04');
    assert.equal(result.body.content_id, null);
    assert.deepEqual(result.body.student_ids, ['student-1']);
    assert.equal(validateHomeworkDraft({ ...draft, contentId: 'M30-B02' }, rows).ok, false);
  });

  test('manual Speaking selection must use the exact ready count', () => {
    const draft = { ...homeworkDraft(), title: 'Speaking', contentId: 'topic-1', questionMode: 'manual', questionIds: ['q1', 'q2'] };
    const topics = [{ id: 'topic-1', title: 'Home', ready: true, already_given: false }];
    const questions = [{ id: 'q1', ready: true }, { id: 'q2', ready: true }, { id: 'q3', ready: false }];
    assert.equal(validateHomeworkDraft(draft, topics, questions, 2).ok, true);
    assert.equal(validateHomeworkDraft({ ...draft, questionIds: ['q1'] }, topics, questions, 2).ok, false);
    assert.equal(validateHomeworkDraft({ ...draft, questionIds: ['q1', 'q3'] }, topics, questions, 2).ok, false);
  });

  test('does not turn a failed exam library into an empty catalog', () => {
    assert.equal(normalizeCatalog({ items: [], failed_kinds: ['listening'] }, 'exam', 'listening'), null);
    assert.deepEqual(normalizeCatalog({ items: [{ id: 'r1', title: 'R', status: 'published', exam_only: false }] }, 'exam', 'reading')[0].ready, true);
  });

  test('keeps self-paced score policy out of the assignment payload', () => {
    const options = normalizeCatalog({ items: [{ id: 'adv-1', title: 'Advanced T01', ready: true, runtime: 'advanced_vocab', is_published: true }] }, 'course');
    assert.equal(options[0].runtime, 'advanced_vocab');
    const result = validateHomeworkDraft({
      ...homeworkDraft(), skill: 'course', title: 'T01', contentId: 'adv-1',
      passPct: '75', retakeSize: '20',
    }, options);
    assert.equal(result.ok, true);
    assert.equal(Object.hasOwn(result.body, 'pass_pct'), false);
    assert.equal(Object.hasOwn(result.body, 'retake_size'), false);
  });

  test('an unpublished Advanced Vocabulary set flagged ready still cannot be given (bug-hunt #134)', () => {
    const catalog = normalizeCatalog({ items: [{
      id: 'adv-1', title: 'Advanced T01', ready: true,
      runtime: 'advanced_vocab', is_published: false,
    }] }, 'course');
    assert.equal(catalog[0].ready, false);
    const result = validateHomeworkDraft({ title: 'Bài 1', contentId: 'adv-1' }, catalog);
    assert.equal(result.ok, false);
    assert.equal(result.error, 'Chưa xuất bản để giao');
  });

  test('Advanced Vocabulary publication truth disables the picker after every reload', () => {
    const draft = normalizeCatalog({ items: [{
      id: 'adv-1', title: 'Advanced T01', ready: false,
      runtime: 'advanced_vocab', is_published: false,
    }] }, 'course')[0];
    const published = normalizeCatalog({ items: [{
      id: 'adv-1', title: 'Advanced T01', ready: true,
      runtime: 'advanced_vocab', is_published: true,
    }] }, 'course')[0];
    const unpublishedAgain = normalizeCatalog({ items: [{
      id: 'adv-1', title: 'Advanced T01', ready: false,
      runtime: 'advanced_vocab', is_published: false,
    }] }, 'course')[0];

    assert.equal(draft.ready, false);
    assert.equal(draft.reason, 'Chưa xuất bản để giao');
    assert.equal(published.ready, true);
    assert.equal(published.reason, null);
    assert.deepEqual(unpublishedAgain, draft);
  });

  test('keeps protected Cambridge papers assignable only through controlled practice', () => {
    const options = normalizeCatalog({ items: [
      { id: 'cam-r', title: 'Cambridge 18 Test 1', status: 'published', exam_only: true,
        cohort_ids: ['class-5'], web_explanation_ready: true, web_explanation_state: 'ready',
        web_explanation_count: 40, web_explanation_ready_count: 40 },
    ] }, 'exam', 'reading', 'class-5');
    assert.equal(options[0].ready, true);
    assert.equal(options[0].exam_only, true);
    const base = {
      ...homeworkDraft(), skill: 'reading', title: 'Practice 1', contentId: 'cam-r',
      webExplanationMode: 'immediate_after_capture',
    };
    assert.equal(validateHomeworkDraft(base, options).ok, false);
    const controlled = validateHomeworkDraft(
      { ...base, deliveryMode: 'assigned_practice' }, options,
    );
    assert.equal(controlled.ok, true);
    assert.equal(controlled.body.delivery_mode, 'assigned_practice');
    assert.equal(controlled.body.web_explanation_mode, 'immediate_after_capture');
    assert.equal(controlled.body.post_test_capture_required, true);
  });

  test('does not collect a no-op confidence gate when interactive explanations are disabled', () => {
    const catalog = [{ id: 'public-r', title: 'Reading practice', ready: true, already_given: false }];
    const result = validateHomeworkDraft({
      ...homeworkDraft(), skill: 'reading', title: 'Practice', contentId: 'public-r',
      webExplanationMode: 'disabled', postTestCaptureRequired: true,
    }, catalog);
    assert.equal(result.ok, true);
    assert.equal(result.body.post_test_capture_required, false);
  });

  test('lets one class-assignment action establish scope and submit admin explanation approval', () => {
    const outside = normalizeCatalog({ items: [{
      id: 'cam-r', title: 'Cambridge 18', status: 'published', exam_only: true,
      cohort_ids: ['another-class'], web_explanation_state: 'blocked',
      web_explanation_count: 40, web_explanation_ready_count: 0,
    }] }, 'exam', 'reading', 'class-5')[0];
    assert.equal(outside.ready, true);
    assert.equal(outside.reason, 'Sẽ gán phạm vi lớp khi giao');
    const draftPaper = normalizeCatalog({ items: [{
      id: 'draft-r', title: 'Draft', status: 'draft', exam_only: true, cohort_ids: [],
    }] }, 'exam', 'reading', 'class-5')[0];
    assert.equal(draftPaper.ready, false);
    assert.equal(draftPaper.reason, 'Đề đang là bản nháp hoặc chưa sẵn sàng');

    const locked = normalizeCatalog({ items: [{
      id: 'cam-r', title: 'Cambridge 18', status: 'published', exam_only: true,
      cohort_ids: ['class-5'], web_explanation_state: 'blocked',
      web_explanation_count: 40, web_explanation_ready_count: 0,
    }] }, 'exam', 'reading', 'class-5');
    const draft = { ...homeworkDraft(), skill: 'reading', title: 'Practice', contentId: 'cam-r',
      deliveryMode: 'assigned_practice', webExplanationMode: 'immediate_after_capture' };
    assert.equal(validateHomeworkDraft(draft, locked).ok, true);
    assert.equal(validateHomeworkDraft({ ...draft, webExplanationMode: 'admin_release' }, locked).ok, true);
  });

  test('refuses interactive explanations for a paper with zero bound objects before submit', () => {
    // Cam19 T1 REV01 (2026-10-25): the copy shows 0/0 because its objects are
    // still bound to the original Cambridge paper.
    for (const skill of ['reading', 'listening']) {
      const revision = normalizeCatalog({ items: [{
        id: `rev-${skill}`, title: 'Cambridge 19 Test 1 REV01', status: 'published', exam_only: true,
        cohort_ids: ['class-5'], web_explanation_state: 'none',
        web_explanation_count: 0, web_explanation_ready_count: 0,
      }] }, 'exam', skill, 'class-5');
      const draft = { ...homeworkDraft(), skill, title: 'Cam19 T1', contentId: `rev-${skill}`,
        deliveryMode: 'assigned_practice', webExplanationMode: 'immediate_after_capture', postTestCaptureRequired: true };
      for (const mode of ['immediate_after_capture', 'admin_release']) {
        const result = validateHomeworkDraft({ ...draft, webExplanationMode: mode }, revision);
        assert.equal(result.ok, false);
        assert.equal(result.error, EXPLANATION_NONE_MESSAGE);
      }
      // The ordinary give without interactive explanations is still allowed.
      assert.equal(validateHomeworkDraft({ ...draft, webExplanationMode: 'disabled' }, revision).ok, true);
    }
    assert.match(UI, /explanation_state === 'none'[^\n]*EXPLANATION_NONE_MESSAGE/);
    assert.doesNotMatch(UI, /explanation_state !== 'ready' && editor\.webExplanationMode/);
  });

  test('normalizes paginated action-log details without claiming failed reads are empty', () => {
    const log = normalizeActionLog({ actions: [{ action: 'due_change', created_at: '2026-08-12T00:00:00Z', details: { flips: { to_late: 2 } } }], has_more: true, next_before: 'cursor' });
    assert.equal(log.actions.length, 1);
    assert.equal(log.actions[0].details.flips.to_late, 2);
    assert.equal(log.has_more, true);
    assert.equal(normalizeActionLog({ actions: null }), null);
  });
});

describe('admin class homework — integration contracts', () => {
  test('owns assignment lifecycle and opens the native marking workspace', () => {
    assert.match(UI, /\/assignments`/);
    assert.match(UI, /assignments\/\$\{encodeURIComponent\(assignment\.id\)\}/);
    assert.match(UI, /\/backfill`/);
    assert.match(UI, /\/due`/);
    assert.match(UI, /\/action-log/);
    assert.match(UI, /onOpenSubmissions\?\.\(assignment\)/);
    assert.match(SUBMISSIONS, /\/assignments\/\$\{encodeURIComponent\(assignment\.id\)\}\/tally/);
    assert.doesNotMatch(UI, /pages\/admin\/classes\/index\.html\?cohort_id|markingHref/);
    assert.equal(studentArtifactHref('reading_attempt', 'r1'), '/reading/review?attempt_id=r1&from=admin');
    assert.equal(studentArtifactHref('listening_attempt', 'l1'), '/listening/review?attempt_id=l1&from=admin');
  });

  test('leaves Reading/Listening scope + assignment atomicity to one backend write', () => {
    assert.match(UI, /\/admin\/cohorts\/\$\{encodeURIComponent\(cohortId\)\}\/assignments/);
    assert.doesNotMatch(UI, /\/admin\/exam-content\/.*\/cohorts/,
      'a separate scope write can survive when assignment creation fails');
  });

  test('explains protected delivery, explanation timing and confidence in outcome language', () => {
    assert.match(UI, /Đề đã mở trong thư viện chung/);
    assert.match(UI, /Chỉ học viên được giao/);
    assert.match(UI, /Tự mở sau tự đánh giá ngắn/);
    assert.match(UI, /Điểm và đáp án thường không bị giữ/);
    assert.match(UI, /Không ảnh hưởng điểm/);
    assert.match(UI, /Bật lựa chọn này đồng thời xác nhận duyệt 40 lời giải của đề/);
    assert.doesNotMatch(UI, /disabled=\{Boolean\(selectedCatalogItem && !selectedCatalogItem\.explanation_ready\)\}/);
  });

  test('makes the self-paced no-grade policy explicit at assignment time', () => {
    assert.match(UI, /selectedCatalogItem\?\.runtime === 'advanced_vocab'/);
    assert.match(UI, /Bài self-paced không chấm điểm mặc định/);
    assert.match(UI, /giáo viên giao bài Writing riêng/);
  });

  test('keeps assignment actions visible and previews canonical course content', () => {
    assert.match(UI, /panelClassName="ach-assignment-dialog"/);
    assert.match(UI, /course-banks\/\$\{encodeURIComponent\(selectedContentId\)\}\/preview/);
    assert.match(UI, /Một lượt — hiện kết quả sau khi nộp/);
    assert.match(UI, /Trong lúc làm không lộ đúng\/sai hay giải thích/);
    assert.match(CSS, /\.ach-assignment-dialog \{[^}]*max-height:/);
    assert.match(CSS, /\.ach-course-preview__workspace/);
  });

  test('never exposes destructive delete when progress is unknown', () => {
    assert.match(UI, /progress == null \|\| progress\.submitted > 0 \|\| assignment\.timed_started_at \? <button/);
    assert.match(UI, /backend vẫn kiểm lại trong transaction/);
  });

  test('recovers due conflicts from canonical current_due_at and groups radios natively', () => {
    assert.match(UI, /hasOwnProperty\.call\(detail, 'current_due_at'\)/);
    assert.match(UI, /assignment: \{ \.\.\.dueEditor\.assignment, due_at: current \}/);
    assert.match(UI, /name="ach-homework-kind"/);
    assert.match(UI, /name="ach-question-mode"/);
  });

  test('shows manual Speaking order and uses one exclusive audio preview', () => {
    assert.match(UI, /editor\.questionIds\.indexOf\(question\.id\)/);
    assert.match(UI, /<span className="sr-only">Thứ tự chọn <\/span>\{selectedOrder \+ 1\}/);
    assert.match(UI, /new Audio\(question\.audio_url\)/);
    assert.match(UI, /previewAudio\.current\?\.pause\(\)/);
    assert.match(UI, /aria-label=\{`\$\{previewingQuestion === question\.id \? 'Dừng nghe' : 'Nghe thử'\}: \$\{question\.text\}`\}/);
    assert.match(CSS, /\.ach-question-row \{[^}]*grid-template-columns: minmax\(0, 1fr\) auto/);
  });

  test('ships responsive styling, CI browser coverage and an updated route claim', () => {
    assert.match(LAYOUT, /admin-class-homework-next\.css/);
    assert.match(CSS, /@media \(max-width: 768px\)/);
    assert.match(CSS, /@media \(prefers-reduced-motion: reduce\)/);
    assert.match(WORKFLOW, /verify-admin-class-homework-flow\.mjs/);
    assert.match(LEDGER, /tab=roster\|progress\|lessons\|homework/);
    assert.match(LEDGER, /homework \+ assignment-centric marking \+ student-centric cross-assignment work-history ownership/);
    assert.doesNotMatch(UI, /dangerouslySetInnerHTML|\.innerHTML|window\.confirm|alert\(/);
  });
});

test('rejects a stale timer for a hybrid bank even in mastery mode', () => {
  const draft = { ...homeworkDraft(), skill: 'course', title: 'B12', contentId: 'hybrid', timeLimitMinutes: '75' };
  const hybrid = [{ id: 'hybrid', ready: true, single_attempt_ready: false }];
  assert.match(validateHomeworkDraft(draft, hybrid).error, /trắc nghiệm thuần/);
  assert.equal(validateHomeworkDraft({ ...draft, timeLimitMinutes: '' }, hybrid).ok, true);
});

test('exam dictation modes use the assignment JSON path without enabling the public drill flag', () => {
  const selected = [{ id: 'exam', title: 'Synthetic exam', ready: true }];
  for (const mode of ['none', 'optional', 'required']) {
    const draft = { ...homeworkDraft(), skill: 'listening', contentId: 'exam', title: 'Synthetic assignment',
      listeningLibrary: 'exam', deliveryMode: 'assigned_practice', dictationMode: mode };
    const result = validateHomeworkDraft(draft, selected);
    assert.equal(result.ok, true);
    assert.equal(result.body.dictation_mode, mode);
    assert.equal(result.body.listening_skill_drill, undefined);
    draft.deliveryMode = 'standard';
    assert.equal(validateHomeworkDraft(draft, selected).body.dictation_mode, undefined);
  }
});

test('openDuplicateOf (#122): warns on matching open Reading, Listening exam/drill, and Grammar lesson; ignores non-matches', () => {
  const rows = [
    { id: 'r1', title: 'Cam 18 Reading', skill: 'reading', status: 'published', content_id: 'rt-1', content_config: {}, due_at: '2026-12-30T12:00:00Z' },
    { id: 'l1', title: 'Full Listening 1', skill: 'listening', status: 'published', content_id: 'lt-1', content_config: {}, due_at: null },
    { id: 'd1', title: 'Listening Drill 2', skill: 'listening', status: 'published', content_id: 'dr-2', content_config: { listening_skill_drill: true }, due_at: null },
    { id: 'g1', title: 'Grammar B05', skill: 'grammar', status: 'published', content_id: null, content_config: { assignment_type: 'grammar_lesson', lesson_id: 'M30-B05' }, due_at: null },
    { id: 'arch', title: 'Archived Reading', skill: 'reading', status: 'archived', content_id: 'rt-old', content_config: {}, due_at: null },
    { id: 'diag', title: 'Diagnostic', skill: 'grammar', status: 'published', content_id: null, content_config: {}, due_at: null },
  ];
  assert.equal(openDuplicateOf(rows, { kind: 'daily', skill: 'reading', contentId: 'rt-1' })?.id, 'r1');
  assert.equal(openDuplicateOf(rows, { kind: 'daily', skill: 'listening', contentId: 'lt-1' })?.id, 'l1');
  assert.equal(openDuplicateOf(rows, { kind: 'daily', skill: 'listening', contentId: 'dr-2' })?.id, 'd1');
  assert.equal(openDuplicateOf(rows, { kind: 'daily', skill: 'grammar_lesson', contentId: 'M30-B05' })?.id, 'g1');
  // Non-matches:
  assert.equal(openDuplicateOf(rows, { kind: 'daily', skill: 'reading', contentId: 'rt-old' }), null);
  assert.equal(openDuplicateOf(rows, { kind: 'daily', skill: 'listening', contentId: 'rt-1' }), null);
  assert.equal(openDuplicateOf(null, { kind: 'daily', skill: 'reading', contentId: 'rt-1' }), null);
  assert.equal(openDuplicateOf(rows, { kind: 'daily', skill: 'speaking', contentId: 'rt-1' }), null);
  assert.equal(openDuplicateOf(rows, { kind: 'daily', skill: 'course', contentId: 'rt-1' }), null);
  assert.equal(openDuplicateOf(rows, { kind: 'daily', skill: 'grammar', contentId: 'M30-B05' }), null);
  assert.equal(openDuplicateOf(rows, { kind: 'daily', skill: 'reading', contentId: '' }), null);
  assert.equal(openDuplicateOf(rows, { kind: 'lesson', skill: 'reading', contentId: 'rt-1' }), null);
});
