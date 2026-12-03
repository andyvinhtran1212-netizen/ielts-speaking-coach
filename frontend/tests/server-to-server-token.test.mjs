// COURSELESSON-0064 FR-049 (H92) — the Next server tells the backend "this preview read is mine" with
// X-Aver-Server-Token, only on the preview API path, only when AVER_SERVER_TO_SERVER_TOKEN is set. Runs the
// real lib/backend.ts with next/cache, server-only and fetch replaced by recorders.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import ts from 'typescript';

const FRONTEND = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const TOKEN = 't'.repeat(40);

function load(env) {
  const compiled = ts.transpileModule(readFileSync(path.join(FRONTEND, 'lib', 'backend.ts'), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const calls = [];
  const fetch = async (url, options) => {
    calls.push({ url, headers: options.headers, redirect: options.redirect });
    return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
  };
  const exports = {};
  new Function('require', 'exports', 'fetch', 'process', compiled)(
    (name) => {
      if (name === 'next/cache') return { cacheLife: () => {}, cacheTag: () => {} };
      if (name === 'server-only') return {};
      throw new Error(`unexpected import ${name}`);
    },
    exports, fetch, { env },
  );
  return { ...exports, calls };
}

test('the header is built only for the preview API path and only when the secret is set', () => {
  const { serverToServerHeaders } = load({ AVER_SERVER_TO_SERVER_TOKEN: TOKEN });
  assert.deepEqual(serverToServerHeaders('/api/courses/khoa-a/preview/B01'), { 'X-Aver-Server-Token': TOKEN });
  assert.deepEqual(serverToServerHeaders('/api/courses/khoa-a/preview/B01/'), { 'X-Aver-Server-Token': TOKEN });
  for (const other of ['/api/courses', '/api/courses/khoa-a', '/api/courses/khoa-a/preview', '/api/courses/a/b/preview/B01',
    '/api/vocabulary/units', '/api/courses/khoa-a/preview/B01/extra']) {
    assert.deepEqual(serverToServerHeaders(other), {}, other);
  }
  assert.deepEqual(load({}).serverToServerHeaders('/api/courses/khoa-a/preview/B01'), {});
  assert.deepEqual(load({ AVER_SERVER_TO_SERVER_TOKEN: '' }).serverToServerHeaders('/api/courses/khoa-a/preview/B01'), {});
});

test('getPublicJson sends it on a preview read and on no other read', async () => {
  const mod = load({ AVER_SERVER_TO_SERVER_TOKEN: TOKEN });
  await mod.getPublicJson('/api/courses/khoa-a/preview/B01');
  await mod.getPublicJson('/api/courses/khoa-a');
  assert.deepEqual(mod.calls.map((c) => c.headers), [{ 'X-Aver-Server-Token': TOKEN }, {}]);
});

test('a read that carries the secret does not follow redirects; other reads keep the default', async () => {
  const mod = load({ AVER_SERVER_TO_SERVER_TOKEN: TOKEN });
  await mod.getPublicJson('/api/courses/khoa-a/preview/B01');
  await mod.getPublicJson('/api/courses/khoa-a');
  assert.deepEqual(mod.calls.map((c) => c.redirect), ['manual', undefined]);
});
