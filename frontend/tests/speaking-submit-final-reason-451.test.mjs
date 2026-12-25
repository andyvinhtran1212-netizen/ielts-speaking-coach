import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

import { SpeakingSubmissionController } from '../public/js/speaking-submission-controller.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const PRACTICE = readFileSync(join(HERE, '..', 'public', 'js', 'practice.js'), 'utf8');

class FakeFormData {
  constructor() { this.entries = []; }
  append(...args) { this.entries.push(args); }
}

function makeController(overrides = {}) {
  return new SpeakingSubmissionController({
    FormDataCtor: FakeFormData,
    createSubmissionId: () => 'sub-451',
    submissionTimeoutMs: 500,
    readbackTimeoutMs: 500,
    ...overrides,
  });
}

function extractPracticeUploadFn() {
  const start = PRACTICE.indexOf('  function _retrySubmitLabel(part) {');
  const end = PRACTICE.indexOf('  // ── STATE: Feedback', start);
  return PRACTICE.slice(start, end);
}

function extractPracticeSheetFn() {
  const codesStart = PRACTICE.indexOf('  var _DEFINITIVE_SPEAKING_RETRY_CODES = {');
  const codesEnd = PRACTICE.indexOf('  };', codesStart);
  const codesSlice = codesStart >= 0 && codesEnd >= 0 ? PRACTICE.slice(codesStart, codesEnd + 4) : '';
  const start = PRACTICE.indexOf('  function _sheetSubmitBlob(s, blob, hadWork, duration) {');
  const end = PRACTICE.indexOf('  function _sheetCheckLength(', start);
  return `${codesSlice}\n${PRACTICE.slice(start, end)}`;
}

describe('SPK-SUBMIT-FINAL-REASON-1 (#451 / D-513) controller', () => {
  test('classifies 422 no_answer, 410 session_expired, and 429 rate_limit_exceeded without reconciling', async () => {
    const cases = [
      {
        name: '422 no_answer',
        err: Object.assign(new Error('HTTP 422'), {
          status: 422,
          detail: { code: 'no_answer', message: 'Không nhận dạng được giọng nói. Hãy kiểm tra microphone và thử lại.' },
        }),
        expectedCode: 'no_answer',
        expectedMessage: 'Không nhận dạng được giọng nói. Hãy kiểm tra microphone và thử lại.',
      },
      {
        name: '410 session_expired (C2 wording)',
        err: Object.assign(new Error('HTTP 410'), {
          status: 410,
          detail: 'Old server message',
        }),
        expectedCode: 'session_expired',
        expectedMessage: 'Phiên này không nhận thêm bản ghi (đã nộp hoặc đã quá 24 giờ), nên câu vừa ghi chưa gửi được. Các câu đã gửi vẫn được lưu.',
      },
      {
        name: '429 rate_limit_exceeded',
        err: Object.assign(new Error('HTTP 429'), {
          status: 429,
          detail: { error: 'rate_limit_exceeded', message: 'Đã đạt giới hạn 200 lượt chấm trong ngày. Vui lòng thử lại sau.' },
        }),
        expectedCode: 'rate_limited',
        expectedMessage: 'Đã đạt giới hạn 200 lượt chấm trong ngày. Vui lòng thử lại sau. Bản ghi chỉ còn ở trang này; tải lại hay đóng trang là mất.',
      },
    ];

    for (const tc of cases) {
      let getCalls = 0;
      const c = makeController({
        getSession: async () => { getCalls += 1; return { responses: [], submission_retry_safe: true }; },
        upload: async () => { throw tc.err; },
      });
      await assert.rejects(
        c.submit({ sessionId: 's', questionId: 'q', blob: { take: tc.name } }),
        (error) => error.code === tc.expectedCode && error.message === tc.expectedMessage,
        tc.name,
      );
      assert.equal(getCalls, 1, `${tc.name}: must not run post-error reconcile`);
    }
  });

  test('other 429 stays ambiguous_commit with reconcile; string 422 stays submission_rejected', async () => {
    let getCalls429 = 0;
    const c429 = makeController({
      getSession: async () => { getCalls429 += 1; return { responses: [], submission_retry_safe: true }; },
      upload: async () => {
        throw Object.assign(new Error('HTTP 429'), { status: 429, detail: { error: 'other_limit' } });
      },
    });
    await assert.rejects(
      c429.submit({ sessionId: 's', questionId: 'q', blob: { id: 'b1' } }),
      (error) => error.code === 'ambiguous_commit',
    );
    assert.equal(getCalls429, 2);

    let getCalls422 = 0;
    const c422 = makeController({
      getSession: async () => { getCalls422 += 1; return { responses: [], submission_retry_safe: true }; },
      upload: async () => {
        throw Object.assign(new Error('HTTP 422'), { status: 422, detail: 'Bad payload' });
      },
    });
    await assert.rejects(
      c422.submit({ sessionId: 's', questionId: 'q', blob: { id: 'b2' } }),
      (error) => error.code === 'submission_rejected',
    );
    assert.equal(getCalls422, 1);
  });

  test('C1/C6: prior unconfirmed network failure + 429/410 stays ambiguous_commit and late commit returns receipt without POST', async () => {
    for (const statusErr of [
      Object.assign(new Error('HTTP 429'), { status: 429, detail: { error: 'rate_limit_exceeded', message: 'Limit' } }),
      Object.assign(new Error('HTTP 410'), { status: 410, detail: 'Expired' }),
    ]) {
      const blob = { take: statusErr.status };
      let step = 0;
      let getCalls = 0;
      let postCalls = 0;
      const c = makeController({
        getSession: async () => {
          getCalls += 1;
          if (step === 3) {
            return {
              submission_retry_safe: true,
              responses: [{ id: 'resp-late', question_id: 'q', submission_id: 'sub-451' }],
            };
          }
          return { responses: [], submission_retry_safe: true };
        },
        upload: async () => {
          postCalls += 1;
          if (step === 1) throw new TypeError('Failed to fetch');
          throw statusErr;
        },
      });

      step = 1;
      await assert.rejects(
        c.submit({ sessionId: 's', questionId: 'q', blob }),
        (error) => error.code === 'ambiguous_commit',
      );
      assert.equal(c.unconfirmed.size, 1);

      step = 2;
      const getBefore = getCalls;
      await assert.rejects(
        c.submit({ sessionId: 's', questionId: 'q', blob }),
        (error) => error.code === 'ambiguous_commit',
      );
      assert.equal(getCalls - getBefore, 2, 'must snapshot + reconcile');
      assert.equal(c.unconfirmed.size, 1, 'must keep unconfirmed state');

      step = 3;
      const postBefore = postCalls;
      const receipt = await c.submit({ sessionId: 's', questionId: 'q', blob });
      assert.equal(receipt.response_id, 'resp-late');
      assert.equal(postCalls, postBefore, 'must not POST when late commit exists');
      assert.equal(c.unconfirmed.size, 0);
    }
  });
});

describe('SPK-SUBMIT-FINAL-REASON-1 (#451 / D-513) practice.js behavior', () => {
  const uploadSlice = extractPracticeUploadFn();
  const sheetSlice = extractPracticeSheetFn();

  async function runUpload(err, part) {
    const events = { states: [], recSub: [], recErr: [], p2: [], nativePart2: [], resets: 0, p2Cleared: 0 };
    const runner = new Function(
      '_submitResponseTransport', 'events', 'part', 'console', `
        var _playerActive = true, _playerGeneration = 1, _processingRun = 1;
        var _sessionId = 's', _sessionData = { part: part }, _processingTimer = null, _testMode = false;
        var _recordingDirty = true;
        function _getNativeSubmission() { return {}; }
        function _checkRecordedLength() { return false; }
        function _knownResponseId() { return null; }
        function _clearManagedEffect() {}
        function _handleAudioTooShort() {}
        function _roomExpired() {}
        function _clearP2SubmissionRetry() { events.p2Cleared += 1; }
        function _resetRecorder() { events.resets += 1; _recordingDirty = false; }
        function _updateNativeView(section, patch) { if (section === 'part2') events.nativePart2.push(patch); return true; }
        function _showFeedback() {}
        function showState(st) { events.states.push(st); }
        function _showRecSub(sub) { events.recSub.push(sub); }
        function _renderRecordedPlayback() {}
        function _showRecError(m) { events.recErr.push(m); }
        function _showP2SubmissionRetry(m) { events.p2.push(m); }
        ${uploadSlice}
        return _uploadAndGrade;
      `,
    )(() => Promise.reject(err), events, part, { error() {} });
    await runner({}, 'q1', 1, 1);
    return events;
  }

  test('P1/P3 and Part 2 handle no_answer, session_expired, and rate_limited cleanly', async () => {
    const noAnswer = {
      code: 'no_answer',
      detail: { code: 'no_answer', message: 'Không nhận dạng được giọng nói. Hãy kiểm tra microphone và thử lại.' },
    };

    const p1 = await runUpload(noAnswer, 1);
    assert.equal(p1.resets, 1);
    assert.deepEqual(p1.states, ['prep']);
    assert.deepEqual(p1.recSub, ['idle']);
    assert.equal(p1.recErr[0], 'Không nhận dạng được giọng nói. Hãy kiểm tra microphone và thử lại.');

    const p2 = await runUpload(noAnswer, 2);
    assert.equal(p2.resets, 1);
    assert.equal(p2.p2Cleared, 1);
    assert.deepEqual(p2.states, ['p2a']);
    assert.equal(p2.nativePart2[0].tooShortMessage, 'Không nhận dạng được giọng nói. Hãy kiểm tra microphone và thử lại.');

    for (const part of [1, 2]) {
      for (const tc of [
        { code: 'session_expired', message: 'Phiên này không nhận thêm bản ghi (đã nộp hoặc đã quá 24 giờ), nên câu vừa ghi chưa gửi được. Các câu đã gửi vẫn được lưu.' },
        { code: 'rate_limited', message: 'Đã đạt giới hạn 200 lượt. Bản ghi chỉ còn ở trang này; tải lại hay đóng trang là mất.' },
      ]) {
        const ev = await runUpload(tc, part);
        const shown = part === 2 ? ev.p2[0] : ev.recErr[0];
        assert.equal(shown, tc.message);
        const btnLabel = part === 2 ? 'Gửi lại bản ghi' : 'Nộp để chấm điểm';
        assert.ok(!shown.includes(`“${btnLabel}”`) && !shown.includes(`bấm ${btnLabel}`) && !shown.includes('“Gửi”'));
      }
    }
  });

  async function runSheet(err, hadWork) {
    const blob = { id: 'take-1' };
    const slot = { q: { id: 'q1' }, state: 'idle', retryBlob: null, retryDuration: null, retryHadWork: null, retryReason: null, error: null };
    const events = { beacons: 0, resets: 0, expired: 0, renders: 0 };
    const runner = new Function(
      '_submitGradingEager', 'events', `
        var _playerActive = true, _playerGeneration = 1;
        var _sessionId = 's', _sessionData = { part: 1, mode: 'class' }, _recordedBlob = null;
        var MIN_RECORD_SEC = { 1: 15, 2: 80, 3: 25 };
        var window = { aver: { reportError: function () { events.beacons += 1; } } };
        function _renderSheet() { events.renders += 1; }
        function _sheetCheckLength() { return false; }
        function _roomSessionBack() {}
        function _roomExpired() { events.expired += 1; }
        function _resetRecorder() { events.resets += 1; }
        ${sheetSlice}
        return _sheetSubmitBlob;
      `,
    )(() => Promise.reject(err), events);
    runner(slot, blob, hadWork, 30);
    await new Promise((r) => setTimeout(r, 0));
    await new Promise((r) => setTimeout(r, 0));
    return { slot, blob, events };
  }

  test('sheet handles credits_exhausted, session_expired (C3), no_answer (C4), and network fallback', async () => {
    const credit = await runSheet({
      code: 'credits_exhausted',
      message: 'Bạn đã hết lượt chấm AI. Liên hệ giáo viên để được cấp thêm. Bản ghi chỉ còn ở trang này; tải lại hay đóng trang là mất.',
    }, null);
    assert.ok(credit.slot.error.includes('Liên hệ giáo viên'));
    assert.equal(credit.slot.retryBlob, credit.blob);
    assert.equal(credit.slot.retryReason, null);
    assert.equal(credit.events.beacons, 1);

    const expired = await runSheet({
      code: 'session_expired',
      message: 'Phiên này không nhận thêm bản ghi (đã nộp hoặc đã quá 24 giờ), nên câu vừa ghi chưa gửi được. Các câu đã gửi vẫn được lưu.',
    }, 'saved');
    assert.equal(expired.slot.state, 'saved');
    assert.equal(expired.slot.retryBlob, expired.blob);
    assert.equal(expired.slot.retryReason, 'session_expired');
    assert.ok(expired.slot.error.startsWith('Lần ghi âm lại này chưa gửi được, bản ghi trước vẫn còn. '));
    assert.equal(expired.events.beacons, 1);

    for (const hadWork of [null, 'saved']) {
      const noAns = await runSheet({
        code: 'no_answer',
        detail: { code: 'no_answer', message: 'Không nhận dạng được giọng nói. Hãy kiểm tra microphone và thử lại.' },
      }, hadWork);
      assert.equal(noAns.slot.state, hadWork || 'idle');
      assert.equal(noAns.slot.retryBlob, null);
      assert.equal(noAns.slot.retryDuration, null);
      assert.equal(noAns.slot.retryHadWork, null);
      assert.equal(noAns.slot.retryReason, null);
      assert.equal(noAns.events.beacons, 0);
      assert.equal(noAns.slot.error.includes('Bản ghi trước vẫn còn.'), Boolean(hadWork));
    }

    const net = await runSheet({ code: 'ambiguous_commit', message: 'lost' }, null);
    assert.equal(net.slot.error, 'Chưa gửi được câu này. Bản ghi vẫn còn trên thiết bị — hãy gửi lại.');
    assert.equal(net.slot.retryBlob, net.blob);
    assert.equal(net.events.beacons, 1);
  });
});
