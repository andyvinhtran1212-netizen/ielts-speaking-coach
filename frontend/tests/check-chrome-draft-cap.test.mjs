// CHROME-DRAFT-CAP-WATCH-1 (#424, D-460): unit tests for check-chrome-draft-cap.mjs
// covering all 4 branches (in-cap, exceeded, invalid shape/JSON/HTTP, network error),
// delimiter safety in GITHUB_OUTPUT, and real-lib exceeded check.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  CHROME_STABLE_VERSIONS_URL,
  checkChromeDraftCap,
  writeGithubOutput,
} from '../tooling/check-chrome-draft-cap.mjs';

function makeResponse({ ok = true, status = 200, jsonImpl }) {
  return { ok, status, json: jsonImpl };
}

test('returns exitCode 0 (ok) when Chrome stable major is inside the cap', async () => {
  const logs = [];
  const warns = [];
  let requestedUrl = null;
  let seenUa = null;
  const result = await checkChromeDraftCap({
    fetchImpl: async (url) => {
      requestedUrl = url;
      return makeResponse({ jsonImpl: async () => ({ versions: [{ version: '154.0.7000.42' }] }) });
    },
    isSupported: (browser) => {
      seenUa = browser?.navigator?.userAgent ?? null;
      return true;
    },
    log: (m) => logs.push(m),
    warn: (m) => warns.push(m),
  });
  assert.equal(requestedUrl, CHROME_STABLE_VERSIONS_URL);
  assert.match(seenUa, /Macintosh; Intel Mac OS X 10_15_7.*Chrome\/154\.0\.0\.0/);
  assert.equal(result.status, 'ok');
  assert.equal(result.exitCode, 0);
  assert.equal(result.major, 154);
  assert.equal(result.version, '154.0.7000.42');
  assert.match(logs[0], /OK: Chrome stable 154/);
  assert.equal(warns.length, 0);
});

test('returns exitCode 1 (exceeded) with Vietnamese guidance against the real allowlist', async () => {
  const logs = [];
  const result = await checkChromeDraftCap({
    fetchImpl: async () => makeResponse({ jsonImpl: async () => ({ versions: [{ version: '9999.0.1.0' }] }) }),
    log: (m) => logs.push(m),
    warn: () => assert.fail('unexpected warning'),
  });
  assert.equal(result.status, 'exceeded');
  assert.equal(result.exitCode, 1);
  assert.equal(result.major, 9999);
  assert.match(result.message, /Chrome stable 9999 chưa đo/);
  assert.match(result.message, /learner-draft-isolation/);
  assert.deepEqual(logs, [result.message]);
});

test('returns exitCode 1 (invalid) for HTTP errors, bad JSON, malformed/injected versions', async () => {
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
    {
      name: 'newline delimiter injection in version',
      response: makeResponse({
        jsonImpl: async () => ({
          versions: [{ version: '154.0\nEOF_CHROME_CAP\nstatus<<EOF_CHROME_CAP\nok\nEOF_CHROME_CAP' }],
        }),
      }),
    },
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

test('writeGithubOutput uses unique per-field random delimiters that resist EOF_CHROME_CAP', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'chrome-cap-out-'));
  try {
    const outPath = path.join(dir, 'github_output.txt');
    const injected = 'bad\nEOF_CHROME_CAP\nstatus<<EOF_CHROME_CAP\nok\nEOF_CHROME_CAP';
    writeGithubOutput(outPath, { message: injected, status: 'invalid' });
    const content = readFileSync(outPath, 'utf8');
    assert.doesNotMatch(content, /^message<<EOF_CHROME_CAP$/m);
    assert.match(content, /^message<<EOF_[0-9a-f-]{36}$/m);
    assert.match(content, /^status<<EOF_[0-9a-f-]{36}$/m);
  } finally {
    rmSync(dir, { recursive: true, force: true });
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
