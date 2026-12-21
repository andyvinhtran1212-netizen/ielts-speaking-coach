// CHROME-DRAFT-CAP-WATCH-1 (#424, D-460): unit tests for check-chrome-draft-cap.mjs
// covering all 4 branches (in-cap, exceeded, invalid shape/JSON/HTTP, network error).
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  CHROME_STABLE_VERSIONS_URL,
  checkChromeDraftCap,
} from '../tooling/check-chrome-draft-cap.mjs';

function makeResponse({ ok = true, status = 200, jsonImpl }) {
  return { ok, status, json: jsonImpl };
}

test('returns exitCode 0 (ok) when Chrome stable major is inside the cap', async () => {
  const logs = [];
  const warns = [];
  let requestedUrl = null;
  const result = await checkChromeDraftCap({
    fetchImpl: async (url) => {
      requestedUrl = url;
      return makeResponse({ jsonImpl: async () => ({ versions: [{ version: '154.0.7000.42' }] }) });
    },
    log: (m) => logs.push(m),
    warn: (m) => warns.push(m),
  });
  assert.equal(requestedUrl, CHROME_STABLE_VERSIONS_URL);
  assert.equal(result.status, 'ok');
  assert.equal(result.exitCode, 0);
  assert.equal(result.major, 154);
  assert.equal(result.version, '154.0.7000.42');
  assert.match(logs[0], /OK: Chrome stable 154/);
  assert.equal(warns.length, 0);
});

test('returns exitCode 1 (exceeded) with Vietnamese guidance when Chrome stable major exceeds the cap', async () => {
  const logs = [];
  const result = await checkChromeDraftCap({
    fetchImpl: async () => makeResponse({ jsonImpl: async () => ({ versions: [{ version: '159.0.8000.5' }] }) }),
    log: (m) => logs.push(m),
    warn: () => assert.fail('unexpected warning'),
  });
  assert.equal(result.status, 'exceeded');
  assert.equal(result.exitCode, 1);
  assert.equal(result.major, 159);
  assert.match(result.message, /Chrome stable 159 chưa đo/);
  assert.match(result.message, /learner-draft-isolation/);
  assert.deepEqual(logs, [result.message]);
});

test('returns exitCode 1 (invalid) for HTTP errors, bad JSON, missing versions, and unparseable versions', async () => {
  const cases = [
    { name: 'HTTP 500', response: makeResponse({ ok: false, status: 500, jsonImpl: async () => ({}) }) },
    {
      name: 'JSON parse error',
      response: makeResponse({
        jsonImpl: async () => {
          throw new SyntaxError('Unexpected token <');
        },
      }),
    },
    { name: 'missing versions array', response: makeResponse({ jsonImpl: async () => ({}) }) },
    { name: 'empty versions array', response: makeResponse({ jsonImpl: async () => ({ versions: [] }) }) },
    { name: 'non-numeric version', response: makeResponse({ jsonImpl: async () => ({ versions: [{ version: 'beta' }] }) }) },
  ];

  for (const tc of cases) {
    const result = await checkChromeDraftCap({
      fetchImpl: async () => tc.response,
      log: () => {},
      warn: () => assert.fail(`unexpected warning for ${tc.name}`),
    });
    assert.equal(result.status, 'invalid', tc.name);
    assert.equal(result.exitCode, 1, tc.name);
    assert.equal(result.major, null, tc.name);
  }
});

test('returns exitCode 0 (network_error) and emits warning only on fetch rejection', async () => {
  const warns = [];
  const result = await checkChromeDraftCap({
    fetchImpl: async () => {
      throw new TypeError('fetch failed');
    },
    log: () => assert.fail('unexpected normal log'),
    warn: (m) => warns.push(m),
  });
  assert.equal(result.status, 'network_error');
  assert.equal(result.exitCode, 0);
  assert.equal(result.major, null);
  assert.equal(warns.length, 1);
  assert.match(warns[0], /fetch failed/);
});
