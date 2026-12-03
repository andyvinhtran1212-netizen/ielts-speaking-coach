/**
 * frontend/tests/sprint-20-15-admin-reading-mgmt.test.mjs
 *
 * Sprint 20.15 — admin reading test management:
 *
 *   D1 Preview — /pages/admin/reading/preview.html?test_id=X reads from
 *      GET /admin/reading/content/tests/{test_id} and renders passages
 *      + questions WITH answer keys, alternatives, explanations
 *      (verification-focused, not student simulation).
 *
 *   D2 Delete  — per-row "Xoá" action on the L3 admin list calls
 *      DELETE /admin/reading/content/tests/{test_id}. Confirm dialog
 *      gates the call. The endpoint's response (`action: 'deleted'`
 *      vs `'archived'` + `attempts_preserved`) drives the toast text.
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.join(__dirname, '..', '..');
const read = (rel) => readFileSync(path.join(REPO_ROOT, rel), 'utf8');


// ── D1: admin preview page exists + wires the admin endpoint ─────────

// LEGACYJS-0075 W4c: admin-reading-preview.js and admin-reading.js are deleted;
// D1 preview and D2 delete live in Next owners.
describe('Sprint 20.15 D1 — admin preview page', () => {
  test('preview.html fixture exists and links the preview js + chrome', () => {
    const html = read('frontend/pages/admin/reading/preview.html');
    assert.match(html, /<aver-admin-chrome[^>]*active="reading"/);
    assert.match(html, /src="\/js\/admin-reading-preview\.js"/);
    assert.match(html, /id="ar-preview-passages"/);
    assert.match(html, /id="ar-preview-meta"/);
  });

  test('Next preview client calls the admin endpoint (NOT the student endpoint)', () => {
    const client = read('frontend/app/(authed-admin-reading-preview)/admin/reading/preview/admin-reading-preview.tsx');
    assert.match(
      client,
      /window\.api\.get<unknown>\(`\/admin\/reading\/content\/tests\/\$\{encodeURIComponent\(testId\)\}`\)/,
    );
    assert.ok(
      !/api\.get\(['"]\/api\/reading\/test\//.test(client),
      'preview must not use the student detail endpoint (it strips answer keys)',
    );
  });

  test('Next preview client renders answer + alternatives + explanation per question', () => {
    const client = read('frontend/app/(authed-admin-reading-preview)/admin/reading/preview/admin-reading-preview.tsx');
    assert.match(client, /function AnswerList/);
    assert.match(client, /function SolutionInspector/);
    assert.match(client, /Đáp án canonical[\s\S]{0,120}<AnswerList values=\{question\.answers\}/);
    assert.match(client, /Đáp án thay thế[\s\S]{0,120}<AnswerList values=\{question\.alternatives\}/);
    assert.match(client, /Lời giải[\s\S]{0,120}<SolutionInspector question=\{question\}/);
  });

  test('Next preview client distinguishes definitive client rejections from transient load errors', () => {
    const client = read('frontend/app/(authed-admin-reading-preview)/admin/reading/preview/admin-reading-preview.tsx');
    assert.match(client, /const definitive = \(status: number\) => status >= 400 && status < 500/);
    assert.match(client, /Không tải được đề/);
    assert.match(client, /Thử lại/);
  });
});


// ── D2: per-row Delete action on the admin list ──────────────────────

describe('Sprint 20.15 D2 — per-row delete action', () => {
  const client = read('frontend/app/(authed-admin-reading-content)/admin/reading/content/admin-reading-content.tsx');

  test('L3 delete gated on library (test rows everywhere); preview link present', () => {
    assert.match(
      client,
      /row\.library === 'l3_test' \? <><a href=\{readingPreviewHref\(row\.slug,\s*null,\s*context\)\}/,
    );
    assert.match(client, /setAction\(\{ kind: 'delete', row \}\)\}>Xóa</);
  });

  test('delete handler confirms in dialog before firing the DELETE', () => {
    assert.match(client, /action\.kind === 'delete' \? 'Xóa nội dung\?'/);
    assert.match(client, /onClick=\{\(\) => void runAction\(\)\}>\{busy \? 'Đang xác minh…' : 'Xác nhận'\}/);
  });

  test('delete handler calls window.api.delete on the admin endpoint', () => {
    assert.match(
      client,
      /window\.api\.delete<unknown>\(row\.library === 'l3_test' \? `\/admin\/reading\/content\/tests\/\$\{encodeURIComponent\(row\.slug\)\}`/,
    );
  });

  test('delete handler surfaces both action types (deleted vs archived)', () => {
    assert.match(client, /normalizeDeleteAck/);
    assert.match(client, /ack\.action === 'archived'/);
    assert.match(client, /ack\.attemptsPreserved/);
    assert.match(client, /giữ nguyên \$\{ack\.attemptsPreserved\} lượt làm bài/);
    assert.match(client, /Đã xóa nội dung khỏi thư viện\./);
  });

  test('list table header has an Actions column', () => {
    const html = read('frontend/pages/admin/reading/content.html');
    assert.match(html, /<th>Actions<\/th>/);
    assert.match(client, /<th>Thao tác<\/th>/);
  });
});


// ── Backend cross-reference: endpoint shape + Lesson-9 safety ────────

describe('Sprint 20.15 — backend admin endpoints', () => {
  const router = read('backend/routers/admin_reading.py');

  test('admin GET /tests/{test_id} returns answer keys (NOT stripped)', () => {
    // The projection includes `answer` + `explanation` — that's the
    // distinguishing feature vs the student endpoint.
    assert.match(
      router,
      /admin_get_reading_test[\s\S]{0,2000}select\(\s*"id,q_num,question_type,prompt,payload,answer,[\s\S]{0,100}explanation/,
    );
  });

  test('admin DELETE /tests/{test_id} only archives, never hard-deletes (Lesson 9, HOLD #2702)', () => {
    // Always soft `archived`, even at 0 attempts: an attempt start that has
    // read `published` but not INSERTed yet is invisible to the count, and a
    // hard delete would cascade it away (mig 087). A live class assignment
    // must still be rejected before the withdrawal runs.
    assert.match(
      router,
      /admin_delete_reading_test[\s\S]{0,1800}active_exam_assignment_references/,
    );
    const body = router.slice(
      router.indexOf('async def admin_delete_reading_test'),
      router.indexOf('# ── reading-access-tracking F1'),
    );
    assert.ok(body.length > 0);
    assert.match(body, /status['"]:\s*['"]archived['"]/);
    assert.doesNotMatch(body, /\.delete\(\)/);
    assert.doesNotMatch(body, /action['"]:\s*['"]deleted['"]/);
  });

  test('admin DELETE returns the documented response shape', () => {
    // {test_id, action: 'archived', attempts_preserved: N} — the frontend's
    // toast branching relies on these exact keys (it still accepts a legacy
    // 'deleted' ack, which this route no longer sends).
    assert.match(router, /['"]action['"]:\s*['"]archived['"][\s\S]{0,200}['"]attempts_preserved['"]:\s*attempt_count/);
  });

  test('admin GET accepts any status (no published-only filter)', () => {
    // The student `_fetch_published_test` does `.eq("status", "published")`;
    // the admin `_fetch_admin_test_or_404` MUST NOT — admins need to
    // preview drafts + archived rows too.
    assert.match(router, /function\s*_fetch_admin_test_or_404|def _fetch_admin_test_or_404/);
    // Pin the comment that documents the no-status-filter intent so a
    // future drift surfaces it loudly.
    assert.match(router, /status filter is NOT[\s\S]{0,200}admin/);
  });
});
