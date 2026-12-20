/**
 * frontend/tests/error-reporter.test.mjs — Sprint 12.3.
 *
 * Pins the global error reporter at /js/error-reporter.js. Sentinel
 * tests against static source (the IIFE wires window.* handlers so
 * actual behavior is integration-tested via the backend POST endpoint).
 *
 * Coverage:
 *   - Double-load guard (idempotent against multiple includes)
 *   - UUID with safe fallback for old browsers
 *   - Dedup helper exported + capped
 *   - Fail-soft fetch (try/catch swallow)
 *   - window.error + unhandledrejection both listened
 *   - window.aver.reportError surface
 */

import { describe, it } from 'node:test';
import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const __dirname = dirname(fileURLToPath(import.meta.url));
const read = (...rel) => readFileSync(join(__dirname, '..', ...rel), 'utf8');

const JS = read('js', 'error-reporter.js');


describe('Sprint 12.3 — error-reporter.js global handlers', () => {
  it('listens for window.error events', () => {
    assert.match(JS, /addEventListener\(['"]error['"]/);
  });
  it('listens for window.unhandledrejection events', () => {
    assert.match(JS, /addEventListener\(['"]unhandledrejection['"]/);
  });
  it('exposes window.aver.reportError surface', () => {
    assert.match(JS, /window\.aver\.reportError\s*=/);
  });
  it('exposes window.aver.requestId for correlation', () => {
    assert.match(JS, /window\.aver\.requestId\s*=/);
  });
});


describe('Sprint 12.3 — error-reporter.js fail-soft contract', () => {
  it('IIFE guards against double-load', () => {
    assert.match(JS, /window\.aver\._errorReporterLoaded/);
  });
  it('fetch() wrapped in try/catch (logging cannot escalate)', () => {
    // Verify the reportError function has a try/catch around fetch.
    assert.match(JS, /try[\s\S]{0,400}fetch[\s\S]{0,400}catch/);
  });
  it('crypto.randomUUID has a Math.random fallback', () => {
    assert.match(JS, /randomUUID/);
    assert.match(JS, /Math\.random/);
  });
  it('no-op when window.fetch is unavailable (old browsers)', () => {
    assert.match(JS, /typeof\s+window\.fetch\s*!==\s*['"]function['"]/);
  });
});


describe('Sprint 12.3 — error-reporter.js dedup', () => {
  it('exports a pure dedup-key helper for testability', () => {
    assert.match(JS, /window\.aver\._buildDedupKey\s*=/);
    assert.match(JS, /function\s+buildDedupKey/);
  });
  it('dedup set has a hard cap to prevent unbounded growth', () => {
    assert.match(JS, /MAX_DEDUP_ENTRIES/);
  });
  it('dedup key truncates to 500 chars', () => {
    assert.match(JS, /\.slice\(0,\s*500\)/);
  });
});


describe('Sprint 12.3 — error-reporter.js auth-aware reporting', () => {
  it('attaches Bearer token when available via getSupabase()', () => {
    assert.match(JS, /Authorization['"]\s*\]\s*=\s*['"]Bearer/);
    assert.match(JS, /getSupabase\(\)/);
  });
});


describe('Sprint 12.3 — chrome components autoload error-reporter', () => {
  it('aver-admin-chrome injects error-reporter.js on connect', () => {
    const chrome = read('js', 'components', 'aver-admin-chrome.js');
    assert.match(chrome, /data-aver-error-reporter/);
    assert.match(chrome, /\/js\/error-reporter\.js/);
  });

  it('aver-chrome injects error-reporter.js on connect', () => {
    const chrome = read('js', 'components', 'aver-chrome.js');
    assert.match(chrome, /data-aver-error-reporter/);
    assert.match(chrome, /\/js\/error-reporter\.js/);
  });

  it('post-closure admin.html still loads error-reporter.js (Sprint 12.8 redirect)', () => {
    // Sprint 12.8 flipped admin.html into a pure redirect. The new
    // file is < 100 LOC but keeps the error-reporter so any error fired
    // during the redirect itself still POSTs back to the backend.
    // Accept both with-leading-slash and without forms.
    const legacy = read('admin.html');
    assert.match(legacy, /<script\s+src=["']\/?js\/error-reporter\.js["']/);
  });
});

describe('SPK-UPLOAD-RETRY-METRIC-1 — error-reporter.js dedupeKey runtime behavior', () => {
  it('sends separate POSTs for distinct dedupeKeys, dedupes repeats, and keeps dedupeKey out of extra', async () => {
    const posts = [];
    const fakeWindow = {
      location: { hostname: 'staging.averlearning.com', protocol: 'https:', pathname: '/practice/session' },
      navigator: { userAgent: 'Mozilla/5.0' },
      __AVER_RUNTIME_CONFIG__: { apiBase: 'https://api.example.test' },
      crypto: { randomUUID: () => 'req-test-uuid' },
      addEventListener: () => {},
      fetch: async (url, init) => {
        posts.push({ url, body: JSON.parse(init.body) });
        return { ok: true, status: 200 };
      },
    };
    const sandbox = {
      window: fakeWindow,
      document: { documentElement: { getAttribute: () => 'rel-1' } },
      console: { error: () => {}, warn: () => {} },
    };
    vm.runInNewContext(JS, sandbox);

    const extra = {
      type: 'speaking_upload_retry_kept',
      surface: 'full_test',
      part: 1,
      mode: 'test_full',
      status: 503,
      code: null,
    };

    fakeWindow.aver.reportError('speaking upload kept for retry', extra, {
      dedupeKey: 'speaking_upload_retry_kept:full_test:s-1:q-1',
    });
    fakeWindow.aver.reportError('speaking upload kept for retry', extra, {
      dedupeKey: 'speaking_upload_retry_kept:full_test:s-1:q-1',
    });
    fakeWindow.aver.reportError('speaking upload kept for retry', extra, {
      dedupeKey: 'speaking_upload_retry_kept:full_test:s-1:q-2',
    });
    // Without dedupeKey, message + stack dedup remains active.
    fakeWindow.aver.reportError('plain repeated warning', { scope: 'test' });
    fakeWindow.aver.reportError('plain repeated warning', { scope: 'test' });

    for (let i = 0; i < 10; i++) await Promise.resolve();

    const retryPosts = posts.filter((p) => p.body.message === 'speaking upload kept for retry');
    assert.equal(retryPosts.length, 2);
    for (const post of retryPosts) {
      assert.equal(post.url, 'https://api.example.test/api/error-logs');
      assert.equal('dedupeKey' in post.body.extra, false);
      const serialized = JSON.stringify(post.body.extra);
      assert.equal(serialized.includes('s-1:q-1'), false);
      assert.equal(serialized.includes('s-1:q-2'), false);
    }

    const plainPosts = posts.filter((p) => p.body.message === 'plain repeated warning');
    assert.equal(plainPosts.length, 1);

    // Distinct dedupeKey stays intact even if message exceeds 500 chars.
    const longMsg = 'x'.repeat(600);
    assert.notEqual(
      fakeWindow.aver._buildDedupKey(longMsg, '', 'k-1'),
      fakeWindow.aver._buildDedupKey(longMsg, '', 'k-2'),
    );
  });
});
