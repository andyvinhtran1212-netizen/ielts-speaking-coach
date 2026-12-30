import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  assignmentFilters, assignmentHref, assignmentPrefill, buildAssignmentDeadlinePatch, cohortDeadlineExtendWarning,
  groupAssignments, isAssignmentDeadlineEditable, isAssignmentDeletable, normalizeAssignmentList, normalizeDuplicatesPreview,
  normalizeCohortDetail, normalizeCreateReceipt, normalizeFanoutReceipt, normalizePromptDetail, normalizeStudentDetail, receiptMatchesVerification,
  normalizeStoredAssignmentReceipt, normalizeStoredAssignmentRequest, isDefinitiveClientRejection, validateAssignmentDraft, vietnamDateParts,
  vietnamWallTimeToIso,
} from '../lib/admin-writing-assignments-model.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (...parts) => readFileSync(join(ROOT, ...parts), 'utf8');
const PAGE = read('app', '(authed-admin-writing-assignments)', 'admin', 'writing', 'assignments', 'page.tsx');
const COMPONENT = read('app', '(authed-admin-writing-assignments)', 'admin', 'writing', 'assignments', 'admin-writing-assignments.tsx');
const LAYOUT = read('app', '(authed-admin-writing-assignments)', 'layout.tsx');
const CSS = read('public', 'css', 'admin-writing-assignments-next.css');
const CONFIG = read('next.config.ts'); const CHROME = read('public', 'js', 'components', 'aver-admin-chrome.js');
const HUB = read('app', '(authed-admin)/(writing)', 'admin', 'writing', 'page.tsx'); const LEDGER = read('..', 'docs', 'ROUTE_LEDGER.md');

const raw = { id: 'a1', status: 'pending', prompt_id: 'p1', student_id: 's1', assignment_group_id: 'g1', name: 'Buổi 2', created_at: '2026-08-13T00:00:00Z', deadline: null, essay_id: null, is_timed: true, time_limit_minutes: 40, writing_prompts: { id: 'p1', title: '<img onerror=x>', task_type: 'task2', difficulty: 'intermediate' }, students: { id: 's1', student_code: 'S001', full_name: 'Lan' } };

describe('Admin Writing Assignments native model', () => {
  test('normalizes strict list envelope, drops malformed and duplicate identity', () => {
    const list = normalizeAssignmentList({ assignments: [raw, raw, { bad: true }], capped: true });
    assert.equal(list.rows.length, 1); assert.equal(list.rows[0].promptTitle, '<img onerror=x>'); assert.equal(list.malformedCount, 2); assert.equal(list.capped, true);
    assert.equal(normalizeAssignmentList({ assignments: [raw] }), null);
    assert.equal(normalizeAssignmentList({ assignments: [{ ...raw, status: 'done' }], capped: false }).rows.length, 0);
    assert.equal(normalizeAssignmentList({ assignments: [{ ...raw, is_timed: false }], capped: false }).rows.length, 0);
  });

  test('groups by canonical give id and preserves standalone rows', () => {
    const second = normalizeAssignmentList({ assignments: [{ ...raw, id: 'a2', student_id: 's2' }, { ...raw, id: 'a3', assignment_group_id: null }], capped: false }).rows;
    const groups = groupAssignments([normalizeAssignmentList({ assignments: [raw], capped: false }).rows[0], ...second]);
    assert.equal(groups.length, 2); assert.equal(groups[0].rows.length, 2); assert.equal(groups[1].key, 'single:a3');
  });

  test('pins URL filters and server limits before review', () => {
    assert.deepEqual(assignmentFilters({ status: 'bad', cohort: ' c1 ', q: ' Lan ' }), { status: 'all', cohort: 'c1', q: 'Lan' });
    assert.equal(assignmentHref({ status: 'submitted', cohort: 'c1', q: 'Lan' }), '/admin/writing/assignments?status=submitted&cohort=c1&q=Lan');
    assert.equal(validateAssignmentDraft({ mode: 'individual', isTimed: false, deadline: '' }, 1, 0, 0).ok, false);
    assert.equal(validateAssignmentDraft({ mode: 'individual', isTimed: true, timeLimitMinutes: '181', deadline: '' }, 1, 1, 0).ok, false);
    assert.equal(validateAssignmentDraft({ mode: 'cohort', cohortId: 'c1', isTimed: false, deadline: '' }, 2, 0, 7).expectedCount, 14);
  });

  test('builds one canonical prefill contract without mixing individual and cohort targets', () => {
    assert.deepEqual(assignmentPrefill({ assign_student: ' s1 ', prompt_id: ' p1 ' }), { studentId: 's1', cohortId: '', promptId: 'p1', conflict: false });
    assert.deepEqual(assignmentPrefill({ assign_cohort: ' c1 ', prompt_id: 'p1' }), { studentId: '', cohortId: 'c1', promptId: 'p1', conflict: false });
    assert.deepEqual(assignmentPrefill({ assign_student: 's1', assign_cohort: 'c1' }), { studentId: '', cohortId: '', promptId: '', conflict: true });
    assert.equal(assignmentHref({}, { studentId: 's1', promptId: 'p1' }), '/admin/writing/assignments?assign_student=s1&prompt_id=p1');
    assert.equal(assignmentHref({}, { cohortId: 'c1' }), '/admin/writing/assignments?assign_cohort=c1');
    assert.equal(assignmentHref({}, { studentId: 's1', cohortId: 'c1' }), '/admin/writing/assignments');
    assert.equal(assignmentHref({ view: 'so-giao', status: 'pending', cohort: 'c1', q: 'Lan' }), '/admin/writing/assignments?view=so-giao&status=pending&cohort=c1&q=Lan');
    assert.equal(assignmentHref({ view: 'other', cohort: 'c1' }), '/admin/writing/assignments?cohort=c1');
  });

  test('normalizes exact detail fallbacks for entities outside capped picker snapshots', () => {
    assert.deepEqual(normalizeStudentDetail({ id: 's-old', full_name: 'Lan cũ', student_code: 'S-OLD' }, 's-old'), { id: 's-old', name: 'Lan cũ', code: 'S-OLD', cohortId: null });
    assert.deepEqual(normalizePromptDetail({ id: 'p-old', title: 'Legacy prompt', task_type: 'task2', difficulty: null }, 'p-old'), { id: 'p-old', title: 'Legacy prompt', taskType: 'task2', difficulty: null, courses: [] });
    assert.deepEqual(normalizeCohortDetail({ cohort: { id: 'c-old', name: 'Archived class', student_count: 4 } }, 'c-old'), { id: 'c-old', name: 'Archived class', studentCount: 4 });
    assert.equal(normalizeStudentDetail({ id: 'other' }, 's-old'), null);
    assert.equal(normalizePromptDetail({ id: 'p-old', task_type: 'bad' }, 'p-old'), null);
    assert.equal(normalizeCohortDetail({ cohort: { id: 'c-old', name: 'Archived class' } }, 'c-old'), null);
  });

  test('accepts only exact immutable mutation receipts and matching readback', () => {
    const requestId = '00000000-0000-4000-8000-000000000123';
    const receipt = normalizeCreateReceipt({ count: 2, group_id: 'g1', created: [{ id: 'a1' }, { id: 'a2' }], duplicates_warning: ['s1'] }, 2, requestId);
    assert.equal(receipt.createdCount, 2); assert.equal(normalizeCreateReceipt({ count: 1, group_id: 'g1', created: [{ id: 'a1' }], duplicates_warning: [] }, 2), null);
    assert.equal(normalizeFanoutReceipt({ student_count: 1, created_count: 2, group_id: 'g1', assignment_ids: ['a1', 'a2'], duplicates_warning: [] }, 1, 2, requestId).firstId, 'a1');
    assert.equal(normalizeFanoutReceipt({ student_count: 2, created_count: 2, group_id: 'g1', assignment_ids: ['a1', 'a2'], duplicates_warning: [] }, 1, 2), null);
    assert.deepEqual(receiptMatchesVerification({ request_id: requestId, group_id: 'g1', expected_count: 2, assignment_ids: ['a2', 'a1'] }, receipt).assignmentIds, ['a1', 'a2']);
    assert.equal(receiptMatchesVerification({ request_id: requestId, group_id: 'g1', expected_count: 2, assignment_ids: ['a1'] }, receipt), null);
    assert.deepEqual(normalizeStoredAssignmentReceipt(receipt), receipt); assert.equal(normalizeStoredAssignmentReceipt({ createdCount: 2 }), null);
    const request = { requestId: '00000000-0000-4000-8000-000000000123', path: '/admin/writing/assignments', mode: 'individual', expectedStudents: 1, expectedCount: 1, body: { request_id: '00000000-0000-4000-8000-000000000123', prompt_ids: ['p1'], student_ids: ['s1'] } };
    assert.deepEqual(normalizeStoredAssignmentRequest(request), request); assert.equal(normalizeStoredAssignmentRequest({ ...request, path: '/evil' }), null);
    assert.equal(isDefinitiveClientRejection(400), true); assert.equal(isDefinitiveClientRejection(422), true); assert.equal(isDefinitiveClientRejection(408), false); assert.equal(isDefinitiveClientRejection(429), false); assert.equal(isDefinitiveClientRejection(503), false);
  });
});

describe('/admin/writing/assignments native ownership and safety', () => {
  test('owns clean route while preserving direct rollback HTML', () => {
    assert.match(PAGE, /function AdminWritingAssignmentsPage/); assert.match(PAGE, /<AdminAccessGate>/);
    assert.doesNotMatch(CONFIG, /source:\s*['"]\/admin\/writing\/assignments['"]/);
    assert.ok(existsSync(join(ROOT, 'public', 'pages', 'admin', 'writing', 'assignments.html')));
    assert.match(CHROME, /slug:\s*'assignments'[^\n]+href:\s*'\/admin\/writing\/assignments'/);
    assert.match(HUB, /Gán bài tập[^\n]+href: '\/admin\/writing\/assignments'[^\n]+status: 'Quản lý'/); assert.match(LEDGER, /`\/admin\/writing\/assignments`[^\n]+authed-admin-writing-assignments[^\n]+native React ownership/);
  });

  test('uses source-specific errors and readback-only retry after exact ACK', () => {
    assert.match(COMPONENT, /Promise\.allSettled/); assert.match(COMPONENT, /sourceErrors\.students/); assert.match(COMPONENT, /sourceErrors\.cohorts/); assert.match(COMPONENT, /sourceErrors\.prompts/);
    assert.match(COMPONENT, /awa-pending-request:/); assert.match(COMPONENT, /crypto\.randomUUID\(\)/); assert.match(COMPONENT, /receiptMatchesVerification/); assert.match(COMPONENT, /const canonical = await loadList\(true\)/);
    assert.match(COMPONENT, /Thử đối chiếu lại/); assert.match(COMPONENT, /isDefinitiveClientRejection\(statusCode\)/); assert.match(COMPONENT, /Không có bài nào được tạo từ yêu cầu cũ/); assert.doesNotMatch(COMPONENT, /window\.confirm|window\.alert|\bconfirm\(/);
  });

  test('validates prefills against snapshots or exact canonical detail fallbacks', () => {
    for (const token of ['assign_student', 'assign_cohort', 'prompt_id', 'optionsReady', 'Không tìm thấy ${label}', 'Dữ liệu chi tiết ${label} không đúng contract canonical']) assert.ok(COMPONENT.includes(token), token);
    assert.match(COMPONENT, /sourceErrors\.students/);
    assert.match(COMPONENT, /sourceErrors\.cohorts/);
    assert.match(COMPONENT, /sourceErrors\.prompts/);
    assert.match(COMPONENT, /window\.history\.replaceState\(window\.history\.state, '', cleanHref\)/);
    assert.match(COMPONENT, /`student:\$\{prefill\.studentId\}\|cohort:\$\{prefill\.cohortId\}\|prompt:\$\{prefill\.promptId\}`/);
    assert.match(COMPONENT, /if \(prefill\.conflict\)[\s\S]*deepLinkHandled\.current = prefillKey;[\s\S]*setSelectedStudents\(new Set\(\)\); setSelectedPrompts\(new Set\(\)\)/);
    assert.match(COMPONENT, /\/admin\/students\/\$\{encodeURIComponent\(prefill\.studentId\)\}/);
    assert.match(COMPONENT, /\/admin\/writing\/cohorts\/\$\{encodeURIComponent\(prefill\.cohortId\)\}/);
    assert.match(COMPONENT, /\/admin\/writing\/prompts\/\$\{encodeURIComponent\(prefill\.promptId\)\}/);
    assert.match(COMPONENT, /Promise\.allSettled/);
    assert.match(COMPONENT, /prefillSequence\.current/);
    assert.match(COMPONENT, /deepLinkHandled\.current = ''; void loadOptions\(\)/);
    const listEffect = COMPONENT.match(/useEffect\(\(\) => \{ setSnapshot\(null\);[\s\S]*?\}, \[profile\.id, loadList\]\);/)?.[0] || '';
    assert.ok(listEffect);
    assert.doesNotMatch(listEffect, /setOptionsReady\(false\)/);
  });

  test('keeps legacy capabilities and governed responsive interaction', () => {
    for (const token of ['assign_student', 'allow_soft_check', 'time_limit_minutes', 'analysis_level', '/fan-out']) assert.ok(COMPONENT.includes(token), token);
    assert.match(COMPONENT, /Đề × học viên = số bài/); assert.match(COMPONENT, /Danh sách bị giới hạn/); assert.match(COMPONENT, /Dữ liệu bị loại/);
    assert.match(CSS, /min-height:44px/); assert.match(CSS, /@media\(max-width:720px\)/); assert.match(CSS, /@media\(max-width:430px\)/); assert.match(CSS, /:focus-visible/); assert.match(CSS, /@media\(prefers-reduced-motion:reduce\)/);
    assert.match(CSS, /\.acd-dialog-backdrop\{position:fixed/); assert.match(CSS, /\.acd-dialog__body\{[^}]*overflow-y:auto/);
    assert.match(CSS, /max-height:calc\(100vh - var\(--av-space-8\)\)/); assert.match(CSS, /max-height:94vh/);
    for (const style of ['admin-components.css', 'admin-buttons.css', 'admin-status.css', 'admin-writing-assignments-next.css']) assert.ok(LAYOUT.includes(style));
  });
});

test('deadline payload and review use Vietnam wall time regardless of browser timezone', () => {
  const result = validateAssignmentDraft({ mode: 'individual', isTimed: false, deadline: '2026-10-27T23:00' }, 1, 1, 0);
  assert.equal(result.ok, true);
  assert.equal(result.deadline, '2026-10-27T23:00:00+07:00');
  assert.equal(new Date(result.deadline).toISOString(), '2026-10-27T16:00:00.000Z');
  assert.equal(validateAssignmentDraft({ mode: 'individual', isTimed: false, deadline: 'invalid' }, 1, 1, 0).ok, false);
  assert.equal(validateAssignmentDraft({ mode: 'individual', isTimed: false, deadline: '' }, 1, 1, 0).deadline, null);
  assert.match(COMPONENT, /validation\.deadline \? formatDate\(validation\.deadline\)/);
  assert.match(COMPONENT, /Hạn nộp \(giờ Việt Nam, tuỳ chọn\)/);
});

test('W-10: the class picker reads the active-class list and says archived classes are not offered', () => {
  assert.match(COMPONENT, /window\.api\.get<unknown>\('\/admin\/writing\/cohorts'\)/);
  const picker = COMPONENT.match(/<option value="">Chọn lớp…<\/option>[\s\S]*?<\/label>/)?.[0] || '';
  assert.match(picker, /cohorts\.map\(\(item\) => <option key=\{item\.id\} value=\{item\.id\}>/);
  assert.match(picker, /className="awa-field__hint">Chỉ liệt kê lớp đang hoạt động\. Lớp đã lưu trữ không hiện ở đây; khôi phục lớp tại <a href="\/admin\/classes">Quản lý lớp<\/a>/);
  assert.match(CSS, /\.awa-field__hint\{color:var\(--av-text-secondary\)/);
});

describe('PC-J10 — Admin Writing Assignments delete + re-give confirm (BL-05, BL-18, BL-04)', () => {
  const row = (overrides) => normalizeAssignmentList({ assignments: [{ ...raw, ...overrides }], capped: false }).rows[0];

  test('BL-05: delete is offered only for an unstarted give (A-08 guard still decides)', () => {
    assert.equal(isAssignmentDeletable(row({})), true);
    assert.equal(row({ started_at: '2026-08-14T00:00:00Z' }).startedAt, '2026-08-14T00:00:00Z');
    assert.equal(isAssignmentDeletable(row({ started_at: '2026-08-14T00:00:00Z' })), false);
    assert.equal(isAssignmentDeletable(row({ status: 'in_progress' })), false);
    assert.equal(isAssignmentDeletable(row({ essay_id: 'e1' })), false);
    assert.equal(isAssignmentDeletable(null), false);
    assert.match(COMPONENT, /window\.api\.delete\(`\/admin\/writing\/assignments\/\$\{encodeURIComponent\(target\.id\)\}`\)/);
    // Success and failure both re-read the canonical list.
    assert.equal((COMPONENT.match(/await loadList\(true\);/g) || []).length >= 1, true);
  });

  test('BL-18: the preview is validated and an overlap blocks the final confirm until acknowledged', () => {
    assert.deepEqual(normalizeDuplicatesPreview({ student_count: 2, duplicate_student_ids: ['s1'] }), { studentCount: 2, duplicateStudentIds: ['s1'] });
    assert.equal(normalizeDuplicatesPreview({ student_count: -1, duplicate_student_ids: [] }), null);
    assert.equal(normalizeDuplicatesPreview({ duplicate_student_ids: [] }), null);
    assert.match(COMPONENT, /const overlapBlocks = overlap\?\.state === 'loading' \|\| \(overlap\?\.state === 'ready' && overlap\.count > 0 && !overlapAck\);/);
    assert.match(COMPONENT, /disabled=\{busy \|\| !validation\.ok \|\| overlapBlocks\}/);
  });

  test('BL-04: the toolbar and row action columns shrink instead of overflowing the card at 1280px', () => {
    assert.match(CSS, /\.awa-toolbar\{display:grid;grid-template-columns:minmax\(140px,180px\) minmax\(160px,220px\) minmax\(200px,1fr\) auto;/);
    assert.match(CSS, /\.awa-row\{display:grid;grid-template-columns:minmax\(220px,1\.25fr\) minmax\(200px,1fr\) auto minmax\(84px,auto\);/);
  });
});

describe('D-074 — WR-ADMIN-EXTEND-1 deadline extend helpers', () => {
  const mkRow = (overrides = {}) => normalizeAssignmentList({
    assignments: [{
      id: 'a-1',
      prompt_id: 'p-1',
      student_id: 's-1',
      status: 'pending',
      cohort_id: null,
      deadline: null,
      ...overrides,
    }],
    capped: false,
  }).rows[0];

  test('isAssignmentDeadlineEditable allows only pending and in_progress', () => {
    assert.equal(isAssignmentDeadlineEditable(mkRow({ status: 'pending' })), true);
    assert.equal(isAssignmentDeadlineEditable(mkRow({ status: 'in_progress' })), true);
    assert.equal(isAssignmentDeadlineEditable(mkRow({ status: 'submitted' })), false);
    assert.equal(isAssignmentDeadlineEditable(mkRow({ status: 'graded' })), false);
    assert.equal(isAssignmentDeadlineEditable(mkRow({ status: 'delivered' })), false);
    assert.equal(isAssignmentDeadlineEditable(null), false);
  });

  test('vietnamDateParts and vietnamWallTimeToIso convert between UTC ISO and VN +07:00 wall time', () => {
    assert.deepEqual(vietnamDateParts('2026-10-27T16:00:00Z'), { date: '2026-10-27', time: '23:00' });
    assert.deepEqual(vietnamDateParts(null), { date: '', time: '19:00' });
    assert.deepEqual(vietnamDateParts('not-a-date'), { date: '', time: '19:00' });
    assert.deepEqual(vietnamWallTimeToIso('2026-10-27', '23:00'), { ok: true, deadline: '2026-10-27T23:00:00+07:00' });
    assert.equal(vietnamWallTimeToIso('2026-02-30', '19:00').ok, false);
    assert.equal(vietnamWallTimeToIso('', '19:00').ok, false);
    assert.equal(vietnamWallTimeToIso('2026-11-05', '').ok, false);
  });

  test('buildAssignmentDeadlinePatch builds save and clear payloads', () => {
    assert.deepEqual(buildAssignmentDeadlinePatch({ clear: true, date: '', time: '' }), { ok: true, body: { deadline: null } });
    assert.deepEqual(buildAssignmentDeadlinePatch({ clear: false, date: '2026-11-05', time: '20:30' }), { ok: true, body: { deadline: '2026-11-05T20:30:00+07:00' } });
    assert.equal(buildAssignmentDeadlinePatch({ clear: false, date: '', time: '20:30' }).ok, false);
  });

  test('cohortDeadlineExtendWarning shows warning iff cohortId is present', () => {
    const withCohort = mkRow({ cohort_id: 'cohort-9' });
    const individual = mkRow({ cohort_id: null });
    assert.equal(withCohort.cohortId, 'cohort-9');
    assert.equal(individual.cohortId, null);
    assert.equal(cohortDeadlineExtendWarning(withCohort), 'Gia hạn riêng cho học viên này; các bạn khác trong lớp giữ hạn cũ.');
    assert.equal(cohortDeadlineExtendWarning(individual), null);
  });
});
