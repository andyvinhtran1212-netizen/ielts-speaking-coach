/**
 * frontend/tests/speaking-length-gate.test.mjs — Sprint 14.2.
 *
 * Source-regex sentinels and recorder integration for the audio-playback + per-Q length-gate
 * feature. Pins the surface contract between:
 *
 *   - backend/services/audio_validation.py — owns the cap table
 *     and the HTTP 422 detail shape
 *   - frontend/js/practice.js — mirrors the cap table for the
 *     pre-submit hint and dispatches on detail.code === 'audio_too_short'
 *   - frontend/js/api.js — surfaces the structured detail body
 *     via error.detail on thrown errors
 *   - frontend/pages/practice.html — hosts <audio id="rec-playback">,
 *     #rec-length-hint, and #rec-submit-btn that the JS targets
 *
 * No headless browser required: source contracts plus runtime submission
 * checks with the real recorder controller and fake media/timers.
 */

import { describe, test } from 'node:test';
import assert from 'node:assert';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SpeakingRecorderController } from '../lib/speaking-recorder-controller.mjs';
import { PRACTICE_ROOM_OFF } from './practice-room-off.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
function readFront(...parts) {
  return readFileSync(join(__dirname, '..', ...parts), 'utf8');
}
function readBack(...parts) {
  return readFileSync(join(__dirname, '..', '..', 'backend', ...parts), 'utf8');
}

const PRACTICE_JS   = readFront('js', 'practice.js');
const API_JS        = readFront('js', 'api.js');
const PRACTICE_HTML = readFront('pages', 'practice.html');
const AUDIO_VAL_PY  = readBack('services', 'audio_validation.py');
const GRADING_PY    = readBack('routers', 'grading.py');


// ── Cap-table parity: frontend mirrors backend ────────────────────────────


describe('Sprint 14.2 — cap-table parity between practice.js and audio_validation.py', () => {

  test('practice.js declares MIN_RECORD_SEC = { 1:15, 2:80, 3:25 }', () => {
    // Pin the exact object literal so any drift forces an explicit
    // re-read of audio_validation.MIN_DURATION_BY_PART.
    assert.match(
      PRACTICE_JS,
      /var\s+MIN_RECORD_SEC\s*=\s*\{\s*1\s*:\s*15\s*,\s*2\s*:\s*80\s*,\s*3\s*:\s*25\s*\}/,
      'practice.js MIN_RECORD_SEC must match backend cap table',
    );
  });

  test('audio_validation.py declares MIN_DURATION_BY_PART = { 1:15, 2:80, 3:25 }', () => {
    // Strip whitespace + newlines for a robust match against the dict.
    // Trailing comma in the source is canonical PEP 8, so the pattern
    // tolerates it explicitly.
    const compact = AUDIO_VAL_PY.replace(/\s+/g, '');
    assert.match(
      compact,
      /MIN_DURATION_BY_PART(?::dict\[int,int\])?=\{1:15,2:80,3:25,?\}/,
      'backend MIN_DURATION_BY_PART must equal {1:15, 2:80, 3:25}',
    );
  });

  test('practice.js carries a comment naming the backend file as source of truth', () => {
    // If the cap table diverges, future-you needs to know where to
    // look. Anchor a discoverability comment.
    assert.match(
      PRACTICE_JS,
      /backend\/services\/audio_validation\.py/,
      'practice.js must point at the canonical cap-table file',
    );
  });

});


// ── HTML: playback widget + length hint + submit-btn id are present ───────


describe('Sprint 14.2 — practice.html exposes the playback widget contract', () => {

  test('#rec-playback <audio controls preload="metadata"> exists', () => {
    // The <audio> element is what the JS targets via getElementById.
    // Pin the id, the controls attribute, and the preload mode so a
    // stylistic cleanup cannot silently remove them.
    assert.match(PRACTICE_HTML, /<audio[^>]*id="rec-playback"[^>]*>/);
    assert.match(PRACTICE_HTML, /id="rec-playback"[\s\S]*?controls/);
    assert.match(PRACTICE_HTML, /id="rec-playback"[\s\S]*?preload="metadata"/);
  });

  test('#rec-length-hint <p> exists inside the recorded sub-state', () => {
    assert.match(PRACTICE_HTML, /<p[^>]*id="rec-length-hint"[^>]*>/);
  });

  test('#rec-submit-btn id is wired (so the gate can disable submit)', () => {
    // Before Sprint 14.2 the submit button had no id; the gate needs
    // one to drive the disabled state.
    assert.match(PRACTICE_HTML, /id="rec-submit-btn"/);
    // Must still be invoked via submitRecording() — pin the wire-up
    // so a rename of submitRecording elsewhere catches both sites.
    assert.match(
      PRACTICE_HTML,
      /id="rec-submit-btn"[\s\S]{0,400}onclick="PracticeApp\.submitRecording\(\)"/,
    );
  });

  test('playback widget sits after the recorded sub-state opens, before any later sub-state', () => {
    // The playback must only render after recording stops. Use source
    // order rather than block extraction (HTML has too many nested
    // <div>s for a simple regex match).
    const recordingIdx = PRACTICE_HTML.indexOf('id="rec-recording"');
    const recordedIdx  = PRACTICE_HTML.indexOf('id="rec-recorded"');
    const playbackIdx  = PRACTICE_HTML.indexOf('id="rec-playback"');
    const hintIdx      = PRACTICE_HTML.indexOf('id="rec-length-hint"');
    assert.ok(recordingIdx > 0, '#rec-recording must exist');
    assert.ok(recordedIdx > recordingIdx,
      '#rec-recorded must come AFTER #rec-recording in source');
    assert.ok(playbackIdx > recordedIdx,
      '#rec-playback must come AFTER #rec-recorded opens (not in the live recording UI)');
    assert.ok(hintIdx > recordedIdx,
      '#rec-length-hint must come AFTER #rec-recorded opens');
  });

});


// ── JS: 422 audio_too_short dispatch + helpers wired ──────────────────────


describe('Sprint 14.2 — practice.js dispatches on backend audio_too_short detail', () => {

  test('practice.js branches on detail.code === "audio_too_short"', () => {
    // Pin the exact string the backend ships in to_detail() so a
    // rename on either side is caught by both this test and the
    // backend test_to_detail_shape_pinned.
    assert.match(
      PRACTICE_JS,
      /detail\.code\s*===\s*['"]audio_too_short['"]/,
    );
  });

  test('practice.js defines _handleAudioTooShort + uses showState("prep")', () => {
    assert.match(PRACTICE_JS, /function\s+_handleAudioTooShort\s*\(\s*detail\s*\)/);
    // P1/P3 path returns to the recording state with the recorded sub-state.
    // Larger window (2400 chars) to absorb the Part 2 branch + comments.
    assert.match(PRACTICE_JS, /_handleAudioTooShort[\s\S]{0,2400}showState\(['"]prep['"]\)/);
    assert.match(PRACTICE_JS, /_handleAudioTooShort[\s\S]{0,2400}_showRecSub\(['"]recorded['"]\)/);
  });

  test('practice.js defines _renderRecordedPlayback + _renderRecordedLengthHint', () => {
    assert.match(PRACTICE_JS, /function\s+_renderRecordedPlayback\s*\(\s*\)/);
    assert.match(PRACTICE_JS, /function\s+_renderRecordedLengthHint\s*\(\s*\)/);
    // Length hint must read both _elapsedSecs and MIN_RECORD_SEC[part].
    assert.match(
      PRACTICE_JS,
      /_renderRecordedLengthHint[\s\S]{0,600}MIN_RECORD_SEC\[/,
    );
    assert.match(
      PRACTICE_JS,
      /_renderRecordedLengthHint[\s\S]{0,600}_elapsedSecs/,
    );
  });

  test('legacy and native onRecorded converge before playback + hint helpers', () => {
    // Both recorder implementations hand the blob to one function; pin the
    // convergence as well as the user-visible playback/length gate.
    assert.match(
      PRACTICE_JS,
      /_recorder\.onstop\s*=\s*function\s*\(\)\s*\{[\s\S]{0,400}_handleRecordedBlob\(/,
    );
    assert.match(
      PRACTICE_JS,
      /onRecorded:\s*_handleRecordedBlob/,
    );
    assert.match(
      PRACTICE_JS,
      /function _handleRecordedBlob[\s\S]{0,1200}_renderRecordedPlayback\(\)[\s\S]{0,200}_renderRecordedLengthHint\(\)/,
    );
  });

  test('_resetRecorder tears down the playback URL (no blob leak)', () => {
    // The blob URL must be revoked on re-record. Pin _teardownRecordedPlayback
    // is invoked inside _resetRecorder.
    assert.match(
      PRACTICE_JS,
      /function\s+_resetRecorder\s*\(\)\s*\{[\s\S]{0,1400}_teardownRecordedPlayback\(\)/,
    );
    // And the teardown actually revokes the URL.
    assert.match(
      PRACTICE_JS,
      /function\s+_teardownRecordedPlayback[\s\S]{0,800}_revokeManagedObjectUrl\('recorded-playback', _recordedPlaybackUrl\)/,
    );
  });

});


// ── api.js: error.detail surfaced for structured 422 bodies ──────────────


describe('Sprint 14.2 — api.js attaches error.detail to thrown errors', () => {

  test('api.js sets thrown.detail = detail || null on non-2xx responses', () => {
    // Previously only error.message survived (e.g. "HTTP 422"). The
    // gate needs the full detail body so the frontend can render the
    // exact threshold the user missed.
    assert.match(API_JS, /thrown\.detail\s*=\s*detail\s*\|\|\s*null/);
    assert.match(API_JS, /thrown\.status\s*=\s*response\.status/);
  });

  test('api.js coerces object-typed detail to a readable message', () => {
    // FastAPI ships {detail: {code: ..., message: ...}} for our 422.
    // The legacy code path did `err.detail || 'HTTP ...'` which would
    // stringify the object as "[object Object]" in the thrown message.
    // Pin the object-aware coercion.
    assert.match(API_JS, /typeof\s+detail\s*===\s*['"]object['"]/);
    assert.match(API_JS, /detail\.message\s*\|\|\s*['"]HTTP\s/);
  });

});


// ── Backend wire-in: grading.py invokes validate_audio_duration ───────────


describe('Sprint 14.2 — backend grading.py wires the validator', () => {

  test('grading.py imports + invokes validate_audio_duration', () => {
    assert.match(
      GRADING_PY,
      /from\s+services\.audio_validation\s+import\s+AudioTooShortError\s*,\s*validate_audio_duration/,
    );
    assert.match(GRADING_PY, /validate_audio_duration\(duration_sec\s*,\s*part\)/);
  });

  test('grading.py surfaces AudioTooShortError as HTTP 422 with structured detail', () => {
    // Match across the full try/except for AudioTooShortError so a
    // formatting tweak (line breaks etc) doesn't break the pin.
    assert.match(
      GRADING_PY,
      /except\s+AudioTooShortError[\s\S]{0,400}HTTPException\(\s*status_code=422\s*,\s*detail=[a-z_]+\.to_detail\(\)\s*\)/,
    );
  });

});


describe('submission entry points enforce the existing duration floor', () => {
  const helper = PRACTICE_JS.slice(PRACTICE_JS.indexOf('  function _checkRecordedLength()'),
    PRACTICE_JS.indexOf('  function submitRecording()'));
  const minimums = PRACTICE_JS.match(/var MIN_RECORD_SEC\s*=\s*(\{[^;]+\});/)[1];
  const entries = [
    ['submitRecording', '  // ── Error banner'],
    ['_handleP2RecordedBlob', '  async function _startP2Speaking'],
    ['_uploadAndGrade', '  // A server 200'],
  ];
  for (const [name, end] of entries) {
    for (const mode of [null, 'test_part', 'test_full']) {
      for (const [part, min] of [[1, 15], [2, 80], [3, 25]]) {
        test(`${name} Part ${part} ${mode}: blocks short take and permits floor`, async () => {
          for (const seconds of [min - 0.1, min]) {
            let submitted = 0, advanced = 0, rejected;
            const env = {
              _sessionData: { part }, _elapsedSecs: seconds, _recordedBlob: {},
              _currentQ: { id: 'q' }, _testMode: mode, _sessionId: 's',
              _playerActive: true, _playerGeneration: 1, _processingRun: 1,
              _processingTimer: null, _recordingDirty: true, _p2DiscardRequested: false,
              _handleAudioTooShort: (detail) => { rejected = detail; },
              _showRecError: () => assert.fail('unexpected recording error'),
              _startProcessing: () => { submitted++; },
              _submitGradingEager: () => { submitted++; },
              _advanceTestMode: () => { advanced++; },
              _stopWaveform: () => {}, _getNativeSubmission: () => null, _getNativeFullTest: () => null,
              _knownResponseId: () => null,
              _submitResponseTransport: async () => { submitted++; return { response_id: 'r' }; },
              _gradeMissingPersist: () => false, _clearP2SubmissionRetry: () => {},
              _showFeedback: () => {},
            };
            const start = PRACTICE_JS.indexOf(`function ${name}(`);
            const body = PRACTICE_JS.slice(start, PRACTICE_JS.indexOf(end, start));
            const run = new Function(...Object.keys(env), `${PRACTICE_ROOM_OFF}
              var MIN_RECORD_SEC = ${minimums};
              ${helper}
              ${name === '_uploadAndGrade' ? 'async ' : ''}${body}
              return ${name};
            `)(...Object.values(env));
            await run({}, name === '_handleP2RecordedBlob' ? seconds : 'q', 1, 1);
            assert.equal(submitted, seconds < min ? 0 : 1);
            assert.equal(advanced, seconds >= min && mode === 'test_full' && name !== '_uploadAndGrade' ? 1 : 0);
            assert.deepEqual(rejected, seconds < min
              ? { part, duration_seconds: seconds, min_seconds: min } : undefined);
          }
        });
      }
    }
  }
});

describe('Part 2 recorder-to-submission duration gate', () => {
  const lengthGate = PRACTICE_JS.slice(PRACTICE_JS.indexOf('  function _checkRecordedLength()'),
    PRACTICE_JS.indexOf('  function submitRecording()'));
  const part2 = PRACTICE_JS.slice(PRACTICE_JS.indexOf('  function _handleP2RecordedBlob('),
    PRACTICE_JS.indexOf('  function _renderP2SpeakTimer()'));
  const stop = PRACTICE_JS.slice(PRACTICE_JS.indexOf('  function _renderP2SpeakMinHint()'),
    PRACTICE_JS.indexOf('  function _startP2Waveform()'));
  const minimums = PRACTICE_JS.match(/var MIN_RECORD_SEC\s*=\s*(\{[^;]+\});/)[1];

  for (const native of [true, false]) {
    for (const mode of [null, 'test_part', 'test_full']) {
      for (const seconds of [79, 80, 120]) {
        test(`${native ? 'native' : 'legacy'} Part 2 ${mode}: ${seconds}s take`, async () => {
          let now = 0, nextTimer = 0;
          const timers = new Map();
          const submissions = [], rejections = [], views = [];
          let advanced = 0;
          class FakeMediaRecorder {
            static isTypeSupported() { return true; }
            constructor() { this.state = 'inactive'; this.mimeType = 'audio/webm'; }
            start() { this.state = 'recording'; }
            stop() {
              assert.equal(this.state, 'recording');
              this.state = 'inactive';
              this.ondataavailable({ data: new Blob(['audio']) });
              this.onstop();
            }
          }
          const stream = { active: true, getTracks: () => [{ stop() {} }] };
          const controller = new SpeakingRecorderController({
            mediaDevices: { getUserMedia: async () => stream },
            MediaRecorderCtor: FakeMediaRecorder,
            BlobCtor: Blob,
            setIntervalFn(fn, ms) {
              assert.equal(ms, 1000);
              timers.set(++nextTimer, fn);
              return nextTimer;
            },
            clearIntervalFn(id) { timers.delete(id); },
          });
          const env = {
            _sessionData: { part: 2 }, _currentQ: { id: 'q2' }, _sessionId: 's',
            _testMode: mode, _playerGeneration: 1, _playerActive: true,
            _audioChunks: [], _recordedBlob: null, _recordingDirty: false,
            _elapsedSecs: 999, _analyser: null, _stream: null, _audioCtx: null,
            _recorder: null, _p2SpeakTimerId: null, _p2SpeakSecsLeft: 0,
            _p2SpeakingStartedAt: null, _p2EarlyStopDialogOpen: false, _p2DiscardRequested: false,
            P2_SPEAK_SEC: 120,
            _resetRecorder: () => { if (native) controller.reset(); }, _clearP2SubmissionRetry: () => {}, _showP2Cue: () => {},
            _getNativeRecorder: () => native ? controller : null,
            _getNativePlayer: () => native ? {} : null,
            _updateNativeView: (section, patch) => { views.push([section, patch]); return true; },
            _startManagedCountdown: () => 1, _startManagedInterval: () => 1,
            _startManagedTimeout: () => {}, _clearManagedEffect: () => {},
            _renderP2SpeakTimer: () => {}, _startP2Waveform: () => {},
            _stopWaveform: () => {}, showState: () => {}, _tts: () => {},
            _handleAudioTooShort: (detail) => rejections.push(detail),
            _startProcessing: (blob, questionId) => submissions.push({ blob, questionId }),
            _submitGradingEager: (sessionId, questionId, blob) => {
              assert.equal(sessionId, 's');
              submissions.push({ blob, questionId });
            },
            _advanceTestMode: () => { advanced++; },
            showError: (message) => assert.fail(message),
            _releaseRecorderResources: () => assert.fail('unexpected recorder release'),
            navigator: { mediaDevices: { getUserMedia: async () => stream } },
            window: {}, MediaRecorder: FakeMediaRecorder, Blob,
            Date: { now: () => now }, _mimeCandidates: () => ['audio/webm'],
          };
          const player = new Function(...Object.keys(env), `${PRACTICE_ROOM_OFF}
            var MIN_RECORD_SEC = ${minimums};
            ${lengthGate}
            ${part2}
            ${stop}
            return { start: _startP2Speaking, stop: stopP2SpeakingEarly,
              confirmEarlyStop: confirmP2EarlyStop, elapsed: () => _elapsedSecs };
          `)(...Object.values(env));
          try {
            await player.start();
            assert.equal(player.elapsed(), 0, 'new take clears stale duration');
            for (let i = 0; i < seconds; i++) {
              now += 1000;
              for (const tick of [...timers.values()]) tick();
            }
            if (native) assert.equal(controller.isRecording(), true, 'Part 2 has no recorder cap');
            player.stop();
            if (mode === null && seconds < 80) {
              assert.equal(rejections.length, 0, 'practice mode <80s opens confirm dialog first');
              assert.equal(views.at(-1)?.[1]?.earlyStopDialogVisible, true);
              player.confirmEarlyStop(true);
              assert.equal(player.elapsed(), 0);
              assert.equal(submissions.length, 0);
              assert.deepEqual(rejections, []);
            } else {
              assert.ok(!views.some(([, p]) => p.earlyStopDialogVisible === true));
              assert.equal(player.elapsed(), seconds);
              assert.equal(submissions.length, seconds >= 80 ? 1 : 0);
              assert.deepEqual(rejections, seconds < 80
                ? [{ part: 2, duration_seconds: seconds, min_seconds: 80 }] : []);
            }
            assert.equal(advanced, seconds >= 80 && mode === 'test_full' ? 1 : 0);
            if (submissions.length) {
              assert.equal(submissions[0].questionId, 'q2');
              assert.ok(submissions[0].blob instanceof Blob);
              assert.ok(submissions[0].blob.size > 0);
            }
            assert.equal(timers.size, 0, 'stop clears elapsed timer');
          } finally {
            controller.destroy();
          }
        });
      }
    }
  }
});

describe('SPK-P2-MINLEN-1 — Part 2 minimum hint, early-stop dialog, timeout, and inline too-short', () => {
  const prepStart = PRACTICE_JS.indexOf('  function _clearP2SubmissionRetry()');
  const prepEnd = PRACTICE_JS.indexOf('  function _renderP2PrepTimer()', prepStart);
  const part2Start = PRACTICE_JS.indexOf('  function _handleP2RecordedBlob(');
  const part2End = PRACTICE_JS.indexOf('  function _renderP2SpeakTimer()', part2Start);
  const hintStart = PRACTICE_JS.indexOf('  function _renderP2SpeakMinHint()');
  const hintEnd = PRACTICE_JS.indexOf('  function _startP2Waveform()', hintStart);
  const shortStart = PRACTICE_JS.indexOf('  function _handleAudioTooShort(detail)');
  const shortEnd = PRACTICE_JS.indexOf('  // ── STATE: Feedback', shortStart);
  const uploadStart = PRACTICE_JS.indexOf('  async function _uploadAndGrade(');
  const uploadEnd = PRACTICE_JS.indexOf('  function _gradeMissingPersist(', uploadStart);
  const minimums = PRACTICE_JS.match(/var MIN_RECORD_SEC\s*=\s*(\{[^;]+\});/)[1];

  function createHarness({ native = true, mode = null, examRoom = false, minFloor } = {}) {
    let now = 0, nextTimer = 0;
    const recTimers = new Map();
    const alerts = [], views = [], submissions = [];
    let activeCountdown = null, activeInterval = null, activeTimeout = null;
    class FakeMediaRecorder {
      static isTypeSupported() { return true; }
      constructor() { this.state = 'inactive'; this.mimeType = 'audio/webm'; }
      start() { this.state = 'recording'; }
      stop() {
        this.state = 'inactive';
        this.ondataavailable({ data: new Blob(['audio']) });
        this.onstop();
      }
    }
    const track = { readyState: 'live', muted: false, stop() {} };
    const stream = { active: true, getTracks: () => [track], getAudioTracks: () => [track] };
    const controller = new SpeakingRecorderController({
      mediaDevices: { getUserMedia: async () => stream },
      MediaRecorderCtor: FakeMediaRecorder,
      BlobCtor: Blob,
      setIntervalFn(fn) { recTimers.set(++nextTimer, fn); return nextTimer; },
      clearIntervalFn(id) { recTimers.delete(id); },
    });
    const env = {
      _sessionData: { part: 2 }, _currentQ: { id: 'q2', question_text: 'Book?' }, _sessionId: 's',
      _testMode: mode, _playerGeneration: 1, _playerActive: true, _processingRun: 1, _processingTimer: null,
      _audioChunks: [], _recordedBlob: null, _recordingDirty: false,
      _elapsedSecs: 0, _analyser: null, _stream: null, _audioCtx: null,
      _currentState: 'p2b', _recSubState: 'idle', _timerId: null, _sheet: null,
      _recorder: null, _p2SpeakTimerId: null, _p2SpeakSecsLeft: 0,
      _p2PrepTimerId: null, _p2PrepSecsLeft: 0,
      _p2RetryPlaybackUrl: null, _p2RetryQuestionId: null, _p2NotesRevision: 0,
      _p2SpeakingStartedAt: null, _p2EarlyStopDialogOpen: false, _p2DiscardRequested: false,
      P2_PREP_SEC: 60, P2_SPEAK_SEC: 120,
      _showP2Cue: () => { views.push(['cue', true]); },
      _getNativeRecorder: () => native ? controller : null,
      _getNativePlayer: () => native ? {} : null,
      _getNativeSubmission: () => null,
      _knownResponseId: () => null,
      _submitResponseTransport: async () => {
        const err = new Error('too short');
        err.detail = { code: 'audio_too_short', part: 2, duration_seconds: 68.4, min_seconds: 80 };
        throw err;
      },
      _updateNativeView: (section, patch) => { views.push([section, patch]); return true; },
      _renderP2SpeakTimer: () => {},
      _renderP2PrepTimer: () => {},
      _startP2Waveform: () => {},
      _stopWaveform: () => {},
      _stopAITts: () => {},
      _cancelSpeech: () => {},
      _revokeManagedObjectUrl: () => {},
      _createManagedObjectUrl: () => '',
      advanceTimersSecond: () => { now += 1000; for (const t of [...recTimers.values()]) t(); },
      setTimeoutCallback: (fn) => { activeTimeout = fn; },
      flushTimeoutCallback: () => { if (activeTimeout) { const fn = activeTimeout; activeTimeout = null; fn(); } },
      recordSubmission: (item) => submissions.push(item),
      _releaseRecorderResources: () => assert.fail('unexpected recorder release'),
      showState: (st) => { views.push(['state', st]); },
      _tts: () => {},
      _submitGradingEager: () => { submissions.push('eager'); },
      _advanceTestMode: () => {},
      _showRecSub: () => {},
      _renderRecordedPlayback: () => {},
      _renderRecordedLengthHint: () => {},
      _showRecError: () => {},
      _handlePersistFailure: () => {},
      _gradeMissingPersist: () => false,
      _showFeedback: () => {},
      showError: (m) => assert.fail(m),
      navigator: { mediaDevices: { getUserMedia: async () => stream } },
      window: { alert: (m) => alerts.push(m) },
      $: () => null,
      MediaRecorder: FakeMediaRecorder, Blob,
      Date: { now: () => now },
      _mimeCandidates: () => ['audio/webm'],
    };
    const api = new Function(...Object.keys(env), `
      var MIN_RECORD_SEC = ${minFloor || minimums};
      ${PRACTICE_ROOM_OFF.replace('var _examRoomMode = false;', `var _examRoomMode = ${examRoom};`)}
      var _recordedBlob = null;
      var activeCountdown = null, activeInterval = null;
      function _resetRecorder() {
        var nr = _getNativeRecorder();
        if (nr) nr.reset();
        else if (_recorder && _recorder.state !== 'inactive') {
          _recorder.onstop = null;
          try { _recorder.stop(); } catch (_) {}
        }
        _recorder = null;
        _audioChunks = [];
        _recordedBlob = null;
        _recordingDirty = false;
        _elapsedSecs = 0;
      }
      function _startProcessing(blob, qid) { recordSubmission({ blob, qid }); }
      function _startManagedCountdown(_key, opts) { activeCountdown = opts; return 'cd-1'; }
      function _startManagedInterval(key, fn) {
        if (key === 'p2-speak-countdown') { activeInterval = fn; return 'int-1'; }
        return key;
      }
      function _startManagedTimeout(_key, fn) { setTimeoutCallback(fn); return 'to-1'; }
      function _clearManagedEffect(_key, id) {
        if (id === 'cd-1') activeCountdown = null;
        if (id === 'int-1') activeInterval = null;
      }
      ${PRACTICE_JS.slice(PRACTICE_JS.indexOf('  function _checkRecordedLength()'), PRACTICE_JS.indexOf('  function submitRecording()'))}
      ${PRACTICE_JS.slice(PRACTICE_JS.indexOf('  function _hasUnsentWork()'), PRACTICE_JS.indexOf('  function _canLeave(href)'))}
      ${PRACTICE_JS.slice(uploadStart, uploadEnd)}
      ${PRACTICE_JS.slice(shortStart, shortEnd)}
      ${PRACTICE_JS.slice(prepStart, prepEnd)}
      ${PRACTICE_JS.slice(part2Start, part2End)}
      ${PRACTICE_JS.slice(hintStart, hintEnd)}
      return {
        startSpeaking: _startP2Speaking,
        stopEarly: stopP2SpeakingEarly,
        confirmEarlyStop: confirmP2EarlyStop,
        startPrep: startP2Prep,
        clearRetry: _clearP2SubmissionRetry,
        uploadAndGrade: _uploadAndGrade,
        requestLeave, confirmLeave, setWriteRight, expired: _roomExpired, flush: roomFlush,
        hasUnsent: _hasUnsentWork,
        showSpeaking() { _currentState = 'p2c'; },
        roomLevelTick() { if (_roomTrackEnded()) _roomMicLost(); },
        tick(seconds) {
          for (let i = 0; i < seconds; i++) {
            advanceTimersSecond();
            if (activeCountdown) {
              const rem = _p2SpeakSecsLeft - 1;
              if (rem > 0) activeCountdown.onTick(rem);
              else { _p2SpeakSecsLeft = 0; activeCountdown.onDone(); }
            } else if (activeInterval) {
              activeInterval();
            }
          }
        },
        flushDoneDelay: flushTimeoutCallback,
        setElapsed(s) { _elapsedSecs = s; },
        timerRunning: () => Boolean(activeCountdown || activeInterval),
      };
    `)(...Object.values(env));
    api.isRecording = () => (native ? controller.isRecording() : true);
    return { api, alerts, views, submissions, controller, track };
  }

  for (const native of [true, false]) {
    test(`practice mode (${native ? 'native' : 'interval'}) updates countdown hint dynamically from MIN_RECORD_SEC[2]`, async () => {
      const h = createHarness({ native, mode: null });
      try {
        await h.api.startSpeaking();
        let hints = h.views.filter(([s, p]) => s === 'part2' && 'speakMinHint' in p).map(([, p]) => p.speakMinHint);
        assert.equal(hints.at(-1), 'Nói ít nhất 1 phút 20 giây để được chấm. Còn 80 giây nữa là đủ.');
        h.api.tick(68);
        hints = h.views.filter(([s, p]) => s === 'part2' && 'speakMinHint' in p).map(([, p]) => p.speakMinHint);
        assert.equal(hints.at(-1), 'Nói ít nhất 1 phút 20 giây để được chấm. Còn 12 giây nữa là đủ.');
        h.api.tick(12);
        hints = h.views.filter(([s, p]) => s === 'part2' && 'speakMinHint' in p).map(([, p]) => p.speakMinHint);
        assert.equal(hints.at(-1), 'Đã đủ thời gian tối thiểu. Bạn có thể dừng hoặc nói tiếp tới 2 phút.');
      } finally {
        h.controller.destroy();
      }
    });
  }

  test('MIN_RECORD_SEC[2] is never hardcoded — changing cap changes hint and dialog text', async () => {
    const h = createHarness({ native: true, mode: null, minFloor: '{ 1: 15, 2: 90, 3: 25 }' });
    try {
      await h.api.startSpeaking();
      const firstHint = h.views.filter(([s, p]) => s === 'part2' && 'speakMinHint' in p).at(-1)[1].speakMinHint;
      assert.equal(firstHint, 'Nói ít nhất 1 phút 30 giây để được chấm. Còn 90 giây nữa là đủ.');
      h.api.tick(85);
      h.api.stopEarly();
      const dialog = h.views.filter(([s, p]) => s === 'part2' && p.earlyStopDialogVisible).at(-1)[1];
      assert.equal(dialog.earlyStopSpokenText, '1 phút 25 giây');
      assert.equal(dialog.earlyStopMinText, '1 phút 30 giây');
    } finally {
      h.controller.destroy();
    }
  });

  test('early-stop dialog keeps recording & timer alive on "Nói tiếp" and clears inline message on startP2Prep', async () => {
    const h = createHarness({ native: true, mode: null });
    try {
      await h.api.startSpeaking();
      h.api.tick(68);
      h.api.stopEarly();
      const dialog = h.views.filter(([s, p]) => s === 'part2' && p.earlyStopDialogVisible).at(-1)[1];
      assert.equal(dialog.earlyStopDialogVisible, true);
      assert.equal(dialog.earlyStopSpokenText, '1 phút 08 giây');
      assert.equal(h.api.isRecording(), true);
      assert.equal(h.api.timerRunning(), true);

      h.api.confirmEarlyStop(false);
      assert.equal(h.views.at(-1)[1].earlyStopDialogVisible, false);
      assert.equal(h.api.isRecording(), true);
      assert.equal(h.api.timerRunning(), true);

      h.api.stopEarly();
      h.api.confirmEarlyStop(true);
      assert.equal(h.alerts.length, 0);
      assert.equal(h.submissions.length, 0);
      assert.equal(h.api.isRecording(), false);
      assert.equal(h.api.timerRunning(), false);
      assert.equal(h.views.filter(([s]) => s === 'state').at(-1)[1], 'p2a');

      h.api.startPrep();
      assert.equal(h.views.filter(([s, p]) => s === 'part2' && 'tooShortMessage' in p).at(-1)[1].tooShortMessage, '');
    } finally {
      h.controller.destroy();
    }
  });

  test('2-minute timeout while dialog is open closes dialog and still submits grading', async () => {
    const h = createHarness({ native: true, mode: null });
    try {
      await h.api.startSpeaking();
      h.api.tick(68);
      h.api.stopEarly();
      assert.equal(h.views.at(-1)[1].earlyStopDialogVisible, true);
      h.api.tick(52);
      const closed = h.views.filter(([s, p]) => s === 'part2' && p.earlyStopDialogVisible === false);
      assert.ok(closed.length >= 1, 'dialog closes immediately on 2-min timeout');
      // L3: stale confirmEarlyStop(true) after timeout closed the dialog must be a no-op.
      const viewsBeforeStale = h.views.length;
      h.api.confirmEarlyStop(true);
      assert.equal(h.views.length, viewsBeforeStale);
      h.api.flushDoneDelay();
      assert.equal(h.submissions.length, 1);
      assert.equal(h.alerts.length, 0);
    } finally {
      h.controller.destroy();
    }
  });

  test('server 422 audio_too_short outside exam room sets inline message without alert', async () => {
    const h = createHarness({ native: true, mode: null });
    try {
      h.api.setElapsed(85);
      await h.api.uploadAndGrade(new Blob(['audio']), 'q2', 1, 1);
      assert.equal(h.alerts.length, 0);
      assert.equal(h.views.filter(([s, p]) => s === 'part2' && p.tooShortMessage).at(-1)[1].tooShortMessage,
        'Lần trước bạn nói 1 phút 08 giây, chưa đủ 1 phút 20 giây nên chưa chấm. Thử lại: bạn có thể ghi ý chính trong 1 phút chuẩn bị.');
    } finally {
      h.controller.destroy();
    }
  });

  for (const [label, opts] of [
    ['test_full', { native: true, mode: 'test_full', examRoom: false }],
    ['test_part', { native: true, mode: 'test_part', examRoom: false }],
    ['test_full in the exam room', { native: true, mode: 'test_full', examRoom: true }],
    ['test_part in the exam room', { native: true, mode: 'test_part', examRoom: true }],
  ]) {
    // Item 1318: a single-Part test counts down too; the question before an early stop stays in practice only.
    const counts = opts.mode === 'test_part';
    test(`${label}: ${counts ? 'counts down to the minimum' : 'omits the minimum hint'} and never asks before an early stop`, async () => {
      const h = createHarness(opts);
      try {
        await h.api.startSpeaking();
        h.api.tick(40);
        const hints = h.views.filter(([s, p]) => s === 'part2' && p.speakMinHint).map(([, p]) => p.speakMinHint);
        if (counts) assert.equal(hints.at(-1), 'Nói ít nhất 1 phút 20 giây để được chấm. Còn 40 giây nữa là đủ.');
        else assert.deepEqual(hints, []);
        h.api.stopEarly();
        assert.ok(h.views.every(([s, p]) => s !== 'part2' || !p.earlyStopDialogVisible));
        assert.equal(h.alerts.length, 0);
        if (opts.examRoom) {
          assert.ok(h.views.some(([s, p]) => s === 'part2' && p.tooShort?.durationSeconds === 40));
          assert.ok(!h.views.some(([s, p]) => s === 'part2' && p.tooShortMessage));
        } else {
          assert.equal(h.views.filter(([s, p]) => s === 'part2' && p.tooShortMessage).at(-1)[1].tooShortMessage,
            'Lần trước bạn nói 40 giây, chưa đủ 1 phút 20 giây nên chưa chấm. Thử lại: bạn có thể ghi ý chính trong 1 phút chuẩn bị.');
        }
      } finally {
        h.controller.destroy();
      }
    });
  }

  // SPEAKING-ROOM-P2-MINLEN-LOST-1: the exam room keeps the D-069 hint and the
  // question before an early stop in practice mode.
  describe('exam room, practice mode', () => {
    const dialogs = (h) => h.views.filter(([s, p]) => s === 'part2' && 'earlyStopDialogVisible' in p)
      .map(([, p]) => p.earlyStopDialogVisible);

    async function speakingWithBoxOpen() {
      const h = createHarness({ native: true, mode: null, examRoom: true });
      await h.api.startSpeaking();
      h.api.showSpeaking();
      h.api.tick(40);
      h.api.stopEarly();
      assert.equal(dialogs(h).at(-1), true);
      return h;
    }

    function stillRecording(h) {
      assert.equal(dialogs(h).at(-1), false, 'the early-stop box is down');
      assert.equal(h.api.isRecording(), true);
      assert.equal(h.api.timerRunning(), true);
      assert.equal(h.submissions.length, 0);
      const before = h.views.length;
      h.api.confirmEarlyStop(true);
      assert.equal(h.views.length, before, 'a late "Dừng và làm lại" drops nothing');
      assert.equal(h.api.isRecording(), true);
    }

    test('counts down to the minimum and asks before stopping under it', async () => {
      const h = createHarness({ native: true, mode: null, examRoom: true });
      try {
        await h.api.startSpeaking();
        h.api.tick(40);
        assert.equal(h.views.filter(([s, p]) => s === 'part2' && 'speakMinHint' in p).at(-1)[1].speakMinHint,
          'Nói ít nhất 1 phút 20 giây để được chấm. Còn 40 giây nữa là đủ.');
        h.api.stopEarly();
        assert.equal(dialogs(h).at(-1), true);
        assert.equal(h.api.isRecording(), true, 'the question alone stops nothing');
        h.api.confirmEarlyStop(false);
        h.api.tick(40);
        h.api.stopEarly();
        assert.equal(dialogs(h).at(-1), false, 'at the minimum the stop is immediate');
        assert.equal(h.submissions.length, 1);
      } finally {
        h.controller.destroy();
      }
    });

    test('"Dừng và làm lại" drops the take and clears an older too-short reason', async () => {
      const h = await speakingWithBoxOpen();
      try {
        h.api.confirmEarlyStop(true);
        assert.equal(h.api.isRecording(), false);
        assert.equal(h.submissions.length, 0);
        assert.equal(h.views.filter(([s, p]) => s === 'part2' && 'tooShort' in p).at(-1)[1].tooShort, null);
        assert.equal(h.views.filter(([s]) => s === 'state').at(-1)[1], 'p2a');
      } finally {
        h.controller.destroy();
      }
    });

    test('a link while speaking opens the leave box over a closed early-stop box', async () => {
      const h = await speakingWithBoxOpen();
      try {
        assert.equal(h.api.requestLeave('/speaking'), false, 'speaking counts as unsent work');
        assert.deepEqual(h.views.filter(([s]) => s === 'dialog').at(-1)[1], { kind: 'leave', unsent: 1 });
        stillRecording(h);
        h.api.confirmLeave(false);
        assert.equal(h.api.isRecording(), true, '"Ở lại" keeps speaking');
      } finally {
        h.controller.destroy();
      }
    });

    test('a 401 while speaking opens the sign-in box over a closed early-stop box', async () => {
      const h = await speakingWithBoxOpen();
      try {
        assert.equal(h.api.expired({ status: 401 }), true);
        assert.deepEqual(h.views.filter(([s]) => s === 'dialog').at(-1)[1], { kind: 'expired', unsent: 1 });
        stillRecording(h);
      } finally {
        h.controller.destroy();
      }
    });

    test('another tab taking the write right closes the early-stop box', async () => {
      const h = await speakingWithBoxOpen();
      try {
        h.api.setWriteRight(false);
        stillRecording(h);
      } finally {
        h.controller.destroy();
      }
    });

    test('a microphone lost under the box closes it, so the cut take cannot be dropped by it', async () => {
      const h = await speakingWithBoxOpen();
      try {
        h.track.readyState = 'ended';
        h.api.roomLevelTick();
        assert.equal(dialogs(h).at(-1), false);
        const before = h.views.length;
        h.api.confirmEarlyStop(true);
        assert.equal(h.views.length, before);
      } finally {
        h.controller.destroy();
      }
    });

    test('speaking keeps the write right here and counts once', async () => {
      const h = createHarness({ native: true, mode: null, examRoom: true });
      try {
        assert.equal(h.api.hasUnsent(), false);
        await h.api.startSpeaking();
        h.api.showSpeaking();
        assert.equal(h.api.hasUnsent(), true);
        assert.deepEqual(await h.api.flush(), { secured: false, unsaved: 1 });
      } finally {
        h.controller.destroy();
      }
    });

    test('outside the room, leaving while speaking asks too (mục 535 / D-625)', async () => {
      const h = createHarness({ native: true, mode: null, examRoom: false });
      try {
        await h.api.startSpeaking();
        h.api.showSpeaking();
        assert.equal(h.api.hasUnsent(), true);
      } finally {
        h.controller.destroy();
      }
    });
  });

  for (const native of [true, false]) {
    test(`early-stop dialog opened at 79s and confirmed at 81s discards recording without upload (native=${native})`, async () => {
      const h = createHarness({ native, mode: null });
      let resetCalls = 0;
      if (native) {
        const origReset = h.controller.reset.bind(h.controller);
        h.controller.reset = () => { resetCalls++; return origReset(); };
      }
      try {
        await h.api.startSpeaking();
        h.api.tick(79);
        h.api.stopEarly();
        assert.equal(h.views.filter(([s, p]) => s === 'part2' && p.earlyStopDialogVisible).at(-1)[1].earlyStopDialogVisible, true);
        h.api.tick(2); // elapsed is now 81s (>= 80s floor) while dialog is open
        h.api.confirmEarlyStop(true);
        assert.equal(h.submissions.length, 0, 'discarded recording must not upload/grade');
        assert.equal(h.alerts.length, 0);
        assert.equal(h.views.filter(([s]) => s === 'state').at(-1)[1], 'p2a', 'returns to cue card');
        if (native) assert.equal(resetCalls, 1, 'nativeRecorder.reset() called');
      } finally {
        h.controller.destroy();
      }
    });
  }
});
