// SPK-SUBMIT-FAIL-BANNER-STAYS-1 (#573 · D-678):
// Real practice.js error banner + persist/no_answer/too_short/final handlers
// run against fake timers and SpeakingPlayerController (room ON & OFF).
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { SpeakingPlayerController } from '../lib/speaking-player-controller.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const PRACTICE = readFileSync(join(HERE, '..', 'public', 'js', 'practice.js'), 'utf8');

function slice(start, end) {
  const from = PRACTICE.indexOf(start);
  const to = PRACTICE.indexOf(end, from + 1);
  assert.ok(from >= 0 && to > from, `slice missing: ${start} … ${end}`);
  return PRACTICE.slice(from, to);
}

function createFakeClock() {
  let now = 0;
  let nextId = 1;
  const timers = new Map();
  return {
    now: () => now,
    setTimeout(fn, ms) {
      const id = nextId++;
      timers.set(id, { id, fn, at: now + Math.max(0, Number(ms) || 0) });
      return id;
    },
    clearTimeout(id) {
      timers.delete(id);
    },
    advance(ms) {
      const target = now + ms;
      while (true) {
        let earliest = null;
        for (const t of timers.values()) {
          if (t.at <= target && (!earliest || t.at < earliest.at)) earliest = t;
        }
        if (!earliest) break;
        now = earliest.at;
        timers.delete(earliest.id);
        earliest.fn();
      }
      now = target;
    },
  };
}

function makeSandbox({ part = 1, native = true, examRoomMode = false, upload = null } = {}) {
  const clock = createFakeClock();
  const elements = new Map();
  const getEl = (id) => {
    if (!elements.has(id)) {
      const classes = new Set();
      elements.set(id, {
        textContent: '',
        style: { display: 'none' },
        classList: {
          add: (c) => classes.add(c),
          remove: (c) => classes.delete(c),
          toggle: (c, on) => (on ? classes.add(c) : classes.delete(c)),
          contains: (c) => classes.has(c),
        },
      });
    }
    return elements.get(id);
  };
  const doc = { getElementById: getEl };
  const managedTimeouts = new Map();
  const controller = native ? new SpeakingPlayerController({ document: doc }) : null;
  if (controller) {
    controller.startTimeout = (key, cb, ms) => {
      const prev = managedTimeouts.get(key);
      if (prev) clock.clearTimeout(prev);
      const id = clock.setTimeout(() => {
        managedTimeouts.delete(key);
        cb();
      }, ms);
      managedTimeouts.set(key, id);
      return id;
    };
    controller.clearEffect = (key) => {
      const prev = managedTimeouts.get(key);
      if (!prev) return false;
      clock.clearTimeout(prev);
      managedTimeouts.delete(key);
      return true;
    };
  }
  const p2Retries = [];
  const uploads = [];
  const submitFn = upload || (async () => {
    uploads.push('call');
    throw Object.assign(new Error('network'), { code: 'network_error' });
  });

  const retryHelperStart = PRACTICE.indexOf('  function _retrySubmitLabel(');
  const retryHelperSlice = retryHelperStart >= 0
    ? PRACTICE.slice(retryHelperStart, PRACTICE.indexOf('  }', retryHelperStart) + 3)
    : '';
  const recTimerStart = PRACTICE.indexOf('  var _recErrorTimer = null;');
  const recTimerSlice = recTimerStart >= 0 ? PRACTICE.slice(recTimerStart, PRACTICE.indexOf('\n', recTimerStart) + 1) : '';
  const code = [
    recTimerSlice,
    retryHelperSlice,
    slice('  function _startManagedTimeout(', '  function _startManagedCountdown('),
    slice('  function _isFollowupQuestion(', '  function _updateHeader('),
    slice('  function _showPrep(', '  // Called by prep button'),
    slice('  function _showRecError(', '  // ── STATE: Processing'),
    slice('  function _startProcessing(', '  async function _uploadAndGrade('),
    slice('  async function _uploadAndGrade(', '  // A server 200 whose payload has NO response_id'),
    slice('  function _handlePersistFailure(', '  // audit #3.4'),
    slice('  function _handleAudioTooShort(', '  // ── STATE: Feedback'),
  ].join('\n');

  const runner = new Function(
    'setTimeout', 'clearTimeout', '$', '_getNativePlayer', '_submitFn', 'p2Retries', 'uploads', 'console', `
      var _playerActive = true, _playerGeneration = 1, _processingRun = 0;
      var _earlyMinSec = function () { return 0; };
      var _resumed = { graded: {}, count: 0, openedAt: -1, openedFailed: false, everySaved: false };
      var _sessionId = 's1', _sessionData = { part: ${part}, topic: 'Work' }, _processingTimer = null, _testMode = null;
      var _questions = [{ id: 'q1', question_text: 'Q1' }, { id: 'q2', question_text: 'Q2' }];
      var _currentIdx = 0, _currentQ = _questions[0], _qMode = 'reading';
      var _examRoomMode = ${examRoomMode}, _recordingDirty = true;
      var PROCESSING_TEXTS = ['Đang xử lý...'];
      var MIN_RECORD_SEC = { 1: 15, 2: 80, 3: 25 };
      function _updateNativeView(section, patch) {
        var p = _getNativePlayer();
        if (!p) return false;
        p.updateView(section, patch);
        return true;
      }
      function _roomView() { return false; }
      function _roomTooShort() { return false; }
      function _roomExpired() { return false; }
      function _startManagedInterval() { return null; }
      function _getNativeSubmission() { return {}; }
      function _checkRecordedLength() { return false; }
      function _knownResponseId() { return null; }
      function _submitResponseTransport(sid, qid, blob) {
        uploads.push({ sid: sid, qid: qid, blob: blob });
        return _submitFn(sid, qid, blob);
      }
      function _clearP2SubmissionRetry() {}
      function _resetRecorder() {}
      function showState(name) { var p = _getNativePlayer(); if (p) p.currentState = name; }
      function _showRecSub(sub) { _updateNativeView('recording', { substate: sub }); }
      function _renderRecordedPlayback() {}
      function _renderRecordedLengthHint() {}
      function _showFeedback() {}
      function _showPartialNote() {}
      function _gradeMissingPersist() { return false; }
      function _showP2SubmissionRetry(msg) { p2Retries.push(msg); }
      function _updateHeader() {}
      function _showP2Cue() {}
      function _applyListenOnlyUI() {}
      function _applyQModeUI() {}
      function _ttsAI() {}
      function _esc(s) { return String(s); }
      ${code}
      return {
        showPrep: _showPrep,
        advanceToNextQuestion: function () { _currentIdx = 1; _showPrep(); },
        showRecError: _showRecError,
        clearRecError: _clearRecError,
        startProcessing: _startProcessing,
        uploadAndGrade: function (blob, qid) {
          _processingRun = 1;
          return _uploadAndGrade(blob, qid, _playerGeneration, _processingRun);
        },
        handlePersistFailure: _handlePersistFailure,
        handleAudioTooShort: _handleAudioTooShort,
        handleNoAnswer: _handleNoAnswer,
      };
    `,
  );

  const api = runner(
    clock.setTimeout,
    clock.clearTimeout,
    getEl,
    () => controller,
    submitFn,
    p2Retries,
    uploads,
    { error() {}, warn() {} },
  );

  const readError = () => {
    if (controller) {
      const rec = controller.getViewSnapshot().recording;
      return { visible: Boolean(rec.errorVisible), text: rec.error || '' };
    }
    const el = getEl('rec-error');
    return { visible: el.style.display !== 'none', text: el.textContent };
  };

  return { api, clock, controller, p2Retries, uploads, readError };
}

describe('SPK-SUBMIT-FAIL-BANNER-STAYS-1 (#573 · D-678)', () => {
  for (const native of [true, false]) {
    for (const examRoomMode of [false, true]) {
      const mode = `${native ? 'native' : 'legacy'} / room=${examRoomMode ? 'ON' : 'OFF'}`;

      test(`[${mode}] submit failure, no_answer, and too_short stay visible past 30s; earlier mic error does not hide them`, async () => {
        const box = makeSandbox({ part: 1, native, examRoomMode });

        // Mic error fires first and is still transient (7s)
        box.api.showRecError('Không thể mở microphone.');
        assert.equal(box.readError().visible, true);

        // 3s later, a submit failure arrives — must cancel the mic timer and stay visible >30s
        box.clock.advance(3000);
        await box.api.uploadAndGrade({ take: 1 }, 'q1');
        assert.equal(box.readError().visible, true);
        assert.match(box.readError().text, /Nộp để chấm điểm/);
        assert.doesNotMatch(box.readError().text, /“Gửi”/);

        box.clock.advance(30000);
        assert.equal(box.readError().visible, true, 'persist failure must stay visible after 30s');
        assert.match(box.readError().text, /Nộp để chấm điểm/);

        // no_answer stays visible past 30s
        box.api.handleNoAnswer({ code: 'no_answer', message: 'Không nhận dạng được giọng nói.' }, { code: 'no_answer' });
        box.clock.advance(30000);
        assert.equal(box.readError().visible, true, 'no_answer must stay visible after 30s');

        // audio_too_short stays visible past 30s
        box.api.handleAudioTooShort({ part: 3, duration_seconds: 8, min_seconds: 25 });
        box.clock.advance(30000);
        assert.equal(box.readError().visible, true, 'audio_too_short must stay visible after 30s');

        // Transient mic error still hides after 7s
        box.api.showRecError('Hãy nhấn "Dừng ghi âm" trước khi sang câu tiếp theo.');
        box.clock.advance(7000);
        assert.equal(box.readError().visible, false, 'transient error must still auto-hide at 7s');
      });

      test(`[${mode}] retry clears old error on _startProcessing, keeps exact POST count, and shows new error on second failure`, async () => {
        let calls = 0;
        const box = makeSandbox({
          part: 3,
          native,
          examRoomMode,
          upload: async () => {
            calls += 1;
            if (calls === 1) throw Object.assign(new Error('x'), { code: 'ambiguous_commit' });
            throw Object.assign(new Error('y'), { code: 'network_error' });
          },
        });

        await box.api.uploadAndGrade({ take: 1 }, 'q1');
        assert.equal(box.readError().visible, true);
        assert.match(box.readError().text, /Nộp để chấm điểm/);
        assert.equal((box.readError().text.match(/“Nộp để chấm điểm”/g) || []).length, 1);

        // Retrying enters _startProcessing, clearing stale error immediately
        box.api.startProcessing({ take: 1 }, 'q1');
        assert.equal(box.readError().visible, false);
        assert.equal(box.readError().text, '');
        await Promise.resolve();
        await Promise.resolve();
        assert.equal(calls, 2);
        assert.equal(box.readError().visible, true);
        assert.match(box.readError().text, /Máy chủ chưa nhận bản ghi này/);
      });
    }
  }

  test('Part 2 names "Gửi lại bản ghi" exactly once without repeating', async () => {
    const box = makeSandbox({ part: 2, native: true });
    await box.api.uploadAndGrade({ take: 1 }, 'q2');
    assert.equal(box.p2Retries.length, 1);
    assert.match(box.p2Retries[0], /“Gửi lại bản ghi”/);
    assert.equal((box.p2Retries[0].match(/“Gửi lại bản ghi”/g) || []).length, 1);
  });

  for (const native of [true, false]) {
    for (const examRoomMode of [false, true]) {
      const mode = `${native ? 'native' : 'legacy'} / room=${examRoomMode ? 'ON' : 'OFF'}`;
      test(`[${mode}] sang câu kế thì không còn câu báo cũ`, async () => {
        const box = makeSandbox({ part: 1, native, examRoomMode });

        await box.api.uploadAndGrade({ take: 1 }, 'q1');
        assert.equal(box.readError().visible, true);
        assert.match(box.readError().text, /Nộp để chấm điểm/);

        box.api.advanceToNextQuestion();
        assert.equal(box.readError().visible, false, 'moving to the next question must hide the previous error');
        assert.equal(box.readError().text, '', 'moving to the next question must clear the previous error text');
      });
    }
  }
});
