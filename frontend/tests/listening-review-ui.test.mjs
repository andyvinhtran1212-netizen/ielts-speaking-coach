/**
 * frontend/tests/listening-review-ui.test.mjs
 *
 * LEGACYJS-0075 W5c/K-52f: listening-review.js & listening-test-player.js
 * retired; review filter/locate/TTS/speaker-label/transcript/back-allowlist and
 * Next test-to-review CTA runtime checks moved to
 * listening-review-next-behavior.test.mjs and
 * tests/react/listening-{w5c-behavior,player-parity}.test.tsx. Kept here:
 * shared CSS, HTML shell, <audio-player>, backend router cross-refs, and
 * Next listeningReviewBackTarget origin checks.
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { readListeningRouterSource } from './fixtures/listening-router-source.mjs';
import {
  listeningReviewBackTarget,
  listeningReviewParams,
  listeningReviewRequestedOrigin,
  listeningSkillPracticeHref,
  listeningSkillsPrimaryHref,
  listeningTrapPracticeLink,
} from '../lib/listening-review-model.mjs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.join(__dirname, '..', '..');
const read = (rel) => readFileSync(path.join(REPO, rel), 'utf8');

const html = read('frontend/pages/listening-review.html');
const css = read('frontend/css/listening-review.css');
const playerHtml = read('frontend/pages/listening-test.html');
const router = readListeningRouterSource();


describe('Phase B — review shell, audio-player, CSS & backend cross-refs', () => {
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
    assert.match(html, /data-review-filter="wrong"/);
    assert.match(html, /data-review-filter="all"/);
    assert.match(html, /data-review-filter="correct"/);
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

  test('r2 layout + token-clean CSS preserved', () => {
    assert.ok(!/#[0-9a-fA-F]{3,8}\b/.test(css), 'listening-review.css must use tokens, not hex');
    assert.match(css, /\.is-exam-preview \.lr-filter\s*\{\s*display:\s*none/);
    const block = css.slice(css.indexOf('.lr-skills-panel'), css.indexOf('/* solution accordion */'));
    assert.ok(!/#[0-9a-fA-F]{3,8}\b/.test(block), 'skills panel CSS must use tokens');
    assert.match(css, /#lr-transcript-pane\s*\{[^}]*padding-top:\s*0/);
    const tabsCss = css.slice(css.indexOf('.lr-section-tabs'));
    assert.match(tabsCss, /position:\s*sticky;\s*top:\s*0/);
    assert.match(tabsCss, /margin:\s*0 -28px/);
    assert.ok(!/margin:\s*-20px -28px/.test(tabsCss), 'the r1 negative top margin is gone');
    const start = html.indexOf('lr-bottombar__player');
    const pBlock = html.slice(start, html.indexOf('</div>', start));
    assert.ok(!/lr-player-label/.test(pBlock), 'hint must not sit inside the player flex row');
    assert.match(html, /<\/div>\s*<span class="lr-player-label"/);
    assert.match(css, /\.lr-bottombar__player audio-player\s*\{[^}]*flex:\s*1 1 auto/);
    assert.match(css, /\.lr-bottombar__player audio-player\s*\{[^}]*width:\s*100%/);
    const navCss = css.slice(css.indexOf('.lr-nav-q {'));
    assert.match(navCss, /flex:\s*1 1 auto/);
    assert.ok(!/\.lr-nav-q \{[^}]*flex:\s*0 0 auto/.test(css), 'no longer fixed-size/left-clustered');
    assert.ok(!/\.lr-tx-speaker::after\s*\{\s*content:\s*':'/.test(css), 'no ::after colon');
    assert.match(css, /\.lr-nav-q \{[^}]*height: 24px/);
    assert.match(css, /\.lr-player-label \{[^}]*font-size: var\(--av-fs-xs\)/);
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

describe('Phase B — retired HTML result CTA + Next review back-target allowlist', () => {
  test('retired HTML results screen keeps chữa-bài CTA host', () => {
    assert.match(playerHtml, /id="res-chuabai"/);
  });

  test('every listening origin is honoured by the Next review model', () => {
    for (const [k, expectedHref] of [
      ['drill', '/listening/skills'],
      ['full', '/listening/tests'],
      ['mini', '/listening/mini-test'],
      ['practice', '/listening/practice'],
    ]) {
      const target = listeningReviewBackTarget(listeningReviewParams(`?attempt_id=a&from=${k}`));
      assert.equal(target.href, expectedHref,
        `Next listeningReviewBackTarget("${k}") = ${target.href}, expected ${expectedHref}`);
    }
  });

  test('maps only matched K-codes to Listening skill/trap routes and keeps unmatched codes plain', () => {
    assert.equal(listeningSkillPracticeHref('K1'), '/listening/skills?skill=form');
    assert.equal(listeningSkillPracticeHref('K3'), '/listening/practice#trap');
    assert.equal(listeningSkillPracticeHref('K4'), '/listening/practice#trap');
    assert.equal(listeningSkillPracticeHref('K8'), '/listening/skills?skill=map');
    for (const unmatched of ['K2', 'K5', 'K6', 'K7', '']) {
      assert.equal(listeningSkillPracticeHref(unmatched), null);
    }
    assert.equal(listeningSkillsPrimaryHref([{ code: 'K2' }, { code: 'K4' }]), '/listening/practice#trap');
    assert.equal(listeningSkillsPrimaryHref([{ code: 'K2' }, { code: 'K5' }]), '/listening/skills');
    assert.equal(listeningReviewRequestedOrigin('?attempt_id=a'), null);
    assert.equal(listeningReviewRequestedOrigin('?attempt_id=a&from=https://evil.test'), null);
    assert.equal(listeningReviewRequestedOrigin('?attempt_id=a&from=mini'), 'mini');
  });

  test('listeningTrapPracticeLink maps K3/K4/self-correction/polarity_flip traps to /listening/practice#trap and leaves unmatched traps plain', () => {
    assert.deepEqual(
      listeningTrapPracticeLink({ solution: { skills: 'K4', trap: 'Nhắc Tuesday rồi sửa sang Thursday.' } }),
      { href: '/listening/practice#trap', label: 'Luyện bẫy nói rồi sửa →' },
    );
    assert.deepEqual(
      listeningTrapPracticeLink({ solution: { trap: '**Polarity flip**: "wasn\'t just stumbling". Đánh vào **K3**.' } }),
      { href: '/listening/practice#trap', label: 'Luyện bẫy chuyển ý & đảo cực →' },
    );
    assert.deepEqual(
      listeningTrapPracticeLink({ solution: { trap: 'Số nhầm lẫn', trap_mechanisms: ['number_correction'] } }),
      { href: '/listening/practice#trap', label: 'Luyện bẫy nói rồi sửa →' },
    );
    assert.equal(
      listeningTrapPracticeLink({ solution: { skills: 'K3, K2', trap: 'Dùng lại từ quen thuộc. Đánh vào **K2/K5**.' } }),
      null,
    );
    assert.equal(
      listeningTrapPracticeLink({ solution: { skills: 'K8', trap: 'Bẫy định vị (đánh vào **K8**).' } }),
      null,
    );
    assert.equal(
      listeningTrapPracticeLink({ solution: { skills: 'K3', trap: 'Không có bẫy mạnh; nghe đúng từ.' } }),
      null,
    );
    assert.equal(listeningTrapPracticeLink({ solution: { skills: 'K4', trap: '' } }), null);
  });
});
