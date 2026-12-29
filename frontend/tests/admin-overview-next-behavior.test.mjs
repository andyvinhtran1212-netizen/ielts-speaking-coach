import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  chartPoints,
  evaluateAiGraderHealth1h,
  finiteNumber,
  formatTokens,
  normalizeOpsPayload,
  normalizeOverviewPayload,
  normalizeTrendsPayload,
  KNOWN_PARTIAL_FAILURE_BLOCKS,
  PARTIAL_FAILURE_STAT_LABELS,
  partialFailureStats,
  partialFailureTiles,
  periodDelta,
  safeActivityLink,
} from '../lib/admin-overview-model.mjs';
import {
  buildLegacyRetirementRedirects,
  LEGACY_RETIREMENT_PATHS,
} from '../tooling/legacy-url-redirects.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (...parts) => readFileSync(join(ROOT, ...parts), 'utf8');
const PAGE = read('app', '(authed-admin)', '(overview)', 'admin', 'page.tsx');
const BEHAVIOR = read('app', '(authed-admin)', '(overview)', 'admin', 'admin-overview.tsx');
const API = read('lib', 'admin-overview-api.ts');
const OPENAPI = read('types', 'api.d.ts');
const LAYOUT = read('app', '(authed-admin)', 'layout.tsx') + read('app', '(authed-admin)', '(overview)', 'layout.tsx');
const CSS = read('public', 'css', 'admin-overview.css');
const LEDGER = read('..', 'docs', 'ROUTE_LEDGER.md');
const BROWSER_FLOW = read('tooling', 'verify-admin-overview-flow.mjs');
const WORKFLOW = read('..', '.github', 'workflows', 'next-native-browser.yml');
const CHROME = read('public', 'js', 'components', 'aver-admin-chrome.js');
const ADMIN_STUB = read('tests', 'fixtures', 'legacy-html-retired', 'admin.html');
const RETIREMENT_REDIRECTS = buildLegacyRetirementRedirects(LEGACY_RETIREMENT_PATHS);

describe('/admin — native overview ownership', () => {
  test('owns the canonical route behind the backend-owned admin gate', () => {
    assert.match(PAGE, /function AdminOverviewPage/);
    assert.match(PAGE, /<AdminAccessGate>/);
    assert.match(PAGE, /<aver-admin-chrome active="overview">/);
    assert.ok(existsSync(join(ROOT, 'tests', 'fixtures', 'legacy-html-retired',
      'pages', 'admin', 'index.html')));
    assert.match(CHROME, /section: 'overview'[^\n]+href: '\/admin'/);
    assert.match(CHROME, /<a href="\/admin" class="brand">/);
    assert.doesNotMatch(CHROME, /href: '\/pages\/admin\/index\.html'/);
    assert.match(ADMIN_STUB, /window\.location\.replace\('\/admin'\)/);
    assert.ok(RETIREMENT_REDIRECTS.some((entry) => (
      entry.source === '/pages/admin/dashboard/index.html'
        && entry.destination === '/admin'
        && entry.permanent === true
    )));
  });

  test('loads the measured admin cascade and width-safe slotted layout', () => {
    for (const stylesheet of [
      'admin-surface.css', 'admin-components.css', 'admin-buttons.css',
      'admin-status.css', 'admin-hub.css', 'admin-overview.css',
    ]) {
      assert.ok(LAYOUT.includes(stylesheet), `missing ${stylesheet}`);
    }
    assert.match(LAYOUT, /chrome="admin"/);
    assert.match(LAYOUT, /utilityLayer=\{false\}/);
    assert.match(CSS, /calc\(100vw - 328px\)/);
    assert.match(CSS, /aver-admin-chrome\[data-collapsed="1"\] > \.overview-shell/);
    assert.match(CSS, /@media \(max-width: 768px\)/);
    assert.match(CSS, /calc\(100vw - 32px\)/);
    assert.match(CSS, /\.overview-shell \[hidden\] \{ display: none !important; \}/);
  });

  test('records native ownership and the rollback target in the route ledger', () => {
    assert.match(LEDGER, /`\/admin`[^\n]+\(authed-admin\)\/\(overview\)[^\n]+native React ownership/);
    assert.match(LEDGER, /`\/pages\/admin\/index\.html` remains rollback target/);
  });
});

describe('/admin — lifecycle and contract behavior', () => {
  test('loads all three canonical read endpoints with a stale-response guard', () => {
    assert.match(API, /getBrowserJson\('\/admin\/dashboard\/overview', query\)/);
    assert.match(API, /getBrowserJson\('\/admin\/dashboard\/trends', query\)/);
    assert.match(API, /getBrowserJson\('\/admin\/overview'\)/);
    assert.match(BEHAVIOR, /getAdminDashboardOverview\(days\)/);
    assert.match(BEHAVIOR, /getAdminDashboardTrends\(days\)/);
    assert.match(BEHAVIOR, /getAdminContentOverview\(\)/);
    assert.doesNotMatch(BEHAVIOR, /window\.api/);
    assert.match(OPENAPI, /"application\/json": components\["schemas"\]\["DashboardOverviewOut"\]/);
    assert.match(OPENAPI, /"application\/json": components\["schemas"\]\["DashboardTrendsOut"\]/);
    assert.match(OPENAPI, /"application\/json": components\["schemas"\]\["AdminOverviewOut"\]/);
    assert.doesNotMatch(BEHAVIOR, /Promise\.allSettled/);
    assert.match(BEHAVIOR, /const opsRequest = getAdminDashboardOverview/);
    assert.match(BEHAVIOR, /void trendsRequest\s*\.then/);
    assert.match(BEHAVIOR, /requestId !== opsSequence\.current/);
    assert.match(BEHAVIOR, /requestId !== contentSequence\.current/);
    assert.match(BEHAVIOR, /loadedWindow\.current === windowDays/);
    assert.match(BEHAVIOR, /void loadOps\(windowDays, 'windowed'\)/);
    assert.match(BEHAVIOR, /href=\{`\/admin\/system\/ai-usage\?days=\$\{windowDays\}`\}/);
    assert.doesNotMatch(BEHAVIOR, /href="\/pages\/admin\/system\/ai-usage\.html"/);
  });

  test('is account-keyed, visibility-aware and cleans timers/listeners', () => {
    assert.match(BEHAVIOR, /loadedAccount\.current !== profile\.id/);
    assert.match(BEHAVIOR, /visibilitychange/);
    assert.match(BEHAVIOR, /Date\.now\(\) - lastContentAt\.current >= REFRESH_MS/);
    assert.match(BEHAVIOR, /clearInterval\(timer\)/);
    assert.match(BEHAVIOR, /removeEventListener\('visibilitychange'/);
  });

  test('keeps trends best-effort and failures visible without unsafe HTML injection', () => {
    assert.match(BEHAVIOR, /trends fetch failed/);
    assert.match(BEHAVIOR, /setTrendsLoading\(false\)/);
    assert.match(BEHAVIOR, /seriesLoading=\{trendsLoading\}/);
    assert.match(BEHAVIOR, /setOpsError\(/);
    assert.match(BEHAVIOR, /role="alert"/);
    assert.doesNotMatch(BEHAVIOR, /dangerouslySetInnerHTML|\.innerHTML/);
    assert.match(BEHAVIOR, /safeActivityLink\(row\.link\)/);
  });

  test('uses accessible tabs and disables duplicate manual refreshes', () => {
    assert.match(BEHAVIOR, /role="tablist"/);
    assert.match(BEHAVIOR, /aria-selected=\{selected\}/);
    assert.match(BEHAVIOR, /aria-controls=\{`pane-/);
    assert.match(BEHAVIOR, /tabIndex=\{selected \? 0 : -1\}/);
    assert.match(BEHAVIOR, /function moveTabFocus/);
    assert.match(BEHAVIOR, /\['ArrowLeft', 'ArrowRight', 'Home', 'End'\]/);
    assert.match(BEHAVIOR, /aria-controls="trend-panel"/);
    assert.match(BEHAVIOR, /role="tabpanel"/);
    assert.match(BEHAVIOR, /aria-labelledby=\{`trend-tab-/);
    assert.match(BEHAVIOR, /disabled=\{anyLoading\}/);
    assert.match(BEHAVIOR, /import Link from 'next\/link'/);
    assert.doesNotMatch(BEHAVIOR, /<a[^>]*href=/);
  });

  test('gates the fixture-backed browser flow in CI', () => {
    assert.match(WORKFLOW, /frontend\/app\/\(authed-admin\)\/\(overview\)\/\*\*/);
    assert.match(WORKFLOW, /frontend\/public\/css\/admin-overview\.css/);
    assert.match(WORKFLOW, /frontend\/app\/\(authed-admin-system\)\/\*\*/);
    assert.match(WORKFLOW, /frontend\/public\/css\/admin-ai-usage-next\.css/);
    assert.match(WORKFLOW, /node tooling\/verify-admin-overview-flow\.mjs/);
    assert.match(BROWSER_FLOW, /parsed\.pathname === '\/auth\/me'/);
    assert.match(BROWSER_FLOW, /unexpectedWrites/);
    assert.match(BROWSER_FLOW, /response 7 ngày đến trễ không ghi đè/);
    assert.match(BROWSER_FLOW, /trends treo không chặn KPI/);
    assert.match(BROWSER_FLOW, /Listening hiển thị đúng tỷ lệ/);
    assert.match(BROWSER_FLOW, /Reading hiển thị đúng tỷ lệ/);
  });
});

describe('admin overview model — hostile/partial payloads', () => {
  test('normalizes partial ops payloads and clamps unsupported windows', () => {
    const value = normalizeOpsPayload({
      total_users: '12',
      distinct_visitors: { count: '9', authenticated: 4, anonymous: 5, window_days: 365 },
      tokens_called: { count: '1250', window_days: 7 },
      attention: { errors_undismissed: 2 },
    }, 90);
    assert.equal(value.totalUsers, 12);
    assert.equal(value.visitors.windowDays, 30);
    assert.equal(value.tokens.windowDays, 7);
    assert.equal(value.attention.writingPending, null);
    assert.equal(formatTokens(value.tokens.count), '1.3K');
  });

  test('rejects missing and malformed skill averages before formatting', () => {
    assert.equal(finiteNumber(null), null);
    assert.equal(finiteNumber('not-a-score'), null);
    assert.equal(finiteNumber(0.75), 0.75);
  });

  test('normalizes trend points without letting malformed values poison SVG math', () => {
    const trends = normalizeTrendsPayload({
      series: { visitors: [{ value: 1 }, { value: '3' }, { value: 'bad' }, null] },
    });
    assert.deepEqual(trends.visitors, [1, 3, 0, 0]);
    assert.equal(chartPoints(trends.visitors, 120, 28, 2).length, 4);
    assert.deepEqual(periodDelta([1, 1, 2, 2]), { pct: 100, dir: 'up' });
  });

  test('accepts only same-origin path-shaped activity links', () => {
    assert.equal(safeActivityLink('/pages/result.html?id=1'), '/pages/result.html?id=1');
    assert.equal(safeActivityLink('//evil.example/path'), null);
    assert.equal(safeActivityLink('javascript:alert(1)'), null);
    assert.equal(safeActivityLink('https://evil.example/path'), null);
    assert.equal(safeActivityLink('/\\evil.example/path'), null);
    assert.equal(safeActivityLink('/ok\nmalformed'), null);
  });

  test('filters malformed activity rows while preserving React-escaped text values', () => {
    const overview = normalizeOverviewPayload({
      recent_activity: [null, {}, { timestamp: '2026-08-12T00:00:00Z', action: '<img onerror=1>' }],
    });
    assert.equal(overview.recentActivity.length, 1);
    assert.equal(overview.recentActivity[0].action, '<img onerror=1>');
  });
});

describe('admin overview model — partial_failures (PC-J216)', () => {
  test('normalizes to de-duplicated strings in order', () => {
    const value = normalizeOverviewPayload({
      partial_failures: ['sessions_recent', 'sessions_recent', 'x', 3, null, ''],
    });
    assert.deepEqual(value.partialFailures, ['sessions_recent', 'x']);
    assert.deepEqual(normalizeOverviewPayload({}).partialFailures, []);
    assert.deepEqual(normalizeOverviewPayload({ partial_failures: 'students' }).partialFailures, []);
    assert.deepEqual(normalizeOverviewPayload(null).partialFailures, []);
  });

  test('maps every known block to Vietnamese labels without raw fallbacks', () => {
    // Backend emission of every block (including reading_recent and access_codes)
    // is verified behaviorally by backend/tests/test_admin_overview.py::TestPartialFailuresContract655
    // (TESTPOLICY-0057).
    assert.ok(KNOWN_PARTIAL_FAILURE_BLOCKS.length >= 22);
    for (const block of KNOWN_PARTIAL_FAILURE_BLOCKS) {
      const labels = partialFailureTiles([block]);
      assert.ok(labels.length > 0, block);
      assert.ok(!labels.includes(block), `${block} fell back to its raw name`);
    }
    for (const stat of partialFailureStats(KNOWN_PARTIAL_FAILURE_BLOCKS)) {
      assert.ok(PARTIAL_FAILURE_STAT_LABELS[stat], stat);
    }
  });

  test('maps blocks to the tiles they feed', () => {
    assert.deepEqual(partialFailureTiles(['sessions_total']), ['Speaking tổng']);
    assert.deepEqual(partialFailureTiles(['sessions_recent']), [
      'Speaking 7 ngày', 'Speaking Band TB', 'Đang hoạt động (7 ngày)', 'Hoạt động 30 ngày', 'Hoạt động gần đây',
    ]);
    assert.deepEqual(partialFailureTiles(['essays_pending']), ['Writing chưa trả kết quả']);
    assert.deepEqual(partialFailureTiles(['errors_undismissed']), ['Lỗi chưa xử lý']);
    assert.deepEqual(partialFailureTiles(['access_codes']), ['Mã đang dùng']);
    assert.deepEqual(partialFailureTiles(['cohorts']), ['Phân bố theo lớp']);
    assert.deepEqual(partialFailureTiles(['listening_content_count']), ['Số đề Listening']);
    assert.deepEqual(partialFailureTiles(['study_sources']), ['Đang hoạt động (7 ngày)', 'Hoạt động 30 ngày']);
    assert.deepEqual([...partialFailureStats(['study_sources'])], [
      'students.active_7d', 'students.active_30d',
    ]);
    assert.deepEqual([...partialFailureStats(['sessions_total', 'vocab_learning'])], [
      'speaking.sessions_total', 'vocab.due_review_today',
    ]);
  });

  test('keeps unknown blocks as raw names and de-duplicates shared tiles', () => {
    assert.deepEqual(partialFailureTiles(['brand_new_block']), ['brand_new_block']);
    assert.equal(partialFailureStats(['brand_new_block']).size, 0);
    const labels = partialFailureTiles(['sessions_recent', 'essays_recent', 'brand_new_block']);
    assert.equal(labels.filter((label) => label === 'Hoạt động gần đây').length, 1);
    assert.equal(labels.at(-1), 'brand_new_block');
    assert.deepEqual(partialFailureTiles(undefined), []);
    assert.deepEqual(partialFailureTiles('students'), []);
  });

  test('renders a status banner from one copy constant without retrying', () => {
    assert.match(BEHAVIOR, /export const PARTIAL_FAILURE_COPY = \{/);
    assert.match(BEHAVIOR, /className="ov-partial-banner" role="status"/);
    assert.match(BEHAVIOR, /!failed\('errors\.undismissed'\) && Number\(errors\.undismissed/);
    assert.equal((BEHAVIOR.match(/getAdminContentOverview\(\)/g) || []).length, 1);
    assert.match(CSS, /\.ov-partial-banner \{[^}]*var\(--av-warning-soft\)[^}]*overflow-wrap: anywhere/);
  });
});

describe('evaluateAiGraderHealth1h (#156 AI-ERROR-RATE-ALERT-1)', () => {
  const failures = (byProviderFeature, storeStatus = 'ok') => ({
    store_status: storeStatus,
    by_provider_feature: byProviderFeature,
  });

  test('covers retry/fallback/final thresholds and cross-provider aggregation', () => {
    // Loading state
    assert.equal(evaluateAiGraderHealth1h(undefined).severity, 'loading');

    // retry, retry, fallback, success -> green
    const retryFallback = evaluateAiGraderHealth1h(
      failures([{ provider: 'anthropic', feature: 'speaking_grading', retry: 2, fallback: 1, final: 0 }]),
      { totals: { calls: 12 } },
    );
    assert.equal(retryFallback.severity, 'ok');
    assert.match(retryFallback.subText, /Máy chấm ổn trong 1 giờ qua/);
    assert.match(retryFallback.subText, /12 lần gọi/);
    assert.doesNotMatch(retryFallback.subText, /lượt/i);

    // 1 essay with 2 fallbacks then success -> not yellow
    assert.equal(
      evaluateAiGraderHealth1h(
        failures([{ provider: 'anthropic', feature: 'speaking_grading', retry: 0, fallback: 2, final: 0 }]),
      ).severity,
      'ok',
    );

    // 5 retries without fallback -> not yellow
    assert.equal(
      evaluateAiGraderHealth1h(
        failures([{ provider: 'anthropic', feature: 'speaking_grading', retry: 5, fallback: 0, final: 0 }]),
      ).severity,
      'ok',
    );

    // 3 fallbacks on same feature (across 2 providers) -> yellow
    const yellow = evaluateAiGraderHealth1h(
      failures([
        { provider: 'anthropic', feature: 'speaking_grading', retry: 0, fallback: 2, final: 0 },
        { provider: 'gemini', feature: 'speaking_grading', retry: 0, fallback: 1, final: 0 },
      ]),
    );
    assert.equal(yellow.severity, 'warning');
    assert.equal(yellow.countText, '3');
    assert.match(yellow.subText, /Speaking: 3 lần phải chuyển máy chấm trong 1 giờ qua/);
    assert.doesNotMatch(yellow.subText, /đã có máy dự phòng đỡ/i);
    assert.doesNotMatch(yellow.subText, /lượt/i);

    // 3 fallbacks split across 2 features -> not yellow
    assert.equal(
      evaluateAiGraderHealth1h(
        failures([
          { provider: 'anthropic', feature: 'speaking_grading', retry: 0, fallback: 2, final: 0 },
          { provider: 'anthropic', feature: 'writing_grading', retry: 0, fallback: 1, final: 0 },
        ]),
      ).severity,
      'ok',
    );

    // 2 final on same feature -> red
    const red = evaluateAiGraderHealth1h(
      failures([{ provider: 'anthropic', feature: 'speaking_grading', retry: 1, fallback: 3, final: 2 }]),
      { totals: { calls: 9 } },
    );
    assert.equal(red.severity, 'danger');
    assert.equal(red.countText, '2');
    assert.match(red.subText, /Speaking: 2 bài hỏng hẳn trong 1 giờ qua/);
    assert.match(red.subText, /9 lần gọi/);
    assert.doesNotMatch(red.subText, /lượt/i);

    // Fetch error or non-ok store_status -> warning with ⚠, never "ổn"
    for (const bad of [null, failures([], 'not_migrated')]) {
      const card = evaluateAiGraderHealth1h(bad);
      assert.equal(card.severity, 'warning');
      assert.equal(card.lookupFailed, true);
      assert.equal(card.countText, '⚠');
      assert.doesNotMatch(card.subText, /ổn/i);
    }
  });
});
