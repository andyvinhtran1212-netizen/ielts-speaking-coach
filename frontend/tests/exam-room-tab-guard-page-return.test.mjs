// Item 1255: the browser takes the lock of a page it keeps for Back/Forward (Safari);
// the same page waits for its own lock; none of it lets two tabs write.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { createTabGuard, lockName, writerTokenKey } from '../lib/exam-room/tab-guard.mjs';
import { fakeBrowser, fakeTimers, flushMicrotasks, MemoryStorage } from './fixtures/exam-room-fakes.mjs';

let run = 0;
function setup() { run += 1; return { browser: fakeBrowser(), timers: fakeTimers(), key: `att-${run}`, name: lockName('reading', `att-${run}`) }; }
/** The page's window: `show(persisted)` and `visible(state)` fire what a browser fires. */
function fakePage() {
  const on = (target) => { target.h = {}; target.addEventListener = (type, fn) => { target.h[type] = fn; }; target.removeEventListener = (type) => { delete target.h[type]; }; return target; };
  const page = on({ document: on({ visibilityState: 'visible' }) });
  return Object.assign(page, {
    show: (persisted = true) => page.h.pageshow?.({ persisted }),
    visible: (state) => { page.document.visibilityState = state; page.document.h.visibilitychange?.(); },
  });
}
function tab({ browser, timers, key }, extra = {}) {
  const log = []; const calls = { reload: 0, request: 0 }; const page = extra.page ?? fakePage();
  const locks = { request: (...args) => { calls.request += 1; return browser.locks.request(...args); } };
  const guard = createTabGuard({
    surface: 'reading', attemptKey: key, tabId: extra.tabId,
    flush: extra.flush ?? (async () => ({ secured: true })),
    reloadFromServer: async () => { calls.reload += 1; await extra.onReload?.(); },
    onChange: (state) => log.push(state),
    locks: extra.token ? null : locks, channelFactory: browser.channelFactory, storage: extra.storage ?? null,
    timers, now: timers.now, page,
  });
  return { guard, log, calls, page };
}
const start = async (t) => { t.guard.start(); await flushMicrotasks(); };

test('Back then Forward: the lock error comes after the page is shown; locked at once, one request, reload, then writer', async () => {
  const s = setup(); const a = tab(s); await start(a);
  a.page.document.visibilityState = 'hidden';
  const lateError = s.browser.locks.cancel(s.name);
  a.page.document.visibilityState = 'visible';
  a.page.show();
  assert.equal(a.guard.state, 'pending');
  assert.equal(a.guard.canWrite(), false);
  lateError();
  a.page.visible('visible');
  await flushMicrotasks();
  assert.equal(a.guard.state, 'writer');
  assert.deepEqual(a.log, ['acquiring', 'writer', 'pending', 'acquiring', 'writer']);
  assert.deepEqual(a.calls, { reload: 2, request: 2 });
  assert.equal(s.browser.locks.isHeld(s.name), true);
});

test('the lock error alone, page in view: asks again at once, never "stuck"', async () => {
  const s = setup(); const a = tab(s); await start(a);
  s.browser.locks.cancel(s.name)();
  await flushMicrotasks();
  assert.equal(a.guard.state, 'writer');
  assert.ok(!a.log.includes('stuck'));
  assert.equal(a.calls.reload, 2);
  // Once for each time the page is shown: a browser that keeps cancelling is not asked in a loop.
  s.browser.locks.cancel(s.name)();
  await flushMicrotasks();
  assert.equal(a.guard.state, 'stuck');
  assert.equal(a.calls.request, 2);
});

test('the lock error while the page is hidden waits until it is shown', async () => {
  const s = setup(); const a = tab(s); await start(a);
  a.page.visible('hidden');
  s.browser.locks.cancel(s.name)();
  await flushMicrotasks();
  assert.equal(a.guard.state, 'pending');
  assert.equal(a.calls.request, 1);
  a.page.visible('visible');
  await flushMicrotasks();
  assert.equal(a.guard.state, 'writer');
  assert.equal(a.calls.request, 2);
});

test('another tab took the lock meanwhile: read-only, as before', async () => {
  const s = setup(); const a = tab(s); await start(a);
  const lateError = s.browser.locks.cancel(s.name);
  const b = tab(s); await start(b);
  assert.equal(b.guard.state, 'writer');
  a.page.show(); lateError();
  await flushMicrotasks();
  assert.equal(a.guard.canWrite(), false);
  await s.timers.advance(300); // the check asks three times before it says "another tab"
  assert.equal(a.guard.state, 'read-only');
  assert.equal(a.guard.canWrite(), false);
  assert.equal(b.guard.canWrite(), true);
});

test('coming back while handing over: the old hand-over no longer changes the state', async () => {
  const s = setup(); let flushed; const a = tab(s, { flush: () => new Promise((done) => { flushed = done; }) }); await start(a);
  const b = tab(s); await start(b); await s.timers.advance(300); b.guard.requestTakeover(); await flushMicrotasks();
  assert.equal(a.guard.state, 'releasing');
  const lateError = s.browser.locks.cancel(s.name);
  a.page.show(); lateError(); await flushMicrotasks(); await s.timers.advance(300);
  assert.equal(a.guard.state, 'read-only');
  assert.equal(b.guard.state, 'writer');
  flushed({ secured: false }); await flushMicrotasks();
  assert.equal(a.guard.state, 'read-only', 'a refused hand-over must not make it the writer again');
});

test('the reload after coming back fails: load-failed, Reload takes it again', async () => {
  const s = setup(); let down = false; const a = tab(s, { onReload: () => { if (down) throw new Error('network'); } }); await start(a);
  down = true; const lateError = s.browser.locks.cancel(s.name); a.page.show(); lateError(); await flushMicrotasks();
  assert.equal(a.guard.state, 'load-failed');
  assert.equal(s.browser.locks.isHeld(s.name), false);
  down = false; a.guard.reload(); await flushMicrotasks();
  assert.equal(a.guard.state, 'writer');
});

test('a plain page load and a read-only tab ask for nothing when shown', async () => {
  const s = setup(); const a = tab(s); await start(a);
  a.page.show(false); await flushMicrotasks();
  assert.equal(a.calls.request, 1);
  const b = tab(s); await start(b); await s.timers.advance(300);
  assert.equal(b.calls.request, 3);
  b.page.show(); await flushMicrotasks(); await s.timers.advance(300);
  assert.equal(b.guard.state, 'read-only');
  assert.equal(b.calls.request, 3);
});

test('entering again while this page still gives its lock back: waits, then writes', async () => {
  const s = setup(); const a = tab(s); await start(a);
  a.guard.leaving();
  const again = tab(s); await start(again);
  assert.equal(again.guard.state, 'pending');
  await s.timers.advance(2_000);
  assert.deepEqual(again.log, []);
  a.guard.stop(); await flushMicrotasks();
  assert.equal(again.guard.state, 'writer');
  assert.ok(!again.log.includes('read-only'));
});

test('its own lock is not back after five seconds: read-only, never the writer by itself', async () => {
  const s = setup(); const a = tab(s); await start(a);
  a.guard.leaving();
  const again = tab(s); await start(again);
  await s.timers.advance(5_000); await s.timers.advance(300);
  assert.equal(again.guard.state, 'read-only');
  a.guard.stop(); await flushMicrotasks();
  assert.equal(again.guard.state, 'read-only');
});

test('token fallback: back in time writes after a reload; a tab that took the token keeps it; a room left slowly is waited for', async () => {
  const s = setup(); const storage = new MemoryStorage(); const extra = { token: true, storage };
  const a = tab(s, { ...extra, tabId: 'A' }); await start(a);
  a.page.show(); assert.equal(a.guard.canWrite(), false); await flushMicrotasks();
  assert.equal(a.guard.state, 'writer');
  assert.equal(a.calls.reload, 2);
  storage.setItem(writerTokenKey('reading', s.key), JSON.stringify({ tabId: 'B', at: s.timers.now() }));
  a.page.show(); await flushMicrotasks();
  assert.equal(a.guard.state, 'read-only');

  const t = setup(); const c = tab(t, { ...extra, tabId: 'C' }); await start(c);
  c.guard.leaving();
  const again = tab(t, { ...extra, tabId: 'D' }); await start(again);
  assert.equal(again.guard.state, 'pending');
  c.guard.stop(); await flushMicrotasks();
  assert.equal(again.guard.state, 'writer');
});
