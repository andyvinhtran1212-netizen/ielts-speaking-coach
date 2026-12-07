/** Regression gate for the feature-flagged Vocab Curated vertical slice. */
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (...parts) => readFileSync(join(ROOT, ...parts), 'utf8');
const HOME_PAGE = read('app', '(authed-vocab-curated)', 'vocabulary', 'learn', 'page.tsx');
const HOME = read('app', '(authed-vocab-curated)', 'vocabulary', 'learn', 'vocab-curated-home.tsx');
const UNIT_PAGE = read('app', '(authed-vocab-curated)', 'vocabulary', 'learn', '[unitSlug]', 'page.tsx');
const LESSON = read('app', '(authed-vocab-curated)', 'vocabulary', 'learn', '[unitSlug]', 'vocab-unit-lesson.tsx');
const LAYOUT = read('app', '(authed-vocab-curated)', 'layout.tsx');
const CSS = read('public', 'css', 'vocab-curated.css');

describe('/vocabulary/learn — curated home', () => {
  test('is authenticated, default-deny and account-request safe', () => {
    assert.match(HOME, /useAuth\(\)/);
    assert.match(HOME, /vocab_curated_enabled !== true/);
    assert.match(HOME, /window\.location\.replace\('\/login'\)/);
    assert.match(HOME, /new AbortController\(\)/);
    assert.match(HOME, /controller\.abort\(\)/);
    assert.doesNotMatch(HOME, /localStorage|sessionStorage/);
  });

  test('uses canonical today/pathways APIs and links to the Vocabulary Wiki cleanly', () => {
    assert.match(HOME, /'\/api\/me\/vocabulary\/today'/);
    assert.match(HOME, /'\/api\/vocabulary\/pathways'/);
    assert.match(HOME_PAGE, /href="\/vocabulary"/);
    // Learner-facing Vietnamese link label rendered in react/learning-labels-s076.test.tsx (TESTPOLICY-0057).
    assert.match(HOME, /Lộ trình theo vấn đề/);
  });

  test('has one chrome owner and dedicated responsive styling', () => {
    assert.equal((HOME_PAGE.match(/<aver-chrome\b/g) || []).length, 1);
    assert.match(LAYOUT, /AuthedShell/);
    assert.match(LAYOUT, /vocab-curated\.css/);
    assert.match(CSS, /@media \(max-width: 800px\)/);
    assert.match(CSS, /prefers-reduced-motion/);
  });
});

describe('/vocabulary/learn/[unitSlug] — server-graded learning loop', () => {
  test('encodes route values and never sends correctness or an answer key', () => {
    assert.match(UNIT_PAGE, /Promise<\{ unitSlug: string \}>/);
    assert.match(LESSON, /encodeURIComponent\(unitSlug\)/);
    assert.match(LESSON, /encodeURIComponent\(task\.id\)/);
    assert.match(LESSON, /useRef<\{ answer: string; attemptId: string \} \| null>/);
    assert.match(LESSON, /retryAttempt\.current\.attemptId/);
    assert.match(LESSON, /retryAttempt\.current\?\.answer !== nextAnswer\.trim\(\)/);
    assert.doesNotMatch(LESSON, /attempt_id: newAttemptId\(\)/);
    assert.doesNotMatch(LESSON, /correct:\s*(?:true|false|answer)/);
    assert.doesNotMatch(LESSON, /answer_key/);
    assert.doesNotMatch(LESSON, /task\.explanation_vi/);
    assert.match(LESSON, /result\.explanation_vi/);
  });

  test('renders meaning, construction, Vietnamese problem clinic and context diversity', () => {
    for (const field of [
      'meaning_vi', 'construction', 'usage_vi',
      'why_vietnamese_learners_struggle', 'contrast_vi', 'memory_hook_vi',
    ]) assert.match(LESSON, new RegExp(field));
    assert.match(LESSON, /Đa dạng ngữ cảnh/);
    assert.match(LESSON, /Lỗi người Việt hay mắc/);
  });

  test('supports recall/control/production input and accessible result states', () => {
    assert.match(LESSON, /type="radio"/);
    assert.match(LESSON, /<textarea/);
    assert.match(LESSON, /role="status"/);
    assert.match(LESSON, /role="alert"/);
    assert.match(LESSON, /aria-labelledby=\{promptId\}/);
    assert.match(LESSON, /maxLength=\{1200\}/);
    assert.match(LESSON, /startsWith\('https:\/\/'\)/);
  });

  test('does not present stale-version or kill-switch failures as retryable saves', () => {
    assert.match(LESSON, /status === 404/);
    assert.match(LESSON, /Bài học vừa được cập nhật/);
    assert.match(LESSON, /status === 403 \|\| status === 503/);
    assert.match(LESSON, /Vocab Curated vừa tạm đóng/);
  });

  test('records an owned recommendation open without blocking lesson access', () => {
    assert.match(LESSON, /useSearchParams/);
    assert.match(LESSON, /accountKey = status === 'signed-in' \? user\?\.id : null/);
    assert.match(LESSON, /recommendations\/\$\{encodeURIComponent\(recommendationId\)\}\/open/);
    assert.match(LESSON, /unit_slug: unitSlug/);
    assert.match(LESSON, /must never block lesson access/);
    assert.match(HOME, /recommendation=\$\{encodeURIComponent\(recommendationId\)\}/);
  });

  test('clears prior lesson and error state before an account-scoped reload', () => {
    assert.match(LESSON, /useEffect\(\(\) => \{\s*setUnit\(null\);\s*setError\(''\);\s*if \(status === 'signed-out'\)/);
  });
});
