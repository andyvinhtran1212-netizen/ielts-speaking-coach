/**
 * mock-exam-runner-resilience.test.mjs — LEGACYJS-0075 W6 update.
 *
 * `frontend/public/js/mock-exam-runner.js` was retired in W6 in favour of
 * Next `MockExamRunner` (`mock-exam-runner.tsx`) and `lib/mock-exam-model.mjs`;
 * runner resilience, submit retries, pause/collect boundaries, and integrity
 * tracking are now verified by `mock-exam-next-behavior.test.mjs`,
 * `mock-exam-model.test.mjs`, `tests/react/mock-exam-room.test.tsx`, and
 * `tooling/verify-mock-exam-flow.mjs`. The archived HTML fixture and Next live
 * console (`admin-mock-live.tsx`) checks remain below.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
// LEGACYJS-0075 W2: the console is the Next owner; `admin-mock-live.js` is retired.
const LIVE = readFileSync(join(__dirname, '..', 'app', '(authed-admin)', '(mock-live)', 'admin', 'mock-live', 'admin-mock-live.tsx'), 'utf8');
const HTML = readFileSync(join(__dirname, '..', 'public', 'pages', 'mock-exam.html'), 'utf8');

describe('mock-exam archived HTML fixture — save cue & connection banner', () => {
  test('save cue element exists and is announced', () => {
    assert.match(HTML, /id="mw-savecue"/);
    assert.match(HTML, /aria-live="polite"/);
  });

  test('connection banner is distinct from the time warning', () => {
    assert.match(HTML, /id="conn-banner"/);
    assert.match(HTML, /id="warn-banner"/);
    // amber not red: the exam is still running and the work is still safe
    assert.match(HTML, /\.me-conn-banner \{[^}]*var\(--av-warning\)/);
  });
});

describe('integrity signals — the console renders what the runner records', () => {
  test('a single mid-exam re-entry is shown, not hidden behind > 1', () => {
    // `> 1` was left over from when the runner counted the first boot too. It
    // now records only actual RE-entries, so the commonest real case — one
    // reload, resumes === 1 — was persisted and then hidden.
    assert.match(LIVE, /if \(student\.integrity\.resumes\) bits\.push\(`vào lại \$\{student\.integrity\.resumes\}×`\);/);
    assert.doesNotMatch(LIVE, /resumes > 1/);
  });
});
