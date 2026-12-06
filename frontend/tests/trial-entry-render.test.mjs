// PUBLICSITE-0059 FR-021 (G05-T21): the real hero buttons and sentences, bundled
// with esbuild and rendered for each view. No backend, no browser.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const esbuild = require('esbuild');
const FRONTEND = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function bundle() {
  const out = esbuild.buildSync({
    stdin: {
      contents: `
        import { createElement as h } from 'react';
        import { renderToStaticMarkup } from 'react-dom/server';
        import { HomeHeroActions } from './app/(marketing)/home-hero-actions.tsx';
        import { TrialEntryProvider, TrialExhaustedLine, TrialLimitText } from './app/(marketing)/trial-entry.tsx';
        module.exports = (view, config) => renderToStaticMarkup(
          h(TrialEntryProvider, { value: { view, config } },
            h(HomeHeroActions, { coursesHref: '/courses', secondaryHref: '/library', secondaryLabel: 'Đọc thử Thư viện miễn phí' }),
            h(TrialExhaustedLine), h(TrialLimitText, { lead: 'Tài khoản miễn phí được chấm thử.' })));
      `,
      resolveDir: FRONTEND,
      loader: 'tsx',
    },
    bundle: true, platform: 'node', format: 'cjs', jsx: 'automatic', write: false, logLevel: 'silent',
    outdir: resolve(FRONTEND, '.esbuild-out-unused'),
    loader: { '.module.css': 'local-css' },
    alias: { '@': FRONTEND },
    external: ['react', 'react-dom', 'client-only', 'next/*'],
  });
  const mod = { exports: {} };
  new Function('module', 'exports', 'require', out.outputFiles.find((f) => f.path.endsWith('.js')).text)(mod, mod.exports, require);
  return mod.exports;
}

const render = bundle();
const CONFIG = {
  writing: { open: true, reason: null, per_user_daily: { task1: 2, task2: 3 } },
  speaking: { open: true, reason: null, per_user_daily: { part2: 4 } },
};

describe('home hero trial entry', () => {
  test('open: trial button to /trial/writing, Library as a text link, limit sentence with API numbers', () => {
    const html = render('open', CONFIG);
    assert.match(html, /href="\/trial\/writing"[^>]*>(<[^>]+>)*Chấm thử một bài miễn phí/);
    assert.match(html, /href="\/library"[^>]*>(<[^>]+>)*Đọc thử Thư viện</);
    assert.match(html, /Tài khoản miễn phí được chấm thử\. Mỗi ngày một tài khoản chấm thử tối đa: Writing Task 1 2 bài/);
    assert.doesNotMatch(html, /hết lượt/);
  });

  test('paused / hidden: Library button, no trial button, no sentence', () => {
    for (const view of ['paused', 'hidden']) {
      const html = render(view, CONFIG);
      assert.match(html, /Đọc thử Thư viện miễn phí/);
      assert.doesNotMatch(html, /Chấm thử|chấm thử|trial/);
    }
  });

  test('site exhausted: the button stays and the line says when it reopens', () => {
    const html = render('site_exhausted', { writing: { open: false, reason: 'site_daily_exhausted' }, speaking: { open: false, reason: 'site_daily_exhausted' } });
    assert.match(html, /Chấm thử một bài miễn phí/);
    assert.match(html, /role="status"[^>]*>Hôm nay đã hết lượt chấm thử · mở lại 00:00/);
  });

  test('open but the numbers are unreadable: button shows, sentence is hidden', () => {
    const html = render('open', { writing: { open: true }, speaking: { open: true } });
    assert.match(html, /Chấm thử một bài miễn phí/);
    assert.doesNotMatch(html, /Mỗi ngày một tài khoản/);
  });
});
