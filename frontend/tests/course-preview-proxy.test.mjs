// COURSELESSON-0064 FR-049 — `/courses/<slug>/preview/<lessonCode>` answers a real HTTP 404 for what the preview
// API does not hand out (its one `preview_not_found`) and for every URL while the build flag
// AVER_PUBLIC_COMMERCE is off. Same harness as course-not-found-proxy.test.mjs: the real proxy, isolated.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, test } from 'node:test';
import { createRequire } from 'node:module';
import ts from 'typescript';

import * as csp from '../tooling/content-security-policy.mjs';

const require = createRequire(import.meta.url);
const { NextRequest } = require('next/server');
const { unstable_doesMiddlewareMatch: matches } = require('next/experimental/testing/server');

const FRONTEND = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const NOT_FOUND = 'https://staging.averlearning.com/__aver-not-found';

function load(enabled, fetch) {
  const compiled = ts.transpileModule(readFileSync(path.join(FRONTEND, 'proxy.ts'), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const modules = {
    '@/lib/backend': { API_BASE: 'https://fixture.invalid', serverToServerHeaders: (apiPath) => (apiPath.includes('/preview/') ? { 'X-Aver-Server-Token': 'fixture-token' } : {}) },
    '@/lib/public-commerce.mjs': { publicCommerceEnabled: () => enabled },
    '@/lib/grammar-article-index.mjs': { createArticleIndex: () => ({ has: async () => true }) },
    '@/tooling/content-security-policy.mjs': csp,
  };
  const exports = {};
  new Function('require', 'exports', 'fetch', compiled)((name) => modules[name] ?? require(name), exports, fetch);
  return exports;
}

const request = (pathname) => new NextRequest(`https://staging.averlearning.com${pathname}`);
// G04 courses_public.get_course: HTTPException(404, detail={"error_code": "course_not_found", ...}).
const COURSE_MISS = JSON.stringify({ detail: { error_code: 'course_not_found', message: 'Không tìm thấy khoá học này.' } });
const json = (status, body) => new Response(body, { status, headers: { 'content-type': 'application/json' } });

const MISS = JSON.stringify({ detail: { error_code: 'preview_not_found', message: 'Không tìm thấy bài học thử này.' } });

describe('preview page real 404 (proxy.ts)', () => {
  test('the matcher covers the preview URL', () => {
    const { config } = load(true, async () => json(200, '{}'));
    assert.equal(matches({ config, nextConfig: {}, url: '/courses/khoa-a/preview/B01' }), true);
  });

  test('flag off: the 404 without asking the backend', async () => {
    const calls = [];
    const { proxy } = load(false, async (url) => { calls.push(url); return json(200, '{}'); });
    const result = await proxy(request('/courses/khoa-a/preview/B01'));
    assert.equal(result.headers.get('x-middleware-rewrite'), NOT_FOUND);
    assert.deepEqual(calls, []);
  });

  test('flag on: the API\'s own preview_not_found rewrites to the 404; the call is bounded and not cached by fetch', async () => {
    const calls = [];
    const { proxy } = load(true, async (url, options) => {
      calls.push(url);
      assert.equal(options.cache, 'no-store');
      assert.equal(options.redirect, 'manual');
      assert.ok(options.signal instanceof AbortSignal);
      assert.deepEqual(options.headers, { 'X-Aver-Server-Token': 'fixture-token' }); // H92: the server-to-server header rides along
      return json(404, MISS);
    });
    const result = await proxy(request('/courses/khong-co/preview/B%2F01'));
    assert.deepEqual(calls, ['https://fixture.invalid/api/courses/khong-co/preview/B%2F01']);
    assert.equal(result.headers.get('x-middleware-rewrite'), NOT_FOUND);
  });

  for (const [label, response] of [
    ['a preview lesson (200)', () => json(200, '{"title":"x"}')],
    ['a backend outage (503)', () => json(503, '{"detail":{"error_code":"preview_unavailable"}}')],
    ['the rate limit (429)', () => json(429, '{"detail":{"error_code":"preview_rate_limited"}}')],
    ['a gateway 404 as HTML', () => new Response('<h1>404</h1>', { status: 404, headers: { 'content-type': 'text/html' } })],
    ['a 404 with another JSON body', () => json(404, '{"detail":"Not Found"}')],
  ]) {
    test(`flag on: ${label} goes on to the page`, async () => {
      const body = response();
      const result = await load(true, async () => body).proxy(request('/courses/khoa-a/preview/B01'));
      assert.equal(result.headers.get('x-middleware-rewrite'), null);
      assert.equal(result.headers.get('x-middleware-next'), '1');
      assert.equal(body.bodyUsed, true);
    });
  }

  test('a slug or lesson code that is not valid percent-encoding is the 404', async () => {
    const calls = [];
    const { proxy } = load(true, async (url) => { calls.push(url); return json(200, '{}'); });
    for (const url of ['/courses/%E0%A4/preview/B01', '/courses/khoa-a/preview/%E0%A4']) {
      assert.equal((await proxy(request(url))).headers.get('x-middleware-rewrite'), NOT_FOUND, url);
    }
    assert.deepEqual(calls, []);
  });

  test('a definite answer is kept 60 s per slug and lesson, a different lesson is asked on its own', async () => {
    const calls = [];
    const { proxy } = load(true, async (url) => { calls.push(url); return json(404, MISS); });
    const realNow = Date.now;
    let now = 2_000_000;
    Date.now = () => now;
    try {
      await proxy(request('/courses/khoa-a/preview/B01'));
      now += 59_000;
      await proxy(request('/courses/khoa-a/preview/B01'));
      assert.equal(calls.length, 1);
      await proxy(request('/courses/khoa-a/preview/B02'));
      assert.equal(calls.length, 2);
      now += 2_000;
      await proxy(request('/courses/khoa-a/preview/B01'));
      assert.equal(calls.length, 3);
    } finally {
      Date.now = realNow;
    }
  });
});
