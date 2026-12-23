// SPK-FULLTEST-FALSE-UNSENT-1 (#543 / D-634): behavioral tests covering both
// in-page link exit (`PracticeApp.canLeave`) and tab close (`beforeunload`)
// on the flag-off Full Test player (zero source-reading regexes).
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const PRACTICE_SRC = readFileSync(
  join(dirname(fileURLToPath(import.meta.url)), '..', 'public', 'js', 'practice.js'),
  'utf8',
);

function createFullTestHarness({ pendingCount = 0, retryCount = 0, confirmResult = false } = {}) {
  const confirms = [];
  const submitted = [];
  let advanced = 0;

  const fullTest = {
    getSnapshot: () => ({ pendingCount, retryCount, rejectedCount: 0 }),
    hasUnsavedAudio: () => pendingCount > 0 || retryCount > 0,
    restore: () => {},
    replaceChain: () => {},
    replaceChainIfCurrent: () => true,
    finalizeFullTest: async () => ({ accepted: true }),
    submitAnswer: async (req) => {
      submitted.push(req);
      return { ok: true };
    },
  };

  const makeEl = () => ({
    style: {},
    className: '',
    textContent: '',
    disabled: false,
    value: '',
    innerHTML: '',
    dataset: {},
    hidden: false,
    classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
    setAttribute() {},
    getAttribute() { return null; },
    removeAttribute() {},
    appendChild() {},
    insertBefore() {},
    removeChild() {},
    addEventListener() {},
    removeEventListener() {},
    querySelector() { return null; },
    querySelectorAll() { return []; },
    closest() { return null; },
    focus() {},
  });

  const windowObj = {
    PracticeFullTest: fullTest,
    PracticeSubmission: { ownerId: 'u1', submit: (req) => fullTest.submitAnswer(req) },
    location: {
      href: 'https://app.invalid/practice/session?session_id=p3',
      pathname: '/practice/session',
      search: '?session_id=p3',
      replace() {},
      assign() {},
    },
    history: { replaceState() {} },
    sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    navigator: { mediaDevices: null, onLine: true },
    confirm(msg) {
      confirms.push(msg);
      return confirmResult;
    },
    PracticePlayer: {
      showState() { return true; },
      clearEffect() { return true; },
      startInterval() { return 1; },
      startTimeout() { return 1; },
      startCountdown() {},
      listen() {},
      createObjectUrl() { return 'blob:fake'; },
      revokeObjectUrl() {},
      cancelSpeech() {},
      updateView() { return true; },
      getViewSnapshot() { return {}; },
    },
  };
  windowObj.window = windowObj;
  windowObj.globalThis = windowObj;

  const context = vm.createContext({
    window: windowObj,
    document: {
      getElementById: () => makeEl(),
      createElement: () => makeEl(),
      querySelector: () => null,
      querySelectorAll: () => [],
      addEventListener() {},
      removeEventListener() {},
      body: makeEl(),
      documentElement: makeEl(),
    },
    sessionStorage: windowObj.sessionStorage,
    localStorage: windowObj.localStorage,
    history: windowObj.history,
    location: windowObj.location,
    navigator: windowObj.navigator,
    console,
    setTimeout: () => 1,
    clearTimeout: () => {},
    setInterval: () => 1,
    clearInterval: () => {},
    Promise,
    JSON,
    Object,
    Array,
    Map,
    Set,
    Error,
    Math,
    Date,
    Number,
    String,
    Boolean,
    RegExp,
    encodeURIComponent,
    decodeURIComponent,
    isFinite,
    parseInt,
    parseFloat,
    FormData: class FakeFormData { append() {} },
    URLSearchParams,
  });

  // Expose minimal state setters inside sandbox copy only.
  const injected = PRACTICE_SRC.replace(
    '    submitRecording:      submitRecording,',
    `    __test: {
      setup(opts) {
        _playerActive = true;
        _examRoomMode = false;
        _testMode = opts.testMode;
        _sessionId = opts.sessionId || 'p3';
        _sessionData = { id: _sessionId, part: opts.part || 3, mode: opts.testMode || 'practice' };
        _currentQ = { id: opts.questionId || 'p3-q5' };
        _recordedBlob = { size: 1234 };
        _elapsedSecs = opts.elapsedSecs ?? 40;
        _recordingDirty = true;
        _roomLeaving = false;
        _recSubState = 'recorded';
        _advanceTestMode = function () { opts.onAdvance?.(); };
        _submitGradingEager = opts.onEager || _submitGradingEager;
      },
      isDirty: () => _recordingDirty,
    },
    submitRecording:      submitRecording,`,
  );
  vm.runInContext(injected, context);

  // Mirror practice-full-test-bridge.tsx:82-88 exact beforeunload logic.
  function runBeforeUnload() {
    let prevented = false;
    const event = {
      returnValue: undefined,
      preventDefault() { prevented = true; },
    };
    if (windowObj.PracticeApp?.leaveConfirmed?.() === true) return { prevented, returnValue: event.returnValue };
    if (!fullTest.hasUnsavedAudio() && !windowObj.PracticeApp?.hasUnsavedWork?.()) {
      return { prevented, returnValue: event.returnValue };
    }
    event.preventDefault();
    event.returnValue = '';
    return { prevented, returnValue: event.returnValue };
  }

  return {
    app: windowObj.PracticeApp,
    confirms,
    submitted,
    getAdvanced: () => advanced,
    setQueue(next) {
      pendingCount = next.pendingCount;
      retryCount = next.retryCount;
    },
    setup(opts) {
      windowObj.PracticeApp.__test.setup({
        ...opts,
        onAdvance: () => { advanced += 1; },
      });
    },
    runBeforeUnload,
  };
}

describe('SPK-FULLTEST-FALSE-UNSENT-1 (#543 / D-634)', () => {
  test('Full Test with all answers confirmed on server clears _recordingDirty and leaves without prompt on both paths', () => {
    const h = createFullTestHarness({ pendingCount: 0, retryCount: 0, confirmResult: false });
    h.setup({ testMode: 'test_full', part: 3, questionId: 'p3-q5', elapsedSecs: 40 });

    h.app.submitRecording();
    assert.equal(h.getAdvanced(), 1);
    assert.equal(h.submitted.length, 1);
    assert.equal(h.app.__test.isDirty(), false);
    assert.equal(h.app.hasUnsavedWork(), false);

    // In-page link click (e.g. "Xem kết quả") does not prompt.
    assert.equal(h.app.canLeave('/speaking/full-test/result'), true);
    assert.equal(h.confirms.length, 0);

    // Tab close / refresh (beforeunload) does not prompt.
    const unload = h.runBeforeUnload();
    assert.equal(unload.prevented, false);
  });

  test('Full Test with upload still in flight prompts on BOTH in-page link click and tab close', () => {
    const h = createFullTestHarness({ pendingCount: 1, retryCount: 0, confirmResult: false });
    h.setup({ testMode: 'test_full', part: 3, questionId: 'p3-q5', elapsedSecs: 40 });

    h.app.submitRecording();
    assert.equal(h.app.__test.isDirty(), false);
    assert.equal(h.app.hasUnsavedWork(), true);

    assert.equal(h.app.canLeave('/speaking'), false);
    assert.equal(h.confirms.length, 1);

    const unload = h.runBeforeUnload();
    assert.equal(unload.prevented, true);
    assert.equal(unload.returnValue, '');
  });

  test('Full Test with failed upload waiting for retry prompts on BOTH in-page link click and tab close', () => {
    const h = createFullTestHarness({ pendingCount: 0, retryCount: 1, confirmResult: false });
    h.setup({ testMode: 'test_full', part: 3, questionId: 'p3-q5', elapsedSecs: 40 });

    h.app.submitRecording();
    assert.equal(h.app.__test.isDirty(), false);
    assert.equal(h.app.hasUnsavedWork(), true);

    assert.equal(h.app.canLeave('/speaking'), false);
    assert.equal(h.confirms.length, 1);

    const unload = h.runBeforeUnload();
    assert.equal(unload.prevented, true);
    assert.equal(unload.returnValue, '');
  });

  test('Single-part practice keeps _recordingDirty set until upload completes', () => {
    const h = createFullTestHarness({ pendingCount: 0, retryCount: 0, confirmResult: false });
    h.setup({
      testMode: 'practice',
      part: 3,
      questionId: 'p3-q1',
      elapsedSecs: 40,
      onEager: () => {},
    });

    // Without full-test mode, leaving while dirty still asks.
    assert.equal(h.app.__test.isDirty(), true);
    assert.equal(h.app.canLeave('/speaking'), false);
    assert.equal(h.confirms.length, 1);
  });
});
