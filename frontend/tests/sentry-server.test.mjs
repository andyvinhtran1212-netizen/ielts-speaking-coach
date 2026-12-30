// PC-J677: execute the Next hooks/configs and the real SDK with an in-memory
// transport. All DSNs and private values below are synthetic test fixtures.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

import { scrubSentryEvent, SENTRY_DATA_COLLECTION } from '../lib/sentry-client.mjs';
import * as server from '../lib/sentry-server.mjs';

const require = createRequire(import.meta.url);
const DSN = 'https://publickey@o42.ingest.us.sentry.io/7';
const enabled = { NEXT_PUBLIC_SENTRY_DSN: DSN, AVER_SENTRY_ENVIRONMENT: 'staging', AVER_SENTRY_RELEASE: 'j677' };

function loadTs(filename, env, modules = {}) {
  const source = readFileSync(new URL(`../${filename}`, import.meta.url), 'utf8');
  const compiled = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    fileName: filename,
  }).outputText;
  const exports = {};
  new Function('require', 'exports', 'process', compiled)((name) => {
    assert.ok(Object.hasOwn(modules, name), `unexpected module load: ${name}`);
    return modules[name];
  }, exports, { env });
  return exports;
}

test('missing/blank DSN: register and onRequestError do not load any SDK or config', async () => {
  for (const dsn of [undefined, '', '   ']) {
    assert.equal(server.sentryServerOptions({ dsn }), null);
    for (const runtime of ['nodejs', 'edge']) {
      const env = { NEXT_PUBLIC_SENTRY_DSN: dsn, NEXT_RUNTIME: runtime };
      const hooks = loadTs('instrumentation.ts', env);
      await hooks.register();
      await hooks.onRequestError(new Error('disabled'), {}, {});
      for (const file of ['sentry.server.config.ts', 'sentry.edge.config.ts']) {
        loadTs(file, env, {
          '@sentry/nextjs': { init() { assert.fail('disabled init'); } },
          './lib/sentry-server.mjs': server,
        });
      }
    }
  }
});

test('register selects only its runtime config; unsupported runtimes load neither', async () => {
  for (const runtime of ['nodejs', 'edge', undefined]) {
    const loaded = [];
    const modules = {};
    for (const name of ['./sentry.server.config', './sentry.edge.config']) {
      Object.defineProperty(modules, name, { get() { loaded.push(name); return {}; } });
    }
    await loadTs('instrumentation.ts', { ...enabled, NEXT_RUNTIME: runtime }, modules).register();
    assert.deepEqual(loaded, runtime === 'nodejs' ? ['./sentry.server.config'] : runtime === 'edge' ? ['./sentry.edge.config'] : []);
  }
});

test('node and edge configs share privacy hooks, existing tags and error-only options', () => {
  for (const file of ['sentry.server.config.ts', 'sentry.edge.config.ts']) {
    const inits = [];
    loadTs(file, enabled, {
      '@sentry/nextjs': { init: (options) => inits.push(options), httpIntegration: (options) => ({ name: 'Http', options }) },
      './lib/sentry-server.mjs': server,
    });
    assert.equal(inits.length, 1);
    const options = inits[0];
    assert.equal(options.dsn, DSN);
    assert.equal(options.environment, 'staging');
    assert.equal(options.release, 'j677');
    assert.equal(options.tracesSampleRate, null);
    assert.deepEqual(options.tracePropagationTargets, []);
    assert.equal(options.enableLogs, false);
    assert.equal(options.dataCollection, SENTRY_DATA_COLLECTION);
    assert.equal(options.beforeSend, server.scrubSentryServerEvent);
    assert.equal(options.beforeBreadcrumb, server.filterSentryServerBreadcrumb);
    if (file === 'sentry.server.config.ts') {
      assert.equal(options.enableOpenTelemetrySetup, false);
      assert.equal(options.includeLocalVariables, false);
      // The default Http (sessions on) is replaced by an isolation-only one.
      const kept = options.integrations(['ProcessSession', 'Http', 'ContextLines', 'LocalVariables', 'SomethingNew', 'RequestData'].map((name) => ({ name })));
      assert.deepEqual(kept.map(({ name }) => name), ['RequestData', 'Http', 'NoServerTimingTrace']);
      assert.deepEqual(kept.slice(0, 2), [
        { name: 'RequestData' },
        { name: 'Http', options: { sessions: false, spans: false, disableIncomingRequestSpans: true, maxRequestBodySize: 'none' } },
      ]);
    }
  }
});

test('server preserves shared scrubbing and the audited main logger allowlist', () => {
  const event = {
    logger: 'main', message: 'call 0912345678 Bearer SYNTHETIC_TOKEN',
    user: { email: 'learner@example.com' },
    request: { url: 'https://example.test/api?token=SECRET', data: 'essay', cookies: 'COOKIE', headers: { Cookie: 'COOKIE' } },
  };
  assert.deepEqual(server.scrubSentryServerEvent(event), scrubSentryEvent(event));
  assert.equal(server.scrubSentryServerEvent({ ...event, logger: 'unreviewed' }), null);
  const breadcrumbs = [
    { category: 'console', message: 'private input' },
    { type: 'log', category: 'unreviewed', message: 'private input' },
    { type: 'log', category: 'main', message: 'call 0912345678' },
  ];
  assert.deepEqual(server.scrubSentryServerEvent({ breadcrumbs }).breadcrumbs, [
    { type: 'log', category: 'main', message: 'call [redacted]' },
  ]);
  for (const crumb of breadcrumbs.slice(0, 2)) assert.equal(server.filterSentryServerBreadcrumb(crumb), null);
  assert.equal(server.filterSentryServerBreadcrumb(breadcrumbs[2]), breadcrumbs[2]);
  const broken = { get message() { throw new Error('scrub failure'); } };
  assert.equal(server.scrubSentryServerEvent(broken), null);
});

test('server breadcrumbs lose query/fragment fields and url suffixes; encoded e-mails are redacted', () => {
  const crumb = {
    type: 'http', category: 'http',
    data: {
      url: 'https://api.example.test/grammar/search?q=learner%40example.com#PRIVATE_FRAGMENT',
      'http.method': 'GET', status_code: 500,
      'http.query': 'q=learner%40example.com', 'http.fragment': 'PRIVATE_FRAGMENT',
      'url.query': '?q=PRIVATE_TEXT', 'url.fragment': '#PRIVATE_FRAGMENT',
    },
  };
  const expected = { type: 'http', category: 'http', data: { url: 'https://api.example.test/grammar/search', 'http.method': 'GET', status_code: 500 } };
  assert.deepEqual(server.filterSentryServerBreadcrumb(crumb), expected);
  assert.equal(crumb.data['http.query'], 'q=learner%40example.com', 'input breadcrumb is not mutated');
  assert.deepEqual(server.filterSentryServerBreadcrumb({ category: 'fetch', data: { url: 'grammar/search?q=x' } }).data, { url: 'grammar/search' });
  const event = server.scrubSentryServerEvent({
    message: 'lookup learner%40example.com and LEARNER%2540Example.COM failed',
    breadcrumbs: [crumb, { category: 'http', message: 'q=learner%40example.com' }],
  });
  assert.equal(event.message, 'lookup [email] and [email] failed');
  assert.deepEqual(event.breadcrumbs, [expected, { category: 'http', message: 'q=[email]' }]);
});

// The integrations that run are written out here, so an SDK update that brings a
// new default one (or renames one) has to be looked at. Real SDK defaults, node
// and edge builds.
const DEFAULTS_SCRIPT = `
  import * as Sentry from '@sentry/nextjs';
  Sentry.init({
    dsn: ${JSON.stringify(DSN)}, tracesSampleRate: null, enableOpenTelemetrySetup: false,
    transport: () => ({ send: async () => ({}), flush: async () => true }),
    integrations: (defaults) => { console.log(JSON.stringify(defaults.map(({ name }) => name))); return []; },
  });
  await Sentry.close(500);
`;
for (const [file, flags, expected] of [
  ['sentry.server.config.ts', [], [
    'EventFilters', 'FunctionToString', 'LinkedErrors', 'Dedupe', 'RequestData', 'NodeSystemError', 'ConversationId', 'Console',
    'NodeFetch', 'OnUncaughtException', 'OnUnhandledRejection', 'LocalVariablesAsync', 'Context', 'ChildProcess', 'WorkerThreads',
    'Modules', 'Express', 'Fastify', 'Hapi', 'Hono', 'Koa', 'Nitro', 'NextjsUseCache', 'Http', 'NoServerTimingTrace',
  ]],
  ['sentry.edge.config.ts', ['--conditions=edge'], [
    'Dedupe', 'EventFilters', 'FunctionToString', 'ConversationId', 'LinkedErrors', 'WinterCGFetch', 'Console', 'RequestData',
  ]],
]) {
  test(`${file}: exactly the known integrations run with the installed SDK`, () => {
    const result = spawnSync(process.execPath, [...flags, '--input-type=module', '--eval', DEFAULTS_SCRIPT], {
      cwd: fileURLToPath(new URL('../', import.meta.url)), encoding: 'utf8', timeout: 20000,
    });
    assert.equal(result.status, 0, result.stderr || result.error?.message);
    const defaults = JSON.parse(result.stdout.trim().split('\n').at(-1)).map((name) => ({ name }));
    let options;
    loadTs(file, enabled, {
      '@sentry/nextjs': { init: (value) => { options = value; }, httpIntegration: () => ({ name: 'Http' }) },
      './lib/sentry-server.mjs': server,
    });
    assert.deepEqual(options.integrations(defaults).map(({ name }) => name).sort(), [...expected].sort());
  });
}

test('pages carry no trace id in Server-Timing; other entries stay', async () => {
  const Sentry = require('@sentry/nextjs');
  let client;
  loadTs('sentry.server.config.ts', enabled, {
    '@sentry/nextjs': { httpIntegration: Sentry.httpIntegration, init: (options) => {
      client = Sentry.init({ ...options, transport: () => ({ send: async () => ({ statusCode: 200 }), flush: async () => true }) });
    } },
    './lib/sentry-server.mjs': server,
  });
  const app = createServer((request, response) => {
    const html = { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'private, no-store' };
    if (request.url === '/own') response.setHeader('Server-Timing', 'db;dur=5, app;desc="a, b"');
    if (request.url === '/inline') response.writeHead(200, { ...html, 'server-timing': 'db;dur=7' });
    else response.writeHead(200, html);
    response.end('<p>ok</p>');
  });
  await new Promise((resolve) => app.listen(0, '127.0.0.1', resolve));
  const timing = async (path) => (await fetch(`http://127.0.0.1:${app.address().port}${path}`)).headers.get('server-timing');
  try {
    assert.equal(await timing('/'), null);
    assert.equal(await timing('/own'), 'db;dur=5, app;desc="a, b"');
    assert.equal(await timing('/inline'), 'db;dur=7');
  } finally {
    await client.close(2000);
    Sentry.setCurrentClient(undefined);
    await new Promise((resolve) => app.close(resolve));
  }
});

// Server-side grammar search sends learner text in q= (lib/grammar-api.ts).
// Run a real Node fetch through the SDK's NodeFetch instrumentation, then
// capture an error: the transport must carry the breadcrumb without any query.
// The second run drops dataCollection to prove the breadcrumb filter alone holds.
for (const [label, override] of [['configured', {}], ['without dataCollection', { dataCollection: undefined }]]) {
  test(`real server fetch breadcrumb (${label}) sends no query, fragment, e-mail or learner text`, async () => {
    const Sentry = require('@sentry/nextjs');
    const envelopes = [];
    const raw = [];
    let client;
    Sentry.getIsolationScope().clearBreadcrumbs();
    Sentry.getCurrentScope().clearBreadcrumbs();
    const httpServer = createServer((request, response) => {
      response.writeHead(500, { 'content-type': 'application/json' });
      response.end('{}');
    });
    await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
    const origin = `http://127.0.0.1:${httpServer.address().port}`;
    loadTs('sentry.server.config.ts', enabled, {
      '@sentry/nextjs': { httpIntegration: Sentry.httpIntegration, init: (options) => {
        client = Sentry.init({
          ...options,
          ...override,
          // Spy on what the SDK recorded before our filter ran.
          beforeBreadcrumb: (crumb, hint) => { raw.push(structuredClone(crumb)); return options.beforeBreadcrumb(crumb, hint); },
          transport: () => ({ send: async (envelope) => { envelopes.push(envelope); return { statusCode: 200 }; }, flush: async () => true }),
        });
      } },
      './lib/sentry-server.mjs': server,
    });
    const hooks = loadTs('instrumentation.ts', { ...enabled, NEXT_RUNTIME: 'nodejs' }, { '@sentry/nextjs': Sentry });
    try {
      assert.ok(client.getIntegrationByName('NodeFetch'), 'NodeFetch integration stays enabled');
      const q = encodeURIComponent('learner@example.com PRIVATE_ESSAY_TEXT');
      const response = await fetch(`${origin}/api/grammar/search?q=${q}&limit=5#PRIVATE_FRAGMENT`);
      assert.equal(response.status, 500);
      await response.text();
      await hooks.onRequestError(new Error('grammar search failed'),
        { path: '/grammar/search', method: 'GET', headers: {} },
        { routerKind: 'App Router', routePath: '/grammar/search', routeType: 'render', renderSource: 'react-server-components' });
      assert.equal(await Sentry.flush(2000), true);
      const events = envelopes.flatMap(([, items]) => items.filter(([header]) => header.type === 'event').map(([, event]) => event));
      assert.equal(events.length, 1);
      const fetchCrumbs = (events[0].breadcrumbs || []).filter((crumb) => crumb.category === 'http');
      assert.equal(fetchCrumbs.length, 1, 'the real fetch produced a breadcrumb');
      const rawData = raw.find((crumb) => crumb.category === 'http')?.data ?? {};
      const rawQuery = Object.entries(rawData).find(([key]) => /query/i.test(key))?.[1];
      // dataCollection stops the SDK recording the query; without it the SDK
      // records it (proving the filter, not the SDK, removed it below).
      if (label === 'configured') assert.equal(rawQuery, undefined);
      else assert.match(rawQuery, /learner%40example\.com/);
      assert.equal(fetchCrumbs[0].data.url, `${origin}/api/grammar/search`);
      assert.equal(fetchCrumbs[0].data.status_code, 500);
      assert.deepEqual(Object.keys(fetchCrumbs[0].data).filter((key) => /query|fragment/i.test(key)), []);
      const payload = JSON.stringify(envelopes);
      for (const privateValue of ['learner', '%40', 'example.com', 'PRIVATE_ESSAY_TEXT', 'limit=5', 'PRIVATE_FRAGMENT', q]) {
        assert.ok(!payload.includes(privateValue), `transport leaked ${privateValue}`);
      }
    } finally {
      await client.close(2000);
      Sentry.setCurrentClient(undefined);
      await new Promise((resolve) => httpServer.close(resolve));
    }
  });
}

// A warm Node worker serves many requests from one SDK client. Each incoming
// request must get its own isolation scope, or request A's fetch breadcrumbs
// ride along on request B's error (PC-J677 R2 P2-1). A and B overlap; C runs
// after both on the same worker and fetches nothing.
test('two requests on one warm worker: each error carries only its own fetch breadcrumbs, no sessions', async () => {
  const Sentry = require('@sentry/nextjs');
  const envelopes = [];
  let client;
  Sentry.getIsolationScope().clearBreadcrumbs();
  Sentry.getCurrentScope().clearBreadcrumbs();
  const backend = createServer((request, response) => { response.writeHead(200); response.end('{}'); });
  await new Promise((resolve) => backend.listen(0, '127.0.0.1', resolve));
  const backendOrigin = `http://127.0.0.1:${backend.address().port}`;
  loadTs('sentry.server.config.ts', enabled, {
    '@sentry/nextjs': {
      httpIntegration: Sentry.httpIntegration,
      init: (options) => {
        client = Sentry.init({
          ...options,
          transport: () => ({ send: async (envelope) => { envelopes.push(envelope); return { statusCode: 200 }; }, flush: async () => true }),
        });
      },
    },
    './lib/sentry-server.mjs': server,
  });
  const hooks = loadTs('instrumentation.ts', { ...enabled, NEXT_RUNTIME: 'nodejs' }, { '@sentry/nextjs': Sentry });
  let releaseA;
  const bFetched = new Promise((resolve) => { releaseA = resolve; });
  const app = createServer(async (request, response) => {
    const name = new URL(request.url, 'http://app.test').pathname.slice(1);
    if (name !== 'C') {
      const marker = `REQUEST_${name}_MARKER`;
      await (await fetch(`${backendOrigin}/api/${marker}/search?q=${marker}_QUERY`)).text();
      if (name === 'A') await bFetched;
      else releaseA();
    }
    await hooks.onRequestError(new Error(`request ${name} failed`),
      { path: `/${name}`, method: 'POST', headers: {} },
      { routerKind: 'App Router', routePath: `/${name}`, routeType: 'route' });
    response.end('done');
  });
  await new Promise((resolve) => app.listen(0, '127.0.0.1', resolve));
  const appOrigin = `http://127.0.0.1:${app.address().port}`;
  const send = (name) => fetch(`${appOrigin}/${name}?page=PRIVATE_PAGE_QUERY`, {
    method: 'POST', headers: { cookie: 'PRIVATE_COOKIE' }, body: 'PRIVATE_REQUEST_BODY',
  }).then((response) => response.text());
  try {
    assert.ok(client.getIntegrationByName('NodeFetch'), 'NodeFetch integration stays enabled');
    assert.ok(client.getIntegrationByName('Http'), 'Http integration isolates incoming requests');
    assert.equal(client.getIntegrationByName('ProcessSession'), undefined);
    await Promise.all([send('A'), send('B')]);
    await send('C');
    assert.equal(await Sentry.flush(2000), true);
    const events = envelopes.flatMap(([, items]) => items.filter(([header]) => header.type === 'event').map(([, event]) => event));
    const byRequest = Object.fromEntries(events.map((event) => [event.exception.values[0].value.match(/request (\w) failed/)[1], event]));
    assert.deepEqual(Object.keys(byRequest).sort(), ['A', 'B', 'C']);
    const backendCrumbs = (event) => (event.breadcrumbs || [])
      .filter((crumb) => String(crumb.data?.url).startsWith(backendOrigin)).map((crumb) => crumb.data.url);
    assert.deepEqual(backendCrumbs(byRequest.A), [`${backendOrigin}/api/REQUEST_A_MARKER/search`]);
    assert.deepEqual(backendCrumbs(byRequest.B), [`${backendOrigin}/api/REQUEST_B_MARKER/search`]);
    assert.deepEqual(backendCrumbs(byRequest.C), []);
    assert.doesNotMatch(JSON.stringify(byRequest.A), /REQUEST_B_MARKER/);
    assert.doesNotMatch(JSON.stringify(byRequest.B), /REQUEST_A_MARKER/);
    assert.doesNotMatch(JSON.stringify(byRequest.C), /REQUEST_[AB]_MARKER/);
    // Only events leave: no sessions, and with tracing off no spans to drop,
    // so no span client_report either (R3 P1-1).
    const items = envelopes.flatMap(([, envelopeItems]) => envelopeItems);
    assert.deepEqual(items.filter(([header]) => header.type !== 'event'), [], 'no session, span or client_report envelopes');
    assert.doesNotMatch(JSON.stringify(envelopes), /_QUERY|PRIVATE_COOKIE|PRIVATE_REQUEST_BODY/);
  } finally {
    await client.close(2000);
    Sentry.setCurrentClient(undefined);
    await new Promise((resolve) => app.close(resolve));
    await new Promise((resolve) => backend.close(resolve));
  }
});

// A caller can send a sampled trace header (…-1). With tracing configured at
// all (even rate 0) the SDK inherits that decision and ships the fetch span in
// a span envelope, which never passes beforeSend (PC-J677 R3 P1-1).
const SAMPLED_TRACE = { 'sentry-trace': '0123456789abcdef0123456789abcdef-0123456789abcdef-1', baggage: 'sentry-trace_id=0123456789abcdef0123456789abcdef,sentry-sampled=true,sentry-sample_rand=0.01,sentry-sample_rate=1' };

test('sampled incoming sentry-trace with cookie and client IP: Node sends no span or transaction', async () => {
  const Sentry = require('@sentry/nextjs');
  const envelopes = [];
  let client;
  // The SDK falls back to this env var when the option is undefined.
  const previousRate = process.env.SENTRY_TRACES_SAMPLE_RATE;
  process.env.SENTRY_TRACES_SAMPLE_RATE = '1';
  const backend = createServer((request, response) => { response.writeHead(200); response.end('{}'); });
  await new Promise((resolve) => backend.listen(0, '127.0.0.1', resolve));
  const backendOrigin = `http://127.0.0.1:${backend.address().port}`;
  loadTs('sentry.server.config.ts', enabled, {
    '@sentry/nextjs': {
      httpIntegration: Sentry.httpIntegration,
      init: (options) => {
        client = Sentry.init({
          ...options,
          transport: () => ({ send: async (envelope) => { envelopes.push(envelope); return { statusCode: 200 }; }, flush: async () => true }),
        });
      },
    },
    './lib/sentry-server.mjs': server,
  });
  const hooks = loadTs('instrumentation.ts', { ...enabled, NEXT_RUNTIME: 'nodejs' }, { '@sentry/nextjs': Sentry });
  const app = createServer(async (request, response) => {
    await (await fetch(`${backendOrigin}/api/first`)).text();
    // A span started inside the request (as Next's own instrumentation does)
    // must not record either.
    await Sentry.startSpan({ name: 'PRIVATE_SPAN_NAME' }, () => fetch(`${backendOrigin}/api/nested`).then((r) => r.text()));
    await hooks.onRequestError(new Error('traced request failed'),
      { path: '/traced', method: 'GET', headers: request.headers },
      { routerKind: 'App Router', routePath: '/traced', routeType: 'route' });
    response.end('done');
  });
  await new Promise((resolve) => app.listen(0, '127.0.0.1', resolve));
  const appOrigin = `http://127.0.0.1:${app.address().port}`;
  try {
    assert.equal(client.getOptions().tracesSampleRate, null);
    assert.equal(client.getOptions().tracesSampler, undefined);
    assert.equal(require('@sentry/core').hasSpansEnabled(client.getOptions()), false, 'tracing is off, not sampled at 0');
    await (await fetch(`${appOrigin}/traced`, {
      headers: { ...SAMPLED_TRACE, cookie: 'session=PRIVATE_COOKIE', 'x-forwarded-for': '203.0.113.77', 'x-real-ip': '203.0.113.77' },
    })).text();
    assert.equal(await Sentry.flush(2000), true);
    const items = envelopes.flatMap(([, envelopeItems]) => envelopeItems);
    assert.deepEqual(items.map(([header]) => header.type), ['event'], 'only the error event leaves: no span, transaction or client_report');
    assert.doesNotMatch(JSON.stringify(envelopes), /PRIVATE_COOKIE|203\.0\.113\.77|PRIVATE_SPAN_NAME/);
  } finally {
    if (previousRate === undefined) delete process.env.SENTRY_TRACES_SAMPLE_RATE;
    else process.env.SENTRY_TRACES_SAMPLE_RATE = previousRate;
    await client.close(2000);
    Sentry.setCurrentClient(undefined);
    await new Promise((resolve) => app.close(resolve));
    await new Promise((resolve) => backend.close(resolve));
  }
});

test('route handler and RSC errors invoke captureRequestError once and transport only scrubbed events', async () => {
  const Sentry = require('@sentry/nextjs');
  const envelopes = [];
  let captureCalls = 0;
  let client;
  loadTs('sentry.server.config.ts', enabled, {
    '@sentry/nextjs': { httpIntegration: Sentry.httpIntegration, init: (options) => {
      client = Sentry.init({
        ...options,
        transport: () => ({ send: async (envelope) => { envelopes.push(envelope); return { statusCode: 200 }; }, flush: async () => true }),
      });
    } },
    './lib/sentry-server.mjs': server,
  });
  const hooks = loadTs('instrumentation.ts', { ...enabled, NEXT_RUNTIME: 'nodejs' }, {
    '@sentry/nextjs': { captureRequestError: (...args) => { captureCalls += 1; return Sentry.captureRequestError(...args); } },
  });
  try {
    assert.equal(client.getOptions().enableOpenTelemetrySetup, false);
    assert.equal(client.traceProvider, undefined);
    for (const routeType of ['route', 'render']) {
      Sentry.setUser({ email: 'learner@example.com', ip_address: '192.0.2.5' });
      Sentry.addBreadcrumb({ category: 'console', message: 'PRIVATE_CONSOLE_INPUT' });
      Sentry.addBreadcrumb({ type: 'log', category: 'unreviewed', message: 'PRIVATE_LOG_INPUT' });
      const args = [
        new Error(`${routeType}: 0912345678 +84 912 345 678 learner@example.com Bearer SYNTHETIC_TOKEN Failing row contains (PRIVATE_ROW)`),
        { path: '/j677?token=QUERY_SECRET', method: 'GET', headers: { 'user-agent': 'J677 mock', cookie: 'COOKIE_SECRET', authorization: 'Bearer HEADER_SECRET' } },
        { routerKind: 'App Router', routePath: '/j677', routeType, ...(routeType === 'render' ? { renderSource: 'react-server-components' } : {}) },
      ];
      const previous = captureCalls;
      await hooks.onRequestError(...args);
      assert.equal(captureCalls, previous + 1);
      assert.equal(await Sentry.flush(2000), true);
    }
    const events = envelopes.flatMap(([, items]) => items.filter(([header]) => header.type === 'event').map(([, event]) => event));
    assert.equal(events.length, 2);
    assert.deepEqual(events.map((event) => event.contexts.nextjs.route_type), ['route', 'render']);
    for (const event of events) {
      assert.equal(event.user, undefined);
      assert.equal(event.contexts.nextjs.request_path, '/j677');
      assert.equal(event.exception.values[0].mechanism.type, 'auto.function.nextjs.on_request_error');
      assert.match(event.exception.values[0].value, /\[redacted\]/);
      assert.equal(event.environment, 'staging');
      assert.equal(event.release, 'j677');
    }
    const payload = JSON.stringify(envelopes);
    for (const privateValue of ['0912345678', '+84 912 345 678', 'learner@example.com', 'SYNTHETIC_TOKEN', 'PRIVATE_ROW', 'QUERY_SECRET', 'COOKIE_SECRET', 'HEADER_SECRET', 'PRIVATE_CONSOLE_INPUT', 'PRIVATE_LOG_INPUT', '192.0.2.5']) {
      function findPaths(value, path = '') {
        if (typeof value === 'string') return value.includes(privateValue) ? [path] : [];
        return value && typeof value === 'object' ? Object.entries(value).flatMap(([key, item]) => findPaths(item, `${path}.${key}`)) : [];
      }
      assert.ok(!payload.includes(privateValue), `transport leaked ${privateValue} at ${findPaths(envelopes)}`);
    }
    assert.ok(envelopes.every(([, items]) => items.every(([header]) => header.type === 'event')));
  } finally {
    await client.close(2000);
    Sentry.setCurrentClient(undefined);
    Sentry.setUser(null);
  }
});

test('real edge SDK export sends one scrubbed error and no telemetry envelopes', () => {
  const script = `
    import assert from 'node:assert/strict';
    import * as Sentry from '@sentry/nextjs';
    import { sentryServerOptions } from './lib/sentry-server.mjs';
    const envelopes = [];
    Sentry.init({
      ...sentryServerOptions({ dsn: ${JSON.stringify(DSN)} }),
      transport: () => ({ send: async (event) => { envelopes.push(event); return { statusCode: 200 }; }, flush: async () => true }),
    });
    try {
      Sentry.captureRequestError(new Error('edge 0912345678 Bearer FAKE_TOKEN'),
        { path: '/edge?token=SECRET', method: 'GET', headers: { cookie: 'PRIVATE_COOKIE' } },
        { routerKind: 'App Router', routePath: '/edge', routeType: 'route' });
      assert.equal(await Sentry.flush(2000), true);
      assert.equal(envelopes.length, 1);
      assert.deepEqual(envelopes.flatMap(([, items]) => items.map(([header]) => header.type)), ['event']);
      assert.doesNotMatch(JSON.stringify(envelopes), /0912345678|FAKE_TOKEN|SECRET|PRIVATE_COOKIE/);
      assert.match(envelopes[0][1][0][1].exception.values[0].value, /\\[redacted\\]/);
    } finally {
      await Sentry.close(2000);
    }
  `;
  const result = spawnSync(process.execPath, ['--conditions=edge', '--input-type=module', '--eval', script], {
    cwd: fileURLToPath(new URL('../', import.meta.url)), encoding: 'utf8', timeout: 10000,
  });
  assert.equal(result.status, 0, result.stderr || result.error?.message);
});

// Edge has no incoming-request integration; Next's edge wrappers continue the
// caller's trace from its headers, as continueTrace does here (R3 P1-1).
test('sampled incoming sentry-trace on the edge SDK: fetch inside a span sends no span or transaction', () => {
  const script = `
    import assert from 'node:assert/strict';
    import { createServer } from 'node:http';
    import * as Sentry from '@sentry/nextjs';
    import { hasSpansEnabled } from '@sentry/core';
    import { sentryServerOptions } from './lib/sentry-server.mjs';
    const trace = ${JSON.stringify(SAMPLED_TRACE)};
    const headers = { ...trace, cookie: 'session=PRIVATE_COOKIE', 'x-forwarded-for': '203.0.113.77', 'x-real-ip': '203.0.113.77' };
    const backend = createServer((request, response) => { response.writeHead(200); response.end('{}'); });
    await new Promise((resolve) => backend.listen(0, '127.0.0.1', resolve));
    const origin = 'http://127.0.0.1:' + backend.address().port;
    const envelopes = [];
    Sentry.init({
      ...sentryServerOptions({ dsn: ${JSON.stringify(DSN)} }),
      transport: () => ({ send: async (event) => { envelopes.push(event); return { statusCode: 200 }; }, flush: async () => true }),
    });
    const client = Sentry.getClient();
    try {
      assert.equal(client.getOptions().tracesSampleRate, null);
      assert.equal(hasSpansEnabled(client.getOptions()), false);
      await Sentry.continueTrace({ sentryTrace: trace['sentry-trace'], baggage: trace.baggage }, () =>
        Sentry.startSpan({ name: 'PRIVATE_SPAN_NAME', op: 'http.server' }, async () => {
          await (await fetch(origin + '/api/edge')).text();
          Sentry.captureRequestError(new Error('edge traced request failed'),
            { path: '/edge', method: 'GET', headers },
            { routerKind: 'App Router', routePath: '/edge', routeType: 'route' });
        }));
      assert.equal(await Sentry.flush(2000), true);
      assert.deepEqual(envelopes.flatMap(([, items]) => items.map(([header]) => header.type)), ['event']);
      assert.doesNotMatch(JSON.stringify(envelopes), /PRIVATE_COOKIE|203\\.0\\.113\\.77|PRIVATE_SPAN_NAME/);
    } finally {
      await Sentry.close(2000);
      await new Promise((resolve) => backend.close(resolve));
    }
  `;
  const result = spawnSync(process.execPath, ['--conditions=edge', '--input-type=module', '--eval', script], {
    cwd: fileURLToPath(new URL('../', import.meta.url)), encoding: 'utf8', timeout: 10000,
    env: { ...process.env, SENTRY_TRACES_SAMPLE_RATE: '1' },
  });
  assert.equal(result.status, 0, result.stderr || result.error?.message);
});
