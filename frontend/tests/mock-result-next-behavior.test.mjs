/** Regression gate for the `/tests/mock/result` native React TRF behavior. */
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (...parts) => readFileSync(join(ROOT, ...parts), 'utf8');
const PAGE = read('app', '(authed-mock-result)', 'tests', 'mock', 'result', 'page.tsx');
const BEHAVIOR = read(
  'app', '(authed-mock-result)', 'tests', 'mock', 'result', 'mock-result-behavior.tsx',
);
const HARD_NAV_GATE = read('tests', 'legacy-module-routes-need-hard-nav.test.mjs');

describe('/tests/mock/result — native React behavior', () => {
  test('does not inject the legacy module or watchdog', () => {
    assert.doesNotMatch(PAGE, /watchdogScript|HydratedSignal|<script|dangerouslySetInnerHTML/);
    assert.doesNotMatch(BEHAVIOR, /mock-result\.js|<script|dangerouslySetInnerHTML/);
  });

  test('is no longer classified as hard-navigation-only', () => {
    const list = HARD_NAV_GATE.match(/const LEGACY_MODULE_ROUTES = \[([\s\S]*?)\];/)?.[1] || '';
    assert.doesNotMatch(list, /['"]\/tests\/mock\/result['"]/);
  });

  test('keys the canonical authenticated read by user + sitting and aborts stale work', () => {
    assert.match(BEHAVIOR, /useAuth\(\)/);
    assert.match(BEHAVIOR, /useSearchParams\(\)/);
    assert.match(BEHAVIOR, /`\$\{user\.id\}:\$\{sittingId\}`/);
    assert.match(BEHAVIOR, /resultState\?\.key === requestKey/);
    assert.match(BEHAVIOR, /new AbortController\(\)/);
    assert.match(BEHAVIOR, /controller\.abort\(\)/);
    assert.match(BEHAVIOR, /window\.api\.getWith<MockResultPayload>/);
    assert.match(BEHAVIOR, /`\/api\/mock-exams\/sittings\/\$\{encodeURIComponent\(sittingId\)\}\/result`/);
  });

  test('preserves missing-param, sealed/pending, loading and error states', () => {
    // G02-T11: a missing sitting now goes back to Full Test with a notice.
    assert.match(BEHAVIOR, /leaveForParent\('\/tests'\)/);
    assert.match(BEHAVIOR, /statusOf\(caught\) === 403/);
    assert.match(BEHAVIOR, /Đang chờ giám khảo duyệt/);
    assert.match(BEHAVIOR, /Đang tải kết quả…/);
    assert.match(BEHAVIOR, /Không tải được kết quả:/);
  });

  test('preserves partial-retake bands and all truthful gap/retest branches', () => {
    assert.match(BEHAVIOR, /const scored = SKILLS\.filter/);
    assert.match(BEHAVIOR, /scored\.length \? scored : SKILLS/);
    assert.match(BEHAVIOR, /Giám khảo yêu cầu thi lại:/);
    assert.match(BEHAVIOR, /Không nhận được bài làm/);
    assert.match(BEHAVIOR, /Không có đáp án/);
    assert.match(BEHAVIOR, /dưới mức thấp nhất của bảng quy đổi band IELTS/);
    assert.match(BEHAVIOR, /Bài không đạt yêu cầu/);
    assert.match(BEHAVIOR, /Không có bài nộp/);
    assert.match(BEHAVIOR, /Chưa có nhận xét/);
  });

  test('keeps per-skill review actions and the mock-origin return contract', () => {
    assert.match(BEHAVIOR, /&from=mock&sitting=\$\{encodeURIComponent\(sittingId\)\}/);
    assert.match(BEHAVIOR, /\/listening\/review\?attempt_id=/);
    assert.match(BEHAVIOR, /\/reading\/review\?attempt_id=/);
    assert.match(BEHAVIOR, /\/writing\/result\?id=/);
    assert.doesNotMatch(BEHAVIOR, /\/pages\/writing-result\.html/);
    assert.match(BEHAVIOR, /\/tests\/mock\/speaking-report\?sitting=/);
    assert.match(BEHAVIOR, /rel="noopener"/);
  });

  test('renders authored content declaratively and exposes overall to assistive tech', () => {
    assert.doesNotMatch(BEHAVIOR, /\.innerHTML\s*=|insertAdjacentHTML|__html/);
    assert.match(BEHAVIOR, /\{data\.examiner_comment_vi\}/);
    assert.match(BEHAVIOR, /\{textOf\(notes\[key\]\)\}/);
    assert.match(BEHAVIOR, /aria-label=\{`Overall \$\{fmtBand\(overall\)\}`\}/);
  });

  test('credits the published result to the teacher without machine-grading language', () => {
    assert.match(BEHAVIOR, /Kết quả đã được giáo viên\/giám khảo xác nhận trước khi công bố\./);
    assert.doesNotMatch(BEHAVIOR, /\bAI\b|máy chấm|phân tích máy/);
  });
});

describe('/tests/mock/result — canonical entry points', () => {
  test('Home, runner and review callers target the canonical route', async () => {
    const { readingReviewBackTarget } = await import('../lib/reading-review-model.mjs');
    assert.equal(readingReviewBackTarget({ from: 'mock', sittingId: 'sit-1' }).href, '/tests/mock/result?sitting=sit-1');

    const callers = [
      read('app', '(authed-home)', 'home', 'home-behavior.tsx'),
      read('public', 'js', 'home-mock-tiles.js'),
      read('public', 'js', 'speaking-result.js'),
      // LEGACYJS-0075 W5c+W6: listening-review.js, mock-exam-runner.js, and
      // reading-review.js retired; Next links/redirects are verified in
      // listening-review-next-behavior.test.mjs, tests/react/listening-w5c-behavior.test.tsx,
      // and tests/react/reading-w6-behavior.test.tsx.
    ];
    for (const source of callers) {
      assert.match(source, /\/tests\/mock\/result/);
      assert.doesNotMatch(source, /\/pages\/mock-result\.html/);
    }
  });
});
