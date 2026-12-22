import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import Module, { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';

const require = createRequire(import.meta.url);
const manifest = require('../tooling/staging-device-matrix.json');
const lock = require('../package-lock.json');
const config = require('../playwright.staging.config.js');
const spec = readFileSync(new URL('./staging-e2e/device-matrix.spec.js', import.meta.url), 'utf8');

const helpers = require('./staging-e2e/helpers.js');

describe('permanent staging device matrix', () => {
  test('is pinned to the installed Playwright version and every configured project', () => {
    assert.equal(manifest.matrix_id, 'staging-device-matrix-v1');
    assert.equal(manifest.playwright_version, lock.packages['node_modules/@playwright/test'].version);
    assert.deepEqual(
      config.projects.map(({ name }) => name).sort(),
      manifest.automated_projects.map(({ project }) => project).sort(),
    );
  });

  test('runs the shared-state suite once and the bounded seam on three targets', () => {
    const projects = new Map(config.projects.map((project) => [project.name, project]));
    assert.equal(config.workers, 1);
    assert.equal(config.retries, 0);
    assert.equal(projects.get('staging-core-chromium')?.testIgnore, '**/device-matrix.spec.js');
    for (const entry of manifest.automated_projects.filter(({ scope }) => scope === 'device-matrix-spec')) {
      assert.equal(projects.get(entry.project)?.testMatch, '**/device-matrix.spec.js');
    }
    assert.match(spec, /staging-device-matrix\.json/);
    assert.doesNotMatch(JSON.stringify(manifest), /real_device_requirements|gate-e/i);
  });

  test('device-matrix journeys route navigations through gotoWithTlsRetry and recover from transient WebKit TLS resets', async () => {
    const registered = [];
    const expectStub = (actual) => ({
      toBe: (expected) => assert.equal(actual, expected),
      toEqual: (expected) => assert.deepEqual(actual, expected),
      toBeLessThanOrEqual: (expected) => assert.ok(actual <= expected, `expected ${actual} <= ${expected}`),
      toBeVisible: async () => assert.ok(actual),
      toHaveText: async () => assert.ok(actual),
      toBeAttached: async () => assert.ok(actual),
      toHaveAttribute: async () => assert.ok(actual),
      toContainText: async () => assert.ok(actual),
    });
    const testStub = (title, fn) => { registered.push({ title, fn }); };
    testStub.beforeEach = () => {};
    testStub.afterEach = () => {};

    const fixturesPath = require.resolve('./staging-e2e/fixtures.js');
    const specPath = require.resolve('./staging-e2e/device-matrix.spec.js');
    const originalLoad = Module._load;
    delete require.cache[specPath];
    Module._load = function loadHook(request, parent, isMain) {
      if (parent?.filename === specPath && request === './fixtures') {
        return { test: testStub, expect: expectStub };
      }
      return originalLoad.call(this, request, parent, isMain);
    };
    try {
      require(specPath);
    } finally {
      Module._load = originalLoad;
      delete require.cache[specPath];
      delete require.cache[fixturesPath];
    }

    assert.equal(registered.length, 2);

    const makeTlsFlakyWebKitPage = () => {
      const storage = new Map();
      const callsByUrl = new Map();
      const originalGlobals = {
        localStorage: globalThis.localStorage,
        window: globalThis.window,
        document: globalThis.document,
      };
      return {
        callsByUrl,
        page: {
          context: () => ({ browser: () => ({ browserType: () => ({ name: () => 'webkit' }) }) }),
          goto: async (url) => {
            const count = (callsByUrl.get(url) || 0) + 1;
            callsByUrl.set(url, count);
            if (count === 1) {
              throw new Error('page.goto: Peer failed to perform TLS handshake: Error receiving data: Connection reset by peer');
            }
            return { status: () => 200 };
          },
          locator: (selector) => ({ selector }),
          getByRole: (role, opts) => ({ role, ...opts }),
          waitForURL: async () => {},
          evaluate: async (fn) => {
            globalThis.localStorage = {
              setItem: (k, v) => storage.set(k, String(v)),
              getItem: (k) => (storage.has(k) ? storage.get(k) : null),
            };
            globalThis.window = { location: { assign: () => {} } };
            globalThis.document = { documentElement: { clientWidth: 390, scrollWidth: 390 } };
            try {
              return fn();
            } finally {
              for (const [k, v] of Object.entries(originalGlobals)) {
                if (v === undefined) delete globalThis[k];
                else globalThis[k] = v;
              }
            }
          },
        },
      };
    };

    const legacySeam = makeTlsFlakyWebKitPage();
    await registered[0].fn({ page: legacySeam.page });
    assert.equal(legacySeam.callsByUrl.get('/login'), 2);

    const signedOut = makeTlsFlakyWebKitPage();
    await registered[1].fn({ page: signedOut.page });
    assert.equal(signedOut.callsByUrl.get('/profile'), 2);
  });

  test('gotoWithTlsRetry retries once only for transient WebKit TLS handshake/reset errors and fails closed otherwise', async () => {
    assert.equal(
      helpers.isTransientWebKitTlsError(
        new Error('page.goto: Peer failed to perform TLS handshake: Error receiving data: Connection reset by peer'),
      ),
      true,
    );
    assert.equal(helpers.isTransientWebKitTlsError(new Error('The TLS connection was non-properly terminated')), true);
    assert.equal(helpers.isTransientWebKitTlsError(new Error('Unacceptable TLS certificate')), false);
    assert.equal(helpers.isTransientWebKitTlsError(new Error('page.goto: Timeout 30000ms exceeded')), false);
    assert.equal(helpers.isTransientWebKitTlsError(new Error('net::ERR_CERT_AUTHORITY_INVALID')), false);

    const makePage = (browserName, impl) => ({
      context: () => ({ browser: () => ({ browserType: () => ({ name: () => browserName }) }) }),
      goto: impl,
    });

    // WebKit recovers after 1 transient TLS handshake reset.
    let calls = 0;
    const okRes = { status: () => 200 };
    const recovered = await helpers.gotoWithTlsRetry(
      makePage('webkit', async () => {
        calls += 1;
        if (calls === 1) {
          throw new Error('page.goto: Peer failed to perform TLS handshake: Error receiving data: Connection reset by peer');
        }
        return okRes;
      }),
      '/login',
      { delayMs: 0 },
    );
    assert.equal(recovered, okRes);
    assert.equal(calls, 2);

    // Exhausting the single retry rethrows the second TLS failure instead of looping.
    let exhaustedCalls = 0;
    await assert.rejects(
      helpers.gotoWithTlsRetry(
        makePage('webkit', async () => {
          exhaustedCalls += 1;
          throw new Error('page.goto: Peer failed to perform TLS handshake: Error receiving data: Connection reset by peer');
        }),
        '/login',
        { delayMs: 0 },
      ),
      /Peer failed to perform TLS handshake/,
    );
    assert.equal(exhaustedCalls, 2);

    // Non-TLS failures on WebKit fail closed immediately (1 attempt, zero retry).
    let certCalls = 0;
    await assert.rejects(
      helpers.gotoWithTlsRetry(
        makePage('webkit', async () => {
          certCalls += 1;
          throw new Error('Unacceptable TLS certificate');
        }),
        '/login',
        { delayMs: 0 },
      ),
      /Unacceptable TLS certificate/,
    );
    assert.equal(certCalls, 1);

    // Chromium never retries TLS errors.
    let chromiumCalls = 0;
    await assert.rejects(
      helpers.gotoWithTlsRetry(
        makePage('chromium', async () => {
          chromiumCalls += 1;
          throw new Error('page.goto: Peer failed to perform TLS handshake: Error receiving data: Connection reset by peer');
        }),
        '/login',
        { delayMs: 0 },
      ),
      /Peer failed to perform TLS handshake/,
    );
    assert.equal(chromiumCalls, 1);
  });
});
