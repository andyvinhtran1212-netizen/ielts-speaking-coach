import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  findPersistedSpeakingResponse,
  speakingAudioFilename,
  speakingSubmissionId,
  SpeakingSubmissionController,
} from '../public/js/speaking-submission-controller.mjs';

const FRONTEND = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const readFrontend = (...parts) => readFileSync(path.join(FRONTEND, ...parts), 'utf8');
const BRIDGE = readFrontend(
  'app', '(authed-practice)', 'practice', 'session', 'practice-submission-bridge.tsx',
);
const BOOT = readFrontend(
  'app', '(authed-practice)', 'practice', 'session', 'practice-session-boot.tsx',
);
const PRACTICE = readFrontend('public', 'js', 'practice.js');
const API = readFrontend('public', 'js', 'api.js');

class FakeFormData {
  constructor() { this.entries = []; }
  append(...entry) { this.entries.push(entry); }
}

const TOKEN = '11111111-1111-4111-8111-111111111111';
function controller(overrides = {}) {
  const getSession = overrides.getSession || (async () => ({ responses: [] }));
  return new SpeakingSubmissionController({
    FormDataCtor: FakeFormData,
    createSubmissionId: () => TOKEN,
    upload: async () => ({ response_id: 'r-1', overall_band: 7 }),
    ...overrides,
    getSession: async (...args) => ({ submission_retry_safe: true, ...await getSession(...args) }),
  });
}

test('Safari 15 mints a secure UUID from random bytes without randomUUID', () => {
  let calls = 0;
  const id = speakingSubmissionId({ getRandomValues(bytes) { calls++; bytes.fill(0); return bytes; } });
  assert.equal(id, '00000000-0000-4000-8000-000000000000');
  assert.equal(calls, 1);
  assert.throws(() => speakingSubmissionId({}), error => error.code === 'runtime_unavailable');
});

describe('SpeakingSubmissionController', () => {
  test('sends the canonical multipart contract and URL-encodes session ids', async () => {
    let call;
    const c = controller({
      upload: async (url, body) => {
        call = { url, body };
        return { response_id: 'r-1' };
      },
    });
    const blob = { bytes: 12 };
    await c.submit({ sessionId: 'session / one', questionId: 'q-1', blob });
    assert.equal(call.url, '/sessions/session%20%2F%20one/responses');
    assert.deepEqual(call.body.entries, [
      ['question_id', 'q-1'],
      ['audio_file', blob, 'response.webm'],
      ['submission_id', TOKEN],
      ['expected_revision', 'absent'],
    ]);
  });

  test('uses the recorder MIME for the filename so Safari MP4 is not mislabeled WebM', async () => {
    let uploaded;
    const c = controller({
      upload: async (_url, body) => {
        uploaded = body;
        return { response_id: 'r-1' };
      },
    });
    await c.submit({
      sessionId: 's',
      questionId: 'q',
      blob: { type: 'audio/mp4;codecs=mp4a.40.2' },
    });
    assert.equal(uploaded.entries[1][2], 'response.m4a');
    assert.equal(speakingAudioFilename({ type: 'audio/ogg;codecs=opus' }), 'response.ogg');
    assert.equal(speakingAudioFilename({ type: '' }), 'response.webm');
  });

  test('coalesces concurrent submits for one session/question', async () => {
    let release;
    let calls = 0;
    const c = controller({
      upload: () => {
        calls += 1;
        return new Promise((resolve) => { release = resolve; });
      },
    });
    const blob = {};
    const first = c.submit({ sessionId: 's', questionId: 'q', blob });
    const second = c.submit({ sessionId: 's', questionId: 'q', blob });
    assert.equal(first, second);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(calls, 1);
    release({ response_id: 'r' });
    await first;
  });

  test('serializes different takes for one question instead of dropping the newer blob', async () => {
    const calls = [];
    const c = controller({
      upload: (_url, body) => new Promise((resolve) => { calls.push({ body, resolve }); }),
    });
    const firstBlob = { take: 'A' };
    const secondBlob = { take: 'B' };
    const first = c.submit({ sessionId: 's', questionId: 'q', blob: firstBlob });
    const second = c.submit({ sessionId: 's', questionId: 'q', blob: secondBlob });
    assert.notEqual(first, second);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(calls.length, 1);
    calls[0].resolve({ response_id: 'r-a' });
    assert.equal((await first).response_id, 'r-a');
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(calls.length, 2);
    assert.equal(calls[1].body.entries[1][1], secondBlob);
    calls[1].resolve({ response_id: 'r-b' });
    assert.equal((await second).response_id, 'r-b');
  });

  test('preserves structured short-audio and persistence failures', async () => {
    const short = Object.assign(new Error('short'), {
      status: 422,
      detail: { code: 'audio_too_short', part: 1 },
    });
    await assert.rejects(
      controller({ upload: async () => { throw short; } }).submit({
        sessionId: 's', questionId: 'q', blob: {},
      }),
      (error) => error.code === 'audio_too_short' && error.detail.part === 1,
    );

    const persist = Object.assign(new Error('save'), {
      status: 500,
      detail: { error_code: 'response_persist_failed' },
    });
    await assert.rejects(
      controller({ upload: async () => { throw persist; } }).submit({
        sessionId: 's', questionId: 'q', blob: {},
      }),
      (error) => error.code === 'response_persist_failed',
    );
  });

  test('reconciles network/5xx and malformed success against canonical responses', async () => {
    for (const outcome of [new TypeError('Failed to fetch'), null]) {
      const c = controller({
        upload: async () => {
          if (outcome instanceof Error) throw outcome;
          return outcome;
        },
        getSession: async () => ({
          responses: [{ id: 'saved-r', question_id: 'q', feedback: '{}', submission_id: TOKEN }],
        }),
      });
      const result = await c.submit({ sessionId: 's', questionId: 'q', blob: {} });
      assert.equal(result.response_id, 'saved-r');
      assert.equal(result._reconciled, true);
      assert.equal(result._persisted_response.id, 'saved-r');
    }
  });

  test('absence or failed readback remains ambiguous, never becomes false success', async () => {
    const network = new TypeError('Failed to fetch');
    for (const getSession of [
      async () => ({ responses: [] }),
      async () => { throw new Error('read failed'); },
    ]) {
      await assert.rejects(
        controller({
          upload: async () => { throw network; },
          getSession,
        }).submit({ sessionId: 's', questionId: 'q', blob: {} }),
        (error) => error.code === 'ambiguous_commit',
      );
    }
  });

  test('does not mistake a pre-existing retake row for proof of a new commit', async () => {
    const network = new TypeError('Failed to fetch');
    await assert.rejects(
      controller({
        upload: async () => { throw network; },
        getSession: async () => ({
          responses: [{ id: 'old-row', question_id: 'q' }],
        }),
      }).submit({
        sessionId: 's', questionId: 'q', blob: {}, priorResponseId: 'old-row',
      }),
      (error) => error.code === 'ambiguous_commit',
    );
  });

  test('a concrete non-audio 4xx is rejected without an unnecessary readback', async () => {
    let reads = 0;
    const denied = Object.assign(new Error('denied'), { status: 400 });
    await assert.rejects(
      controller({
        upload: async () => { throw denied; },
        getSession: async () => { reads += 1; return { responses: [] }; },
      }).submit({ sessionId: 's', questionId: 'q', blob: {} }),
      (error) => error.code === 'submission_rejected',
    );
    assert.equal(reads, 1);
  });

  test('auth, ownership and missing-session failures keep distinct actionable codes', async () => {
    for (const [status, code] of [
      [401, 'auth_required'],
      [403, 'submission_forbidden'],
      [404, 'session_unavailable'],
    ]) {
      const rejected = Object.assign(new Error('rejected'), {
        status,
        request_id: `req-${status}`,
        ref: `ref-${status}`,
      });
      await assert.rejects(
        controller({ upload: async () => { throw rejected; } }).submit({
          sessionId: 's', questionId: 'q', blob: {},
        }),
        (error) => (
          error.code === code
          && error.request_id === `req-${status}`
          && error.ref === `ref-${status}`
        ),
      );
    }
  });

  test('credit exhaustion and no_entitlement classify before status, skip reconcile, and clear unconfirmed', async () => {
    const classErr = Object.assign(new Error('HTTP 402'), {
      status: 402,
      detail: {
        error_code: 'insufficient_credits',
        credit_source: 'class',
        message: 'Bạn đã dùng hết lượt chấm AI.',
        balance: 0,
      },
    });
    let classReads = 0;
    const classCtrl = controller({
      upload: async () => { throw classErr; },
      getSession: async () => { classReads += 1; return { responses: [] }; },
    });
    await assert.rejects(
      classCtrl.submit({ sessionId: 's', questionId: 'q', blob: {} }),
      (error) => (
        error.code === 'credits_exhausted'
        && error.message === 'Bạn đã hết lượt chấm AI. Liên hệ giáo viên để được cấp thêm. Bản ghi chỉ còn ở trang này; tải lại hay đóng trang là mất.'
      ),
    );
    assert.equal(classReads, 1);
    assert.equal(classCtrl.unconfirmed.size, 0);

    const onlineErr = Object.assign(new Error('HTTP 402'), {
      status: 402,
      detail: {
        error_code: 'insufficient_credits',
        credit_source: 'online',
        message: 'Bạn đã dùng hết lượt chấm AI.',
        balance: 0,
      },
    });
    let onlineReads = 0;
    const onlineCtrl = controller({
      upload: async () => { throw onlineErr; },
      getSession: async () => { onlineReads += 1; return { responses: [] }; },
    });
    await assert.rejects(
      onlineCtrl.submit({ sessionId: 's', questionId: 'q', blob: {} }),
      (error) => (
        error.code === 'credits_exhausted'
        && error.message === 'Bạn đã hết lượt chấm AI. Mở Tài khoản ở thẻ khác để xem khoá học và lượt AI. Bản ghi chỉ còn ở trang này; tải lại hay đóng trang là mất.'
      ),
    );
    assert.equal(onlineReads, 1);
    assert.equal(onlineCtrl.unconfirmed.size, 0);

    const bare402 = Object.assign(new Error('HTTP 402'), { status: 402 });
    let bare402Reads = 0;
    await assert.rejects(
      controller({
        upload: async () => { throw bare402; },
        getSession: async () => { bare402Reads += 1; return { responses: [] }; },
      }).submit({ sessionId: 's', questionId: 'q', blob: {} }),
      (error) => error.code === 'ambiguous_commit',
    );
    assert.equal(bare402Reads, 2);

    const noEntErr = Object.assign(new Error('Tài khoản chưa có khoá học dùng được cho phần này.'), {
      status: 403,
      detail: {
        error_code: 'no_entitlement',
        credit_source: 'online',
        message: 'Tài khoản chưa có khoá học dùng được cho phần này.',
      },
    });
    let noEntReads = 0;
    const noEntCtrl = controller({
      upload: async () => { throw noEntErr; },
      getSession: async () => { noEntReads += 1; return { responses: [] }; },
    });
    await assert.rejects(
      noEntCtrl.submit({ sessionId: 's', questionId: 'q', blob: {} }),
      (error) => (
        error.code === 'no_entitlement'
        && error.message === 'Tài khoản chưa có khoá học dùng được cho phần này.'
      ),
    );
    assert.equal(noEntReads, 1);
    assert.equal(noEntCtrl.unconfirmed.size, 0);

    const bare403 = Object.assign(new Error('HTTP 403'), { status: 403 });
    let bare403Reads = 0;
    await assert.rejects(
      controller({
        upload: async () => { throw bare403; },
        getSession: async () => { bare403Reads += 1; return { responses: [] }; },
      }).submit({ sessionId: 's', questionId: 'q', blob: {} }),
      (error) => error.code === 'submission_forbidden',
    );
    assert.equal(bare403Reads, 1);

    for (const [status, errorCode] of [
      [409, 'grading_in_progress'],
      [409, 'already_graded'],
      [503, 'credits_unavailable'],
    ]) {
      let replayReads = 0;
      const err = Object.assign(new Error(`HTTP ${status}`), {
        status,
        detail: { error_code: errorCode, message: 'retry' },
      });
      await assert.rejects(
        controller({
          upload: async () => { throw err; },
          getSession: async () => { replayReads += 1; return { responses: [] }; },
        }).submit({ sessionId: 's', questionId: 'q', blob: {} }),
        (caught) => caught.code === 'ambiguous_commit',
      );
      assert.equal(replayReads, 2);
    }
  });

  test('timeout, conflict and throttling statuses reconcile because commit may be ambiguous', async () => {
    for (const status of [408, 409, 425, 429]) {
      let reads = 0;
      const uncertain = Object.assign(new Error('uncertain'), { status });
      const result = await controller({
        upload: async () => { throw uncertain; },
        getSession: async () => {
          reads += 1;
          return { responses: [{ id: `r-${status}`, question_id: 'q', submission_id: reads > 1 ? TOKEN : null }] };
        },
      }).submit({ sessionId: 's', questionId: 'q', blob: {} });
      assert.equal(result.response_id, `r-${status}`);
      assert.equal(reads, 2);
    }
  });

  test('destroy blocks new work but deliberately does not abort a committing mutation', async () => {
    let release;
    const c = controller({
      upload: () => new Promise((resolve) => { release = resolve; }),
    });
    const pending = c.submit({ sessionId: 's', questionId: 'q', blob: {} });
    await new Promise(resolve => setImmediate(resolve));
    c.destroy();
    release({ response_id: 'r' });
    assert.equal((await pending).response_id, 'r');
    await assert.rejects(
      c.submit({ sessionId: 's', questionId: 'q2', blob: {} }),
      (error) => error.code === 'disposed',
    );
  });

  test('bounds a stalled upload and readback even when the transports ignore abort', async () => {
    let uploadSignal, readSignal, reads = 0;
    const c = controller({
      submissionTimeoutMs: 5,
      readbackTimeoutMs: 5,
      upload: (_path, _body, { signal }) => {
        uploadSignal = signal;
        return new Promise(() => {});
      },
      getSession: (_path, { signal }) => {
        readSignal = signal;
        if (++reads === 1) return { responses: [] };
        return new Promise(() => {});
      },
    });
    await assert.rejects(c.submit({ sessionId: 's', questionId: 'q', blob: {} }),
      error => error.code === 'ambiguous_commit');
    assert.equal(uploadSignal.aborted, true);
    assert.equal(readSignal.aborted, true);
    assert.equal(c.pending.size, 0);
  });

  test('retry checks a later persisted response and never sends the same take again', async () => {
    let calls = 0;
    let saved = false;
    const c = controller({
      submissionTimeoutMs: 5,
      upload: () => { calls++; return new Promise(() => {}); },
      getSession: async () => ({ responses: saved ? [{ id: 'saved', question_id: 'q', submission_id: TOKEN }] : [] }),
    });
    const input = { sessionId: 's', questionId: 'q', blob: {} };
    await assert.rejects(c.submit(input), error => error.code === 'ambiguous_commit');
    saved = true;
    const first = c.submit(input);
    const second = c.submit(input);
    assert.equal(first, second);
    assert.equal((await first).response_id, 'saved');
    assert.equal(calls, 1);
  });

  test('retry and a newer take can proceed when the old upload never settles', async () => {
    const calls = [];
    let sequence = 0;
    const c = controller({
      createSubmissionId: () => `${++sequence}`,
      submissionTimeoutMs: 5,
      upload: (_url, body) => {
        calls.push(body.entries);
        if (calls.length === 1) return new Promise(() => {});
        return { response_id: 'retry-receipt' };
      },
    });
    const input = { sessionId: 's', questionId: 'q', blob: {} };
    await assert.rejects(c.submit(input));
    assert.equal((await c.submit(input)).response_id, 'retry-receipt');
    await c.submit({ ...input, blob: {} });
    assert.equal(calls.length, 3);
    assert.equal(calls[0][2][1], calls[1][2][1], 'same audio retains its idempotency key');
    assert.notEqual(calls[1][2][1], calls[2][2][1], 'rerecord uses a fresh key');
  });

  test('retry preserves the exact blob and only uploads after the old request settles and readback is empty', async () => {
    const calls = [];
    let reads = 0;
    const c = controller({
      submissionTimeoutMs: 5,
      upload: (_url, body, { signal }) => {
        calls.push({ body, signal, reads });
        if (calls.length === 2) return { response_id: 'retry-receipt' };
        return new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
        });
      },
      getSession: async () => { reads++; return { responses: [] }; },
    });
    const blob = { type: 'audio/mp4' };
    const input = { sessionId: 's', questionId: 'q', blob };
    await assert.rejects(c.submit(input));
    assert.equal((await c.submit(input)).response_id, 'retry-receipt');
    assert.equal(calls.length, 2);
    assert.equal(calls[0].signal.aborted, true);
    assert.equal(calls[1].reads, 3, 'retry readback happened before the second upload');
    assert.equal(calls[1].body.entries[1][1], blob);
    assert.equal(calls[1].body.entries[1][2], 'response.m4a');
  });

  test('a failed retry readback cannot trigger another upload', async () => {
    let calls = 0;
    let reads = 0;
    const c = controller({
      upload: async () => { calls++; throw new TypeError('Failed to fetch'); },
      getSession: async () => {
        if (++reads === 1) return { responses: [] };
        throw new Error('readback offline');
      },
    });
    const input = { sessionId: 's', questionId: 'q', blob: {} };
    await assert.rejects(c.submit(input));
    await assert.rejects(c.submit(input), error => error.code === 'ambiguous_commit');
    assert.equal(calls, 1);
  });

  test('retry of a retake never accepts the response id that existed before submission', async () => {
    let calls = 0;
    const c = controller({
      submissionTimeoutMs: 5,
      upload: () => { calls++; return new Promise(() => {}); },
      getSession: async () => ({ responses: [{ id: 'old-row', question_id: 'q' }] }),
    });
    const input = { sessionId: 's', questionId: 'q', blob: {}, priorResponseId: 'old-row' };
    await assert.rejects(c.submit(input));
    await assert.rejects(c.submit(input), error => error.code === 'ambiguous_commit');
    assert.equal(calls, 2);
  });
});

test('findPersistedSpeakingResponse requires the exact question and a row id', () => {
  const session = { responses: [
    { id: '', question_id: 'q' },
    { id: 'other', question_id: 'q2' },
    { id: 'wanted', question_id: 'q' },
  ] };
  assert.equal(findPersistedSpeakingResponse(session, 'q').id, 'wanted');
  assert.equal(findPersistedSpeakingResponse(session, 'missing'), null);
});

test('findPersistedSpeakingResponse accepts a sealed-safe response receipt', () => {
  const session = {
    responses: [],
    response_receipts: [{ id: 'sealed-row', question_id: 'q' }],
  };
  assert.equal(findPersistedSpeakingResponse(session, 'q').id, 'sealed-row');
});

describe('Next Speaking submission integration', () => {
  test('bridge owns transport lifecycle and removes only its own global', () => {
    assert.match(BRIDGE, /new SpeakingSubmissionController/);
    assert.match(BRIDGE, /useAuth\(\)/);
    assert.match(BRIDGE, /win\.api\.uploadWith/);
    assert.match(BRIDGE, /win\.api\.getWith/);
    assert.match(BRIDGE, /\[status, user\?\.id\]/);
    assert.match(BRIDGE, /win\.PracticeSubmission = submission/);
    assert.match(BRIDGE, /submission\.destroy\(\)/);
    assert.match(BRIDGE, /win\.PracticeSubmission === submission/);
    assert.match(BRIDGE, /delete win\.PracticeSubmission/);
  });

  test('boot requires native submission before starting the legacy orchestrator', () => {
    assert.match(BOOT, /PracticeSubmission\?\.submit/);
    assert.match(BOOT, /native submission/);
    assert.match(BOOT, /api\?\.uploadWith/);
    assert.match(API, /uploadWith: function \(path, fd, opts, hdrs\)/);
  });

  test('practice, test_full and sheet all use the shared transport', () => {
    assert.match(PRACTICE, /function _submitResponseTransport/);
    assert.match(PRACTICE, /data = await _submitResponseTransport\(_sessionId, questionId, blob, \{/);
    assert.match(PRACTICE, /: _submitResponseTransport\(sessionId, questionId, blob, submitOpts\)/);
    assert.match(PRACTICE, /nativeFullTest\.submitAnswer\(\{/);
    assert.match(PRACTICE, /submitOpts\.priorResponseId = _knownResponseId\(questionId\)/);
    assert.match(PRACTICE, /nativeSubmission\.submit\(\{/);
    assert.match(PRACTICE, /priorResponseId: s\.resp && \(s\.resp\.id \|\| s\.resp\.response_id\)/);
  });

  test('unconfirmed native mutations keep the recording and never enter feedback', () => {
    const start = PRACTICE.indexOf('async function _uploadAndGrade');
    const end = PRACTICE.indexOf('function _gradeMissingPersist', start);
    const body = PRACTICE.slice(start, end);
    assert.match(body, /err && err\.code === 'ambiguous_commit'/);
    assert.match(body, /nativeSubmission \|\| \(err && err\.code === 'runtime_unavailable'\)/);
    assert.match(body, /_handlePersistFailure\(\{ message: retryMessage \}\)/);
  });

  test('positive reconciliation rehydrates canonical feedback before rendering', () => {
    assert.match(PRACTICE, /data\._reconciled && data\._persisted_response/);
    assert.match(PRACTICE, /var row = data\._persisted_response;[\s\S]{0,80}_respToFeedbackData\(row\)/);
    assert.match(PRACTICE, /r\.grading_status === 'failed' \|\| fb\._failed/);
  });

  test('reconciled rows still being graded never render as completed feedback', () => {
    const start = PRACTICE.indexOf('  function _normalizeSubmissionResult(data) {');
    const end = PRACTICE.indexOf('  function _submissionFilename(blob) {', start);
    const normalize = new Function(
      '_respToFeedbackData', '_respGraded', '_respFailed',
      PRACTICE.slice(start, end) + ' return _normalizeSubmissionResult;',
    )(
      (row) => ({ response_id: row.id }),
      () => false,
      () => false,
    );
    const result = normalize({
      _reconciled: true,
      _persisted_response: { id: 'r', question_id: 'q', grading_status: 'processing' },
    });
    assert.equal(result.response_id, 'r');
    assert.equal(result._stub, true);
    assert.equal(result._reason, 'reconciled_pending_grading');
    assert.match(
      PRACTICE,
      /g\._reason === 'reconciled_pending_grading'[\s\S]{0,240}điểm sẽ cập nhật từ bản đã lưu/,
    );
  });

  test('native bridge loss fails closed and legacy fallback keeps the audio extension truthful', async () => {
    const start = PRACTICE.indexOf('  var _nativeSubmissionSeen = false;');
    const end = PRACTICE.indexOf('  function _handleRecordedBlob(blob, elapsed) {', start);
    class FakeFormData {
      constructor() { this.entries = []; }
      append(...entry) { this.entries.push(entry); }
    }
    function build(windowObject) {
      return new Function(
        'window', 'FormData', '_respToFeedbackData', '_respGraded', '_respFailed',
        PRACTICE.slice(start, end) + ' return _submitResponseTransport;',
      )(windowObject, FakeFormData, () => ({}), () => true, () => false);
    }

    let legacyCalls = 0;
    const win = {
      PracticeSubmission: { submit: async () => ({ response_id: 'r' }), destroy() {} },
      api: { upload: async () => { legacyCalls += 1; } },
    };
    const submit = build(win);
    await submit('s', 'q', { type: 'audio/webm' }, {});
    delete win.PracticeSubmission;
    await assert.rejects(submit('s', 'q2', { type: 'audio/webm' }, {}), /tạm thời chưa sẵn sàng/);
    assert.equal(legacyCalls, 0);

    let uploaded;
    const legacy = build({ api: { upload: async (_path, body) => { uploaded = body; return {}; } } });
    const mp4 = { type: 'audio/mp4;codecs=mp4a.40.2' };
    await legacy('s', 'q', mp4, {});
    assert.deepEqual(uploaded.entries[1], ['audio_file', mp4, 'response.m4a']);
  });

  test('full-test accounting deduplicates duplicate callers for one session/question', async () => {
    const start = PRACTICE.indexOf('  function _submitGradingEager(sessionId, questionId, blob, opts) {');
    const end = PRACTICE.indexOf('  function _advanceTestMode() {', start);
    const run = new Function(
      '_submitResponseTransport', '_knownResponseId', '_getNativeFullTest',
      '_renderSubmitFailureNotice', 'console', `
        var _testMode = 'test_full';
        var _ftSubmitTotal = 0, _ftSubmitFailures = [], _ftSubmitKeys = {};
        var _ftSubmitFailureKeys = {};
        var _ftLegacyPending = {};
        var _playerGeneration = 1, _playerActive = true;
        ${PRACTICE.slice(start, end)}
        return (async () => {
          await Promise.all([
            _submitGradingEager('s', 'q', {}, {}),
            _submitGradingEager('s', 'q', {}, {}),
          ]);
          return { total: _ftSubmitTotal, failures: _ftSubmitFailures };
        })();
      `,
    );
    const result = await run(
      async () => { throw new Error('offline'); },
      () => null,
      () => null,
      () => {},
      { warn() {} },
    );
    assert.equal(result.total, 1);
    assert.deepEqual(result.failures, ['q']);
  });

  test('legacy finalize waits for a delayed upload and blocks acceptance when it rejects', async () => {
    const eagerStart = PRACTICE.indexOf('  function _submitGradingEager(sessionId, questionId, blob, opts) {');
    const eagerEnd = PRACTICE.indexOf('  function _advanceTestMode() {', eagerStart);
    const finalizeStart = PRACTICE.indexOf('  function _fireAndForgetFullTestGrading() {');
    const finalizeEnd = PRACTICE.indexOf('  function _onFullTestFinalizeAccepted', finalizeStart);
    const events = [];
    let rejectUpload;
    let finalizeCalls = 0;
    const run = new Function(
      '_submitResponseTransport', 'window', 'events', 'console', `
        var _testMode = 'test_full';
        var _ftSubmitTotal = 0, _ftSubmitFailures = [], _ftSubmitKeys = {};
        var _ftSubmitFailureKeys = {}, _ftLegacyPending = {};
        var _ftAllSessionIds = ['p1', 'p2', 'p3'], _sessionId = 'p3', _sittingId = null;
        var _playerGeneration = 1, _playerActive = true;
        function _knownResponseId() { return null; }
        function _getNativeFullTest() { return null; }
        function _renderSubmitFailureNotice() { events.push('notice'); }
        function _releaseRecorderResources() {}
        function showState(state) { events.push('state:' + state); }
        function _setFullTestCompletionPhase(phase) { events.push('phase:' + phase); }
        function _onFullTestFinalizeAccepted() { events.push('accepted'); }
        ${PRACTICE.slice(eagerStart, eagerEnd)}
        ${PRACTICE.slice(finalizeStart, finalizeEnd)}
        return {
          submit: () => _submitGradingEager('p3', 'q-last', {}, {}),
          finish: _fireAndForgetFullTestGrading,
        };
      `,
    )(
      () => new Promise((_resolve, reject) => { rejectUpload = reject; }),
      {
        api: {
          postWith: async () => {
            finalizeCalls += 1;
            return { accepted: true };
          },
        },
      },
      events,
      { warn() {} },
    );

    const upload = run.submit();
    const finishing = run.finish();
    await Promise.resolve();
    assert.equal(finalizeCalls, 0, 'finalize must not outrun the delayed upload');
    rejectUpload(new Error('offline'));
    await upload;
    await finishing;
    assert.equal(finalizeCalls, 0, 'a rejected upload blocks finalize entirely');
    assert.ok(events.includes('phase:legacy-upload-error'));
    assert.ok(!events.includes('accepted'));
  });

  test('Part 2 keeps the take playable and explicitly offers retry or rerecord', () => {
    const page = readFrontend('public', 'pages', 'practice.html');
    assert.match(page, /id="p2a-submit-retry"/);
    assert.match(page, /PracticeApp\.retryP2Submission\(\)/);
    assert.match(page, /PracticeApp\.discardP2SubmissionRetry\(\)/);
    const start = PRACTICE.indexOf('function _handlePersistFailure');
    const end = PRACTICE.indexOf('function _showPartialNote', start);
    const body = PRACTICE.slice(start, end);
    assert.match(body, /_showP2SubmissionRetry\(msg\)/);
    assert.doesNotMatch(body, /part === 2[\s\S]{0,180}?_resetRecorder\(\)/);
    assert.match(
      PRACTICE,
      /_p2RetryPlaybackUrl = _createManagedObjectUrl\('p2-retry-playback', _recordedBlob\)/,
    );
  });

  test('SPK-ACCESS-LOST-ERROR-1 (#163): classifies 409 cohort_archived and 403 access loss without reconciling', async () => {
    const cases = [
      {
        name: '409 cohort_archived -> class_archived with backend message',
        err: Object.assign(new Error('HTTP 409'), {
          status: 409,
          detail: { code: 'cohort_archived', message: 'Lớp đã được lưu trữ.' },
        }),
        expectedCode: 'class_archived',
        expectedMessage: 'Lớp đã được lưu trữ.',
      },
      {
        name: '403 plain string -> access_lost with contact suffix',
        err: Object.assign(new Error('HTTP 403'), {
          status: 403,
          detail: 'Bạn không còn thuộc lớp này.',
        }),
        expectedCode: 'access_lost',
        expectedMessage: 'Bạn không còn thuộc lớp này. Hãy liên hệ giáo viên hoặc kiểm tra mã kích hoạt.',
      },
      {
        name: '403 account_suspended -> access_lost with backend message',
        err: Object.assign(new Error('HTTP 403'), {
          status: 403,
          detail: { code: 'account_suspended', message: 'Tài khoản đang tạm khoá.' },
        }),
        expectedCode: 'access_lost',
        expectedMessage: 'Tài khoản đang tạm khoá. Hãy liên hệ giáo viên hoặc kiểm tra mã kích hoạt.',
      },
      {
        name: '403 empty detail -> submission_forbidden',
        err: Object.assign(new Error('HTTP 403'), { status: 403, detail: null }),
        expectedCode: 'submission_forbidden',
        expectedMessage: 'Tài khoản hiện tại không có quyền gửi vào phiên này. Hãy đăng nhập đúng tài khoản.',
      },
      {
        name: '403 no_entitlement keeps D-111 branch',
        err: Object.assign(new Error('HTTP 403'), {
          status: 403,
          detail: { error_code: 'no_entitlement', message: 'Chưa có khoá học.' },
        }),
        expectedCode: 'no_entitlement',
        expectedMessage: 'Chưa có khoá học.',
      },
      {
        name: '403 unknown error_code stays submission_forbidden',
        err: Object.assign(new Error('HTTP 403'), {
          status: 403,
          detail: { error_code: 'other_policy', message: 'Blocked by policy.' },
        }),
        expectedCode: 'submission_forbidden',
        expectedMessage: 'Tài khoản hiện tại không có quyền gửi vào phiên này. Hãy đăng nhập đúng tài khoản.',
      },
    ];

    for (const tc of cases) {
      let getCalls = 0;
      const c = controller({
        getSession: async () => { getCalls += 1; return { responses: [] }; },
        upload: async () => { throw tc.err; },
      });
      await assert.rejects(
        c.submit({ sessionId: 's', questionId: 'q', blob: { take: tc.name } }),
        (error) => error.code === tc.expectedCode && error.message === tc.expectedMessage,
        tc.name,
      );
      // Only the pre-upload snapshot read runs; no post-error reconcile!
      assert.equal(getCalls, 1, `${tc.name}: must not reconcile`);
    }
  });

  test('SPK-ACCESS-LOST-ERROR-1 (#163): practice.js omits retry hint for class_archived and access_lost on P1/P3 and P2', async () => {
    const start = PRACTICE.indexOf('  function _retrySubmitLabel(part) {');
    const end = PRACTICE.indexOf('  // audit #3.4', start);
    const slice = PRACTICE.slice(start, end);

    async function runCase(err, part) {
      const shown = { rec: [], p2: [] };
      const runner = new Function(
        '_submitResponseTransport', 'shown', 'part', 'console', `
          var _playerActive = true, _playerGeneration = 1, _processingRun = 1;
          var _sessionId = 's', _sessionData = { part: part }, _processingTimer = null, _testMode = false;
          var _recordingDirty = true;
          function _getNativeSubmission() { return {}; }
          function _checkRecordedLength() { return false; }
          function _knownResponseId() { return null; }
          function _clearManagedEffect() {}
          function _handleAudioTooShort() {}
          function _roomExpired() {}
          function _clearP2SubmissionRetry() {}
          function _showFeedback() {}
          function showState() {}
          function _showRecSub() {}
          function _renderRecordedPlayback() {}
          function _showRecError(m) { shown.rec.push(m); }
          function _showP2SubmissionRetry(m) { shown.p2.push(m); }
          ${slice}
          return _uploadAndGrade;
        `,
      )(() => Promise.reject(err), shown, part, { error() {} });
      await runner({}, 'q1', 1, 1);
      return part === 2 ? shown.p2[0] : shown.rec[0];
    }

    for (const part of [1, 2]) {
      const label = part === 2 ? 'Gửi lại bản ghi' : 'Nộp để chấm điểm';
      const archived = await runCase({ code: 'class_archived', message: 'Lớp đã lưu trữ.' }, part);
      assert.equal(archived, 'Lớp đã lưu trữ.');
      assert.ok(!archived.includes(`bấm “${label}”`) && !archived.includes(`“${label}”`) && !archived.includes('“Gửi”'));

      const lost = await runCase({
        code: 'access_lost',
        message: 'Hết quyền. Hãy liên hệ giáo viên hoặc kiểm tra mã kích hoạt.',
      }, part);
      assert.equal(lost, 'Hết quyền. Hãy liên hệ giáo viên hoặc kiểm tra mã kích hoạt.');
      assert.ok(!lost.includes(`bấm “${label}”`) && !lost.includes(`“${label}”`) && !lost.includes('“Gửi”'));
    }

    const authMsg = await runCase({ code: 'auth_required', message: 'Phiên đăng nhập đã hết hạn.' }, 1);
    assert.ok(authMsg.includes('Phiên đăng nhập đã hết hạn.'));
    assert.ok(authMsg.includes('Hãy bấm “Nộp để chấm điểm” để thử lại.'));

    const ambigMsg = await runCase({ code: 'ambiguous_commit', message: 'x' }, 1);
    assert.ok(ambigMsg.includes('Chưa thể xác nhận bản ghi đã được lưu.'));
    assert.ok(ambigMsg.includes('hãy bấm “Nộp để chấm điểm”'));
  });

  test('SPK-RETRY-COPY-DEDUP-1 (#167 / #573): exact count of retry button label and final 404 session_unavailable', async () => {
    const start = PRACTICE.indexOf('  function _retrySubmitLabel(part) {');
    const end = PRACTICE.indexOf('  // audit #3.4', start);
    const slice = PRACTICE.slice(start, end);
    const countQuotedLabel = (text, part = 1) => {
      const label = part === 2 ? 'Gửi lại bản ghi' : 'Nộp để chấm điểm';
      return (text.match(new RegExp(`“${label}”`, 'g')) || []).length;
    };

    async function runCase(err, part = 1) {
      const shown = { rec: [], p2: [] };
      const runner = new Function(
        '_submitResponseTransport', 'shown', 'part', 'console', `
          var _playerActive = true, _playerGeneration = 1, _processingRun = 1;
          var _sessionId = 's', _sessionData = { part: part }, _processingTimer = null, _testMode = false;
          var _recordingDirty = true;
          function _getNativeSubmission() { return {}; }
          function _checkRecordedLength() { return false; }
          function _knownResponseId() { return null; }
          function _clearManagedEffect() {}
          function _handleAudioTooShort() {}
          function _roomExpired() {}
          function _clearP2SubmissionRetry() {}
          function _showFeedback() {}
          function showState() {}
          function _showRecSub() {}
          function _renderRecordedPlayback() {}
          function _showRecError(m) { shown.rec.push(m); }
          function _showP2SubmissionRetry(m) { shown.p2.push(m); }
          ${slice}
          return _uploadAndGrade;
        `,
      )(() => Promise.reject(err), shown, part, { error() {} });
      await runner({}, 'q1', 1, 1);
      return part === 2 ? shown.p2[0] : shown.rec[0];
    }

    assert.equal(countQuotedLabel(await runCase({ code: 'ambiguous_commit', message: 'x' })), 1);
    assert.equal(countQuotedLabel(await runCase({ status: 422, code: 'submission_rejected', message: 'x' })), 1);
    assert.equal(
      countQuotedLabel(await runCase({
        status: 500,
        code: 'response_persist_failed',
        detail: { error_code: 'response_persist_failed', message: 'Lỗi lưu phản hồi, vui lòng thử lại.' },
      })),
      1,
    );
    assert.equal(countQuotedLabel(await runCase({ code: 'ambiguous_commit', message: 'x' }, 2), 2), 1);
    for (const part of [1, 2]) {
      const s404 = await runCase({
        status: 404,
        code: 'session_unavailable',
        message: 'Phiên học này đã kết thúc hoặc không còn tồn tại. Hãy mở lại phiên học.',
      }, part);
      assert.equal(countQuotedLabel(s404, part), 0);
      assert.ok(s404.includes('Hãy mở lại phiên học.'));
    }
    assert.equal(countQuotedLabel(await runCase({ code: 'class_archived', message: 'Lớp đã lưu trữ.' })), 0);
    assert.equal(countQuotedLabel(await runCase({ code: 'access_lost', message: 'Hết quyền.' })), 0);
  });
});
