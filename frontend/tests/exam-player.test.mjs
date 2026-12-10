import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.join(__dirname, '..', '..');
const read = (p) => readFileSync(path.join(REPO_ROOT, p), 'utf8');

const EXAM_HTML = read('frontend/pages/exam.html');
const STEPPER_JS = read('frontend/js/kp-stepper.js');

// LEGACYJS-0075 W6: `frontend/public/js/exam-player.js` retired alongside
// legacy `/exam` (`learner-route-moves.test.mjs`, `exam-player-next-model.test.mjs`);
// `kp-stepper.js` remains active and tested below.
describe('exam.html legacy fixture wiring', () => {
  test('exam.html fixture loads the stepper and player scripts (ADR-005)', () => {
    assert.match(EXAM_HTML, /kp-stepper\.js/);
    assert.match(EXAM_HTML, /exam-player\.js/);
    assert.match(EXAM_HTML, /examPlayer\.init\(\)/);
  });
});

describe('shared KP stepper renderer', () => {
  test('exposes renderHtml + wire', () => {
    assert.match(STEPPER_JS, /window\.KPStepper = \{ renderHtml: renderHtml, wire: wire \}/);
  });

  test('grammar chips deep-link via enriched category; micro-checks post evidence', () => {
    assert.match(STEPPER_JS, /ref\.type === 'grammar' && ref\.category/);
    assert.match(STEPPER_JS, /'\/grammar\/'/);
    assert.match(STEPPER_JS, /\/api\/kp\/microcheck-answers/);
  });

  test('renders action labels + is token-compliant + escapes text', () => {
    assert.match(STEPPER_JS, /STEP_ACTION/);
    const body = STEPPER_JS.replace(/\/\*[\s\S]*?\*\//g, '');
    assert.doesNotMatch(body, /#[0-9a-fA-F]{3,8}\b/);
    assert.doesNotMatch(body, /rgba?\(/);
    assert.match(body, /var\(--av-primary\)/);
    assert.match(body, /WC\.escapeHtml/);
  });
});
