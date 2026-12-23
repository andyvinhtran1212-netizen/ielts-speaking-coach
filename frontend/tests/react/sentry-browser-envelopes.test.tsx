// SENTRY-CLIENT-SCRUB-1 (item 706, D-830): what the real browser SDK hands to its
// transport, for an error, a page load with a request in it, and a span sent on
// its own. All private values are synthetic.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import * as Sentry from '@sentry/browser';
import { initSentryClient } from '@/lib/sentry-client.mjs';
import * as sdk from '@/lib/sentry-sdk.mjs';

const ID = '11111111-2222-4333-8444-555555555555';
const PRIVATE = ['PRIVATE_SEARCH', 'learner@example.com', 'learner%40example.com', 'PRIVATE_FRAGMENT', 'PRIVATE_QUERY', 'PRIVATE_COOKIE', 'PRIVATE_HEADER', ID];

let items: Array<{ type: string; payload: any }>;
let bodies: string[];

async function start() {
  await initSentryClient({ dsn: 'https://publickey@o42.ingest.us.sentry.io/7', environment: 'test' }, async () => ({
    ...sdk,
    init: (options: any) => sdk.init({
      ...options,
      transport: () => ({
        send: async (envelope: any) => {
          bodies.push(JSON.stringify(envelope));
          for (const [header, payload] of envelope[1]) items.push({ type: header.type, payload });
          return { statusCode: 200 };
        },
        flush: async () => true,
      }),
    }),
  }));
}
const ofType = (type: string) => items.filter((item) => item.type === type).map((item) => item.payload);
function expectClean() {
  const all = bodies.join('\n');
  for (const value of PRIVATE) expect(all, value).not.toContain(value);
  expect(all).not.toContain('"infer_ip":"auto"');
}

// Once: the SDK wraps window.fetch on the first init only.
beforeAll(() => { vi.stubGlobal('fetch', async () => new Response('{}', { status: 200 })); });
afterAll(() => { vi.unstubAllGlobals(); });
beforeEach(async () => {
  items = [];
  bodies = [];
  vi.spyOn(Math, 'random').mockReturnValue(0); // always inside the 5% sample
  document.cookie = 'session=PRIVATE_COOKIE';
  window.history.replaceState({}, '', `/grammar/search?q=PRIVATE_SEARCH%20learner%40example.com&id=${ID}#PRIVATE_FRAGMENT`);
  await start();
});
afterEach(async () => {
  await Sentry.close(500);
  vi.restoreAllMocks();
  window.history.replaceState({}, '', '/');
});

describe('browser Sentry: what leaves the page', () => {
  it('runs exactly the known integrations of the installed SDK, and no replay', () => {
    // Written out, so an SDK update that brings a new default one has to be looked at.
    const running = Sentry.getClient()!.getOptions().integrations.map(({ name }) => name);
    expect([...running].sort()).toEqual([
      'BrowserApiErrors', 'BrowserSession', 'BrowserTracing', 'Breadcrumbs', 'Console', 'ConversationId', 'CultureContext',
      'Dedupe', 'EventFilters', 'FunctionToString', 'GlobalHandlers', 'HttpContext', 'LinkedErrors',
    ].sort());
  });

  it('an error keeps its name, stack and page path, without anything private', async () => {
    sdk.captureException(new TypeError(`save failed for learner@example.com, row ${ID}`));
    await Sentry.flush(500);
    const [event] = ofType('event');
    expect(event.exception.values[0]).toMatchObject({ type: 'TypeError', value: 'save failed for [email], row [uuid]' });
    expect(event.exception.values[0].stacktrace.frames.length).toBeGreaterThan(0);
    expect(event.request.url).toMatch(/\/grammar\/search$/);
    expect(Object.keys(event.request.headers)).toEqual(['User-Agent']);
    expectClean();
  });

  it('a page load goes out as one transaction with clean spans, never as loose span envelopes', async () => {
    await Sentry.startSpan({ name: '/grammar/search?q=PRIVATE_SEARCH', op: 'pageload', forceTransaction: true, attributes: { 'url.query': 'q=PRIVATE_QUERY', 'url.full': window.location.href } }, async () => {
      await fetch(`https://api.example.test/api/essays/${ID}?q=PRIVATE_QUERY#PRIVATE_FRAGMENT`, { headers: { 'x-note': 'PRIVATE_HEADER' } });
      Sentry.startInactiveSpan({ name: 'child', attributes: { 'http.query': 'q=PRIVATE_QUERY', 'http.fragment': 'PRIVATE_FRAGMENT' } }).end();
    });
    await Sentry.flush(500);
    const transaction = ofType('transaction').find((item) => item.transaction === '/grammar/search');
    expect(transaction).toBeTruthy();
    const request = transaction.spans.find((span: any) => span.op === 'http.client');
    expect(request.data['url.full']).toBe('https://api.example.test/api/essays/[uuid]');
    expect(ofType('span')).toEqual([]);
    expectClean();
  });

  it('a span sent on its own (web vitals) is clean too', async () => {
    Sentry.startInactiveSpan({
      name: 'Click /words?q=PRIVATE_SEARCH',
      experimental: { standalone: true },
      attributes: { 'url.query': 'q=PRIVATE_QUERY', 'url.full': window.location.href, note: 'learner@example.com' },
    } as any).end();
    await Sentry.flush(500);
    const spans = ofType('span').flatMap((payload) => payload.items ?? [payload]);
    expect(spans).toHaveLength(1);
    expect(spans[0].name).toBe('Click /words');
    expectClean();
  });
});
