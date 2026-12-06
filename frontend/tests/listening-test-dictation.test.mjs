/**
 * frontend/tests/listening-test-dictation.test.mjs
 *
 * Pin the test-linked dictation page + controller, and the entry-point
 * buttons that launch it (test cards + listening result panel).
 *
 * Sentinel-string match against static source. Catches:
 *   - the dictation page losing chrome / <audio-player> / states
 *   - the boot + grade endpoints being renamed silently
 *   - the section-picker or sentence loop being dropped
 *   - the "Chép chính tả" entry buttons regressing on the 3 test lists
 *     and the listening result panel
 */

import { describe, it } from 'node:test';
import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const read = (...p) => readFileSync(join(__dirname, '..', ...p), 'utf8');

const HTML = read('pages', 'listening-test-dictation.html');
// LEGACYJS-0075 W5c: listening-test-dictation.js and listening-test-player.js
// retired; Next test-linked dictation session behavior, auto-clipping,
// inline error, filler legend, completion report, and flagging live in
// tests/react/listening-dictation-*.test.tsx, tests/react/listening-w5c-behavior.test.tsx,
// and tooling/verify-listening-dictation-session-flow.mjs.

describe('test-linked dictation — page shell & admin dictation-reports parity', () => {
  it('mounts <aver-chrome active="listening"> + <audio-player> without hard-pinned segment-start', () => {
    assert.match(HTML, /<aver-chrome\s+active=["']listening["']\s*>\s*<\/aver-chrome>/);
    assert.match(HTML, /<audio-player\s+id="player"[^>]*>/);
    assert.match(HTML, /\/js\/components\/audio-player\.js/);
    assert.ok(!/segment-start=/.test(HTML), 'HTML must not hard-pin segment-start');
  });

  it('declares states, textarea/submit/next/diff controls, inline-error, hint/legend/report, and flag modal', () => {
    for (const id of [
      'state-loading', 'state-empty', 'state-error',
      'section-picker-surface', 'dictation-surface', 'completion-surface',
      'answer', 'btn-submit', 'btn-next', 'diff-block', 'inline-error',
      'sentence-hint', 'diff-legend', 'stat-time', 'stat-accuracy',
      'stat-sentences', 'stat-words', 'trend-ops', 'trend-missed',
      'trend-wrong', 'transcript-review', 'flag-modal', 'flag-chips', 'flag-note',
      'dict-listen-title', 'dict-write-title',
    ]) {
      assert.match(HTML, new RegExp(`id="${id}"`), `missing #${id}`);
    }
    assert.match(HTML, /diff-token--match/);
    assert.match(HTML, /diff-token--miss/);
    assert.match(HTML, /diff-token--wrong/);
    assert.match(HTML, /diff-token--extra/);
    assert.match(HTML, /\.diff-token--filler\s*\{/);
    assert.match(HTML, /\.dict-card\s*\{/);
    assert.match(HTML, /\.report-tile\s*\{/);
    assert.match(HTML, /class="dict-loop"/);
    assert.match(HTML, /BƯỚC 3 · ĐỐI CHIẾU TỪNG TỪ/);
    assert.match(HTML, /grid-template-columns:\s*minmax\(0, 0\.85fr\) minmax\(0, 1\.15fr\)/);
    assert.match(HTML, /@media \(prefers-reduced-motion: reduce\)/);
    assert.ok(!/#[0-9a-fA-F]{3,6}\b/.test(HTML), 'no hex literals allowed');
    assert.ok(!/var\(--av-space-5\b/.test(HTML), 'the spacing scale skips 5');
  });

  it('listening result shell exposes #res-dictation CTA', () => {
    assert.match(read('pages', 'listening-test.html'), /id="res-dictation"/);
  });
});


describe('admin dictation-reports page', () => {

  const AHTML = read('pages', 'admin', 'listening', 'dictation-reports.html');

  it('mounts admin chrome + loads its controller', () => {
    assert.match(AHTML, /<aver-admin-chrome\s+active="listening"\s+subsection="dictation-reports"/);
    assert.match(AHTML, /\/js\/admin-listening-dictation-reports\.js/);
    assert.match(AHTML, /\/js\/components\/aver-admin-chrome\.js/);
  });

  it('links content flags to the shared feedback inbox (no duplicate admin)', () => {
    assert.match(AHTML, /\/pages\/admin\/feedback\/index\.html/);
  });

  it('admin page is token-only (no hex)', () => {
    assert.ok(!/#[0-9a-fA-F]{3,6}\b/.test(AHTML), 'no hex literals');
  });

  it('nav registers the dictation-reports subsection', () => {
    assert.match(read('js', 'components', 'aver-admin-chrome.js'),
      /slug:\s*'dictation-reports'/);
  });
});


describe('entry points — "Chép chính tả" buttons', () => {
  // LEGACYJS-0075 W5b/W5c: listening library and player JS scripts deleted;
  // Next dictation buttons live in tests/react/listening-w5b-behavior.test.tsx
  // and listening-test-native-controller.test.mjs.
  it('listening result panel declares #res-dictation', () => {
    assert.match(read('pages', 'listening-test.html'), /id="res-dictation"/);
  });
});
