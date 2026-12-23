/**
 * SPK-NO-ANSWER-GATE-1 (mục 185, D-221): the server's sentence for a near-silent
 * take reaches the practice screen, the class sheet and the Full Test list.
 */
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


const MESSAGE = 'Chưa nghe rõ câu trả lời. Hãy kiểm tra micro, nói to và nói thành câu rồi ghi lại.';

/** The error the real submission controller raises for the server's 422. */
async function refusedByServer() {
  const controller = makeController({
    getSession: async () => ({ responses: [], submission_retry_safe: true }),
    upload: async () => {
      throw Object.assign(new Error('HTTP 422'), { status: 422, detail: { code: 'no_answer', message: MESSAGE } });
    },
  });
  try {
    await controller.submit({ sessionId: 's', questionId: 'q1', blob: { id: 'take' } });
  } catch (error) {
    return error;
  }
  throw new Error('expected the server refusal');
}

describe('SPK-NO-ANSWER-GATE-1 (#185 / D-221) learner screens', () => {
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

  test('Part 1, 3 and Part 2 show the server sentence and offer a new take', async () => {
    const err = await refusedByServer();
    assert.equal(err.code, 'no_answer');
    for (const part of [1, 3]) {
      const shown = await runUpload(err, part);
      assert.deepEqual(shown.recErr, [MESSAGE]);
      assert.deepEqual(shown.states, ['prep']);
      assert.equal(shown.resets, 1);
    }
    const p2 = await runUpload(err, 2);
    assert.equal(p2.nativePart2[0].tooShortMessage, MESSAGE);
    assert.deepEqual(p2.states, ['p2a']);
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

  test('the class sheet shows it and keeps the earlier take', async () => {
    const err = await refusedByServer();
    const first = await runSheet(err, null);
    assert.equal(first.slot.error, MESSAGE);
    assert.equal(first.slot.retryBlob, null, 'the same silent take must not be offered again');
    const again = await runSheet(err, 'saved');
    assert.equal(again.slot.state, 'saved');
    assert.ok(again.slot.error.includes(MESSAGE) && again.slot.error.includes('Bản ghi trước vẫn còn.'));
  });

  test('the Full Test list names the answer and the reason', () => {
    const slice = (from, to) => {
      const start = PRACTICE.indexOf(from);
      return PRACTICE.slice(start, PRACTICE.indexOf(to, start));
    };
    const format = new Function('_ftPartCache', `
      ${slice('  function _questionIdOf(q) {', '  function _confirmedIdsFromSession(')}
      ${slice('  function _rejectedReasonText(code) {', '  var _ftCompletenessTimer = null;')}
      return _formatRejectedItem;
    `)({ p1: { sessionData: { part: 1 }, questions: [{ id: 'q1' }, { id: 'q2' }] } });
    assert.equal(
      format({ sessionId: 'p1', questionId: 'q2', code: 'no_answer' }),
      'Part 1, câu 2: chưa nghe rõ câu trả lời',
    );
  });
});
