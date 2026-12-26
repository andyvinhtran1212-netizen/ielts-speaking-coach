import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { installPracticePlayerController } from '../lib/practice-player-lifecycle.mjs';
import { SpeakingPlayerController } from '../lib/speaking-player-controller.mjs';

const FRONTEND = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const readFrontend = (...parts) => readFileSync(path.join(FRONTEND, ...parts), 'utf8');
const PAGE = readFrontend('app', '(authed-practice)', 'practice', 'session', 'page.tsx');
const BRIDGE = readFrontend(
  'app', '(authed-practice)', 'practice', 'session', 'practice-player-bridge.tsx',
);
const BOOT = readFrontend(
  'app', '(authed-practice)', 'practice', 'session', 'practice-session-boot.tsx',
);
const PRACTICE = readFrontend('public', 'js', 'practice.js');

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

async function flushUntil(predicate, attempts = 20) {
  for (let i = 0; i < attempts && !predicate(); i += 1) {
    await Promise.resolve();
  }
  assert.equal(predicate(), true, 'async TTS fixture did not reach the expected state');
}

class FakeClassList {
  constructor() { this.values = new Set(); }
  toggle(name, on) { if (on) this.values.add(name); else this.values.delete(name); }
  contains(name) { return this.values.has(name); }
}

class FakeTarget {
  constructor() { this.listeners = new Map(); }
  addEventListener(type, listener) { this.listeners.set(type, listener); }
  removeEventListener(type, listener) {
    if (this.listeners.get(type) === listener) this.listeners.delete(type);
  }
  emit(type, event = {}) { this.listeners.get(type)?.(event); }
}

function makeEnvironment() {
  const elements = new Map(['loading', 'error', 'prep'].map((state) => [
    `state-${state}`,
    { classList: new FakeClassList() },
  ]));
  const intervals = new Map();
  const timeouts = new Map();
  let nextHandle = 1;
  const revoked = [];
  const speech = { cancelled: 0, cancel() { this.cancelled += 1; } };
  return {
    elements,
    intervals,
    timeouts,
    revoked,
    speech,
    environment: {
      states: ['loading', 'error', 'prep'],
      document: { getElementById: (id) => elements.get(id) || null },
      setIntervalFn(callback) { const id = nextHandle++; intervals.set(id, callback); return id; },
      clearIntervalFn(id) { intervals.delete(id); },
      setTimeoutFn(callback) { const id = nextHandle++; timeouts.set(id, callback); return id; },
      clearTimeoutFn(id) { timeouts.delete(id); },
      urlApi: {
        createObjectURL(blob) { return `blob:${blob.name}`; },
        revokeObjectURL(url) { revoked.push(url); },
      },
      speechSynthesis: speech,
    },
  };
}

describe('SpeakingPlayerController — state and effect ownership', () => {
  test('atomically activates one known state and rejects unknown state', () => {
    const fixture = makeEnvironment();
    const controller = new SpeakingPlayerController(fixture.environment);
    controller.showState('loading');
    controller.showState('prep');
    assert.equal(fixture.elements.get('state-loading').classList.contains('active'), false);
    assert.equal(fixture.elements.get('state-prep').classList.contains('active'), true);
    assert.equal(controller.getSnapshot().currentState, 'prep');
    assert.throws(() => controller.showState('missing'), /unknown-speaking-player-state/);
  });

  test('publishes state changes for a React renderer without mutating legacy classes', () => {
    const fixture = makeEnvironment();
    const controller = new SpeakingPlayerController({
      ...fixture.environment,
      domStateActivation: false,
    });
    const states = [];
    const unsubscribe = controller.subscribeState(() => {
      states.push(controller.getStateSnapshot());
    });
    controller.showState('loading');
    controller.showState('prep');
    assert.deepEqual(states, ['loading', 'prep']);
    assert.equal(fixture.elements.get('state-loading').classList.contains('active'), false);
    assert.equal(fixture.elements.get('state-prep').classList.contains('active'), false);
    unsubscribe();
    controller.showState('error');
    assert.deepEqual(states, ['loading', 'prep']);
  });

  test('StrictMode-like cleanup leaves the replacement controller live and observable', () => {
    const fixture = makeEnvironment();
    let practiceDestroyCalls = 0;
    const browser = {
      document: fixture.environment.document,
      URL: fixture.environment.urlApi,
      speechSynthesis: fixture.environment.speechSynthesis,
      setInterval: fixture.environment.setIntervalFn,
      clearInterval: fixture.environment.clearIntervalFn,
      setTimeout: fixture.environment.setTimeoutFn,
      clearTimeout: fixture.environment.clearTimeoutFn,
      PracticeApp: { destroy() { practiceDestroyCalls += 1; } },
    };

    const first = installPracticePlayerController(browser);
    const firstStates = [];
    first.controller.subscribeState(() => firstStates.push(first.controller.getStateSnapshot()));
    first.controller.showState('prep');
    assert.deepEqual(firstStates, ['prep']);
    first.cleanup();

    const replacement = installPracticePlayerController(browser);
    const replacementStates = [];
    replacement.controller.subscribeState(() => {
      replacementStates.push(replacement.controller.getStateSnapshot());
    });
    replacement.controller.showState('error');
    first.cleanup();

    assert.equal(browser.PracticePlayer, replacement.controller);
    assert.deepEqual(replacementStates, ['error']);
    assert.equal(first.controller.showState('loading'), false, 'disposed controller must stay inert');
    assert.equal(practiceDestroyCalls, 1, 'stale cleanup must be idempotent');

    replacement.cleanup();
    assert.equal(browser.PracticePlayer, undefined);
    assert.equal(practiceDestroyCalls, 2);
  });

  test('publishes immutable section view snapshots without replacing unrelated sections', () => {
    const fixture = makeEnvironment();
    const controller = new SpeakingPlayerController(fixture.environment);
    const initial = controller.getViewSnapshot();
    const snapshots = [];
    const cueBullets = ['first cue'];
    controller.subscribeView(() => snapshots.push(controller.getViewSnapshot()));
    assert.equal(controller.updateView('prep', { topic: 'Work', cueBullets }), true);
    cueBullets.push('mutated after publish');
    const updated = controller.getViewSnapshot();
    assert.notEqual(updated, initial);
    assert.notEqual(updated.prep, initial.prep);
    assert.equal(updated.header, initial.header);
    assert.equal(updated.prep.topic, 'Work');
    assert.deepEqual(updated.prep.cueBullets, ['first cue']);
    assert.equal(Object.isFrozen(updated), true);
    assert.equal(Object.isFrozen(updated.prep), true);
    assert.equal(Object.isFrozen(updated.prep.cueBullets), true);
    assert.deepEqual(snapshots, [updated]);
    assert.throws(() => controller.updateView('missing', {}), /unknown-speaking-player-view/);
    controller.destroy();
    assert.equal(controller.updateView('prep', { topic: 'stale' }), false);
  });

  test('defaults to the standalone Speaking return context', () => {
    const controller = new SpeakingPlayerController(makeEnvironment().environment);
    assert.deepEqual(controller.getViewSnapshot().frame, {
      loadingMessage: 'Đang tải...',
      errorMessage: '',
      retryResumeCompletionVisible: false,
      retryNextPartVisible: false,
      writeLocked: false,
      testModeBannerVisible: false,
      fullTestMode: false,
      sessionId: null,
      returnHref: '/speaking',
      returnLabel: 'Quay lại',
      contextLabel: 'Speaking',
    });
  });

  test('deep-freezes structured feedback items instead of retaining mutable AI payload objects', () => {
    const fixture = makeEnvironment();
    const controller = new SpeakingPlayerController(fixture.environment);
    const grammarGroups = [{
      category: 'grammar',
      errors: [{ id: '2-5', suggestion: 'have' }],
    }];
    controller.updateView('feedback', { grammarGroups });
    grammarGroups[0].errors[0].suggestion = 'mutated outside';
    grammarGroups[0].errors.push({ id: '6-8', suggestion: 'ignored' });
    const published = controller.getViewSnapshot().feedback.grammarGroups;
    assert.equal(published[0].errors[0].suggestion, 'have');
    assert.equal(published[0].errors.length, 1);
    assert.equal(Object.isFrozen(published[0]), true);
    assert.equal(Object.isFrozen(published[0].errors[0]), true);
  });

  test('replaces keyed listeners and removes them on destroy', () => {
    const fixture = makeEnvironment();
    const target = new FakeTarget();
    const calls = [];
    const controller = new SpeakingPlayerController(fixture.environment);
    controller.listen('document-click', target, 'click', () => calls.push('old'));
    controller.listen('document-click', target, 'click', () => calls.push('new'));
    target.emit('click');
    assert.deepEqual(calls, ['new']);
    controller.destroy();
    target.emit('click');
    assert.deepEqual(calls, ['new']);
  });

  test('owns countdown state and clears the interval at zero', () => {
    const fixture = makeEnvironment();
    const ticks = [];
    let done = 0;
    const controller = new SpeakingPlayerController(fixture.environment);
    controller.startCountdown('p2-prep', {
      seconds: 2,
      onTick: (value) => ticks.push(value),
      onDone: () => { done += 1; },
    });
    assert.equal(controller.getSnapshot().countdowns['p2-prep'], 2);
    const interval = fixture.intervals.values().next().value;
    interval();
    interval();
    assert.deepEqual(ticks, [2, 1, 0]);
    assert.equal(done, 1);
    assert.equal(fixture.intervals.size, 0);
    assert.deepEqual(controller.getSnapshot().countdowns, {});
  });

  test('replacing and destroying object URLs revokes every owned blob', () => {
    const fixture = makeEnvironment();
    const controller = new SpeakingPlayerController(fixture.environment);
    assert.equal(controller.createObjectUrl('recorded', { name: 'one' }), 'blob:one');
    assert.equal(controller.createObjectUrl('recorded', { name: 'two' }), 'blob:two');
    assert.deepEqual(fixture.revoked, ['blob:one']);
    controller.createObjectUrl('feedback', { name: 'three' });
    controller.destroy();
    assert.deepEqual(new Set(fixture.revoked), new Set(['blob:one', 'blob:two', 'blob:three']));
    assert.equal(fixture.speech.cancelled, 1);
  });

  test('a stale object-URL callback cannot revoke a newer URL with the same key', () => {
    const fixture = makeEnvironment();
    const controller = new SpeakingPlayerController(fixture.environment);
    const oldUrl = controller.createObjectUrl('tts', { name: 'old' });
    const newUrl = controller.createObjectUrl('tts', { name: 'new' });
    assert.equal(controller.revokeObjectUrl('tts', oldUrl), false);
    assert.equal(controller.getSnapshot().objectUrlKeys.includes('tts'), true);
    assert.equal(controller.revokeObjectUrl('tts', newUrl), true);
    assert.deepEqual(fixture.revoked, ['blob:old', 'blob:new']);
  });

  test('destroy cancels pending interval/timeout and suppresses their callbacks', () => {
    const fixture = makeEnvironment();
    const controller = new SpeakingPlayerController(fixture.environment);
    let calls = 0;
    controller.startInterval('poll', () => { calls += 1; }, 1000);
    controller.startTimeout('later', () => { calls += 1; }, 1000);
    const interval = fixture.intervals.values().next().value;
    const timeout = fixture.timeouts.values().next().value;
    controller.destroy();
    interval();
    timeout();
    assert.equal(calls, 0);
    assert.equal(fixture.intervals.size, 0);
    assert.equal(fixture.timeouts.size, 0);
  });

  test('countdown cannot resurrect state or call done when onTick destroys it', () => {
    const fixture = makeEnvironment();
    const controller = new SpeakingPlayerController(fixture.environment);
    let done = 0;
    controller.startCountdown('self-destroying', {
      seconds: 2,
      onTick: () => controller.destroy(),
      onDone: () => { done += 1; },
    });
    assert.equal(done, 0);
    assert.deepEqual(controller.getSnapshot().countdowns, {});
    assert.equal(fixture.intervals.size, 0);
  });

  test('clearing a countdown from its final tick suppresses onDone', () => {
    const fixture = makeEnvironment();
    const controller = new SpeakingPlayerController(fixture.environment);
    let done = 0;
    controller.startCountdown('cancel-at-zero', {
      seconds: 1,
      onTick: (remaining) => {
        if (remaining === 0) controller.clearEffect('cancel-at-zero');
      },
      onDone: () => { done += 1; },
    });
    fixture.intervals.values().next().value();
    assert.equal(done, 0);
    assert.deepEqual(controller.getSnapshot().countdowns, {});
  });

  test('a final tick cannot cancel a replacement countdown with the same key', () => {
    const fixture = makeEnvironment();
    const controller = new SpeakingPlayerController(fixture.environment);
    let staleDone = 0;
    controller.startCountdown('phase', {
      seconds: 1,
      onTick: (remaining) => {
        if (remaining === 0) {
          controller.startCountdown('phase', { seconds: 2 });
        }
      },
      onDone: () => { staleDone += 1; },
    });
    const staleInterval = fixture.intervals.values().next().value;
    staleInterval();
    assert.equal(staleDone, 0);
    assert.equal(controller.getSnapshot().countdowns.phase, 2);
    assert.equal(fixture.intervals.size, 1);
  });
});

describe('Next Speaking player integration', () => {
  test('bridge is mounted before recorder/submission/full-test and boot waits for it', () => {
    const player = PAGE.indexOf('<PracticePlayerBridge />');
    assert.ok(player !== -1);
    assert.ok(player < PAGE.indexOf('<PracticeRecorderBridge />'));
    assert.ok(player < PAGE.indexOf('<PracticeSubmissionBridge />'));
    assert.ok(player < PAGE.indexOf('<PracticeFullTestBridge />'));
    assert.match(BOOT, /PracticePlayer\?\.showState/);
  });

  test('bridge owns lifecycle and asks PracticeApp to release legacy references first', () => {
    assert.match(BRIDGE, /installPracticePlayerController\(window as any\)/);
    assert.match(BRIDGE, /setController\(installation\.controller\)/);
    assert.match(BRIDGE, /return installation\.cleanup/);
    assert.match(BRIDGE, /controller \|\| INERT_PLAYER_STATE/);
  });

  test('practice delegates state, timers, listeners, speech and blob URLs to native player', () => {
    assert.match(PRACTICE, /PracticePlayer/);
    assert.match(PRACTICE, /nativePlayer\.showState/);
    assert.match(PRACTICE, /nativePlayer\.startCountdown/);
    assert.match(PRACTICE, /nativePlayer\.listen/);
    assert.match(PRACTICE, /nativePlayer\.createObjectUrl/);
    assert.match(PRACTICE, /nativePlayer\.cancelSpeech/);
    assert.match(PRACTICE, /controller\.updateView/);
    assert.match(PRACTICE, /_updateNativeView\('header'/);
    assert.match(PRACTICE, /_updateNativeView\('prep'/);
    assert.match(PRACTICE, /_updateNativeView\('recording'/);
    assert.match(PRACTICE, /_updateNativeView\('processing'/);
    assert.match(PRACTICE, /destroy:/);
  });

  test('practice has no timer, listener or object-URL escape hatch outside managed helpers', () => {
    const helperStart = PRACTICE.indexOf('function _startManagedInterval');
    const helperEnd = PRACTICE.indexOf('// ── Top-level state management', helperStart);
    const helperBlock = PRACTICE.slice(helperStart, helperEnd);
    const rawEffects = [
      /\bsetInterval\(/g,
      /\bsetTimeout\(/g,
      /\bclearInterval\(/g,
      /\bclearTimeout\(/g,
      /\.addEventListener\(/g,
      /URL\.createObjectURL\(/g,
      /URL\.revokeObjectURL\(/g,
    ];
    for (const pattern of rawEffects) {
      const all = [...PRACTICE.matchAll(pattern)].length;
      const managedFallbacks = [...helperBlock.matchAll(pattern)].length;
      assert.equal(all, managedFallbacks, `${pattern} escaped the player effect registry`);
    }
  });

  test('legacy async work is generation-gated and cannot restart TTS after unmount', () => {
    assert.match(PRACTICE, /function _playTtsBlob[\s\S]{0,160}!_playerActive/);
    assert.match(
      PRACTICE,
      /function _ttsAI\([\s\S]*?\.catch\(function \(err\) \{\s*if \(!_playerActive \|\| gen !== _ttsGeneration\) return;/,
    );
    assert.match(
      PRACTICE,
      /function _fallback\(fromIdx\) \{\s*if \(usedFallback \|\| !_playerActive \|\| gen !== _ttsGeneration\) return;/,
    );
    assert.match(
      PRACTICE,
      /function _ttsSequence[\s\S]{0,500}sequenceGeneration !== _browserTtsGeneration/,
    );
    assert.match(PRACTICE, /processingRun !== _processingRun/);
    assert.match(PRACTICE, /reviewRun !== _sheetReviewRun/);
  });

  test('a stale single-audio play rejection cannot stop the replacement audio', async () => {
    const start = PRACTICE.indexOf('  function _stopAITts() {');
    const end = PRACTICE.indexOf('  // Speak text using the backend /tts endpoint', start);
    const instances = [];
    const fallbacks = [];
    class FakeAudio {
      constructor(url) {
        this.url = url;
        this.playDeferred = deferred();
        this.pauseCount = 0;
        instances.push(this);
      }
      play() { return this.playDeferred.promise; }
      pause() { this.pauseCount += 1; }
      removeAttribute() {}
    }
    const run = new Function('Audio', 'fallbacks', `
      var _ttsAudio = null, _ttsAudioUrlKey = null, _ttsAudioUrl = null;
      var _playerActive = true, _ttsGeneration = 0, nextUrl = 0;
      function _createManagedObjectUrl() { nextUrl += 1; return 'blob:' + nextUrl; }
      function _revokeManagedObjectUrl() {}
      function _tts(text) { fallbacks.push(text); }
      ${PRACTICE.slice(start, end)}
      return {
        start: function (text) {
          _stopAITts();
          var gen = ++_ttsGeneration;
          _playTtsBlob({}, text, gen);
        },
        current: function () { return _ttsAudio; },
      };
    `)(FakeAudio, fallbacks);

    run.start('old');
    run.start('new');
    assert.equal(instances[0].pauseCount, 1, 'replacement should stop the old audio once');
    instances[0].playDeferred.reject(new Error('old play rejected late'));
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(run.current(), instances[1]);
    assert.equal(instances[1].pauseCount, 0);
    assert.deepEqual(fallbacks, []);
  });

  test('/tts requests carry the active session id and optional question id so class assignments and DB lookup are admitted', () => {
    const start = PRACTICE.indexOf('  function _ttsRequestBody(text, questionId) {');
    const end = PRACTICE.indexOf('\n  }\n', start) + 4;
    assert.ok(start > 0, '_ttsRequestBody must exist');
    const make = new Function('_sessionId', `${PRACTICE.slice(start, end)}; return _ttsRequestBody;`);
    assert.deepEqual(JSON.parse(make('sid-1')('Hello')), {
      text: 'Hello', voice: 'nova', session_id: 'sid-1',
    });
    assert.deepEqual(JSON.parse(make('sid-1')('Hello', 'qid-1')), {
      text: 'Hello', voice: 'nova', question_id: 'qid-1', session_id: 'sid-1',
    });
    assert.deepEqual(JSON.parse(make(null)('Hello')), { text: 'Hello', voice: 'nova' });
    const ttsFetches = PRACTICE.match(/fetch\(base \+ '\/tts', \{[\s\S]*?\}\)/g) || [];
    assert.equal(ttsFetches.length, 2);
    for (const call of ttsFetches) assert.match(call, /body: _ttsRequestBody\(/);
  });

  test('a stale sequence play rejection cannot stop the replacement sequence', async () => {
    const start = PRACTICE.indexOf('  function _stopAITts() {');
    const end = PRACTICE.indexOf('  // ── END AI TTS', start);
    const instances = [];
    const fallbacks = [];
    class FakeAudio {
      constructor(url) {
        this.url = url;
        this.playDeferred = deferred();
        this.pauseCount = 0;
        instances.push(this);
      }
      play() { return this.playDeferred.promise; }
      pause() { this.pauseCount += 1; }
      removeAttribute() {}
    }
    const fakeFetch = async () => ({ ok: true, blob: async () => ({}) });
    const run = new Function('Audio', 'fetch', 'fallbacks', `
      var _ttsAudio = null, _ttsAudioUrlKey = null, _ttsAudioUrl = null;
      var _playerActive = true, _ttsGeneration = 0, nextUrl = 0;
      var _userHasInteracted = true, _ttsCache = new Map();
      var window = { api: { base: '' } };
      function _createManagedObjectUrl() { nextUrl += 1; return 'blob:' + nextUrl; }
      function _revokeManagedObjectUrl() {}
      function _tts() {}
      function _ttsSequence(segments) { fallbacks.push(segments); }
      function _ttsAuthHeaders() { return Promise.resolve({}); }
      function _ttsRequestBody(text) { return JSON.stringify({ text: text }); }
      function _cancelSpeech() {}
      function _startManagedTimeout() {}
      ${PRACTICE.slice(start, end)}
      return {
        sequence: _ttsAISequence,
        current: function () { return _ttsAudio; },
      };
    `)(FakeAudio, fakeFetch, fallbacks);

    run.sequence(['old'], 1);
    await flushUntil(() => instances.length === 1);
    run.sequence(['new'], 1);
    await flushUntil(() => instances.length === 2);
    assert.equal(instances[0].pauseCount, 1, 'replacement should stop the old sequence once');
    instances[0].playDeferred.reject(new Error('old sequence rejected late'));
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(run.current(), instances[1]);
    assert.equal(instances[1].pauseCount, 0);
    assert.deepEqual(fallbacks, []);
  });
});
