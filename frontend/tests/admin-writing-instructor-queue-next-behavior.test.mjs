import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  claimReadback, dismissSuccessBanner, instructorGradeHref, instructorQueueFilters, instructorQueueHref,
  instructorQueuePath, instructorReconcilePath, normalizeClaimAck, normalizeInstructorQueue, normalizeReleaseAck,
  pendingInstructorOperation, releaseReadback,
} from '../lib/admin-writing-instructor-queue-model.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (...parts) => readFileSync(join(ROOT, ...parts), 'utf8');
const PAGE = read('app', '(authed-admin-writing-instructor-queue)', 'admin', 'writing', 'instructor-queue', 'page.tsx');
const QUEUE_COMPONENT = read('app', '(authed-admin-writing-queue)', 'admin', 'writing', 'queue', 'admin-writing-queue.tsx');
const GRADE_COMPONENT = read('app', '(authed-admin-writing-grade)', 'admin', 'writing', 'grade', 'writing-grade-behavior.tsx');
const CONFIG = read('next.config.ts'); const CHROME = read('public', 'js', 'components', 'aver-admin-chrome.js');
const HUB = read('app', '(authed-admin)/(writing)', 'admin', 'writing', 'page.tsx'); const LEDGER = read('..', 'docs', 'ROUTE_LEDGER.md');
const WORKFLOW = read('..', '.github', 'workflows', 'next-native-browser.yml');

const review = { id: 'r1', essay_id: 'e1', status: 'queued', claimed_by: null, claimed_at: null, delivered_at: null, instructor_note: null, created_at: '2026-08-10T00:00:00Z', updated_at: '2026-08-10T00:00:00Z' };
const item = { review, essay_id: 'e1', student_email: '<img onerror=x>', student_level: 3, task_type: 'task2', submitted_at: '2026-08-10T00:00:00Z', age_hours: 12, is_overdue: false };

describe('Admin Writing Instructor Queue native model', () => {
  test('normalizes strict queue rows and reports malformed/duplicate identities', () => {
    const result = normalizeInstructorQueue([item, item, { bad: true }]);
    assert.equal(result.rows.length, 1); assert.equal(result.malformedCount, 2); assert.equal(result.rows[0].studentEmail, '<img onerror=x>');
    assert.equal(normalizeInstructorQueue({}), null);
    assert.equal(normalizeInstructorQueue([{ ...item, student_level: 7 }]).rows.length, 0);
    assert.equal(normalizeInstructorQueue([{ ...item, review: { ...review, status: 'unknown' } }]).rows.length, 0);
  });

  test('includes edited in active and my-claims server filters', () => {
    assert.equal(instructorQueuePath('all_active'), '/admin/instructor/queue?status=queued&status=claimed&status=edited');
    assert.equal(instructorQueuePath('my_claims', 'admin-1'), '/admin/instructor/queue?status=claimed&status=edited&instructor_id=admin-1');
  });

  test('pins URL state and forwards cockpit flags to native grade', () => {
    assert.deepEqual(instructorQueueFilters({ view: 'bad', embed: '1', mocklane: '1' }), { view: 'all_active', embed: '1', mocklane: '1' });
    assert.equal(instructorQueueHref({ view: 'my_claims', embed: '1', mocklane: '1' }), '/admin/writing/queue?mocklane=1&review_view=my_claims&embed=1&queue_status=graded');
    assert.equal(instructorQueueHref({ view: 'delivered', embed: '1' }), '/admin/writing/queue?status=delivered&review_view=delivered&embed=1');
    assert.equal(instructorQueueHref({ view: 'all_active' }), '/admin/writing/queue?status=all&review_view=all_active');
    assert.equal(instructorQueueHref({}), '/admin/writing/queue?status=all&review_view=all_active');
    assert.equal(instructorQueueHref({ view: 'queued' }), '/admin/writing/queue?status=all&review_view=queued');
    assert.equal(instructorQueueHref({ view: 'my_claims' }), '/admin/writing/queue?status=all&review_view=my_claims');
    assert.equal(instructorGradeHref('e1', { embed: '1', mocklane: '1' }), '/admin/writing/grade?essay_id=e1&from=instructor&embed=1&mocklane=1');
    assert.equal(instructorGradeHref('e1', { view: 'my_claims', embed: '1' }), '/admin/writing/grade?essay_id=e1&from=instructor&view=my_claims&embed=1');
  });

  test('accepts only exact mutation ACKs and canonical readbacks', () => {
    const claimed = { ...review, status: 'claimed', claimed_by: 'admin-1', claimed_at: '2026-08-13T00:00:00Z' };
    assert.equal(normalizeClaimAck(claimed, 'r1', 'admin-1').essayId, 'e1');
    assert.equal(normalizeClaimAck(claimed, 'r1', 'admin-2'), null);
    assert.equal(claimReadback(normalizeInstructorQueue([{ ...item, review: claimed }]).rows[0], 'admin-1').essayId, 'e1');
    assert.equal(claimReadback(normalizeInstructorQueue([{ ...item, review: { ...claimed, status: 'edited' } }]).rows[0], 'admin-1').essayId, 'e1');
    assert.equal(normalizeReleaseAck(review, 'r1').status, 'queued');
    assert.equal(normalizeReleaseAck({ ...review, claimed_at: '2026-08-13T00:00:00Z' }, 'r1'), null);
    assert.equal(releaseReadback(normalizeInstructorQueue([item]).rows[0]).review.id, 'r1');
  });

  test('pending operation is account-keyed and rejects malformed state', () => {
    const pending = { account: 'admin-1', action: 'claim', reviewId: 'r1', essayId: 'e1', startedAt: '2026-08-13T00:00:00Z' };
    assert.deepEqual(pendingInstructorOperation(pending, 'admin-1'), pending);
    assert.equal(pendingInstructorOperation(pending, 'admin-2'), null);
    assert.equal(pendingInstructorOperation({ ...pending, action: 'deliver' }, 'admin-1'), null);
  });

  test('a new user action retires only the previous success banner (PC-J35)', () => {
    const success = { kind: 'success', title: 'Đã xác nhận thả bài', detail: 'Bài đã trở về hàng chờ.' };
    const warning = { kind: 'warning', title: 'Workflow đã đi tiếp', detail: 'x' };
    const error = { kind: 'error', title: 'Chưa đối chiếu được thao tác', detail: 'x' };
    assert.equal(dismissSuccessBanner(success), null);
    assert.equal(dismissSuccessBanner(warning), warning);
    assert.equal(dismissSuccessBanner(error), error);
    assert.equal(dismissSuccessBanner(null), null);
    assert.equal(dismissSuccessBanner(undefined), null);
  });

  test('bounds canonical reconciliation to the receipt essay when available', () => {
    assert.equal(instructorReconcilePath({ essayId: 'e1' }), '/admin/instructor/queue?status=queued&status=claimed&status=edited&status=delivered&status=released&essay_id=e1');
    assert.equal(instructorReconcilePath({ essayId: null }), '/admin/instructor/queue?status=queued&status=claimed&status=edited&status=delivered&status=released');
  });
});

describe('/admin/writing/instructor-queue server redirect & unified queue controls', () => {
  test('redirects to /admin/writing/queue preserving filter params while direct legacy HTML remains rollback', () => {
    assert.match(PAGE, /writingQueueSearch\(instructorViewToQueueContext\(params\)\)/);
    assert.match(PAGE, /redirect\(`\/admin\/writing\/queue\$\{search \? `\?\$\{search\}` : ''\}`\)/);
    assert.doesNotMatch(CONFIG, /source:\s*['"]\/admin\/writing\/instructor-queue['"]/);
    assert.ok(existsSync(join(ROOT, 'public', 'pages', 'admin', 'writing', 'instructor-queue.html')));
    assert.doesNotMatch(CHROME, /slug:\s*'instructor-queue'/);
    assert.doesNotMatch(HUB, /\/admin\/writing\/instructor-queue|Hàng đợi Instructor/);
    assert.match(LEDGER, /`\/admin\/writing\/instructor-queue`[^\n]+G09-T17 server redirect to `\/admin\/writing\/queue`/);
  });

  test('moves claim/release controls into /admin/writing/queue and grade using plain Vietnamese (FR-064)', () => {
    assert.match(QUEUE_COMPONENT, /\/admin\/instructor\/reviews\/\$\{encodeURIComponent\(row\.review\.id\)\}\/\$\{action\}/);
    assert.match(QUEUE_COMPONENT, /Nhận chấm/);
    assert.match(QUEUE_COMPONENT, /Thả bài/);
    assert.match(GRADE_COMPONENT, /\/admin\/instructor\/reviews\/\$\{encodeURIComponent\(review\.id\)\}\/claim/);
    assert.match(GRADE_COMPONENT, /↩ Thả bài/);
    assert.doesNotMatch(QUEUE_COMPONENT, /Claim atomic|Hàng đợi Instructor|Release claim/);
    assert.doesNotMatch(GRADE_COMPONENT, /Claim atomic|Hàng đợi instructor|Release claim/);
  });

  test('keeps CI browser verifier wired for redirect verification', () => {
    assert.match(WORKFLOW, /verify-admin-writing-instructor-queue-flow\.mjs/);
  });
});
