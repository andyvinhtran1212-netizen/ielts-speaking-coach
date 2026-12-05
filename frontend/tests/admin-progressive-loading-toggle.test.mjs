/**
 * frontend/tests/admin-progressive-loading-toggle.test.mjs
 *
 * Regression guard for the PR #611 progressive-loading "toggle-back" bugs.
 *
 * Progressive loading made each admin table/list wrapper visible by default in
 * HTML (with a "Đang tải…" placeholder row) so the page chrome paints at the
 * CSS floor. But the render functions still HIDE the wrapper on an empty /
 * zero-result render (`wrap.hidden = true`). The first cut of that work also
 * removed the success-path reveal (`wrap.hidden = false`) — so once a render
 * hit the empty branch (filter → 0 matches, or a failed fetch), the wrapper
 * stayed hidden forever: clearing the filter rebuilt the <tbody> but the table
 * never reappeared until a full reload. The codex bot caught five of these.
 *
 * Invariant pinned here: if a module HIDES a wrapper on empty, it MUST also
 * REVEAL it on success (literal `= false`, or a conditional `= rows.length
 * === 0` form that handles both states).
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeReadingContentList } from '../lib/admin-reading-content-model.mjs';

// LEGACYJS-0075 W4c: admin-reading.js (#ar-list-table) is deleted; empty-to-populated
// DOM table recovery is verified behaviorally by rendering AdminReadingContent in
// frontend/tests/react/admin-reading-w4c.test.tsx (TESTPOLICY-0057). Here we pin the
// shared list model across empty -> populated transitions so an empty list never
// poisons subsequent renders.
test('admin reading content model normalizes empty and populated payloads cleanly after W4c retirement', () => {
  const empty = normalizeReadingContentList({ items: [], limit: 25, offset: 0, total: 0 }, { limit: 25, offset: 0 });
  assert.equal(empty?.rows.length, 0);
  assert.equal(empty?.total, 0);

  const populated = normalizeReadingContentList({
    items: [{ id: 'l3-1', slug: 'AVR-1', library: 'l3_test', title: 'Reading One', status: 'published', is_public: true, locked: false, share_active: false }],
    limit: 25,
    offset: 0,
    total: 1,
  }, { limit: 25, offset: 0 });
  assert.equal(populated?.rows.length, 1);
  assert.equal(populated?.rows[0].slug, 'AVR-1');
});

// LEGACYJS-0075 W1: the listening test DETAIL guard (danger zone only after a
// successful fetch) moved to admin-listening-test-detail-next-behavior.test.mjs
// with the deletion of admin-listening-tests-detail.js.

// LEGACYJS-0075 W3a: admin-access-codes.js (#codes-table-wrap) and
// admin-users.js (#usr-table-wrap) are deleted; the Next /admin/users panels
// render their tables from React state, with no hidden-toggle wrapper.
// LEGACYJS-0075 W3b: admin-classes.js (#list-table-wrap, #roster-table-wrap)
// is deleted; the Next class directory and class detail render their tables
// from React state, with no hidden-toggle wrapper (admin-classes-next-behavior,
// admin-class-detail-next-behavior).
// LEGACYJS-0075 W4a: admin-ai-usage.js (#users-wrap), admin-alerts.js
// (#alr-sessions-wrap, #alr-grading-wrap), admin-foot-traffic.js (#ft-body) and
// admin-usage.js (#usage-table-wrap, #code-usage-table-wrap) are deleted; the
// Next /admin/system/ai-usage, /admin/system/alerts, /admin/foot-traffic and
// /admin/usage owners render their tables from React state, with no
// hidden-toggle wrapper (admin-ai-usage-next-behavior, admin-alerts-next-behavior,
// admin-foot-traffic-next-behavior, admin-usage-next-behavior).
// LEGACYJS-0075 W4b: admin-error-logs.js (#logs-table-wrap),
// admin-grammar-analytics.js (#top-wrap, #saved-wrap, #zero-wrap) and
// admin-grammar-articles.js (#gra-table-wrap) are deleted; the Next
// /admin/error-logs, /admin/grammar/analytics and /admin/grammar/articles owners
// render from React state, with no hidden-toggle wrapper
// (admin-error-logs-next-behavior, admin-grammar-analytics-next-behavior,
// admin-grammar-articles-next-behavior).
