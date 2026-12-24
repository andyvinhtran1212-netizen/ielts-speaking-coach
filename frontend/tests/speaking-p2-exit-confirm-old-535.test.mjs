// SPK-P2-EXIT-CONFIRM-OLD-1 (#535 / D-625): behavioral tests on the real
// practice.js IIFE (zero source-reading regexes, TESTPOLICY-0057 compliant).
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

function createPlayerHarness({ examRoomMode = false, confirmResult = false } = {}) {
  const confirms = [];
  const viewDialogs = [];
  const clearedEffects = [];
  const intervals = new Map();
  let nextIntervalId = 1;
  let trackStopped = 0;
  let recorderStopped = 0;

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

  const document = {
    getElementById: () => makeEl(),
    createElement: () => makeEl(),
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener() {},
    removeEventListener() {},
    body: makeEl(),
    documentElement: makeEl(),
  };

  const windowObj = {
    location: {
      href: 'https://app.invalid/practice/session?session_id=s-p2',
      pathname: '/practice/session',
      search: '?session_id=s-p2',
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
      clearEffect(key) {
        clearedEffects.push(key);
        intervals.delete(key);
        return true;
      },
      startInterval(key, fn, ms) {
        const id = nextIntervalId++;
        intervals.set(key, { id, fn, ms });
        return id;
      },
      startTimeout() { return 1; },
      startCountdown() {},
      listen() {},
      createObjectUrl() { return 'blob:fake'; },
      revokeObjectUrl() {},
      cancelSpeech() {},
      updateView(section, patch) {
        if (section === 'dialog') viewDialogs.push(patch);
        return true;
      },
      getViewSnapshot() { return {}; },
    },
  };
  windowObj.window = windowObj;
  windowObj.globalThis = windowObj;

  const context = vm.createContext({
    window: windowObj,
    document,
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
    URLSearchParams,
  });

  // Expose minimal state setter inside the sandbox copy only (never in production code).
  const injected = PRACTICE_SRC.replace(
    '    submitRecording:      submitRecording,',
    `    __test: {
      setup(opts) {
        _playerActive = true;
        _examRoomMode = !!opts.examRoomMode;
        _currentState = opts.state || 'prep';
        _recSubState = opts.recSubState || 'idle';
        _recordingDirty = !!opts.recordingDirty;
        _roomLeaving = false;
        _recorder = opts.recorder || null;
        _stream = opts.micStream || null;
        _p2SpeakTimerId = opts.p2SpeakTimerId || null;
        _sheet = opts.sheet || null;
        _testMode = opts.testMode || null;
      },
      setConfirm(val) { window.confirm = function (msg) { return val(msg); }; },
      state() {
        return {
          currentState: _currentState,
          p2SpeakTimerId: _p2SpeakTimerId,
          recorderState: _recorder ? _recorder.state : null,
        };
      },
    },
    submitRecording:      submitRecording,`,
  );
  vm.runInContext(injected, context);

  const makeActiveRecorder = () => ({
    state: 'recording',
    stop() { recorderStopped += 1; this.state = 'inactive'; },
  });
  const makeMicStream = () => ({
    getTracks: () => [{ stop() { trackStopped += 1; } }],
  });

  if (examRoomMode) {
    windowObj.PracticeApp.__test.setup({ examRoomMode: true });
  }

  return {
    app: windowObj.PracticeApp,
    confirms,
    viewDialogs,
    clearedEffects,
    intervals,
    makeActiveRecorder,
    makeMicStream,
    getRecorderStopped: () => recorderStopped,
    getTrackStopped: () => trackStopped,
    setConfirmResult(val) { confirmResult = val; },
  };
}

describe('SPK-P2-EXIT-CONFIRM-OLD-1 (#535 / D-625)', () => {
  test('flag off, recording Part 2: Stay keeps recording and timer running; Leave proceeds and destroy shuts off mic', () => {
    const h = createPlayerHarness({ confirmResult: false });
    const rec = h.makeActiveRecorder();
    const stream = h.makeMicStream();
    h.app.__test.setup({
      examRoomMode: false,
      state: 'p2c',
      recSubState: 'idle',
      recordingDirty: false,
      recorder: rec,
      micStream: stream,
      p2SpeakTimerId: 77,
    });

    // User clicks back link and cancels (stays).
    assert.equal(h.app.hasUnsavedWork(), true);
    assert.equal(h.app.canLeave('/speaking'), false);
    assert.equal(h.confirms.length, 1);
    assert.equal(
      h.confirms[0],
      'Bạn có bản ghi chưa gửi. Nếu rời bài bây giờ, phần ghi âm này sẽ bị mất. Bạn vẫn muốn rời bài?',
    );
    assert.equal(rec.state, 'recording');
    assert.equal(h.getRecorderStopped(), 0);
    assert.equal(h.getTrackStopped(), 0);
    assert.equal(h.app.__test.state().p2SpeakTimerId, 77);
    assert.equal(h.clearedEffects.includes('p2-speak-countdown'), false);

    // User clicks back link again and confirms (leaves) -> unmount calls destroy().
    h.setConfirmResult(true);
    assert.equal(h.app.canLeave('/speaking'), true);
    assert.equal(h.confirms.length, 2);

    h.app.destroy();
    assert.equal(h.clearedEffects.includes('p2-speak-countdown'), true);
    assert.equal(h.getRecorderStopped(), 1);
    assert.equal(h.getTrackStopped(), 1);
  });

  test('flag off, Part 2 prep (p2b) and post-submit feedback (inactive recorder) leave immediately without confirming', () => {
    const h = createPlayerHarness({ confirmResult: false });

    h.app.__test.setup({
      examRoomMode: false,
      state: 'p2b',
      recSubState: 'idle',
      recordingDirty: false,
      recorder: null,
    });
    assert.equal(h.app.hasUnsavedWork(), false);
    assert.equal(h.app.canLeave('/speaking'), true);

    h.app.__test.setup({
      examRoomMode: false,
      state: 'feedback',
      recSubState: 'idle',
      recordingDirty: false,
      recorder: { state: 'inactive', stop() {} },
    });
    assert.equal(h.app.hasUnsavedWork(), false);
    assert.equal(h.app.canLeave('/speaking'), true);
    assert.equal(h.confirms.length, 0);
  });

  test('flag off, Part 1 / Part 3, class sheet, and Full Test paths remain unchanged', () => {
    const h = createPlayerHarness({ confirmResult: false });

    // Part 1/3 idle -> no prompt.
    h.app.__test.setup({ examRoomMode: false, state: 'prep', recSubState: 'idle', recordingDirty: false });
    assert.equal(h.app.canLeave('/speaking'), true);

    // Part 1/3 recording -> prompts.
    h.app.__test.setup({ examRoomMode: false, state: 'prep', recSubState: 'recording', recordingDirty: false });
    assert.equal(h.app.canLeave('/speaking'), false);
    assert.equal(h.confirms.length, 1);

    // Class sheet with unsent retryBlob -> prompts.
    h.app.__test.setup({
      examRoomMode: false,
      state: 'sheet',
      sheet: { slots: [{ retryBlob: { id: 'b1' } }] },
    });
    assert.equal(h.app.canLeave('/speaking'), false);
    assert.equal(h.confirms.length, 2);

    // Class sheet clean -> no prompt.
    h.app.__test.setup({
      examRoomMode: false,
      state: 'sheet',
      sheet: { slots: [{ retryBlob: null }] },
    });
    assert.equal(h.app.canLeave('/speaking'), true);
    assert.equal(h.confirms.length, 2);

    // Full Test idle with flag off -> no prompt (bridge owns beforeunload).
    h.app.__test.setup({
      examRoomMode: false,
      state: 'prep',
      testMode: 'test_full',
    });
    assert.equal(h.app.canLeave('/speaking'), true);
    assert.equal(h.confirms.length, 2);
  });

  test('flag on, recording Part 2: roomFlush does not double-count and canLeave uses in-page dialog once', async () => {
    const h = createPlayerHarness({ confirmResult: true });
    h.app.__test.setup({
      examRoomMode: true,
      state: 'p2c',
      recSubState: 'idle',
      recordingDirty: false,
      recorder: h.makeActiveRecorder(),
    });

    const flush = await h.app.roomFlush();
    assert.equal(flush.secured, false);
    assert.equal(flush.unsaved, 1);

    assert.equal(h.app.canLeave('/speaking'), false);
    assert.equal(h.confirms.length, 0);
    assert.equal(h.viewDialogs.length, 1);
    assert.equal(h.viewDialogs[0].kind, 'leave');
  });
});
