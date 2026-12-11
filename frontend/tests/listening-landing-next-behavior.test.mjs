/** Regression gate for `/listening` native React behavior. */
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (...parts) => readFileSync(join(ROOT, ...parts), 'utf8');
const PAGE = read('app', '(authed-listening)', 'listening', 'page.tsx');
const SHELL = read('app', '(authed-listening)', 'listening', 'page-shell.tsx');
const BEHAVIOR = read(
  'app', '(authed-listening)', 'listening', 'listening-landing-behavior.tsx',
);
const PROGRAMME_LIBRARY = read(
  'app', '(authed-listening)', 'listening', 'programme-library.tsx',
);
const LISTENING_CSS = read('public', 'css', 'listening.css');
const HARD_NAV_GATE = read('tests', 'legacy-module-routes-need-hard-nav.test.mjs');
// LEGACYJS-0075 W5b: listening-landing.js is deleted; overview failure fallback
// is verified in listening-library-loading-navigation.test.tsx + verify-listening-landing-flow.mjs.
const PARITY_WORKFLOW = read('..', '.github', 'workflows', 'next-native-browser.yml');

describe('/listening — native React behavior', () => {
  test('removes legacy injection and delegates overview state to React', () => {
    assert.doesNotMatch(PAGE, /LegacyModule|listening-landing\.js|watchdogScript|HydratedSignal/);
    assert.doesNotMatch(PAGE, /<script|dangerouslySetInnerHTML|modulepreload/);
    assert.match(PAGE, /<ListeningLandingBehavior\s*\/>/);
    assert.match(SHELL, /\{children\}/);
  });

  test('uses shared auth, fails closed and remounts state per account', () => {
    assert.match(BEHAVIOR, /useAuth\(\)/);
    assert.match(BEHAVIOR, /status === 'signed-out'/);
    assert.match(BEHAVIOR, /window\.location\.replace\('\/login'\)/);
    assert.match(BEHAVIOR, /accountKey=\{user\.id\} key=\{user\.id\}/);
    assert.match(BEHAVIOR, /\[accountKey\]/);
  });

  test('fetches canonical overview and aborts stale account requests', () => {
    assert.match(BEHAVIOR, /whenGlobalReady\(/);
    assert.match(BEHAVIOR, /'\/api\/listening\/overview'/);
    assert.match(BEHAVIOR, /window\.api\.getWith<ListeningOverviewWire>/);
    assert.match(BEHAVIOR, /signal: controller\.signal/);
    assert.match(BEHAVIOR, /disposed = true/);
    assert.match(BEHAVIOR, /controller\.abort\(\)/);
  });

  test('preserves strict exam/content counts and ordered coercible mode counts', () => {
    assert.match(BEHAVIOR, /typeof value === 'number' && Number\.isFinite\(value\) && value > 0/);
    assert.match(BEHAVIOR, /const number = Number\(value\)/);
    assert.match(
      BEHAVIOR,
      /\['dictation', 'Chép chính tả'\][\s\S]*\['gist', 'Nghe ý chính'\][\s\S]*\['true_false', 'Đúng \/ Sai'\][\s\S]*\['mcq', 'Trắc nghiệm'\]/,
    );
    assert.match(BEHAVIOR, /\.filter\(\(\[key\]\) => coerciblePositiveCount\(modes\[key\]\) > 0\)/);
    assert.doesNotMatch(BEHAVIOR, /\['mini_test'/);
  });

  test('keeps the hub programme-first and moves exam shelves under IELTS', () => {
    for (const href of [
      '/listening/tests',
      '/listening/mini-test',
      '/listening/skills',
    ]) {
      assert.doesNotMatch(BEHAVIOR, new RegExp(`href=["']${href.replaceAll('/', '\\/')}["']`));
      assert.match(PROGRAMME_LIBRARY, new RegExp(`href: ["']${href.replaceAll('/', '\\/')}["']`));
    }
    // /listening/practice exclusion on BEHAVIOR retired under K-D52-S095;
    // free-practice links (/listening/practice, /listening/browse?mode=dictation)
    // are verified in rendered DOM tests (listening-landing-library-cards-s095.test.tsx).
    assert.match(PROGRAMME_LIBRARY, /href: ["']\/listening\/practice["']/);
    for (const href of [
      '/listening/browse',
      '/listening/analytics',
    ]) {
      assert.match(BEHAVIOR, new RegExp(`href=["']${href.replaceAll('/', '\\/')}["']`));
    }
    assert.match(BEHAVIOR, /typeof count === 'number'/);
    assert.match(BEHAVIOR, /\{count\} bài/);
    assert.match(BEHAVIOR, /const showLibrary = !!ready && ready\.playableContent > 0/);
    assert.doesNotMatch(BEHAVIOR, /overview\.content \? '\/listening\/browse'|ready\.playableContent \|\| ready\.content/);
    assert.match(BEHAVIOR, /ready\.modeLabels\.join\(' · '\)/);
    assert.match(PROGRAMME_LIBRARY, /Điểm và band chỉ xuất hiện ở chế độ đủ điều kiện/);
    assert.match(BEHAVIOR, /needsPermanentIeltsNavigation\(ready\.programmes\)/);
    assert.match(BEHAVIOR, /Quick · Skills · Mini · Full Test/);
  });

  test('keeps truthful loading, empty and API-fallback surfaces', () => {
    assert.match(BEHAVIOR, /id="landing-loading" role="status"/);
    assert.match(BEHAVIOR, /Đang tải thư viện Listening…/);
    assert.match(BEHAVIOR, /ProgrammeFallbackLinks/);
    assert.match(BEHAVIOR, /Số bài tạm thời chưa tải được/);
    assert.match(BEHAVIOR, /Không tải được số lượng bài\. Danh sách bên dưới vẫn mở được\./);
    assert.match(BEHAVIOR, /id="landing-error" role="alert"/);
    assert.doesNotMatch(BEHAVIOR, /caught instanceof Error[\s\S]*caught\.message|String\(caught\)/);
    assert.match(BEHAVIOR, /state=\{\{ status: 'loading' \}\}/);
  });

  test('does not recreate bare content-mode dead ends or unsafe authored markup', () => {
    for (const href of [
      '/listening/dictation',
      '/listening/gist',
      '/listening/tf',
      '/listening/mcq',
    ]) {
      assert.doesNotMatch(BEHAVIOR, new RegExp(`href=["']${href.replaceAll('/', '\\/')}["']`));
    }
    assert.doesNotMatch(BEHAVIOR, /innerHTML|dangerouslySetInnerHTML|__html|eval\(/);
  });

  test('uses static SVG icons without a post-hydration lucide mutation', () => {
    assert.match(BEHAVIOR, /<svg/);
    assert.doesNotMatch(BEHAVIOR, /data-lucide|createIcons\(/);
  });

  test('uses Listening-owned presentation and canonical shell spacing', () => {
    assert.doesNotMatch(PAGE + SHELL + BEHAVIOR, /className="vocab-(?:header|modes)"/);
    assert.doesNotMatch(LISTENING_CSS, /^\.shell\s*\{/m);
    assert.match(SHELL, /className="listening-header"/);
  });

  test('keeps v2-safe specificity on Listening link cards and form CTA without altering card colors', () => {
    const lessonRule = LISTENING_CSS.match(/\.listening-lesson-card\.listening-lesson-card\s*\{([^}]*)\}/)?.[1] || '';
    assert.match(lessonRule, /text-decoration:\s*none\b/);
    assert.match(lessonRule, /color:\s*inherit\b/);

    const modeRule = LISTENING_CSS.match(/\.listening-ielts-mode-card\.listening-ielts-mode-card\s*\{([^}]*)\}/)?.[1] || '';
    assert.match(modeRule, /text-decoration:\s*none\b/);
    assert.match(modeRule, /color:\s*inherit\b/);

    const formCtaRule = LISTENING_CSS.match(/\.listening-form-card\.listening-form-card\s*>\s*a\s*\{([^}]*)\}/)?.[1] || '';
    assert.match(formCtaRule, /text-decoration:\s*none\b/);
    assert.match(formCtaRule, /color:\s*var\(--av-primary\)/);
    assert.doesNotMatch(formCtaRule, /color:\s*inherit\b/);

    const formCtaHover = LISTENING_CSS.match(/\.listening-form-card\.listening-form-card\s*>\s*a:hover\s*\{([^}]*)\}/)?.[1] || '';
    assert.match(formCtaHover, /background:\s*var\(--av-primary-soft\)/);
  });

  test('is no longer hard-navigation-only', () => {
    const list = HARD_NAV_GATE.match(/const LEGACY_MODULE_ROUTES = \[([\s\S]*?)\];/)?.[1] || '';
    assert.doesNotMatch(list, /['"]\/listening['"]/);
  });

  test('runs its browser-backed flow unconditionally in the parity gate', () => {
    assert.match(PARITY_WORKFLOW, /node tooling\/verify-listening-landing-flow\.mjs/);
  });
});
