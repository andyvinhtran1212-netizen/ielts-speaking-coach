import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  isWritingStatusTerminal,
  normalizeWritingStatusPayload,
  normalizeWritingStatusQuery,
  writingStatusHref,
  writingStatusPhase,
  writingStatusProgress,
} from '../lib/admin-writing-status-model.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (...parts) => readFileSync(join(ROOT, ...parts), 'utf8');
const PAGE = read('app', '(authed-admin-writing-status)', 'admin', 'writing', 'status', 'page.tsx');
const PANEL = read('components', 'admin', 'writing-status-panel.tsx');
const GRADE = read('app', '(authed-admin-writing-grade)', 'admin', 'writing', 'grade', 'writing-grade-behavior.tsx');
const CSS = read('public', 'css', 'admin-writing-grade.css');
const QUEUE_MODEL = read('lib', 'admin-writing-queue-model.mjs');
const LEGACY_NEW = read('public', 'pages', 'admin', 'writing', 'new.html');
const CONFIG = read('next.config.ts');
const LEDGER = read('..', 'docs', 'ROUTE_LEDGER.md');
const WORKFLOW = read('..', '.github', 'workflows', 'next-native-browser.yml');

const raw = {
  essay_id: 'e1', status: 'grading', error_message: null, eta_seconds: 120,
  grading_tier: 'standard', created_at: '2026-08-13T00:00:00Z',
  attempt_count: 2, max_attempts: 3, attempt_failures: 1,
  last_failure: { attempt: 1, model: '<img onerror=x>', kind: 'timeout', message: 'slow', at: '2026-08-13T00:01:00Z' },
};

describe('Admin Writing Status native model', () => {
  test('normalizes query flags and preserves clean native hops', () => {
    assert.deepEqual(normalizeWritingStatusQuery({ id: ' e1 ', embed: '1', mocklane: true, queue_status: 'failed', cohort_id: ' c1 ', overdue: '1', q: ' Lan ' }), { essayId: 'e1', source: 'queue', embed: true, mocklane: true, lane: 'mock', page: 1, pageSize: 25, queueStatus: 'failed', reviewView: '', instructorView: 'all_active', cohortId: 'c1', mockExamId: '', aiFailed: false, sort: '', overdue: true, query: 'Lan' });
    const legacyFiveFilterStatus = normalizeWritingStatusQuery({
      id: 'e5', mock_exam_id: 'exam-1', sort: 'next_lesson', ai_failed: '1', mocklane: '1', review_view: 'my_claims',
    });
    assert.equal(legacyFiveFilterStatus.source, 'queue');
    assert.equal(legacyFiveFilterStatus.mockExamId, 'exam-1');
    assert.equal(legacyFiveFilterStatus.sort, 'next_lesson');
    assert.equal(legacyFiveFilterStatus.aiFailed, true);
    assert.equal(legacyFiveFilterStatus.mocklane, true);
    assert.equal(legacyFiveFilterStatus.reviewView, 'my_claims');
    const gradeHref = writingStatusHref('grade', legacyFiveFilterStatus);
    assert.equal(
      gradeHref,
      '/admin/writing/grade?essay_id=e5&from=queue&mocklane=1&mock_exam_id=exam-1&ai_failed=1&review_view=my_claims&sort=next_lesson',
    );
    assert.equal(
      writingStatusHref('queue', normalizeWritingStatusQuery(Object.fromEntries(new URL(gradeHref, 'https://example.test').searchParams))),
      '/admin/writing/queue?mocklane=1&mock_exam_id=exam-1&ai_failed=1&review_view=my_claims&sort=next_lesson',
    );
    assert.equal(normalizeWritingStatusQuery({ id: 'e1', mocklane: true, queue_status: 'hostile' }).queueStatus, '');
    assert.equal(writingStatusHref('grade', normalizeWritingStatusQuery({ essay_id: 'e1', from: 'instructor', view: 'my_claims', cohort_id: 'c1', q: 'Lan' })), '/admin/writing/grade?essay_id=e1&from=instructor&view=my_claims&cohort_id=c1&q=Lan');
    assert.equal(writingStatusHref('queue', normalizeWritingStatusQuery({ essay_id: 'e1', from: 'instructor', view: 'my_claims', cohort_id: 'c1', q: 'Lan' })), '/admin/writing/queue?status=all&cohort_id=c1&review_view=my_claims&q=Lan');
    assert.equal(writingStatusHref('queue', normalizeWritingStatusQuery({ essay_id: 'e1', from: 'queue', status: 'all', review_view: 'queued' })), '/admin/writing/queue?status=all&review_view=queued');
    assert.equal(writingStatusHref('grade', { essayId: 'e/1', embed: true, mocklane: true }), '/admin/writing/grade?essay_id=e%2F1&from=queue&mocklane=1&embed=1');
    assert.equal(writingStatusHref('grade', { essayId: 'e/1', embed: true, mocklane: true, queueStatus: 'pending' }), '/admin/writing/grade?essay_id=e%2F1&from=queue&mocklane=1&embed=1&queue_status=pending');
    assert.equal(writingStatusHref('queue', { essayId: 'e1', embed: false, mocklane: false }), '/admin/writing/queue?status=grading');
    assert.equal(writingStatusHref('queue', { essayId: 'e1', embed: true, mocklane: true, queueStatus: 'failed' }), '/admin/writing/queue?mocklane=1&embed=1&queue_status=failed');
    assert.equal(writingStatusHref('queue', { essayId: 'e1', embed: true, mocklane: true, queueStatus: 'failed', cohortId: 'c/1', overdue: true }), '/admin/writing/queue?mocklane=1&cohort_id=c%2F1&overdue=1&embed=1&queue_status=failed');
    assert.equal(writingStatusHref('queue', { essayId: 'e1', embed: true, mocklane: true, query: 'Lan Anh' }), '/admin/writing/queue?mocklane=1&embed=1&q=Lan+Anh');
  });

  test('requires exact canonical identity and bounded required fields', () => {
    const result = normalizeWritingStatusPayload(raw, 'e1');
    assert.equal(result.essayId, 'e1');
    assert.equal(result.lastFailure.model, '<img onerror=x>');
    assert.equal(normalizeWritingStatusPayload({ ...raw, essay_id: 'other' }, 'e1'), null);
    assert.equal(normalizeWritingStatusPayload({ ...raw, status: 'invented' }, 'e1'), null);
    assert.equal(normalizeWritingStatusPayload({ ...raw, eta_seconds: 0 }, 'e1'), null);
    assert.equal(normalizeWritingStatusPayload({ ...raw, created_at: 'invalid' }, 'e1'), null);
    assert.equal(normalizeWritingStatusPayload({ ...raw, attempt_count: true }, 'e1'), null);
    assert.equal(normalizeWritingStatusPayload({ ...raw, attempt_count: 4, max_attempts: 3 }, 'e1'), null);
  });

  test('drops malformed optional retry detail without discarding canonical status', () => {
    const result = normalizeWritingStatusPayload({ ...raw, error_message: 44, last_failure: { nope: true } }, 'e1');
    assert.equal(result.status, 'grading');
    assert.equal(result.errorMessage, null);
    assert.equal(result.lastFailure, null);
    assert.equal(result.malformedOptional, 2);
    assert.equal(normalizeWritingStatusPayload({ ...raw, last_failure: { ...raw.last_failure, attempt: 3 } }, 'e1').malformedOptional, 1);
    assert.equal(normalizeWritingStatusPayload({ ...raw, last_failure: null }, 'e1').malformedOptional, 1);
    assert.equal(normalizeWritingStatusPayload({ ...raw, attempt_failures: 0, last_failure: null }, 'e1').malformedOptional, 0);
    const reapWindow = normalizeWritingStatusPayload({
      ...raw,
      status: 'pending',
      attempt_count: 0,
      attempt_failures: 1,
      last_failure: { ...raw.last_failure, attempt: 1 },
    }, 'e1');
    assert.equal(reapWindow.status, 'pending');
    assert.equal(reapWindow.malformedOptional, 1);
    assert.equal(reapWindow.lastFailure.attempt, 1);
  });

  test('marks terminal states and labels all progress as time estimates', () => {
    for (const status of ['graded', 'reviewed', 'delivered', 'failed']) assert.equal(isWritingStatusTerminal(status), true);
    assert.equal(isWritingStatusTerminal('grading'), false);
    assert.equal(writingStatusProgress('pending', 999, 60), 8);
    assert.equal(writingStatusProgress('grading', 60, 120), 50);
    assert.equal(writingStatusProgress('grading', 999, 60), 92);
    assert.equal(writingStatusProgress('failed', 1, 60), 100);
    assert.equal(writingStatusPhase('grading', 'deep', 179), 'Deep tier · pha 2/3 ước tính');
  });
});

describe('/admin/writing/status server redirect + inline grade panel contract', () => {
  test('redirects bookmarks to /admin/writing/grade?panel=status while keeping direct legacy rollback', async () => {
    assert.match(PAGE, /function AdminWritingStatusPage/);
    assert.match(PAGE, /redirect\(writingNavigationHref\('status'/);
    assert.match(PAGE, /redirect\(redirectNoticeHref\(writingStatusHref\('queue', flat\)\)\)/);
    assert.doesNotMatch(CONFIG, /source:\s*['"]\/admin\/writing\/status['"]/);
    assert.ok(existsSync(join(ROOT, 'public', 'pages', 'admin', 'writing', 'status.html')));
    assert.match(QUEUE_MODEL, /writingNavigationHref\(path/);
    const { writingQueueDestination } = await import('../lib/admin-writing-queue-model.mjs');
    assert.match(writingQueueDestination({ id: 'e1', status: 'pending' }, { lane: 'all' }), /^\/admin\/writing\/grade\?essay_id=e1&panel=status&/);
    assert.match(LEGACY_NEW, /\/admin\/writing\/status\?essay_id=/);
    assert.match(LEDGER, /`\/admin\/writing\/status`[^\n]+G09-T17 server redirect to `\/admin\/writing\/grade\?\.\.\.&panel=status`/);
  });

  test('inline panel fails closed, polls sequentially and suppresses stale account/essay responses', () => {
    assert.match(GRADE, /<WritingStatusPanel/);
    assert.match(PANEL, /currentKey\.current !== requestKey/);
    assert.match(PANEL, /requestId !== sequence\.current/);
    assert.match(PANEL, /window\.setTimeout\(cycle, delay\)/);
    assert.match(PANEL, /schedule\(POLL_MS\)/);
    assert.doesNotMatch(PANEL, /setInterval\(poll|window\.setInterval\(cycle/);
    assert.match(PANEL, /document\.hidden/);
    assert.match(PANEL, /visibilitychange/);
    assert.match(PANEL, /isWritingStatusTerminal\(next\.status\)/);
    assert.match(PANEL, /data\?\.status/);
    assert.ok(PANEL.indexOf('setError(null);') > PANEL.indexOf('if (!normalized)'), 'read error clears only after a normalized canonical response');
  });

  test('inline panel does not invent writes or realtime percent truth', () => {
    assert.doesNotMatch(PANEL, /window\.api\.(?:post|patch|delete|upload)|\bfetch\(/);
    assert.match(PANEL, /Tiến độ thời gian ước tính/);
    assert.match(PANEL, /không phải phần trăm xử lý realtime/);
    assert.match(PANEL, /Đang hiển thị bản đọc gần nhất/);
    assert.match(PANEL, /Lượt chạy:/);
    assert.match(PANEL, /role="progressbar"/);
  });

  test('loads governed responsive styles and CI browser verifier', () => {
    assert.match(CSS, /\.status-panel/);
    assert.match(CSS, /@media\s*\(\s*max-width:\s*768px\s*\)/);
    assert.match(WORKFLOW, /authed-admin-writing-status/);
    assert.match(WORKFLOW, /verify-admin-writing-status-flow\.mjs/);
  });
});
