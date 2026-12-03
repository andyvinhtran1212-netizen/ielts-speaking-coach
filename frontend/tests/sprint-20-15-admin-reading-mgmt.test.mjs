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
// D1 preview & D2 delete behaviors live in React tests/react/admin-reading-w4c.test.tsx.
import { normalizeDeleteAck } from '../lib/admin-reading-content-model.mjs';
import { normalizeReadingAdminPreview } from '../lib/admin-reading-preview-model.mjs';

describe('Sprint 20.15 D1 — admin preview fixture & normalizer contract', () => {
  test('preview.html fixture exists and links the preview js + chrome', () => {
    const html = read('frontend/pages/admin/reading/preview.html');
    assert.match(html, /<aver-admin-chrome[^>]*active="reading"/);
    assert.match(html, /src="\/js\/admin-reading-preview\.js"/);
    assert.match(html, /id="ar-preview-passages"/);
    assert.match(html, /id="ar-preview-meta"/);
  });

  test('normalizeReadingAdminPreview preserves answer keys, alternatives and solution explanation', () => {
    const out = normalizeReadingAdminPreview({
      id: 't1',
      test_id: 'AVR-D1',
      title: 'Preview Test',
      passage_count: 1,
      total_questions: 1,
      passages: [{ id: 'p1', passage_order: 1, title: 'P1', body_markdown: 'Body' }],
      questions: [{ id: 'q1', q_num: 1, passage_id: 'p1', question_type: 'short_answer', prompt: 'Q1', answer: { answer: 'ans', alternatives: ['alt'] }, explanation: 'Because' }],
    });
    assert.ok(out);
    assert.deepEqual(out.test.questions[0].answers, ['ans']);
    assert.deepEqual(out.test.questions[0].alternatives, ['alt']);
    assert.equal(out.test.questions[0].explanation, 'Because');
  });
});


// ── D2: per-row Delete action on the admin list ──────────────────────

describe('Sprint 20.15 D2 — per-row delete ACK & fixture', () => {
  test('normalizeDeleteAck distinguishes physical delete vs archive with attempts_preserved', () => {
    assert.deepEqual(normalizeDeleteAck({ action: 'deleted', test_id: 'AVR-D2' }, { library: 'l3_test', slug: 'AVR-D2' }), { action: 'deleted', attemptsPreserved: 0 });
    assert.deepEqual(normalizeDeleteAck({ action: 'archived', test_id: 'AVR-D2', attempts_preserved: 5 }, { library: 'l3_test', slug: 'AVR-D2' }), { action: 'archived', attemptsPreserved: 5 });
  });

  test('retired content.html fixture keeps Actions column', () => {
    const html = read('frontend/pages/admin/reading/content.html');
    assert.match(html, /<th>Actions<\/th>/);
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
