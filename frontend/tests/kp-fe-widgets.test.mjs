import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.join(__dirname, '..', '..');
const read = (p) => readFileSync(path.join(REPO_ROOT, p), 'utf8');

const RESULT_HTML = read('frontend/pages/result.html');
const WIDGET_JS = read('frontend/js/kp-result-widget.js');

// ── Piece 2: result-page weak-KP funnel ──────────────────────────────────────
describe('result-page weak-KP widget', () => {
  test('result.html mounts the widget + loads its script', () => {
    assert.match(RESULT_HTML, /id="kp-weak-mount"/);
    assert.match(RESULT_HTML, /kp-result-widget\.js/);
  });

  test('widget fetches weak grammar mastery without redirecting the result page', () => {
    assert.match(WIDGET_JS, /\/api\/me\/kp-mastery\?status=weak&kp_type=grammar/);
    assert.match(WIDGET_JS, /noRedirect:\s*true/);
  });

  test('widget funnels to the personal roadmap', () => {
    assert.match(WIDGET_JS, /href="\/grammar\/roadmap"/);
    assert.doesNotMatch(WIDGET_JS, /pages\/grammar-roadmap\.html/);
  });

  test('chips show enriched title + deep-link via category', () => {
    assert.match(WIDGET_JS, /it\.title \|\| pretty\(it\.ref_slug\)/);
    assert.match(WIDGET_JS, /if \(it\.category\)/);
    assert.match(WIDGET_JS, /'\/grammar\/' \+ encodeURIComponent\(it\.category\)/);
  });

  test('widget is token-compliant + escapes text', () => {
    const body = WIDGET_JS.replace(/\/\*[\s\S]*?\*\//g, '');
    assert.doesNotMatch(body, /#[0-9a-fA-F]{3,8}\b/);
    assert.doesNotMatch(body, /rgba?\(/);
    assert.match(body, /var\(--av-error\)/);
    assert.match(body, /WC\.escapeHtml/);
  });
});

// LEGACYJS-0075 W6: `frontend/public/js/reading-review.js` retired; Next
// `ReadingReviewWorkspace` (`reading-review-next-behavior.test.mjs` &
// `tooling/write-flows/reading-review-microcheck.mjs`) owns the KP stepper
// (`LegacySteps`), grammar category deep links, and `/api/kp/microcheck-answers`.
