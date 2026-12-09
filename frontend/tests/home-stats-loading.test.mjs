/**
 * frontend/tests/home-stats-loading.test.mjs
 *
 * Home page stats must NOT show a literal `0` before data loads (users read it
 * as a real value). They paint a blinking `…` (class is-loading) until the real
 * number arrives, then the class is dropped:
 *   • loading  → `…`, blinking (home.css)
 *   • success  → real value (or genuine 0 for stats with no data)
 *   • error    → `—` (unavailable) — never a misleading 0, never blinking forever
 *
 * Source-string assertions (same pattern as home-redesign.test.mjs).
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import vm from 'node:vm';
import { JSDOM } from 'jsdom';

const __dirname = dirname(fileURLToPath(import.meta.url));
const front = (...p) => readFileSync(join(__dirname, '..', ...p), 'utf8');

const HTML = front('pages', 'home.html');
const CSS = front('css', 'home.css');
const JS = front('js', 'home.js');

describe('home stats — loading placeholder (not a misleading 0)', () => {
  test('hero + card stat spans paint a loading "…", not a literal 0', () => {
    // every value-num / js-val placeholder carries is-loading + the ellipsis
    assert.match(HTML, /class="value-num is-loading"[^>]*>…</);
    assert.match(HTML, /class="js-val is-loading"[^>]*>…</);
    // and none of them ship a hard-coded 0 anymore
    assert.doesNotMatch(HTML, /class="value-num"[^>]*>0</);
    assert.doesNotMatch(HTML, /class="js-val"[^>]*>0</);
  });

  test('home.css blinks the placeholder + respects reduced-motion', () => {
    assert.match(CSS, /@keyframes av-stat-loading-blink/);
    assert.match(CSS, /\.value-num\.is-loading[\s\S]{0,160}animation:\s*av-stat-loading-blink/);
    assert.match(CSS, /prefers-reduced-motion: reduce[\s\S]{0,200}is-loading[\s\S]{0,80}animation:\s*none/);
    assert.match(CSS, /:has\(\.value-num\.is-loading\) \.unit[\s\S]{0,120}visibility:\s*hidden/);
  });

  test('home.js drops is-loading on Speaking, Writing, and skill stats after load (and falls back on zero / error)', async () => {
    async function runHomeWithApi(apiGet) {
      const dom = new JSDOM(`
        <div id="error-banner" hidden></div>
        <span id="greeting-name">bạn</span>
        <div id="hero-sessions"><span class="value-num is-loading">…</span><span class="unit">buổi</span></div>
        <div id="hero-essays"><span class="value-num is-loading">…</span><span class="unit">bài</span></div>
        <article class="skill-card skeleton" data-skill="writing"><span class="js-val is-loading">…</span></article>
        <article class="skill-card skeleton" data-skill="speaking"><span class="js-val is-loading">…</span></article>
        <article class="skill-card skeleton" data-skill="grammar"><span class="js-val is-loading">…</span></article>
        <article class="skill-card skeleton" data-skill="vocabulary"><span class="js-val is-loading">…</span></article>
        <article class="skill-card skeleton" data-skill="reading"><span class="js-val is-loading">…</span></article>
        <article class="skill-card skeleton" data-skill="listening"><span class="js-val is-loading">…</span></article>
      `);
      const win = dom.window;
      win.api = { get: apiGet };
      win.alert = () => {};
      const sandbox = {
        window: win,
        document: win.document,
        setTimeout,
        clearTimeout,
        console,
        alert: win.alert,
      };
      vm.createContext(sandbox);
      vm.runInContext(JS, sandbox);
      await new Promise((resolve) => setTimeout(resolve, 15));
      return dom;
    }

    const loaded = await runHomeWithApi(async (url) => {
      if (url === '/api/student/home-summary') {
        return {
          student: { name: 'Minh Anh' },
          streak: { current_days: 9 },
          totals: { speaking_sessions: 4, writing_essays: 2 },
          skills: {
            writing: { status: 'ready', last_band: 7.0, essays_count: 2 },
            speaking: { status: 'ready', last_band: 6.5, sessions_count: 4 },
            grammar: { status: 'coming_soon' },
            vocabulary: { status: 'coming_soon' },
            reading: { status: 'coming_soon' },
            listening: { status: 'coming_soon' },
          },
        };
      }
      if (url === '/api/student/permissions') return { writing: true };
      return null;
    });
    try {
      const doc = loaded.window.document;
      assert.equal(doc.getElementById('hero-streak'), null);
      const sessNum = doc.querySelector('#hero-sessions .value-num');
      const essaysNum = doc.querySelector('#hero-essays .value-num');
      const writingVal = doc.querySelector('[data-skill="writing"] .js-val');
      assert.equal(sessNum.textContent, '4');
      assert.equal(sessNum.classList.contains('is-loading'), false);
      assert.equal(essaysNum.textContent, '2');
      assert.equal(essaysNum.classList.contains('is-loading'), false);
      assert.equal(writingVal.textContent, '7.0');
      assert.equal(writingVal.classList.contains('is-loading'), false);
      assert.equal(doc.querySelectorAll('.is-loading').length, 0);
    } finally {
      loaded.window.close();
    }

    const zeroed = await runHomeWithApi(async (url) => {
      if (url === '/api/student/home-summary') {
        return {
          student: { name: 'Bạn mới' },
          totals: { speaking_sessions: 0, writing_essays: 0 },
          skills: { writing: { status: 'coming_soon' }, speaking: { status: 'coming_soon' }, grammar: { status: 'coming_soon' }, vocabulary: { status: 'coming_soon' }, reading: { status: 'coming_soon' }, listening: { status: 'coming_soon' } },
        };
      }
      return { writing: false };
    });
    try {
      const doc = zeroed.window.document;
      assert.equal(doc.querySelector('#hero-sessions .value-num').textContent, '0');
      assert.equal(doc.querySelector('#hero-essays .value-num').textContent, '0');
      assert.equal(doc.querySelectorAll('.is-loading').length, 0);
    } finally {
      zeroed.window.close();
    }

    const errored = await runHomeWithApi(async () => {
      throw new Error('network error');
    });
    try {
      const doc = errored.window.document;
      assert.equal(doc.querySelector('#hero-sessions .value-num').textContent, '—');
      assert.equal(doc.querySelector('#hero-essays .value-num').textContent, '—');
      assert.equal(doc.querySelectorAll('.is-loading').length, 0);
    } finally {
      errored.window.close();
    }
  });

  test('home.js never leaves a stat blinking: success → 0, error → —', () => {
    assert.match(JS, /function clearStatLoading\(/);
    assert.match(JS, /clearStatLoading\('0'\)/);    // success sweep (genuine zero)
    assert.match(JS, /clearStatLoading\('—'\)/);    // error path (unavailable)
  });

  test('home.js safely renders and dismisses the ?first_topic= Speaking banner (K-D52-S017)', async () => {
    const dom = new JSDOM(
      '<div class="shell"><div id="error-banner" hidden></div><header class="greeting"><span id="greeting-name">…</span><div id="hero-sessions"><span class="value-num is-loading">…</span></div><div id="hero-essays"><span class="value-num is-loading">…</span></div></header></div>',
      { url: 'https://staging.averlearning.com/home?keep=1&first_topic=education' },
    );
    try {
      const win = dom.window;
      win.api = {
        get: async (url) => {
          if (url === '/api/student/home-summary') {
            return { student: { name: 'Lan' }, totals: { speaking_sessions: 0, writing_essays: 0 }, skills: {} };
          }
          if (url === '/api/student/permissions') return { writing: true };
          return { has_class: false };
        },
      };
      const sandbox = { window: win, document: win.document, setTimeout, clearTimeout, console };
      vm.createContext(sandbox);
      vm.runInContext(JS, sandbox);
      await new Promise((resolve) => setTimeout(resolve, 15));

      const banner = win.document.getElementById('onboarding-topic-banner');
      assert.ok(banner, 'banner created before .greeting');
      assert.equal(banner.hidden, false);
      assert.equal(banner.querySelector('.onboarding-topic-banner__title')?.textContent, 'Giáo dục & Học tập');
      assert.equal(banner.querySelector('.onboarding-topic-banner__cta')?.getAttribute('href'), '/speaking');

      banner.querySelector('.onboarding-topic-banner__close').click();
      assert.equal(banner.hidden, true);
      assert.equal(win.location.search, '?keep=1');
    } finally {
      dom.window.close();
    }
  });
});
