/**
 * frontend/tests/listening-review-ui.test.mjs
 *
 * LEGACYJS-0075 W5c: listening-review.js and listening-test-player.js retired;
 * student UI / filter / locate / TTS-script / back-allowlist behaviors live in
 * listening-review-next-behavior.test.mjs and tests/react/listening-w5c-behavior.test.tsx.
 * Kept here: shared CSS / web-component / HTML parity / backend router cross-refs.
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { readListeningRouterSource } from './fixtures/listening-router-source.mjs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.join(__dirname, '..', '..');
const read = (rel) => readFileSync(path.join(REPO, rel), 'utf8');

const html = read('frontend/pages/listening-review.html');
const css = read('frontend/css/listening-review.css');
const playerHtml = read('frontend/pages/listening-test.html');
const router = readListeningRouterSource();

describe('Phase B — review CSS, shared audio player, and backend contract', () => {
  test('uses .exam-chrome + .exam-split shared shell and review/palette markup', () => {
    assert.match(html, /<body class="exam-chrome"/);
    assert.match(html, /class="exam-split"/);
    assert.match(html, /href="\/css\/reading-exam-mockup\.css"/);
    assert.match(html, /href="\/css\/listening-review\.css"/);
    assert.match(html, /<script type="module" src="\/js\/components\/audio-player\.js">/);
    assert.match(html, /<audio-player id="lr-player" compact>/);
    assert.match(html, /id="lr-bottombar"/);
    assert.match(html, /class="lr-palette-strip" id="lr-nav-grid"/);
    for (const id of ['lr-transcript-body', 'lr-section-tabs', 'lr-review', 'lr-nav-grid', 'lr-review-counts']) {
      assert.match(html, new RegExp(`id="${id}"`), `missing #${id}`);
    }
    assert.match(playerHtml, /id="res-chuabai"/);
  });

  test('the shared <audio-player> exposes seekTo() and compact variant without altering default test player', () => {
    const apjs = read('frontend/js/components/audio-player.js');
    assert.match(apjs, /seekTo\(sec\)/);
    assert.match(apjs, /currentTime = t/);
    assert.match(apjs, /:host\(\[compact\]\) \.av-player/);
    assert.match(apjs, /flex-direction: row/);
    assert.match(apjs, /:host\(\[compact\]\) \.av-meta > span:first-child \{ display: none/);
    assert.ok(!/<audio-player[^>]*compact/.test(playerHtml), 'test player keeps the full 2-row player');
  });

  test('listening-review.css stays token-clean and preserves layout rules', () => {
    assert.ok(!/#[0-9a-fA-F]{3,8}\b/.test(css), 'listening-review.css must use tokens, not hex');
    assert.match(css, /\.is-exam-preview \.lr-filter\s*\{\s*display:\s*none/);
    assert.match(css, /#lr-transcript-pane\s*\{[^}]*padding-top:\s*0/);
    assert.match(css, /\.lr-nav-q \{[^}]*flex:\s*1 1 auto/);
    assert.match(css, /\.lr-nav-q \{[^}]*height: 24px/);
    assert.match(css, /\.lr-player-label \{[^}]*font-size: var\(--av-fs-xs\)/);
    assert.ok(!/\.lr-tx-speaker::after\s*\{\s*content:\s*':'/.test(css), 'no ::after double-colon');
  });

  test('review endpoint surfaces transcript_anchor, audio_window, and submitted gate', () => {
    assert.match(router, /transcript_anchors/);
    assert.match(router, /"transcript_anchor":\s*anchors_by_q\.get\(solution_q\)/);
    assert.match(router, /"\/tests\/attempts\/\{attempt_id\}\/review",/);
    assert.match(router, /@user_router\.get\(\s*"\/tests\/attempts\/\{attempt_id\}\/review",\s*response_model=BlackEyeActivityReview\s*\|\s*ListeningAttemptReviewResponse\s*,\s*\)/);
    assert.match(router, /Chưa có chữa bài — attempt chưa submit/);
    assert.match(router, /"audio_window":\s*win/);
    assert.match(router, /"solution":\s*\(\{key: value for key, value in \(solutions_by_q\.get\(solution_q\) or \{\}\)\.items\(\) if key in \{"expected", "rationale"\}\}/);
    assert.match(router, /if test_row\.get\("programme_id"\) == SOURCE_PROGRAMME else solutions_by_q\.get\(solution_q\) or \{\}\)/);
  });
});
