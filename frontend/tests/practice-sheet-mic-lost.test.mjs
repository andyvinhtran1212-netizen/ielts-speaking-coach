// SPEAKING-SHEET-MIC-LOST-1 (D-256): on the class answer sheet outside the exam
// room, a take cut because the microphone track ended is held on the device,
// not submitted over an answer that is already saved. The real
// _handleRecordedBlob / sheet block / length hint of practice.js run in a
// sandbox with a fake track ({ readyState }), recorder and api (TESTPOLICY-0057:
// behaviour only, no assertions on the source text).
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { PRACTICE_ROOM_OFF } from './practice-room-off.mjs';

const JS = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'public', 'js', 'practice.js'), 'utf8');

function slice(from, to) {
  const a = JS.indexOf(from);
  const b = JS.indexOf(to, a + 1);
  assert.ok(a !== -1 && b > a, `practice.js slice ${from}`);
  return JS.slice(a, b);
}

const HANDLE = slice('  function _handleRecordedBlob(', '  async function _startNativeRecording(');
const HINT = slice('  // Seconds at which the mic was lost', '  function _teardownRecordedPlayback() {');
const SHEET = slice('  async function _sheetToggleRec(', '  /**\n   * Xem lại một câu của phiếu');
const RENDER = slice('  var _SHEET_LABEL = {', '  function _sheetListen(');
const MINIMUMS = JS.match(/var MIN_RECORD_SEC\s*=\s*(\{[^;]+\});/)[1];

const track = (readyState = 'live') => ({ readyState });
const flush = async () => { for (let k = 0; k < 8; k++) await Promise.resolve(); };

function build({ room = false, sheet = true, part = 1, audio = track(), startState = 'idle', submitError = null } = {}) {
  const priorResponse = { id: 'prior-response' };
  const slot = {
    q: { id: 'q1' }, state: startState, band: startState === 'saved' ? 6 : null,
    resp: startState === 'idle' ? null : priorResponse,
  };
  const other = { q: { id: 'q2' }, state: 'idle', band: null, error: null, replays: 0 };
  const sheetState = { slots: [slot, other], recIdx: -1 };
  const eager = [];
  const reports = [];
  const hints = [];
  const recorder = { recorder: { state: 'inactive' }, stream: { getAudioTracks: () => [audio] } };
  const env = {
    _sheet: sheetState,
    _renderSheet: () => {},
    startRecording: async () => true,
    stopRecording: () => {},
    _submitGradingEager: (sid, qid, blob, opts) => {
      eager.push({ sid, qid, blob, opts });
      return submitError ? Promise.reject(submitError) : Promise.resolve({ overall_band: 6 });
    },
    _sessionId: 'sess',
    console,
    window: { api: { get: async () => [] }, scrollTo() {}, aver: { reportError: (...args) => reports.push(args) } },
    $: () => null,
    _testMode: null,
    _showFeedback: () => {},
    _respToFeedbackData: (x) => x,
    _sheetReviewIdx: 0,
    _playerGeneration: 1,
    _playerActive: true,
    _sessionData: { part },
    _updateNativeView: (section, patch) => { hints.push([section, patch]); return true; },
    _getNativeRecorder: () => recorder,
    _stopWaveform: () => {},
    _showRecSub: () => {},
    _renderRecordedPlayback: () => {},
    _sheetActive: () => sheet,
    _resetRecorder: () => {},
  };
  const roomBlock = PRACTICE_ROOM_OFF.replace('var _examRoomMode = false;', `var _examRoomMode = ${room ? 'true' : 'false'};`);
  const body = `
    var MIN_RECORD_SEC = ${MINIMUMS};
    var _elapsedSecs = 0, _recordedBlob = null, _recordingDirty = false, _recSubState = 'idle';
    var _stream = null, _recorder = null, _currentState = 'sheet';
    ${roomBlock}
    ${HINT}
    ${HANDLE}
    ${SHEET}
    return {
      toggle: _sheetToggleRec,
      handle: _handleRecordedBlob,
      retry: _sheetRetrySubmission,
      unsent: _roomUnsentCount,
      micLostAt: () => _recMicLostAt,
    };
  `;
  const api = new Function(...Object.keys(env), body)(...Object.values(env));
  return { api, slot, other, sheet: sheetState, eager, reports, hints, priorResponse, audio };
}

function model(slots, sheet) {
  let out = null;
  const env = {
    $: (id) => (id === 'state-sheet' ? { style: { setProperty() {} } } : null),
    _esc: String,
    _sheet: { slots, recIdx: sheet.recIdx },
    _sessionData: { status: 'in_progress', class_task: { accepting: true } },
    document: { querySelector: () => ({ offsetHeight: 52 }) },
    window: {},
    _updateNativeView: (section, patch) => { out = patch; return true; },
  };
  new Function(...Object.keys(env), `${RENDER} _renderSheet();`)(...Object.values(env));
  return out;
}

async function recordAndStop(ctx, blob, seconds, { endTrack }) {
  await ctx.api.toggle(0);
  assert.equal(ctx.slot.state, 'recording');
  if (endTrack) ctx.audio.readyState = 'ended';
  ctx.api.handle(blob, seconds);
  await flush();
}

describe('answer sheet, outside the exam room: the mic track ended mid-take', () => {
  test('(a) an empty slot: nothing is sent, the slot is held at "retry" with the take and the wording', async () => {
    const ctx = build();
    const blob = {};
    await recordAndStop(ctx, blob, 7, { endTrack: true });
    assert.equal(ctx.eager.length, 0, 'the cut take must not go to /responses');
    assert.equal(ctx.slot.state, 'retry');
    assert.equal(ctx.slot.retryBlob, blob);
    assert.equal(ctx.slot.retryDuration, 7);
    assert.equal(ctx.slot.retryReason, 'mic_lost');
    assert.equal(ctx.sheet.recIdx, -1);
    assert.equal(ctx.slot.error, 'Mất kết nối micro ở giây 7. Bản ghi chưa gửi. Bấm Gửi bản này, hoặc Ghi lại.');
    const slotView = model(ctx.sheet.slots, ctx.sheet).slots[0];
    assert.equal(slotView.canRetry, true);
    assert.equal(slotView.retryLabel, 'Gửi bản này');
    assert.equal(slotView.recordLabel, 'Ghi lại');
  });

  test('(b) a saved slot: no send, the saved answer stays; "Gửi bản này" then sends with priorResponseId', async () => {
    const ctx = build({ startState: 'saved' });
    const blob = {};
    await recordAndStop(ctx, blob, 20, { endTrack: true });
    assert.equal(ctx.eager.length, 0);
    assert.equal(ctx.slot.state, 'saved');
    assert.equal(ctx.slot.resp, ctx.priorResponse);
    assert.equal(ctx.slot.retryHadWork, 'saved');
    assert.equal(ctx.slot.error, 'Mất kết nối micro ở giây 20. Bản ghi chưa gửi, bài trước vẫn giữ nguyên. Bấm Gửi bản này, hoặc Ghi lại.');

    ctx.api.retry(0);
    await flush();
    assert.equal(ctx.eager.length, 1);
    assert.equal(ctx.eager[0].blob, blob);
    assert.equal(ctx.eager[0].opts.priorResponseId, 'prior-response');
    assert.equal(ctx.slot.state, 'saved');
    assert.equal(ctx.slot.retryBlob, null);
    assert.equal(ctx.slot.retryReason, null);
  });

  test('(c) the learner pressed Stop (track still live): submitted as before', async () => {
    const ctx = build();
    await recordAndStop(ctx, {}, 20, { endTrack: false });
    assert.equal(ctx.eager.length, 1);
    assert.equal(ctx.slot.state, 'saved');
    assert.equal(ctx.slot.retryReason ?? null, null);
    assert.equal(ctx.reports.length, 0);
  });

  test('(d) the time cap was reached (track still live): submitted as before', async () => {
    const ctx = build();
    await recordAndStop(ctx, {}, 45, { endTrack: false });
    assert.equal(ctx.eager.length, 1);
    assert.equal(ctx.slot.state, 'saved');
  });

  test('(e) the exam room keeps its own behaviour (R139): an ended track still goes the old way', async () => {
    const ctx = build({ room: true });
    await recordAndStop(ctx, {}, 20, { endTrack: true });
    assert.equal(ctx.eager.length, 1, 'the room decides, not the sheet hold');
    assert.equal(ctx.slot.retryReason ?? null, null);
    assert.equal(ctx.reports.length, 0);
  });

  test('(g) reportError is called exactly once, with no personal data', async () => {
    const ctx = build();
    await recordAndStop(ctx, {}, 7, { endTrack: true });
    assert.equal(ctx.reports.length, 1);
    assert.deepEqual(ctx.reports[0], ['speaking_mic_lost', { type: 'speaking_mic_lost', part: 1, sheet: true, elapsed: 7 }]);
  });

  test('(h) recording that slot again clears the reason and the held take', async () => {
    const ctx = build();
    await recordAndStop(ctx, {}, 7, { endTrack: true });
    assert.equal(ctx.slot.retryReason, 'mic_lost');
    await ctx.api.toggle(0);
    assert.equal(ctx.slot.state, 'recording');
    assert.equal(ctx.slot.retryBlob, null);
    assert.equal(ctx.slot.retryReason, null);
  });

  test('(i) the held take counts as unsent', async () => {
    const ctx = build();
    assert.equal(ctx.api.unsent(), 0);
    await recordAndStop(ctx, {}, 7, { endTrack: true });
    assert.equal(ctx.api.unsent(), 1);
  });

  test('(j) mic lost → "Gửi bản này" → network error: the network wording shows, the mic-lost wording is gone', async () => {
    const ctx = build({ submitError: new Error('mạng đứt') });
    const blob = {};
    await recordAndStop(ctx, blob, 20, { endTrack: true });
    assert.equal(ctx.slot.retryReason, 'mic_lost');
    ctx.api.retry(0);
    await flush();
    assert.equal(ctx.eager.length, 1);
    assert.equal(ctx.slot.state, 'retry');
    assert.equal(ctx.slot.retryBlob, blob);
    assert.equal(ctx.slot.retryReason, null);
    assert.equal(ctx.slot.error, 'Chưa gửi được câu này. Bản ghi vẫn còn trên thiết bị — hãy gửi lại.');
    assert.equal(model(ctx.sheet.slots, ctx.sheet).slots[0].retryLabel, 'Gửi lại bản ghi');
  });

  test('"Gửi bản này" still goes through the length gate: a take cut at 7 s is refused, not sent', async () => {
    const ctx = build();
    await recordAndStop(ctx, {}, 7, { endTrack: true });
    ctx.api.retry(0);
    await flush();
    assert.equal(ctx.eager.length, 0);
    assert.equal(ctx.slot.state, 'idle');
    assert.equal(ctx.slot.retryBlob, null);
    assert.equal(ctx.slot.retryReason, null);
    assert.match(ctx.slot.error, /^Bản ghi quá ngắn cho Part 1 \(7\.0s < 15s tối thiểu\)/);
  });
});

describe('practice outside the answer sheet: the "recorded" screen only reminds', () => {
  const lengthHints = (ctx) => ctx.hints.filter(([s, p]) => s === 'recording' && 'lengthHintVisible' in p).map(([, p]) => p);

  test('(f) a cut take shows the reminder and does not lock Nộp', async () => {
    const ctx = build({ sheet: false, audio: track('ended') });
    ctx.api.handle({}, 20);
    assert.equal(ctx.api.micLostAt(), 20);
    assert.deepEqual(lengthHints(ctx).at(-1), {
      lengthHint: 'Mất kết nối micro ở giây 20. Nghe lại trước khi nộp.',
      lengthHintVisible: true,
      submitDisabled: false,
    });
    assert.equal(ctx.eager.length, 0);
    assert.equal(ctx.reports.length, 1);
    assert.deepEqual(ctx.reports[0][1], { type: 'speaking_mic_lost', part: 1, sheet: false, elapsed: 20 });
  });

  test('a normal take shows no reminder and reports nothing', async () => {
    const ctx = build({ sheet: false });
    ctx.api.handle({}, 20);
    assert.equal(ctx.api.micLostAt(), null);
    assert.deepEqual(lengthHints(ctx).at(-1), { lengthHint: '', lengthHintVisible: false, submitDisabled: false });
    assert.equal(ctx.reports.length, 0);
  });
});
