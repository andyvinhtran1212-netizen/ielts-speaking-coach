// A P1/P3 take that the server did not save (persist failure) or rejected as too
// short (422 audio_too_short) must land back on the recorder with the take kept.
// The recorder lives in the 'prep' screen; 'recording' is only a sub-state of it.
// Before the fix both paths called showState('recording'): the Next player's
// controller threw RangeError (unknown-speaking-player-state:recording) and the
// legacy page hid every screen, so the learner lost the retry.
//
// These tests run the real practice.js functions against the real
// SpeakingPlayerController, so they fail on the old code.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

import { SpeakingPlayerController } from '../lib/speaking-player-controller.mjs';
import { SpeakingSubmissionController } from '../public/js/speaking-submission-controller.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const js = readFileSync(path.join(here, '..', 'public', 'js', 'practice.js'), 'utf8');

function slice(start, end) {
  const from = js.indexOf(start);
  const to = js.indexOf(end, from + 1);
  assert.ok(from >= 0 && to > from, `slice ${start} … ${end}`);
  return js.slice(from, to);
}

const SOURCE = [
  'var _nextPartRetry = null;',
  slice('  function showState(name) {', '  // `nextPartRetry` ('),
  slice('  function _retrySubmitLabel(', '  // A server 200 whose payload has NO response_id'),
  slice('  function _handlePersistFailure(detail, options) {', '  // audit #3.4'),
  slice('  function _handleAudioTooShort(detail) {', '  // ── STATE: Feedback'),
].join('\n');

function sandbox({ native, part = 1, upload = null }) {
  const calls = [];
  const screens = new Map();
  const doc = {
    getElementById(id) {
      if (!id.startsWith('state-')) return null;
      if (!screens.has(id)) {
        const classes = new Set();
        screens.set(id, {
          classList: {
            add: (c) => classes.add(c),
            remove: (c) => classes.delete(c),
            toggle: (c, on) => (on ? classes.add(c) : classes.delete(c)),
            contains: (c) => classes.has(c),
          },
        });
      }
      return screens.get(id);
    },
  };
  const controller = native ? new SpeakingPlayerController({ document: doc }) : null;
  class FakeFormData {
    constructor() { this.entries = []; }
    append(...entry) { this.entries.push(entry); }
  }
  const submission = upload
    ? new SpeakingSubmissionController({
        FormDataCtor: FakeFormData,
        createSubmissionId: () => '11111111-1111-4111-8111-111111111111',
        getSession: async () => ({ submission_retry_safe: true, responses: [] }),
        upload,
      })
    : null;
  const ALL = ['loading', 'error', 'mode-choice', 'prep', 'p2a', 'p2b', 'p2c', 'processing', 'feedback', 'test-results', 'completion', 'sheet'];
  const make = new Function(
    'window', '$', '_ALL_STATES', '_getNativePlayer', 'deps',
    `var _playerActive = true, _playerGeneration = 1, _processingRun = 1, _currentState = null;
     var _processingTimer = null, _testMode = null, _sessionId = 's1', _recordingDirty = true;
     var _sessionData = deps.session;
     var _clearManagedEffect = deps.noop, _showP2SubmissionRetry = deps.rec('p2retry'),
         _clearP2SubmissionRetry = deps.noop, _resetRecorder = deps.rec('reset'),
         _showRecSub = deps.rec('sub'), _renderRecordedPlayback = deps.rec('playback'),
         _renderRecordedLengthHint = deps.rec('hint'), _showRecError = deps.rec('error');
     function _getNativeSubmission() { return deps.submission; }
     function _checkRecordedLength() { return false; }
     function _knownResponseId() { return null; }
     function _submitResponseTransport(sid, qid, blob) { return deps.submission.submit({ sessionId: sid, questionId: qid, blob: blob }); }
     function _roomExpired() { return false; }
     function _gradeMissingPersist() { return false; }
     function _showPartialNote() {}
     function _showFeedback() {}
     // Exam-room hook from T001 (practice.js _roomTooShort): practice mode never
     // hands a too-short take to the room, so the sandbox stubs it as false.
     function _roomTooShort() { return false; }
     ${SOURCE}
     return {
       _handlePersistFailure,
       _handleAudioTooShort,
       uploadAndGrade: function (blob, qid) { return _uploadAndGrade(blob, qid, 1, 1); },
       state: function () { return _currentState; },
     };`,
  );
  const api = make(
    { alert: () => calls.push(['alert']) },
    (id) => doc.getElementById(id),
    ALL,
    () => controller,
    {
      session: { part },
      submission,
      noop: () => {},
      rec: (name) => (...args) => calls.push([name, ...args]),
    },
  );
  const active = () => [...screens.entries()].filter(([, el]) => el.classList.contains('active')).map(([id]) => id);
  return { api, calls, controller, active };
}

for (const native of [true, false]) {
  const label = native ? 'Next player' : 'legacy page';

  test(`${label}: persist failure on Part 1 returns to the recorder with the take`, () => {
    const { api, calls, controller, active } = sandbox({ native });
    assert.doesNotThrow(() => api._handlePersistFailure({ message: 'Lỗi lưu.' }));
    assert.equal(api.state(), 'prep');
    if (native) assert.equal(controller.getStateSnapshot(), 'prep');
    assert.deepEqual(active(), ['state-prep']);
    assert.deepEqual(calls.find((c) => c[0] === 'sub'), ['sub', 'recorded']);
    assert.ok(calls.some((c) => c[0] === 'playback'));
    assert.ok(calls.some((c) => c[0] === 'error' && /“Nộp để chấm điểm”/.test(c[1])));
  });

  test(`${label}: 422 too short on Part 3 returns to the recorder with the take`, () => {
    const { api, calls, active } = sandbox({ native, part: 3 });
    assert.doesNotThrow(() => api._handleAudioTooShort({ part: 3, duration_seconds: 12.4, min_seconds: 25 }));
    assert.equal(api.state(), 'prep');
    assert.deepEqual(active(), ['state-prep']);
    assert.deepEqual(calls.find((c) => c[0] === 'sub'), ['sub', 'recorded']);
    assert.ok(calls.some((c) => c[0] === 'hint'));
    assert.ok(!calls.some((c) => c[0] === 'reset'), 'the P1/P3 take is kept');
  });

  test(`${label}: Part 2 paths are unchanged`, () => {
    const persist = sandbox({ native, part: 2 });
    persist.api._handlePersistFailure({ message: 'x' });
    assert.ok(persist.calls.some((c) => c[0] === 'p2retry'));
    const short = sandbox({ native, part: 2 });
    short.api._handleAudioTooShort({ part: 2, duration_seconds: 40, min_seconds: 80 });
    assert.equal(short.api.state(), 'p2a');
  });
}

test('no practice.js path asks for a screen called "recording"', () => {
  assert.doesNotMatch(js, /showState\(\s*['"]recording['"]\s*\)/);
});

for (const part of [1, 2]) {
  test(`CREDIT-ERROR-COPY-1 Part ${part}: credits_exhausted and no_entitlement enter explicitStop without "bấm “Gửi”"`, async () => {
    const classErr = Object.assign(new Error('HTTP 402'), {
      status: 402,
      detail: { error_code: 'insufficient_credits', credit_source: 'class', balance: 0 },
    });
    const noEntErr = Object.assign(new Error('Tài khoản chưa có khoá học dùng được cho phần này.'), {
      status: 403,
      detail: {
        error_code: 'no_entitlement',
        message: 'Tài khoản chưa có khoá học dùng được cho phần này.',
      },
    });
    for (const [serverErr, expected] of [
      [classErr, 'Bạn đã hết lượt chấm AI. Liên hệ giáo viên để được cấp thêm. Bản ghi chỉ còn ở trang này; tải lại hay đóng trang là mất.'],
      [noEntErr, 'Tài khoản chưa có khoá học dùng được cho phần này.'],
    ]) {
      const box = sandbox({ native: true, part, upload: async () => { throw serverErr; } });
      await box.api.uploadAndGrade({}, 'q1');
      const event = box.calls.find((c) => c[0] === (part === 2 ? 'p2retry' : 'error'));
      assert.ok(event, `expected ${part === 2 ? 'p2retry' : 'error'} call`);
      assert.equal(event[1], expected);
      assert.equal(event[1].includes(part === 2 ? '“Gửi lại bản ghi”' : '“Nộp để chấm điểm”'), false);
    }

    const ambiguousBox = sandbox({
      native: true,
      part,
      upload: async () => { throw Object.assign(new Error('HTTP 503'), { status: 503, detail: { error_code: 'credits_unavailable' } }); },
    });
    await ambiguousBox.api.uploadAndGrade({}, 'q1');
    const ambiguousEvent = ambiguousBox.calls.find((c) => c[0] === (part === 2 ? 'p2retry' : 'error'));
    assert.ok(ambiguousEvent && ambiguousEvent[1].includes(part === 2 ? 'bấm “Gửi lại bản ghi”' : 'bấm “Nộp để chấm điểm”'));
  });
}

// SPEAKING-TAKE-ONLY-IN-PAGE-1 (mục 883): the take lives only in the open page,
// so no failure message may say it is safe "on this device".
for (const part of [1, 2]) {
  const button = part === 2 ? 'Gửi lại bản ghi' : 'Nộp để chấm điểm';
  const http = (status, detail) => Object.assign(new Error(`HTTP ${status}`), { status, detail });
  const LOST_ON_RELOAD = 'Bản ghi chỉ còn ở trang này; tải lại hay đóng trang là mất.';
  for (const [name, error, expected] of [
    ['unconfirmed save', http(503, { error_code: 'credits_unavailable' }),
      `Chưa thể xác nhận bản ghi đã được lưu. Bản ghi chỉ còn ở trang này, đừng tải lại hay đóng trang; hãy bấm “${button}” để kiểm tra và thử lại.`],
    ['rejected take', http(415, 'Unsupported media type'),
      `Máy chủ chưa nhận bản ghi này. Bản ghi chỉ còn ở trang này, đừng tải lại hay đóng trang; hãy bấm “${button}” để thử lại.`],
    ['online credits used up', http(402, { error_code: 'insufficient_credits', credit_source: 'online', balance: 0 }),
      `Bạn đã hết lượt chấm AI. Mở Tài khoản ở thẻ khác để xem khoá học và lượt AI. ${LOST_ON_RELOAD}`],
    ['class credits used up', http(402, { error_code: 'insufficient_credits', credit_source: 'class', balance: 0 }),
      `Bạn đã hết lượt chấm AI. Liên hệ giáo viên để được cấp thêm. ${LOST_ON_RELOAD}`],
    ['daily limit', http(429, { error: 'rate_limit_exceeded', message: 'Đã đạt giới hạn trong ngày.' }),
      `Đã đạt giới hạn trong ngày. ${LOST_ON_RELOAD}`],
  ]) {
    test(`Part ${part}, ${name}: the message says the take is lost on reload`, async () => {
      const box = sandbox({ native: true, part, upload: async () => { throw error; } });
      await box.api.uploadAndGrade({}, 'q1');
      const shown = box.calls.find((c) => c[0] === (part === 2 ? 'p2retry' : 'error'));
      assert.equal(shown?.[1], expected);
      assert.ok(!shown[1].includes('trên máy này'));
    });
  }
}
