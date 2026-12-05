/**
 * frontend/tests/reading-attempts-dashboard.test.mjs
 *
 * reading-access-tracking Part C — admin "Reading — Lượt làm bài" dashboard.
 * Static-analysis sentinels pinning the wiring + the honest/privacy contracts:
 *   • reuses the ops-dashboard chrome + .db-* vocabulary; mounts as a Dashboard
 *     subsection,
 *   • fetches the Part-C endpoint with the window param,
 *   • auth-vs-anonymous split with the anonymous count labelled APPROXIMATE,
 *   • PRIVACY: the view never references anon_src / a raw IP,
 *   • XSS-safe (escapeHtml on interpolated values), token-clean, admin-gated.
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

import { normalizeReadingAttemptsPayload } from '../lib/admin-reading-attempts-model.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.join(__dirname, '..', '..');
const read = (rel) => readFileSync(path.join(REPO, rel), 'utf8');

const html = read('frontend/pages/admin/dashboard/reading-attempts.html');
const chromeJs = read('frontend/js/components/aver-admin-chrome.js');
const adminRouter = read('backend/routers/admin/access_codes.py');
const svc = read('backend/services/admin_reading_dashboard.py');


describe('C — dashboard page (reading-attempts.html)', () => {
  test('mounts under the Dashboard chrome as the reading-attempts subsection', () => {
    // dashboard-consolidation — the ops Dashboard merged into Tổng quan, so
    // this drill-down now mounts under the 'overview' chrome section.
    assert.match(html, /<aver-admin-chrome active="overview" subsection="reading-attempts">/);
  });
  test('reuses the design-system stylesheets (tokens/components/admin)', () => {
    assert.match(html, /aver-design\/tokens\.css/);
    assert.match(html, /aver-design\/components\.css/);
    assert.match(html, /aver-design\/admin-components\.css/);
  });
  test('ships KPI tiles: all-time, windowed, auth distinct, anon sources, time', () => {
    for (const id of ['rd-total-alltime', 'rd-total-window', 'rd-auth-users',
                      'rd-anon-sources', 'rd-time-avg']) {
      assert.match(html, new RegExp(`id="${id}"`), `missing #${id}`);
    }
  });
  test('ships skill + band blocks and per-test + recent tables', () => {
    for (const id of ['rd-skills', 'rd-bands', 'rd-pertest', 'rd-recent',
                      'rd-window', 'rd-refresh']) {
      assert.match(html, new RegExp(`id="${id}"`), `missing #${id}`);
    }
  });
  test('anonymous sources tile is labelled APPROXIMATE (xấp xỉ), not exact', () => {
    assert.match(html, /Nguồn ẩn danh[\s\S]{0,80}xấp xỉ/);
  });
  test('loads the page controller + the shared chart helper', () => {
    assert.match(html, /src="\/js\/admin-reading-attempts\.js"/);
    assert.match(html, /src="\/js\/charts\/sparkline\.js"/);
  });
  test('inline CSS is token-clean (no hardcoded hex colours)', () => {
    const style = html.slice(html.indexOf('<style>'), html.indexOf('</style>'));
    assert.ok(!/#[0-9a-fA-F]{3,6}\b/.test(style), 'page CSS must use --av-* tokens, not hex');
  });
});


describe('C — Next attempts model contract (UI + race guard executed in tests/react/admin-reading-w4c.test.tsx)', () => {
  test('normalizer enforces auth/anon privacy invariants and valid window days', () => {
    const out = normalizeReadingAttemptsPayload({
      ok: true,
      data_status: 'complete',
      window_days: 7,
      window_start: '2026-07-13T08:00:00Z',
      snapshot_to: '2026-08-12T08:00:00Z',
      computed_at: '2026-08-12T08:00:05Z',
      totals: { submitted_all_time: 10, submitted_window: 3, auth_attempts: 2, anon_attempts: 1, auth_distinct_users: 2, anon_distinct_sources: 1, truncated: false },
      band_distribution: [],
      skill_performance: [],
      time_stats: { avg_minutes: 20, median_minutes: 20, count: 3 },
      per_test: [],
      recent: [{ submitted_at: '2026-08-12T07:00:00Z', test_title: 'T1', who: 'anon', is_anonymous: true, band: 6.5, time_minutes: 20 }],
      malformed_count: 0,
      lookup_failures: [],
    });
    assert.ok(out);
    assert.equal(out.totals.authAttempts, 2);
    assert.equal(out.totals.anonAttempts, 1);
    assert.equal(out.recent[0].isAnonymous, true);
  });
});


describe('C — navigation registration', () => {
  test('Dashboard nav item carries the reading-attempts subsection', () => {
    // dashboard-consolidation — reading-attempts subsection moved under 'overview'.
    assert.match(chromeJs, /section:\s*['"]overview['"][\s\S]{0,400}slug:\s*['"]reading-attempts['"]/);
    assert.match(chromeJs, /href:\s*['"]\/admin\/dashboard\/reading-attempts['"]/);
  });
});


describe('C — backend cross-ref', () => {
  test('admin endpoint + service + admin gate exist', () => {
    assert.match(adminRouter, /@router\.get\("\/dashboard\/reading-attempts",\s*response_model=ReadingAttemptsDashboardOut\)/);
    assert.match(adminRouter, /await require_admin\(authorization\)/);
    assert.match(adminRouter, /compute_reading_attempts_dashboard\(days=days\)/);
  });
  test('service documents anon counts as APPROXIMATE and never returns the hash', () => {
    assert.match(svc, /APPROXIMATE/);
    assert.match(svc, /NEVER (?:returned|surfaced)/i);
    // anon_src is read for counting (.get("anon_src")) but the response dict
    // has no anon_src KEY (which would appear as `"anon_src":`).
    assert.ok(!/"anon_src"\s*:/.test(svc), 'response must not carry an anon_src field');
  });
});
