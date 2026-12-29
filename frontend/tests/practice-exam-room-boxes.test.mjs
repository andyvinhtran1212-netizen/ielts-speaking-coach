// EXAMSPEAK-0072 FR-006, FR-007, FR-008, FR-010, FR-012 (G08-T19): with the
// exam room on, practice.js asks in the page (`view.dialog`) before dropping a
// take, leaving with unsent work or submitting over failed re-records, and keeps
// a 401 in the page. With the flag off every path is the old one, confirm and
// all. The slices of practice.js run for real in a sandbox.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const JS = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'public', 'js', 'practice.js'), 'utf8');

function slice(from, to) {
  const start = JS.indexOf(from);
  const end = JS.indexOf(to, start + 1);
  assert.ok(start !== -1 && end > start, `practice.js slice ${from}`);
  return JS.slice(start, end);
}

const ROOM = slice('  // ── Exam room (EXAMSPEAK-0072)', '  function _hasUnsentWork() {');
const LEAVE = slice('  function _hasUnsentWork() {', '  function _startManagedInterval(');
const RESET = slice('  function resetRecording() {', '  function _resetRecorder() {');
const P2_DISCARD = slice('  function discardP2SubmissionRetry() {', '  function startP2Prep() {');
const SUBMIT = slice('  async function _sheetSubmit() {', '  function nextQuestion() {');
const COMPLETE = slice('  async function _completeSpeakingSession(sessionId, keepRedirect) {', '  function _normalizeSubmissionResult(');

function sandbox({ on, blob = null, slots = null, complete = async () => ({}), native = null, confirm = () => true, fullTest = undefined }) {
  const log = [];
  const views = [];
  const timeouts = [];
  const env = {
    navigator: {},
    MediaRecorder: function () {},
    window: { confirm: (m) => { log.push(['confirm', m]); return confirm(); }, location: { assign: (u) => log.push(['assign', u]) }, PracticeFullTest: fullTest },
    _updateNativeView: (section, patch) => { views.push([section, patch]); return true; },
    _getNativeRecorder: () => null,
    _getNativeSubmission: () => native,
    _startManagedInterval: () => 'id',
    _startManagedTimeout: (key, fn, ms) => { timeouts.push({ key, fn, ms }); return key; },
    _clearManagedEffect: () => true,
    _resetRecorder: () => log.push(['reset']),
    _clearRecError: () => {},
    _showRecSub: (s) => log.push(['sub', s]),
    _clearP2SubmissionRetry: () => log.push(['p2-clear']),
    _showP2Cue: () => log.push(['p2-cue']),
    _releaseRecorderResources: () => log.push(['release']),
    _navigateTo: (u) => log.push(['navigate', u]),
    _sheetRetrySubmission: (i) => log.push(['retry', i]),
    _completeSpeakingSession: (id) => { log.push(['complete', id]); return complete(id); },
    _singleSessionResultUrl: (id) => `/result?id=${id}`,
    $: () => null,
  };
  const api = new Function(...Object.keys(env), `
    var _examRoomMode = ${on ? 'true' : 'false'}; var _roomWriteRight = true;
    var _roomMicState = 'unknown', _ROOM_LEVEL_MS = 200, _roomLevelTimer = null;
    var _roomDialogKind = null, _roomLeaveHref = '', _roomLeaving = false, _roomConfirmed = false;
    var _ROOM_LEAVE_RESET_MS = 4000;
    var _playerGeneration = 1, _playerActive = true, _sessionId = 'sess';
    var _navigate = function () {};
    var _recSubState = 'idle', _recordingDirty = false, _p2EarlyStopDialogOpen = false;
    var _currentState = 'prep', _recorder = null;
    var _recordedBlob = ${blob ? 'new Object()' : 'null'};
    var _sheet = ${slots ? JSON.stringify({ slots }) : 'null'};
    var _sheetSubmitting = false;
    ${ROOM}
    ${LEAVE}
    ${RESET}
    ${P2_DISCARD}
    ${SUBMIT}
    return {
      resetRecording, discardP2SubmissionRetry, confirmRerecord, requestLeave, confirmLeave,
      leaveConfirmed, confirmSubmitWithUnsent, canLeave: _canLeave, hasUnsent: _hasUnsentWork,
      submit: _sheetSubmit, expired: _roomExpired, sessionBack: _roomSessionBack,
      dirty: (v) => { _recordingDirty = v; },
      newGeneration: () => { _playerGeneration += 1; },
    };
  `)(...Object.values(env));
  const dialogs = () => views.filter(([s]) => s === 'dialog').map(([, p]) => p);
  return { api, log, views, dialogs, timeouts };
}

const failedRerecord = [{ state: 'saved', retryBlob: {}, retryHadWork: 'saved' }, { state: 'saved', retryBlob: null }];

describe('flag off: every path is the old one', () => {
  test('"Ghi lại" drops the take at once and draws no box', () => {
    const { api, log, views } = sandbox({ on: false, blob: true });
    api.resetRecording();
    assert.deepEqual(log, [['reset'], ['sub', 'idle']]);
    assert.deepEqual(views, []);
  });

  test('leaving with unsent work still asks window.confirm', () => {
    const { api, log, views } = sandbox({ on: false });
    api.dirty(true);
    assert.equal(api.canLeave('/speaking'), true);
    assert.equal(log[0][0], 'confirm');
    assert.deepEqual(views, []);
    assert.equal(api.requestLeave('/speaking'), true, 'room commands do nothing');
    assert.equal(api.confirmLeave(true, '/x'), false);
  });

  test('submit over a failed re-record still asks window.confirm', async () => {
    const { api, log, views } = sandbox({ on: false, slots: failedRerecord });
    await api.submit();
    assert.equal(log[0][0], 'confirm');
    assert.deepEqual(log.slice(1), [['release'], ['complete', 'sess'], ['navigate', '/result?id=sess']]);
    assert.ok(!views.some(([s]) => s === 'dialog'));
  });

  test('flag off guards Full Test upload debt on in-page exit too (mục 543 / D-634)', () => {
    const busy = sandbox({ on: false, confirm: () => false, fullTest: { getSnapshot: () => ({ pendingCount: 0, retryCount: 1 }) } });
    assert.equal(busy.api.hasUnsent(), true);
    assert.equal(busy.api.canLeave('/speaking'), false);
    assert.equal(busy.log[0][0], 'confirm');

    const done = sandbox({ on: false, fullTest: { getSnapshot: () => ({ pendingCount: 0, retryCount: 0 }), hasUnsavedAudio: () => false } });
    assert.equal(done.api.hasUnsent(), false);
    assert.equal(done.api.canLeave('/result'), true);
    assert.deepEqual(done.log, []);
  });

  test('complete is called exactly as before (no options)', async () => {
    const calls = [];
    const native = { submit() {}, destroy() {}, complete: (...args) => { calls.push(args); return 'ok'; } };
    const run = (on) => new Function('_getNativeSubmission', 'window', `var _examRoomMode = ${on}; ${COMPLETE}; return _completeSpeakingSession;`)(() => native, {});
    await run(false)('s1');
    await run(true)('s2');
    // The full test completes its parts after it has moved on: no box can show, keep the old bounce.
    await run(true)('s3', true);
    assert.deepEqual(calls, [['s1'], ['s2', { noRedirect: true }], ['s3']]);
  });
});

describe('flag on: "Ghi lại" asks first (FR-006)', () => {
  test('an unsent take opens the box and keeps the take', () => {
    const { api, log, dialogs } = sandbox({ on: true, blob: true });
    api.resetRecording();
    assert.deepEqual(log, []);
    assert.deepEqual(dialogs(), [{ kind: 'rerecord', unsent: 1 }]);
    api.confirmRerecord(false);
    assert.deepEqual(log, [], '"Giữ bản ghi" keeps it');
    assert.deepEqual(dialogs().at(-1), { kind: null, unsent: 0 });
  });

  test('"Xoá và ghi lại" drops it once', () => {
    const { api, log } = sandbox({ on: true, blob: true });
    api.resetRecording();
    api.confirmRerecord(true);
    assert.deepEqual(log, [['reset'], ['sub', 'idle']]);
  });

  test('no take: no box', () => {
    const { api, log, dialogs } = sandbox({ on: true, blob: false });
    api.resetRecording();
    assert.deepEqual(dialogs(), []);
    assert.deepEqual(log, [['reset'], ['sub', 'idle']]);
  });

  test('Part 2 "Ghi lại" on a failed send asks the same way', () => {
    const { api, log, dialogs } = sandbox({ on: true, blob: true });
    api.discardP2SubmissionRetry();
    assert.deepEqual(dialogs(), [{ kind: 'rerecord-part2', unsent: 1 }]);
    api.confirmRerecord(true);
    assert.deepEqual(log, [['p2-clear'], ['reset'], ['p2-cue']]);
  });
});

describe('flag on: leaving (FR-007, FR-012)', () => {
  test('a link with unsent work opens the box; never window.confirm', () => {
    const { api, log, dialogs } = sandbox({ on: true });
    api.dirty(true);
    assert.equal(api.canLeave('/speaking'), false);
    assert.deepEqual(dialogs(), [{ kind: 'leave', unsent: 1 }]);
    assert.ok(!log.some(([k]) => k === 'confirm'));
  });

  test('"Ở lại" keeps the page and the take', () => {
    const { api, log } = sandbox({ on: true });
    api.dirty(true);
    api.requestLeave('/speaking');
    assert.equal(api.confirmLeave(false), false);
    assert.deepEqual(log, []);
    assert.equal(api.hasUnsent(), true);
  });

  test('"Bỏ bản ghi và thoát" navigates by code to where the learner was going', () => {
    const { api, log } = sandbox({ on: true });
    api.dirty(true);
    api.requestLeave('/speaking?tab=1');
    assert.equal(api.confirmLeave(true), true);
    assert.deepEqual(log, [['release'], ['navigate', '/speaking?tab=1']]);
    assert.equal(api.hasUnsent(), false, 'no browser beforeunload prompt after the choice');
    assert.equal(api.leaveConfirmed(), true);
  });

  test('a navigation that never leaves guards the page again (CR #2615 nit 2)', () => {
    const { api, timeouts } = sandbox({ on: true });
    api.dirty(true);
    api.requestLeave('/speaking');
    api.confirmLeave(true);
    assert.equal(api.hasUnsent(), false);
    assert.equal(timeouts.length, 1);
    assert.equal(timeouts[0].ms, 4000);
    timeouts[0].fn();
    assert.equal(api.hasUnsent(), true, 'still on the page: the unsent take is guarded again');
    assert.equal(api.leaveConfirmed(), false);
  });

  test('after a real exit (new player generation) the reset does nothing', () => {
    const { api, timeouts } = sandbox({ on: true });
    api.dirty(true);
    api.confirmLeave(true, '/speaking');
    api.newGeneration();
    timeouts[0].fn();
    assert.equal(api.leaveConfirmed(), true);
  });

  test('"‹ Thoát" (no place) drops the takes and leaves the navigation to the bar', () => {
    const { api, log } = sandbox({ on: true });
    api.dirty(true);
    api.confirmLeave(true);
    assert.deepEqual(log, [['release']]);
  });

  test('a Full Test answer whose upload failed counts as unsent (CR #2626, Codex P1)', () => {
    // _showPrep() has already cleared the recorder for the next question; the
    // only copy of the earlier answer is in the Full Test upload queue.
    const fullTest = { getSnapshot: () => ({ pendingCount: 0, retryCount: 1 }), hasUnsavedAudio: () => true };
    const { api, log, dialogs } = sandbox({ on: true, fullTest });
    assert.equal(api.hasUnsent(), true, '"‹ Thoát" asks through hasUnsavedWork');
    assert.equal(api.canLeave('/speaking'), false);
    assert.deepEqual(dialogs(), [{ kind: 'leave', unsent: 1 }]);
    assert.ok(!log.some(([k]) => k === 'confirm'));
  });

  test('an upload still in flight counts too; a confirmed queue does not', () => {
    const busy = sandbox({ on: true, fullTest: { getSnapshot: () => ({ pendingCount: 2, retryCount: 0 }) } });
    busy.api.dirty(true);
    busy.api.requestLeave('/speaking');
    assert.deepEqual(busy.dialogs(), [{ kind: 'leave', unsent: 3 }]);
    const done = sandbox({ on: true, fullTest: { getSnapshot: () => ({ pendingCount: 0, retryCount: 0 }), hasUnsavedAudio: () => false } });
    assert.equal(done.api.hasUnsent(), false);
  });

  test('nothing unsent: leave at once', () => {
    const { api, dialogs } = sandbox({ on: true });
    assert.equal(api.canLeave('/speaking'), true);
    assert.equal(api.requestLeave('/speaking'), true);
    assert.deepEqual(dialogs(), []);
  });
});

describe('flag on: submit with failed re-records (FR-008)', () => {
  test('Nộp opens the box with the count, and nothing is completed yet', async () => {
    const { api, log, dialogs } = sandbox({ on: true, slots: failedRerecord });
    await api.submit();
    assert.deepEqual(dialogs(), [{ kind: 'submit', unsent: 1 }]);
    assert.deepEqual(log, []);
  });

  test('"Gửi lại bản ghi" re-sends each unsent slot', async () => {
    const { api, log } = sandbox({ on: true, slots: failedRerecord });
    await api.submit();
    api.confirmSubmitWithUnsent('retry');
    assert.deepEqual(log, [['retry', 0]]);
  });

  test('"Vẫn nộp" completes with the saved answers', async () => {
    const { api, log } = sandbox({ on: true, slots: failedRerecord });
    await api.submit();
    await api.confirmSubmitWithUnsent('submit');
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(log, [['release'], ['complete', 'sess'], ['navigate', '/result?id=sess']]);
  });

  test('closing the box submits nothing', async () => {
    const { api, log } = sandbox({ on: true, slots: failedRerecord });
    await api.submit();
    api.confirmSubmitWithUnsent(false);
    assert.deepEqual(log, []);
  });
});

const FINISH = slice('  async function finishSession() {', '  function destroy() {');

describe('flag on: 401 stays in the page (FR-010)', () => {
  function finishSandbox(on, error) {
    const log = [];
    const views = [];
    const fn = new Function('_updateNativeView', '_navigateTo', '_releaseRecorderResources', '_revokeManagedObjectUrl',
      '_completeSpeakingSession', '_singleSessionResultUrl', 'console', `
      var _examRoomMode = ${on}, _roomMicState = 'unknown', _ROOM_LEVEL_MS = 200, _roomLevelTimer = null, _roomWriteRight = true;
      var _roomDialogKind = null, _roomLeaveHref = '', _roomLeaving = false, _roomConfirmed = false, _ROOM_LEAVE_RESET_MS = 4000;
      var _playerGeneration = 1, _playerActive = true, _sessionId = 'sess', _feedbackAudioUrl = null, _feedbackAudioIsBlob = false;
      var _recSubState = 'idle', _recordingDirty = false, _currentState = 'completion', _p2EarlyStopDialogOpen = false, _sheet = null, _ftAllSessionIds = [], _testMode = null;
      var _p2PrepTimerId = null, _p2SpeakTimerId = null, window = {};
      function _stopAITts() {} function _cancelSpeech() {} function _stopWaveform() {} function _stopP2Timers() {}
      function $() { return null; } function _clearManagedEffect() {} function _showRecError() {}
      function _startManagedTimeout() {} function _getNativeRecorder() { return null; }
      ${ROOM}
      ${FINISH}
      return finishSession;
    `)((s, p) => { views.push([s, p]); return true; }, (u) => log.push(['navigate', u]), () => {}, () => {},
      async () => { throw error; }, (id) => `/result?id=${id}`, { warn() {} });
    return { finish: fn, log, views };
  }

  test('finishSession signed out in the room: the box, not a result page (CR #2615 nit 1)', async () => {
    const e = Object.assign(new Error('x'), { status: 401 });
    const { finish, log, views } = finishSandbox(true, e);
    await finish();
    assert.deepEqual(log, []);
    assert.deepEqual(views.filter(([s]) => s === 'dialog').map(([, p]) => p), [{ kind: 'expired', unsent: 0 }]);
  });

  test('finishSession: other failures and the flag-off page go to the result as before', async () => {
    const e500 = Object.assign(new Error('x'), { status: 500 });
    const a = finishSandbox(true, e500);
    await a.finish();
    assert.deepEqual(a.log, [['navigate', '/result?id=sess']]);
    const b = finishSandbox(false, Object.assign(new Error('x'), { status: 401 }));
    await b.finish();
    assert.deepEqual(b.log, [['navigate', '/result?id=sess']]);
  });

  test('complete answers 401: the sign-in box opens, nothing navigates', async () => {
    const complete = async () => { const e = new Error('x'); e.status = 401; throw e; };
    const { api, log, dialogs } = sandbox({ on: true, slots: [{ state: 'saved', retryBlob: null }], complete });
    await api.submit();
    assert.deepEqual(dialogs(), [{ kind: 'expired', unsent: 0 }]);
    assert.ok(!log.some(([k]) => k === 'navigate' || k === 'assign'));
  });

  test('upload auth_required with an unsent take: the box only stays; no same-tab sign-in, the take is kept (FR-010)', () => {
    const { api, log, dialogs } = sandbox({ on: true });
    api.dirty(true);
    assert.equal(api.expired({ code: 'auth_required' }), true);
    assert.deepEqual(dialogs(), [{ kind: 'expired', unsent: 1 }]);
    assert.equal(api.confirmLeave(true, '/login?next=%2Fpractice%2Fsession'), false);
    assert.deepEqual(log, [], 'no release, no navigation');
    assert.equal(api.hasUnsent(), true, 'the take is still in the page');
  });

  test('signed out over a failed re-record: Nộp reopens the sign-in box instead of submitting', async () => {
    const { api, log, dialogs } = sandbox({ on: true, slots: failedRerecord });
    assert.equal(api.expired({ status: 401 }), true);
    await api.submit();
    assert.deepEqual(dialogs(), [{ kind: 'expired', unsent: 1 }, { kind: 'expired', unsent: 1 }]);
    assert.ok(!log.some(([k]) => k === 'complete' || k === 'navigate' || k === 'assign'));
  });

  test('401 then a retry that fails with 5xx or the network: the take stays and Nộp stays locked (CR #2615)', async () => {
    const { api, log, dialogs } = sandbox({ on: true, slots: failedRerecord });
    api.expired({ status: 401 });
    assert.equal(api.expired({ status: 500 }), false);
    assert.equal(api.expired({ status: 503 }), false);
    assert.equal(api.expired(new Error('Failed to fetch')), false);
    await api.submit();
    assert.deepEqual(dialogs().map((d) => d.kind), ['expired', 'expired'], 'never the "Vẫn nộp" box');
    assert.ok(!log.some(([k]) => k === 'complete' || k === 'navigate' || k === 'assign'));
    assert.equal(api.hasUnsent(), true);
  });

  test('401 then signing in on another tab and a retry that sends: Nộp opens again (CR #2615)', async () => {
    const { api, dialogs } = sandbox({ on: true, slots: failedRerecord });
    api.expired({ status: 401 });
    api.sessionBack();
    await api.submit();
    assert.deepEqual(dialogs().map((d) => d.kind), ['expired', 'submit']);
  });

  test('with nothing unsent a 401 still offers same-tab sign-in', () => {
    const { api, log } = sandbox({ on: true });
    assert.equal(api.expired({ status: 401 }), true);
    assert.equal(api.confirmLeave(true, '/login?next=%2Fpractice%2Fsession'), true);
    assert.deepEqual(log, [['release'], ['assign', '/login?next=%2Fpractice%2Fsession']]);
  });

  test('other errors do not open it; flag off never does', () => {
    assert.equal(sandbox({ on: true }).api.expired({ status: 500 }), false);
    assert.equal(sandbox({ on: false }).api.expired({ status: 401 }), false);
  });
});

test('no window.confirm, alert or prompt is reached in the room branch of these paths (FR-012)', () => {
  // The only confirm calls left are behind `_examRoomMode` being false.
  for (const [name, body] of [['_canLeave', LEAVE], ['_sheetSubmit', SUBMIT]]) {
    const at = body.indexOf('window.confirm(');
    const guard = name === '_canLeave' ? 'if (_examRoomMode) return requestLeave(href);' : 'if (unsent && !_examRoomMode) {';
    assert.ok(body.indexOf(guard) !== -1 && body.indexOf(guard) < at, `${name}: confirm only after the room guard`);
  }
});

test('the full-test bridge lets the room\'s "leave" choice through without a browser prompt (FR-007)', () => {
  const bridge = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'app', '(authed-practice)', 'practice', 'session', 'practice-full-test-bridge.tsx'), 'utf8');
  const guard = bridge.indexOf('const warnBeforeUnload');
  assert.ok(guard !== -1);
  assert.match(bridge.slice(guard, guard + 400), /PracticeApp\?\.leaveConfirmed\?\.\(\) === true\) return;/);
});

describe('FR-010: 401 on a re-record, sign in on another tab, "Gửi lại bản ghi" sends the same take (CR #2615)', () => {
  const ROOM_BLOCK = slice('  // ── Exam room (EXAMSPEAK-0072)', '  function _hasUnsentWork() {');
  const BLOB = slice('  function _sheetRetrySubmission(i) {', '  function _sheetAudioTooShort(');
  const SUBMIT_FN = slice('  async function _sheetSubmit() {', '  function nextQuestion() {');

  function room(answers) {
    const sent = [];
    const views = [];
    const log = [];
    const env = {
      _updateNativeView: (s, p) => { views.push([s, p]); return true; },
      _renderSheet: () => {},
      _sheetCheckLength: () => false,
      _submitGradingEager: (sid, qid, blob) => {
        sent.push(blob);
        const next = answers.shift();
        return next instanceof Error ? Promise.reject(next) : Promise.resolve(next);
      },
      _releaseRecorderResources: () => log.push(['release']),
      _completeSpeakingSession: async (id) => { log.push(['complete', id]); },
      _navigateTo: (u) => log.push(['navigate', u]),
      _singleSessionResultUrl: (id) => `/result?id=${id}`,
      _startManagedTimeout: () => 'k',
      _clearManagedEffect: () => true,
      _sheetAudioTooShort: () => {},
      window: { location: { assign: (u) => log.push(['assign', u]) } },
      $: () => null,
      console: { warn() {} },
    };
    const take = { id: 'new-take' };
    const api = new Function(...Object.keys(env), `
      var _examRoomMode = true, _roomMicState = 'unknown', _ROOM_LEVEL_MS = 200, _roomLevelTimer = null, _roomWriteRight = true;
      var _roomDialogKind = null, _roomLeaveHref = '', _roomLeaving = false, _roomConfirmed = false;
      var _ROOM_LEAVE_RESET_MS = 4000, _playerGeneration = 1, _playerActive = true, _sessionId = 'sess';
      var _navigate = function () {}, _recordingDirty = false, _recordedBlob = null, _sheetSubmitting = false, _recSubState = 'idle', _currentState = 'sheet', _p2EarlyStopDialogOpen = false;
      var _sheet = { slots: [{ state: 'saved', q: { id: 'q1' }, resp: { id: 'r-old' } }] };
      ${ROOM_BLOCK}
      function _hasUnsentWork() { return _roomUnsentCount() > 0; }
      ${BLOB}
      ${SUBMIT_FN}
      return {
        rerecord: (blob) => _sheetSubmitBlob(_sheet.slots[0], blob, 'saved', 12),
        retry: () => _sheetRetrySubmission(0),
        submit: _sheetSubmit,
        slot: () => _sheet.slots[0],
      };
    `)(...Object.values(env));
    const dialogs = () => views.filter(([s]) => s === 'dialog').map(([, p]) => p && p.kind);
    return { api, sent, log, dialogs, take };
  }
  const tick = () => new Promise((r) => setTimeout(r, 0));

  test('a 5xx retry keeps the take and Nộp locked; the next retry that sends unlocks it, same take, no reload', async () => {
    const e401 = Object.assign(new Error('x'), { status: 401 });
    const e500 = Object.assign(new Error('x'), { status: 500 });
    const { api, sent, log, dialogs, take } = room([e401, e500, { overall_band: 6 }]);
    api.rerecord(take);
    await tick(); await tick();
    assert.equal(api.slot().retryBlob, take, 'the 401 keeps the take in the page');
    await api.submit();
    assert.deepEqual(dialogs(), ['expired', 'expired'], 'Nộp reopens the sign-in box, never "Vẫn nộp"');

    api.retry();                     // still signed out on the server side: 500
    await tick(); await tick();
    assert.equal(api.slot().retryBlob, take);
    await api.submit();
    assert.deepEqual(dialogs(), ['expired', 'expired', 'expired']);

    api.retry();                     // signed in on another tab: the same take is sent
    await tick(); await tick();
    assert.deepEqual(sent, [take, take, take]);
    assert.equal(api.slot().state, 'saved');
    assert.equal(api.slot().retryBlob, null);
    await api.submit();
    assert.deepEqual(log.map(([k]) => k), ['release', 'complete', 'navigate']);
    assert.ok(!log.some(([k]) => k === 'assign'), 'no page load at any point');
  });
});
