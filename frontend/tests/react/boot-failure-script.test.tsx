// PAGE-BOOT-FILE-FAIL-1 (D-1337): the inline snippet that tells the learner a start file did not load. The snippet is
// run as the browser runs it; the real React keys are covered by tooling/verify-login-flow.mjs on the built app.
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

import { BOOT_FAILURE_COPY, BOOT_FAILURE_ID, BOOT_FAILURE_OFFLINE, BOOT_FAILURE_SCRIPT, BOOT_FAILURE_TITLE } from '@/lib/boot-failure-script.mjs';

const FILE = 'https://aver.test/_next/static/chunks/a.js';
const notices = () => document.querySelectorAll(`#${BOOT_FAILURE_ID}`);
const alive = (node: object, key = '__reactFiber$x') => { (node as Record<string, unknown>)[key] = {}; };
let entries: object[] = [];
let listeners: Array<[string, EventListener, unknown]> = [];

function start() {
  const add = window.addEventListener.bind(window);
  vi.spyOn(window, 'addEventListener').mockImplementation((type: string, run: unknown, options?: unknown) => {
    listeners.push([type, run as EventListener, options]);
    add(type, run as EventListener, options as boolean);
  });
  new Function(BOOT_FAILURE_SCRIPT)();
}
function fail(src: string, tag = 'script') {
  const node = document.createElement(tag);
  Object.defineProperty(node, 'src', { value: src });
  document.head.append(node);
  node.dispatchEvent(new Event('error'));
  node.remove();
}

beforeEach(() => {
  vi.useFakeTimers();
  entries = [];
  vi.spyOn(performance, 'getEntriesByType').mockImplementation(() => entries as PerformanceEntryList);
  document.body.innerHTML = '<main><!--$--><p>Đang tải</p><!--/$--></main>';
});
afterEach(() => {
  listeners.forEach(([type, run, options]) => window.removeEventListener(type, run, options as boolean));
  listeners = [];
  for (const key of Object.keys(document.body)) if (key.startsWith('__react')) delete (document.body as unknown as Record<string, unknown>)[key];
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

test('a failed start file on a page that never starts: one notice, after one second, outside the page tree', () => {
  start();
  fail(FILE); fail(FILE);
  vi.advanceTimersByTime(900);
  expect(notices()).toHaveLength(0);
  vi.advanceTimersByTime(5000);
  expect(notices()).toHaveLength(1);
  expect(notices()[0].parentElement).toBe(document.body);
  expect(notices()[0].getAttribute('role')).toBe('alert');
  expect(notices()[0].textContent).toContain(BOOT_FAILURE_TITLE);
});

test.each(['$', '$?', '$!', '$~'])('the root runs but a "%s" part does not: still a notice, and it leaves when that part starts', (mark) => {
  document.body.innerHTML = `<main><!--${mark}--><p>Đang tải</p><!--/$--></main>`;
  alive(document.body);
  start();
  fail(FILE);
  vi.advanceTimersByTime(1000);
  expect(notices()).toHaveLength(1);
  alive(document.querySelector('main')!.firstChild!);
  vi.advanceTimersByTime(500);
  expect(notices()).toHaveLength(0);
  vi.advanceTimersByTime(60_000);
  expect(vi.getTimerCount()).toBe(0);
});

test.each([
  ['nothing failed', () => {}],
  ['another file failed', () => { fail('https://aver.test/js/api.js'); fail('https://aver.test/_next/static/media/a.png', 'img'); }],
])('a page still starting, %s: no notice however long it takes', (_name, act) => {
  start();
  act();
  window.dispatchEvent(new Event('load'));
  vi.advanceTimersByTime(60_000);
  expect(notices()).toHaveLength(0);
});

test('a page that runs: a file that fails later brings no notice', () => {
  alive(document.body);
  alive(document.querySelector('main')!.firstChild!);
  start();
  fail(FILE);
  vi.advanceTimersByTime(60_000);
  expect(notices()).toHaveLength(0);
});

test.each([
  ['404', { responseStatus: 404, responseEnd: 9, decodedBodySize: 12 }, 1],
  ['dropped', { responseStatus: 0, responseEnd: 9, decodedBodySize: 0 }, 1],
  ['loaded', { responseStatus: 200, responseEnd: 9, decodedBodySize: 12 }, 0],
  ['still loading', { responseStatus: 0, responseEnd: 0, decodedBodySize: 0 }, 0],
  ['a style file', { name: 'https://aver.test/_next/static/chunks/a.css', responseStatus: 404, responseEnd: 9, decodedBodySize: 0 }, 0],
])('a file finished before the snippet ran (%s)', (_name, entry, count) => {
  entries = [{ name: FILE, ...entry }];
  start();
  vi.advanceTimersByTime(3000);
  expect(notices()).toHaveLength(count);
});

// WebKit: no responseStatus, size 0 for a file taken from memory, no entry at all for a dropped one.
test.each([
  ['from memory', [{ name: FILE, responseEnd: 9, decodedBodySize: 0 }], 200, 0],
  ['404 with a body', [{ name: FILE, responseEnd: 9, decodedBodySize: 12 }], 404, 1],
  ['dropped', [], 200, 1],
])('a browser without responseStatus, file %s', async (_name, list, status, count) => {
  document.body.insertAdjacentHTML('beforeend', `<script type="text/plain" src="${FILE}"></script><script type="text/plain" nomodule src="${FILE}?old"></script>`);
  const ask = vi.fn(async () => new Response(null, { status }));
  vi.stubGlobal('fetch', ask);
  entries = list;
  start();
  window.dispatchEvent(new Event('load'));
  await vi.advanceTimersByTimeAsync(3000);
  expect(notices()).toHaveLength(count);
  expect(ask.mock.calls.every((call) => (call as unknown[])[0] === FILE)).toBe(true);
});

test('no network: the first press says so, the words go back when the network does', () => {
  start();
  fail(FILE);
  vi.advanceTimersByTime(1000);
  vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
  const button = notices()[0].querySelector('button')!;
  button.click();
  expect(notices()[0].textContent).toContain(BOOT_FAILURE_OFFLINE);
  window.dispatchEvent(new Event('online'));
  expect(notices()[0].textContent).toContain(BOOT_FAILURE_COPY);
  button.click();
  expect(notices()[0].textContent).toContain(BOOT_FAILURE_OFFLINE);
});
