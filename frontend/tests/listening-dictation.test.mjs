/**
 * frontend/tests/listening-dictation.test.mjs
 *
 * Sprint 11.2 — pin the dictation page contract
 * (DEBT-LISTENING-MODULE 2/5).
 *
 * LEGACYJS-0075 W5a: listening-dictation.js was retired; its Next behavior
 * pins live in listening-standalone-dictation-next-behavior.test.mjs and
 * verify-listening-standalone-dictation-flow.mjs.
 *
 * Sentinel-string match against the static page source. Catches:
 *   - chrome integration regressing (must mount <aver-chrome active="listening">)
 *   - the <audio-player> mount wiring being lost
 *   - the diff-render token classes being renamed without updating
 *     the dictation CSS in the page
 */

import { describe, it } from 'node:test';
import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const HTML_PATH = join(__dirname, '..', 'pages', 'listening-dictation.html');
const HTML = readFileSync(HTML_PATH, 'utf8');


describe('Sprint 11.2 — dictation page contract', () => {

  it('mounts <aver-chrome active="listening">', () => {
    assert.match(
      HTML,
      /<aver-chrome\s+active=["']listening["']\s*>\s*<\/aver-chrome>/,
    );
  });

  it('mounts the <audio-player> component', () => {
    assert.match(HTML, /<audio-player\s+id="player"[^>]*>/);
    // Module is imported via <script type="module">.
    assert.match(HTML, /\/js\/components\/audio-player\.js/);
  });

  it('renders the textarea + submit + reset controls', () => {
    assert.match(HTML, /id="answer"/);
    assert.match(HTML, /id="btn-submit"/);
    assert.match(HTML, /id="btn-reset"/);
    assert.match(HTML, /id="diff-block"/);
    assert.match(HTML, /id="score-pill"/);
  });

  it('declares the 4 diff-token visual classes the JS emits', () => {
    // Sprint 11.0 §6: green / red-underline / red-bold / strike-through.
    for (const cls of ['diff-token--match', 'diff-token--miss',
                       'diff-token--wrong', 'diff-token--extra']) {
      assert.match(HTML, new RegExp(`\\.${cls}\\b`),
        `dictation stylesheet missing .${cls} rule`);
    }
  });

  it('reuses canonical design tokens (no hardcoded brand teal hex)', () => {
    assert.match(HTML, /var\(--av-brand-teal-700\)/);
    // Allow only the explicit error-banner sentinel colours (we don't
    // have token variants for danger backgrounds yet); the rest must
    // be tokens.
    const hex = HTML.match(/#[0-9a-fA-F]{3,6}/g) || [];
    const allowed = new Set(['#0C2340', '#112d52', '#081829', '#0F766E',
                             '#14b8a6', '#0d5f58',
                             '#FEF2F2', '#991B1B', '#FECACA',  // error banner
                             '#B91C1C',                          // diff red
                             '#DC2626']);                        // segment-dot incorrect
    for (const h of hex) {
      assert.ok(allowed.has(h), `unexpected hex literal ${h} in dictation page`);
    }
  });
});


describe('Sprint 11.3 — dictation page DOM contract', () => {

  it('renders segment progress counter + dot row', () => {
    assert.match(HTML, /id="progress-counter"/);
    assert.match(HTML, /id="segment-dots"/);
  });

  it('ships Next button + completion surface', () => {
    assert.match(HTML, /id="btn-next"/);
    assert.match(HTML, /id="completion-surface"/);
    assert.match(HTML, /id="completion-total"/);
  });

  it('auto-loop attribute set on the audio player by default', () => {
    // The 11.3 dictation UX restarts the segment on end after 0.5s
    // pause — confirms the page sets auto-loop="true".
    assert.match(HTML, /<audio-player[^>]+auto-loop="true"/);
  });

  it('completion surface ships both tabs (Kết quả + Bản gỡ băng đầy đủ)', () => {
    assert.match(HTML, /id="tab-results"/);
    assert.match(HTML, /id="tab-transcript"/);
    assert.match(HTML, /Bản gỡ băng đầy đủ/);
  });

  it('segment-dot classes for correct/partial/incorrect/current states', () => {
    for (const cls of ['is-correct', 'is-partial', 'is-incorrect', 'is-current']) {
      assert.match(HTML, new RegExp(`segment-dot\\.${cls}`),
        `dictation stylesheet missing .segment-dot.${cls}`);
    }
  });
});
