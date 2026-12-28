// LISTENING-TAB-GUARD-1 (D-282): Node unit & wiring tests for the non-room
// Listening single-writer tab guard (`surface: 'listening'`, `attemptKey = attempt_id`).
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { createTabGuard, lockName, writerTokenKey } from '../lib/exam-room/tab-guard.mjs';
import {
  createListeningTabGuardController,
  flushListeningCoordinatorForHandover,
} from '../lib/listening-tab-guard-model.mjs';
import { createListeningSaveCoordinator } from '../lib/listening-test-controller.mjs';
import { fakeBrowser, fakeTimers, flushMicrotasks, MemoryStorage } from './fixtures/exam-room-fakes.mjs';

function makeTab(browser, timers, extra = {}) {
  const states = [];
  const calls = { flush: 0, reload: 0, firstReadOnly: 0 };
  const controller = createListeningTabGuardController({
    attemptKey: 'attemptKey' in extra ? extra.attemptKey : 'att-listen-1',
    tabId: extra.tabId,
    flush: extra.flush ?? (async () => { calls.flush += 1; return { secured: true, unsaved: 0 }; }),
    reloadFromServer: extra.reloadFromServer ?? (async () => { calls.reload += 1; }),
    onChange: (snap) => states.push(snap),
    onFirstReadOnly: () => { calls.firstReadOnly += 1; },
    locks: 'locks' in extra ? extra.locks : browser.locks,
    channelFactory: 'channelFactory' in extra ? extra.channelFactory : browser.channelFactory,
    storage: 'storage' in extra ? extra.storage : null,
    timers,
    now: timers.now,
  });
  return { controller, states, calls };
}

test('first tab acquires exam-room:listening:{attempt_id} without redundant reload; second tab is read-only', async () => {
  const browser = fakeBrowser();
  const timers = fakeTimers();

  const tabA = makeTab(browser, timers, { tabId: 'A' });
  tabA.controller.start();
  await flushMicrotasks();

  assert.equal(tabA.controller.state, 'writer');
  assert.equal(tabA.controller.canEdit(), true);
  assert.equal(tabA.controller.canPersist(), true);
  assert.equal(tabA.controller.canSubmit(), true);
  assert.equal(tabA.calls.reload, 0, 'initial writer already loaded canonical attempt');
  assert.equal(browser.locks.isHeld(lockName('listening', 'att-listen-1')), true);

  const tabB = makeTab(browser, timers, { tabId: 'B' });
  tabB.controller.start();
  await flushMicrotasks();
  await timers.advance(300);

  assert.equal(tabB.controller.state, 'read-only');
  assert.equal(tabB.controller.canEdit(), false);
  assert.equal(tabB.controller.canPersist(), false);
  assert.equal(tabB.controller.canSubmit(), false);
  assert.equal(tabB.calls.firstReadOnly, 1);
});

test('handover flushes debounced coordinator saves to server ack before releasing; new writer reloads server state', async () => {
  const browser = fakeBrowser();
  const timers = fakeTimers();
  const serverAnswers = new Map();
  const events = [];

  const coordinatorA = createListeningSaveCoordinator({
    debounceMs: 500,
    setTimer: timers.setTimeout,
    clearTimer: timers.clearTimeout,
    save: async (qNum, value) => {
      events.push(`save:${qNum}=${value}`);
      await flushMicrotasks(2);
      serverAnswers.set(qNum, value);
      events.push(`ack:${qNum}=${value}`);
      return { attempt_id: 'att-listen-1' };
    },
  });

  const tabA = makeTab(browser, timers, {
    tabId: 'A',
    flush: () => flushListeningCoordinatorForHandover(coordinatorA),
  });
  tabA.controller.start();
  await flushMicrotasks();

  let reloadedOnB = null;
  const tabB = makeTab(browser, timers, {
    tabId: 'B',
    reloadFromServer: async () => {
      events.push(`reload-B(tabA=${tabA.controller.state})`);
      reloadedOnB = new Map(serverAnswers);
    },
  });
  tabB.controller.start();
  await flushMicrotasks();
  await timers.advance(300);
  assert.equal(tabB.controller.state, 'read-only');

  // Tab A has a debounced save ("beta") that has NOT fired its 500ms timer yet.
  coordinatorA.update(1, 'beta');
  assert.equal(serverAnswers.get(1), undefined);

  // Tab B clicks "Use this tab": Tab A flushes coordinatorA immediately and waits for ack.
  tabB.controller.requestTakeover();
  await flushMicrotasks();
  await timers.advance(20);

  assert.equal(tabA.controller.state, 'read-only');
  assert.equal(tabA.controller.canEdit(), false);
  assert.equal(tabA.controller.canPersist(), false);
  assert.equal(tabA.controller.canSubmit(), false);
  assert.equal(tabB.controller.state, 'writer');
  assert.equal(tabB.controller.canEdit(), true);
  assert.equal(tabB.controller.canPersist(), true);
  assert.equal(tabB.controller.canSubmit(), true);
  assert.equal(reloadedOnB?.get(1), 'beta');
  assert.deepEqual(events, ['save:1=beta', 'ack:1=beta', 'reload-B(tabA=read-only)']);
  coordinatorA.dispose();
});

test('failed coordinator save refuses handover: writer keeps lock with refused=true and requester enters stuck', async () => {
  const browser = fakeBrowser();
  const timers = fakeTimers();

  const coordinatorA = createListeningSaveCoordinator({
    debounceMs: 500,
    retryDelays: [],
    setTimer: timers.setTimeout,
    clearTimer: timers.clearTimeout,
    save: async () => {
      throw Object.assign(new Error('Server unavailable'), { status: 503 });
    },
  });

  const tabA = makeTab(browser, timers, {
    tabId: 'A',
    flush: () => flushListeningCoordinatorForHandover(coordinatorA),
  });
  tabA.controller.start();
  await flushMicrotasks();

  const tabB = makeTab(browser, timers, { tabId: 'B' });
  tabB.controller.start();
  await flushMicrotasks();
  await timers.advance(300);

  coordinatorA.update(1, 'unsaved-answer');
  tabB.controller.requestTakeover();
  await flushMicrotasks();
  await timers.advance(20);

  assert.equal(tabA.controller.state, 'writer');
  assert.equal(tabA.controller.refused, true);
  assert.equal(tabA.controller.canEdit(), true);
  assert.equal(tabA.controller.canSubmit(), true);
  assert.equal(tabB.controller.state, 'stuck');
  assert.equal(tabB.controller.canEdit(), false);
  assert.equal(tabB.controller.canPersist(), false);
  assert.equal(tabB.controller.canSubmit(), false);
  assert.equal(tabB.calls.reload, 0);
  coordinatorA.dispose();
});

test('examRoom false -> true on same tab: stop() releases exam-room:listening:{attempt_id} before room guard starts', async () => {
  const browser = fakeBrowser();
  const timers = fakeTimers();

  const nonRoom = makeTab(browser, timers, { tabId: 'same-tab-non-room' });
  nonRoom.controller.start();
  await flushMicrotasks();
  assert.equal(nonRoom.controller.state, 'writer');
  assert.equal(browser.locks.isHeld(lockName('listening', 'att-listen-1')), true);

  // Stop non-room guard and settle Web Locks release microtasks before ExamRoomShell starts.
  nonRoom.controller.stop();
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(browser.locks.isHeld(lockName('listening', 'att-listen-1')), false);

  const roomGuard = createTabGuard({
    surface: 'listening',
    attemptKey: 'att-listen-1',
    flush: async () => ({ secured: true, unsaved: 0 }),
    reloadFromServer: async () => {},
    locks: browser.locks,
    channelFactory: browser.channelFactory,
    timers,
    now: timers.now,
  });
  roomGuard.start();
  await flushMicrotasks();

  assert.equal(roomGuard.state, 'writer');
  assert.equal(roomGuard.canWrite(), true);
  roomGuard.stop();
});

test('token fallback without Web Locks warns read-only tab and reloads on takeover', async () => {
  const browser = fakeBrowser();
  const timers = fakeTimers();
  const storage = new MemoryStorage();

  const tabA = makeTab(browser, timers, { tabId: 'A', locks: null, storage });
  tabA.controller.start();
  await flushMicrotasks();
  assert.equal(tabA.controller.mode, 'token');
  assert.equal(tabA.controller.state, 'writer');

  const tabB = makeTab(browser, timers, { tabId: 'B', locks: null, storage });
  tabB.controller.start();
  await flushMicrotasks();
  await timers.advance(300);
  assert.equal(tabB.controller.state, 'read-only');
  assert.equal(tabB.controller.canPersist(), false);

  tabB.controller.requestTakeover();
  await flushMicrotasks();
  await timers.advance(300);

  assert.equal(tabB.controller.state, 'writer');
  assert.equal(tabB.calls.reload, 1);
  assert.equal(JSON.parse(storage.getItem(writerTokenKey('listening', 'att-listen-1'))).tabId, 'B');
  assert.equal(tabA.controller.canPersist(), false);
  assert.equal(tabA.controller.state, 'read-only');

  tabA.controller.stop();
  tabB.controller.stop();
});

test('without Web Locks or BroadcastChannel falls back to unsupported (all tabs writable)', async () => {
  const timers = fakeTimers();
  const tab = createListeningTabGuardController({
    attemptKey: 'att-listen-1',
    flush: async () => ({ secured: true }),
    reloadFromServer: async () => {},
    locks: null,
    channelFactory: null,
    storage: null,
    timers,
    now: timers.now,
  });
  tab.start();
  await flushMicrotasks();
  assert.equal(tab.state, 'unsupported');
  assert.equal(tab.canEdit(), true);
  assert.equal(tab.canPersist(), true);
  assert.equal(tab.canSubmit(), true);
});
