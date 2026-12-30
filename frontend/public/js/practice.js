// practice.js — IELTS Speaking practice: prep → record → grade → feedback
// Depends on: api.js (window.api, window.getSupabase, window.initSupabase)

(function () {
  'use strict';

  // ── Constants ─────────────────────────────────────────────────────────────────

  // Hard-stop recording after this many seconds per part (silent — not shown to user)
  var MAX_RECORD_SEC = { 1: 45, 2: 120, 3: 75 };

  // Sprint 14.2 — per-part minimum recording length (seconds). Backend
  // is authoritative (services/audio_validation.py raises 422 below the
  // floor); the client mirrors the cap-table so the "Nộp" gate can
  // pre-warn the user instead of letting them eat a network round-trip.
  // The numbers MUST stay in sync with MIN_DURATION_BY_PART in
  // backend/services/audio_validation.py — sentinel pins both sides.
  var MIN_RECORD_SEC = { 1: 15, 2: 80, 3: 25 };

  // Safari 26 claims MediaRecorder webm/opus support but emits WebM with
  // broken packet timestamps (20ms Opus frames written at ~2.5ms PTS): a 90s
  // Part-2 take decoded to a 2.6s container holding ~21s of frames, and the
  // backend measured 45s (Gate E real-device journey, 2026-08-19). Real
  // WebKit must therefore keep recording on its long-proven audio/mp4 lane;
  // Chromium-family engines keep webm first. iOS is WebKit regardless of the
  // browser shell (CriOS/FxiOS), so the device check comes first.
  function _mimeCandidates() {
    var ua = String((typeof navigator !== 'undefined' && navigator.userAgent) || '');
    var isRealWebKit = /iP(hone|ad|od)/.test(ua)
      || (/AppleWebKit\//.test(ua) && /Version\/\d/.test(ua) && !/Chrom/.test(ua));
    return isRealWebKit
      ? ['audio/mp4', 'audio/webm;codecs=opus', 'audio/webm', 'audio/ogg;codecs=opus']
      : ['audio/webm;codecs=opus', 'audio/webm', 'audio/ogg;codecs=opus', 'audio/mp4'];
  }

  var P2_PREP_SEC  = 60;   // Part 2 prep countdown (seconds)
  var P2_SPEAK_SEC = 120;  // Part 2 speaking countdown (seconds)

  // Exam question counts per part
  var TEST_Q_COUNT      = { 1: 5, 2: 1, 3: 4 };   // test_part mode
  var FULL_TEST_Q_COUNT = { 1: 9, 2: 1, 3: 5 };   // test_full mode

  var PROCESSING_TEXTS = [
    'Đang gửi bản ghi và chờ kết quả chấm...',
    'Đang chờ máy chủ phản hồi. Bản ghi vẫn còn trên trang này.',
  ];

  // ── Session state ─────────────────────────────────────────────────────────────

  var _sessionId    = null;
  var _sessionData  = null;
  var _rendererAffinity = null; // stable owner for every session in this player chain
  var _questions    = [];
  var _currentIdx   = 0;
  var _currentQ     = null;
  var _followupLoading = false;
  var _followupError = '';
  var _currentState = null;   // top-level state name
  var _playerGeneration = 0;  // suppress stale async UI after soft navigation
  var _playerActive = false;
  var _navigate = null;       // Next route callback; Legacy falls back to location
  var _recordingDirty = false; // local non-sheet blob not yet confirmed persisted

  // ── Recorder state ────────────────────────────────────────────────────────────

  var _recSubState  = 'idle'; // 'idle' | 'recording' | 'recorded'
  var _stream       = null;   // MediaStream — held across questions, released on finish
  var _recorder     = null;   // MediaRecorder
  var _audioChunks  = [];
  var _recordedBlob = null;
  var _audioCtx     = null;
  var _analyser     = null;
  var _waveAnimId   = null;
  // EXAMSPEAK-0072 FR-002: set only from the Next bootstrap (`examRoomMode`);
  // false keeps every event, string and call of the page as it was.
  var _examRoomMode = false;
  var _roomMicState = 'unknown';
  var _ROOM_LEVEL_MS = 200;
  var _roomLevelTimer = null;
  var _roomMicLostDone = false;
  var _roomMicLostShown = false;
  var _roomResumeCompletionPending = false;
  // Per-question self-study, set once when the session opens (item 1364):
  // graded = question ids the server had already graded; openedAt = the
  // question it reopened on; everySaved = every question but
  // the optional follow-up has a saved answer.
  var _resumed = { graded: {}, count: 0, openedAt: -1, openedFailed: false, everySaved: false };
  var _roomWriteRight = true;   // R149: false while another tab holds the write right
  // FR-006–FR-008: a box the room has open, and what it will do when answered.
  var _roomDialogKind = null;
  var _roomLeaveHref = '';
  var _roomLeaving = false;
  var _roomConfirmed = false;
  var _ROOM_LEAVE_RESET_MS = 4000;
  var _timerId      = null;
  var _elapsedSecs  = 0;

  // Processing text rotation
  var _processingTimer = null;
  var _processingRun = 0;

  // Part 2 timers
  var _p2PrepTimerId   = null;
  var _p2PrepSecsLeft  = 0;
  var _p2SpeakTimerId  = null;
  var _p2SpeakSecsLeft = 0;

  // Test mode
  var _testMode         = null;   // null | 'test_part' | 'test_full'
  var _testResults      = [];     // [{part, questionText, response}]
  var _ftP2Topic        = null;   // stored Part 2 topic for Full Test chaining
  var _ftCurrentPart    = null;   // current part being tested in Full Test (1 | 2 | 3)
  var _ftAllSessionIds  = [];     // all session IDs created during a Full Test (completed at the end)
  var _ftServerParts    = null;   // canonical full_test_parts returned by GET /sessions/{id}
  var _ftPartCache      = {};     // sessionId -> { sessionData, questions } for in-place re-recording (D-514)
  var _ftReRecordActive   = false;
  var _ftReRecordChecking = false;
  var _ftReRecordQueue    = [];
  var _ftReRecordReturn   = null;
  var _sittingId        = null;   // set when this full-test is part of a 4-skill mock sitting
  // B1 (audit 2026-07-03): track eager-upload / session-complete failures during
  // a Full Test so a swallowed error (previously console.warn only) surfaces to
  // the user instead of the answer silently vanishing from the aggregate.
  var _ftSubmitTotal    = 0;      // eager uploads attempted in this full test
  var _ftSubmitFailures = [];     // questionIds whose eager upload failed
  var _ftSubmitKeys     = {};     // session/question pairs already counted
  var _ftSubmitFailureKeys = {};  // pairs already represented in failures
  var _ftLegacyPending  = {};     // legacy-only upload promises keyed by session/question
  var _ftCompleteFailures = 0;    // sessions whose /complete call failed
  var _fullTestRetryInFlight = false;
  // D-716: the Part the error screen offers to open again, and its own lock.
  var _nextPartRetry = null;         // { part, sessionId: null | already-committed child }
  var _nextPartRetryInFlight = false;

  // Spike-2 fix (defect g, 2026-07-14, hardened per review #749): test_part
  // answers used to queue as in-memory blobs graded only at the end — a
  // refresh mid-test LOST every recorded-but-ungraded answer. test_part now
  // grades each answer through the SAME awaited path as practice
  // (_startProcessing → _uploadAndGrade), which persists the response
  // server-side BEFORE advancing to the next question — so the blob is never
  // the only copy across a screen transition. _showFeedback() short-circuits
  // for test mode (no feedback shown, just accumulate + advance). init()
  // resumes at the first still-unanswered question.


  // Blob URL for the current practice-mode recording (used for replay/download on feedback screen)
  var _feedbackAudioUrl = null;
  var _feedbackAudioIsBlob = false;
  var _feedbackReplayAudio = null;

  // response_id of the most recently graded response (practice mode — used for pron assessment)
  var _currentResponseId = null;

  // Question mode for Part 1 & 3 — 'visual' (read on screen) | 'listening' (hear via TTS)
  // Persisted in sessionStorage so the choice survives across questions in the same tab session.
  var _qMode = (function () {
    try { return sessionStorage.getItem('ielts_qmode') || 'visual'; } catch (e) { return 'visual'; }
  }());

  // ── Full-test chain persistence (spike-2 fix, 2026-07-14) ────────────────────
  // _ftAllSessionIds only lived in memory, so a refresh mid full-test LOST the
  // earlier parts' session ids and finalize-full-test aggregated the wrong
  // sessions (Part 1's score silently missing). The chain now mirrors to
  // sessionStorage — same tab-scoped contract family as ielts_ft_p2topic.
  var FT_CHAIN_KEY = 'ielts_ft_session_ids';

  function _getNativeFullTest() {
    var controller = window.PracticeFullTest;
    return controller
      && typeof controller.restore === 'function'
      && typeof controller.submitAnswer === 'function'
      && typeof controller.finalizeFullTest === 'function'
      && typeof controller.replaceChainIfCurrent === 'function'
      ? controller
      : null;
  }

  function _saveFtChain() {
    var nativeFullTest = _getNativeFullTest();
    if (nativeFullTest && _ftAllSessionIds.length) {
      nativeFullTest.replaceChain(_ftAllSessionIds);
      return;
    }
    try { sessionStorage.setItem(FT_CHAIN_KEY, JSON.stringify(_ftAllSessionIds)); } catch (e) { /* storage not available */ }
  }

  function _replaceLegacyFtChainIfCurrent(expectedIds, nextIds) {
    try {
      var storedIds = JSON.parse(sessionStorage.getItem(FT_CHAIN_KEY) || 'null');
      var unchanged = Array.isArray(storedIds)
        && storedIds.length === expectedIds.length
        && storedIds.every(function (id, index) { return id === expectedIds[index]; });
      if (!unchanged) return false;
      sessionStorage.setItem(FT_CHAIN_KEY, JSON.stringify(nextIds));
      return true;
    } catch (e) {
      return false;
    }
  }

  function _findServerFullTestPart(part) {
    if (!Array.isArray(_ftServerParts)) return null;
    for (var i = 0; i < _ftServerParts.length; i++) {
      if (Number(_ftServerParts[i] && _ftServerParts[i].part) === Number(part)) {
        return _ftServerParts[i];
      }
    }
    return null;
  }

  function _resolveFtServerChain(sessionData, currentSessionId) {
    var nativeFullTest = _getNativeFullTest();
    if (!nativeFullTest || typeof nativeFullTest.resolveServerChain !== 'function') {
      return { kind: 'none', sessionIds: [], expiredPart: null, reason: null };
    }
    return nativeFullTest.resolveServerChain({
      serverParts: sessionData ? sessionData.full_test_parts : null,
      lookupFailed: !!(sessionData && sessionData.full_test_parts_lookup_failed === true),
      currentPart: sessionData ? sessionData.part : null,
      currentSessionId: currentSessionId,
    });
  }

  function _redirectFullTestResult(sessionIds, fallbackSessionId) {
    if (Array.isArray(sessionIds) && sessionIds.length > 0 && sessionIds[0]) {
      _navigateTo(_fullTestResultUrl(sessionIds));
      return;
    }
    _navigateTo(_singleSessionResultUrl(fallbackSessionId));
  }

  async function _pickRandomPart2Topic() {
    try {
      var topics = await window.api.get('/topics?part=2');
      if (Array.isArray(topics) && topics.length > 0) {
        var pick = topics[Math.floor(Math.random() * topics.length)];
        if (pick && typeof pick.title === 'string' && pick.title.trim()) {
          return pick.title.trim();
        }
      }
    } catch (e) { /* fall back to neutral default — never Part 1's ||| topic */ }
    return 'Describing a Person or Experience';
  }

  function _checkFullTestServerPartsBeforeStart(sessionData, currentSessionId) {
    if (!sessionData || sessionData.mode !== 'test_full') return { ok: true, kind: 'none' };
    _ftServerParts = Array.isArray(sessionData.full_test_parts)
      ? sessionData.full_test_parts.slice()
      : null;
    var resolution = _resolveFtServerChain(sessionData, currentSessionId);
    if (sessionData.status && sessionData.status !== 'in_progress') {
      var ids = resolution.sessionIds && resolution.sessionIds.length
        ? resolution.sessionIds
        : [currentSessionId];
      _redirectFullTestResult(ids, currentSessionId);
      return { ok: false, kind: 'redirect_result' };
    }
    if (resolution.kind === 'redirect_result') {
      _redirectFullTestResult(resolution.sessionIds, currentSessionId);
      return { ok: false, kind: 'redirect_result' };
    }
    if (resolution.kind === 'expired') {
      showError(
        'Phiên Full Test đã hết thời gian tiếp tục' +
        (resolution.expiredPart ? ' (Part ' + resolution.expiredPart + ')' : '') +
        '. Dữ liệu cũ vẫn được lưu; hãy bắt đầu một phiên mới.'
      );
      return { ok: false, kind: 'expired' };
    }
    if (resolution.kind === 'invalid_chain') {
      showError('Không tìm thấy đủ các phần trước của bài Full Test. Vui lòng bắt đầu phiên mới.');
      return { ok: false, kind: 'invalid_chain' };
    }
    return { ok: true, kind: resolution.kind };
  }

  function _loadFtChain() {
    var nativeFullTest = _getNativeFullTest();
    if (nativeFullTest && _sessionId) {
      return nativeFullTest.restore({
        ownerId: _currentUserId,
        currentSessionId: _sessionId,
        currentPart: _sessionData ? _sessionData.part : null,
        serverParts: _sessionData ? _sessionData.full_test_parts : null,
        serverPartsLookupFailed: !!(
          _sessionData && _sessionData.full_test_parts_lookup_failed === true
        ),
        responseLookupFailed: !!(
          _sessionData && _sessionData.response_lookup_failed === true
        ),
        responses: ((_sessionData && _sessionData.responses) || []).concat(
          (_sessionData && _sessionData.response_receipts) || []
        ),
      }).sessionIds;
    }
    try {
      var arr = JSON.parse(sessionStorage.getItem(FT_CHAIN_KEY) || 'null');
      if (!Array.isArray(arr) || arr.length === 0) return null;
      for (var i = 0; i < arr.length; i++) {
        if (typeof arr[i] !== 'string' || !arr[i]) return null;
      }
      return arr;
    } catch (e) { return null; }
  }

  function _clearFtChain() {
    var nativeFullTest = _getNativeFullTest();
    if (nativeFullTest) {
      nativeFullTest.clear();
      return;
    }
    try { sessionStorage.removeItem(FT_CHAIN_KEY); } catch (e) { /* storage not available */ }
  }

  // ── DOM helper ────────────────────────────────────────────────────────────────

  function $(id) { return document.getElementById(id); }

  function _getNativePlayer() {
    var controller = window.PracticePlayer;
    return controller
      && typeof controller.showState === 'function'
      && typeof controller.clearEffect === 'function'
      && typeof controller.startInterval === 'function'
      && typeof controller.startTimeout === 'function'
      && typeof controller.startCountdown === 'function'
      && typeof controller.listen === 'function'
      && typeof controller.createObjectUrl === 'function'
      && typeof controller.revokeObjectUrl === 'function'
      && typeof controller.cancelSpeech === 'function'
      ? controller
      : null;
  }

  function _getNativeView() {
    var controller = _getNativePlayer();
    return controller
      && typeof controller.updateView === 'function'
      && typeof controller.getViewSnapshot === 'function'
      ? controller
      : null;
  }

  function _updateNativeView(section, patch) {
    var view = _getNativeView();
    return view ? view.updateView(section, patch) : false;
  }

  // Legacy and Next players coexist during Gate E. Keep each implementation
  // on its own stable result URL so a rollback cannot move an active flow to
  // the other renderer. Controller presence is the ownership signal; pathname
  // sniffing would make copied URLs and coexistence drills ambiguous.
  function _singleSessionResultUrl(sessionId) {
    var path = _getNativeView() ? '/result' : '/pages/result.html';
    return path + '?id=' + encodeURIComponent(sessionId);
  }

  function _fullTestResultUrl(sessionIds) {
    var path = _getNativeView() ? '/speaking/full-test/result' : '/pages/full-test-result.html';
    var url = path + '?p1=' + encodeURIComponent(sessionIds[0] || '');
    if (sessionIds[1]) url += '&p2=' + encodeURIComponent(sessionIds[1]);
    if (sessionIds[2]) url += '&p3=' + encodeURIComponent(sessionIds[2]);
    return url;
  }

  function _practiceSessionUrlForRenderer(sessionId, renderer) {
    var path = renderer === 'next' ? '/practice/session' : '/pages/practice.html';
    return path + '?session_id=' + encodeURIComponent(sessionId);
  }

  function _navigateTo(url) {
    if (_navigate) {
      _navigate(url);
      return;
    }
    window.location.href = url;
  }

  // ── Exam room (EXAMSPEAK-0072) ───────────────────────────────────────────────
  // One line at each call site; nothing here runs while the flag is off.

  function _roomView(section, patch) {
    if (!_examRoomMode) return false;
    return _updateNativeView(section, patch);
  }

  function _roomMic(state) {
    if (!_examRoomMode) return;
    _roomMicState = state;
    // R139 CR: "Mất kết nối micro" stays until the microphone works again, so
    // an error on a later "Thử lại" does not hide why the take stopped.
    if (state === 'granted') _roomMicLostShown = false;
    _updateNativeView('mic', { state: state, lost: _roomMicLostShown });
  }

  // Recorder error -> mic case (FR-003). Unknown failures keep the old message
  // in the recording box and put the mic back where it was before the request.
  function _roomMicFromError(err, before) {
    var code = err && err.code;
    var name = err && err.name;
    if (code === 'permission_denied' || name === 'NotAllowedError' || name === 'PermissionDeniedError') return 'denied';
    if (code === 'device_missing' || name === 'NotFoundError' || name === 'DevicesNotFoundError') return 'not_found';
    if (code === 'device_busy' || name === 'NotReadableError') return 'busy';
    if (code === 'unsupported_media' || code === 'unsupported_recorder') return 'unsupported';
    return before === 'pending' ? 'prompt' : before;
  }

  function _roomMicBlocked() {
    if (!_examRoomMode) return false;
    return _roomMicState === 'denied' || _roomMicState === 'not_found'
      || _roomMicState === 'busy' || _roomMicState === 'unsupported';
  }

  function _roomMicBeforeStart() {
    if (!_examRoomMode) return 'unknown';
    var before = _roomMicState;
    if (before !== 'granted') _roomMic('pending');
    return before;
  }

  function _roomMicSettled(started, before) {
    if (!_examRoomMode) return;
    if (started) _roomMic('granted');
    else if (_roomMicState === 'pending') _roomMic(before === 'pending' || before === 'unknown' ? 'prompt' : before);
  }

  function _roomDetectMic() {
    if (!_examRoomMode) return;
    var md = navigator.mediaDevices;
    if (!md || typeof md.getUserMedia !== 'function' || typeof MediaRecorder === 'undefined') {
      _roomMic('unsupported');
      return;
    }
    _roomMic('prompt');
    var generation = _playerGeneration;
    try {
      if (!navigator.permissions || typeof navigator.permissions.query !== 'function') return;
      navigator.permissions.query({ name: 'microphone' }).then(function (status) {
        if (!_examRoomMode || generation !== _playerGeneration || _roomMicState !== 'prompt') return;
        if (status && status.state === 'granted') _roomMic('granted');
        else if (status && status.state === 'denied') _roomMic('denied');
      }, function () { /* Firefox/Safari may not know "microphone": stay at prompt */ });
    } catch (_) { /* stay at prompt */ }
  }

  // "Cho phép micro" (FR-003): ask the browser once, then let go of the device;
  // the recorder opens its own stream on "Bắt đầu ghi âm".
  async function requestMicrophone() {
    if (_roomReadOnly()) return false;
    if (!_examRoomMode || _roomMicState === 'pending') return false;
    var before = _roomMicState;
    var md = navigator.mediaDevices;
    if (!md || typeof md.getUserMedia !== 'function') { _roomMic('unsupported'); return false; }
    _roomMic('pending');
    var generation = _playerGeneration;
    try {
      var stream = await md.getUserMedia({ audio: true, video: false });
      try { stream.getTracks().forEach(function (t) { t.stop(); }); } catch (_) {}
      if (generation !== _playerGeneration) return false;
      _roomMic('granted');
      return true;
    } catch (err) {
      if (generation !== _playerGeneration) return false;
      _roomMic(_roomMicFromError(err, before));
      return false;
    }
  }

  function _roomRecorderPaused() {
    var native = _getNativeRecorder();
    var rec = native ? native.recorder : _recorder;
    var stream = native ? native.stream : _stream;
    if (rec && rec.state === 'paused') return true;
    try {
      var track = stream && typeof stream.getAudioTracks === 'function' ? stream.getAudioTracks()[0] : null;
      return !!(track && track.muted);
    } catch (_) {
      return false;
    }
  }

  // Level 0..1 = RMS of the time-domain bytes, |b - 128| / 128 (FR-004). No
  // analyser means no level (null), and the room then never reports silence.
  function _roomLevel(analyser, buf) {
    if (!analyser || !buf) return null;
    analyser.getByteTimeDomainData(buf);
    var sum = 0;
    for (var i = 0; i < buf.length; i++) {
      var v = (buf[i] - 128) / 128;
      sum += v * v;
    }
    return buf.length ? Math.sqrt(sum / buf.length) : null;
  }

  function _startRoomLevel() {
    if (!_examRoomMode) return;
    var analyser = _analyser;
    var buf = analyser ? new Uint8Array(analyser.fftSize || analyser.frequencyBinCount || 256) : null;
    var tick = function () {
      if (_roomTrackEnded()) { _roomMicLost(); return; }
      _updateNativeView('recording', { level: _roomLevel(analyser, buf), paused: _roomRecorderPaused() });
    };
    _roomMicLostDone = false;
    _roomP2Held = false;
    if (_roomLevelTimer) _clearManagedEffect('recording-level', _roomLevelTimer, 'interval');
    tick();
    _roomLevelTimer = _startManagedInterval('recording-level', tick, _ROOM_LEVEL_MS);
  }

  function _stopRoomLevel() {
    if (!_examRoomMode) return;
    if (_roomLevelTimer && _roomTrackEnded()) _roomMicLost(true);
    if (_roomLevelTimer) { _clearManagedEffect('recording-level', _roomLevelTimer, 'interval'); _roomLevelTimer = null; }
    _updateNativeView('recording', { level: null, paused: false });
  }

  // EXAMSPEAK-0072 edge case "Micro bị rút giữa lúc ghi" (R139): the audio
  // track ends while recording. Stop the take and keep it through the usual
  // recorded path, where the length gate (FR-005) decides whether it can be
  // sent; say "Mất kết nối micro", and the next take starts at "Không tìm thấy
  // micro". The 200 ms level tick notices it, so it needs no extra listener.
  function _roomStreamTrack() {
    try {
      var native = _getNativeRecorder();
      var stream = native ? native.stream : _stream;
      return stream && typeof stream.getAudioTracks === 'function' ? stream.getAudioTracks()[0] || null : null;
    } catch (_) {
      return null;
    }
  }

  // Shared by the exam room (R139) and the class answer sheet outside it
  // (SPEAKING-SHEET-MIC-LOST-1): the audio track of the take has ended.
  function _streamTrackEnded() {
    var track = _roomStreamTrack();
    return !!(track && track.readyState === 'ended');
  }

  function _roomTrackEnded() {
    return _streamTrackEnded();
  }

  function _roomRecorderActive() {
    var native = _getNativeRecorder();
    var rec = native ? native.recorder : _recorder;
    return !!(rec && rec.state && rec.state !== 'inactive');
  }

  // `stopping`: called from _stopRoomLevel, i.e. the take is already on its way
  // to the recorded path (a MediaRecorder stops by itself when its only track
  // ends, often before the next level tick).
  function _roomMicLost(stopping) {
    if (!_examRoomMode || _roomMicLostDone) return false;
    _roomMicLostDone = true;
    _roomMicLostShown = true;
    _roomMicState = 'not_found';
    _updateNativeView('mic', { state: 'not_found', lost: true });
    _roomCloseEarlyStop();
    if (stopping) {
      // The legacy recorder's onstop does not clear the P1/P3 elapsed timer.
      if (_timerId) { _clearManagedEffect('recording-elapsed', _timerId, 'interval'); _timerId = null; }
      // The Part 2 countdown would otherwise try to stop the recorder again at
      // the end and report a failure over the kept take.
      if (_currentState === 'p2c') {
        if (_p2SpeakTimerId) { _clearManagedEffect('p2-speak-countdown', _p2SpeakTimerId, 'interval'); _p2SpeakTimerId = null; }
        _clearManagedEffect('p2-thank-you-delay', null, 'timeout');
      }
      return true;
    }
    // A MediaRecorder whose only track ended may already have stopped by itself;
    // its onstop then delivers the take, and stopping again would report a
    // failure and drop it.
    var active = _roomRecorderActive();
    if (_currentState === 'p2c') {
      if (_p2SpeakTimerId) { _clearManagedEffect('p2-speak-countdown', _p2SpeakTimerId, 'interval'); _p2SpeakTimerId = null; }
      _clearManagedEffect('p2-thank-you-delay', null, 'timeout');
      if (active) _stopP2SpeakingInternal();
      else _stopWaveform();
    } else if (_recSubState === 'recording') {
      if (active) stopRecording();
      else {
        if (_timerId) { _clearManagedEffect('recording-elapsed', _timerId, 'interval'); _timerId = null; }
        _stopWaveform();
      }
    } else {
      _stopWaveform();
    }
    return true;
  }

  // Part 2 sends its take as soon as it ends (Full Test moves on, practice goes
  // to grading). A take cut by a lost microphone is held on the cue card
  // instead, under the "Mất kết nối micro" box, so the learner sees the warning
  // and chooses to send it or record again; the leave box counts it meanwhile.
  var _roomP2Held = false;

  function _roomHoldLostP2Take() {
    if (!_examRoomMode || !_roomMicLostDone) return false;
    _roomP2Held = true;
    _recordingDirty = true;
    _showP2SubmissionRetry('Mất kết nối micro giữa lúc nói. Phần đã ghi được giữ lại: nghe lại, rồi gửi bản ghi này hoặc ghi lại.');
    return true;
  }

  // "Gửi lại bản ghi" on a held take. Practice sends it the usual way; a Full
  // Test sends it the way an uncut take would have gone, and moves on.
  function _roomSendHeldP2Take() {
    if (!_examRoomMode || !_roomP2Held) return false;
    _roomP2Held = false;
    if (_testMode !== 'test_full') return false;
    var questionId = _p2RetryQuestionId;
    var blob = _recordedBlob;
    _clearP2SubmissionRetry();
    _recordingDirty = false;
    _submitGradingEager(_sessionId, questionId, blob);
    _advanceTestMode();
    return true;
  }

  function _roomTooShort(section, part, durationSeconds, minSeconds) {
    return _roomView(section, {
      tooShort: { part: part, durationSeconds: Number(durationSeconds), minSeconds: Number(minSeconds) },
    });
  }

  // ── Exam room boxes (EXAMSPEAK-0072 T003) ───────────────────────────────────
  // In-page boxes instead of window.confirm/alert (FR-012). practice.js decides
  // when to ask and what each answer does; the room only draws the box.

  function _roomDialog(kind, unsent) {
    _roomCloseEarlyStop();
    _roomDialogKind = kind;
    _updateNativeView('dialog', { kind: kind, unsent: unsent || 0 });
  }

  // Practice Part 2 asks before stopping under the minimum (D-069). That box
  // never stays under another one: a room box, a lost microphone or a lost write
  // right takes it down the "Nói tiếp" way, so the recording goes on as it was.
  function _roomCloseEarlyStop() {
    if (_p2EarlyStopDialogOpen) confirmP2EarlyStop(false);
  }

  function _roomCloseDialog() {
    _roomDialogKind = null;
    _updateNativeView('dialog', { kind: null, unsent: 0 });
  }

  function _roomUnsentCount() {
    var n = (_recSubState === 'recording' || _recordingDirty || _roomP2Recording()) ? 1 : 0;
    n += _roomFullTestUnsent();
    if (_sheet && Array.isArray(_sheet.slots)) {
      n += _sheet.slots.filter(function (slot) { return !!slot.retryBlob; }).length;
    }
    return n;
  }

  // Runs `fn` past its own room question once, after the learner answered.
  function _roomRun(fn) {
    _roomConfirmed = true;
    try { return fn(); } finally { _roomConfirmed = false; }
  }

  // FR-006: "Ghi lại" asks before dropping a take that never reached the server.
  function _roomAskRerecord(target) {
    if (!_examRoomMode || _roomConfirmed || !_recordedBlob) return false;
    _roomLeaveHref = '';
    _roomDialog(target === 'part2' ? 'rerecord-part2' : 'rerecord', 1);
    return true;
  }

  function confirmRerecord(discard) {
    if (!_examRoomMode) return;
    var kind = _roomDialogKind;
    _roomCloseDialog();
    if (discard !== true) return;
    if (kind === 'rerecord-part2') _roomRun(discardP2SubmissionRetry);
    else if (kind === 'rerecord') _roomRun(resetRecording);
  }

  // FR-007: leaving with unsent work opens the box first; the room's link guard
  // and the error-state link call this with the place the learner was going.
  function requestLeave(href) {
    if (!_examRoomMode || !_hasUnsentWork()) return true;
    _roomLeaveHref = typeof href === 'string' ? href : '';
    _roomDialog('leave', _roomUnsentCount());
    return false;
  }

  // `leave` true drops the unsent recordings and, when a place is known (link
  // or `href`), goes there by code; "‹ Thoát" passes no place because the focus
  // bar navigates itself. Anything else closes the box and keeps everything.
  function confirmLeave(leave, href) {
    if (!_examRoomMode) return false;
    var target = typeof href === 'string' && href ? href : _roomLeaveHref;
    _roomLeaveHref = '';
    // Signed out over an unsent take there is no way out of this tab (FR-010).
    var keepTake = _roomDialogKind === 'expired' && _roomUnsentCount() > 0;
    if (_roomDialogKind === 'leave' || _roomDialogKind === 'expired') _roomCloseDialog();
    if (leave !== true || keepTake) return false;
    _roomLeaving = true;
    _releaseRecorderResources();
    if (target) _roomGo(target);
    // A navigation that never leaves (blocked, failed) must not leave the page
    // believing nothing is unsent: still here after a while, so guard again.
    // A real exit destroys the player (soft) or the document, and the timer with it.
    var generation = _playerGeneration;
    _startManagedTimeout('room-leave-reset', function () {
      if (_playerActive && generation === _playerGeneration) _roomLeaving = false;
    }, _ROOM_LEAVE_RESET_MS);
    return true;
  }

  function _roomGo(url) {
    // Sign-in and v1 pages need a document load; in-app pages use the router.
    if (url.indexOf('/login') === 0 || !_navigate) { window.location.assign(url); return; }
    _navigateTo(url);
  }

  function leaveConfirmed() {
    return _examRoomMode && _roomLeaving;
  }

  // FR-008: submitting while re-recorded takes failed to send.
  function confirmSubmitWithUnsent(choice) {
    if (!_examRoomMode) return;
    if (_roomDialogKind === 'submit') _roomCloseDialog();
    if (choice === 'submit') { _roomRun(_sheetSubmit); return; }
    if (choice !== 'retry' || !_sheet || !Array.isArray(_sheet.slots)) return;
    _sheet.slots.forEach(function (slot, i) { if (slot.retryBlob && slot.retryReason !== 'session_expired') _sheetRetrySubmission(i); });
  }

  // FR-010 (0072 amendment 1, after 0066 FR-015 amendment 2): a 401 keeps the
  // recording in the page. With an unsent take the page holds the only copy, so
  // the box only stays (no same-tab sign-in) and Nộp waits until a send proves
  // the session is back; with nothing unsent it offers "Đăng nhập lại".
  var _roomSignedOut = false;
  // The React auth effects ask before redirecting or disposing the Full Test
  // queue. A null Supabase session must not drop the only copy of a take.
  function retainExpiredSession() {
    if (!_examRoomMode || !_hasUnsentWork()) return false;
    _roomExpired({ status: 401 });
    return true;
  }

  function _roomExpired(err) {
    if (!_examRoomMode || !err) return false;
    // Only a send that succeeds proves the session is back (_roomSessionBack);
    // any other failure (5xx, network) leaves Nộp locked (CR #2615).
    if (err.status !== 401 && err.code !== 'auth_required') return false;
    _roomLeaveHref = '';
    var unsent = _roomUnsentCount();
    _roomSignedOut = unsent > 0;
    _roomDialog('expired', unsent);
    return true;
  }

  function _roomSessionBack() {
    _roomSignedOut = false;
  }

  // R149 (EXAMSPEAK-0072 "Hai tab cùng phiên", EXAMROOM-0066 FR-017): the room
  // holds the one-writing-tab lock and tells practice.js whether this tab may
  // write. A read-only tab opens no microphone and uploads nothing.
  function _roomReadOnly() {
    return _examRoomMode && _roomWriteRight === false;
  }

  // The page locks its buttons from this one value (D-716, D-717).
  function _publishWriteRight() {
    _updateNativeView('frame', { writeLocked: _roomReadOnly() });
  }

  function setWriteRight(allowed) {
    if (!_examRoomMode) return;
    _roomWriteRight = allowed !== false;
    _publishWriteRight();
    if (!_roomWriteRight) _roomCloseEarlyStop();
    if (_roomWriteRight && _roomResumeCompletionPending) retryResumeCompletion();
  }

  // A recorder still starting (the browser's microphone box may be open)
  // records once it settles, so while any start is pending this tab refuses a
  // hand-over (CR #2649). Every await of a recorder start runs through here.
  var _roomRecStarting = 0;
  function _roomStarting(run) {
    _roomRecStarting += 1;
    var done = function () { _roomRecStarting -= 1; };
    var pending;
    try {
      pending = Promise.resolve(run());
    } catch (err) {
      done();
      return Promise.reject(err);
    }
    return pending.then(function (value) { done(); return value; }, function (err) { done(); throw err; });
  }

  // A start that settles after this tab lost the write right drops the
  // microphone instead of recording here.
  function _roomStartLost(nativeRecorder) {
    if (!_roomReadOnly()) return false;
    if (nativeRecorder) {
      nativeRecorder.release();
    } else if (_stream) {
      _stream.getTracks().forEach(function (t) { try { t.stop(); } catch (_) {} });
      _stream = null;
    }
    _analyser = null;
    return true;
  }

  // The hand-over flush. Speaking keeps unsent takes only in page memory
  // (FR-009), so they can never be "secured" by a flush: with any take still
  // recording, unsent, or uploading, this tab refuses to hand over.
  // A Nộp still waiting for the server keeps this tab the writer until the
  // completion answers or fails (block on #2712): the other tab would reload
  // into a session that is about to close.
  var _roomCompleting = 0;
  function _roomAwaitCompletion(promise) {
    if (!_examRoomMode) return promise;
    _roomCompleting++;
    return Promise.resolve(promise).finally(function () { _roomCompleting--; });
  }

  function roomFlush() {
    var busy = _roomUnsentCount();
    if (_roomCompleting > 0) busy += 1;
    if (_sheet && Array.isArray(_sheet.slots)) {
      busy += _sheet.slots.filter(function (slot) {
        return !slot.retryBlob && (slot.state === 'grading' || slot.state === 'recording');
      }).length;
    }
    // Part 2 keeps its take outside the answer sheet (CR #2649, Codex P2):
    // speaking, uploading, or kept for a retry after a failed send.
    if ((_currentState === 'p2c' && !_roomP2Recording()) || _currentState === 'processing') busy += 1;
    if (_roomRecStarting > 0 && busy === 0) busy = 1;
    if (_p2RetryQuestionId) busy += 1;
    if (_hasUnsentWork() && busy === 0) busy = 1;
    return Promise.resolve({ secured: busy === 0, unsaved: busy });
  }

  // Full Test answers already handed to the upload queue but not confirmed
  // (still uploading, or failed and waiting for a retry) live only in memory.
  // Both the exam room and the legacy page's in-page link guard count them so
  // clearing _recordingDirty on handoff never skips exit confirmation (mục 543 / D-634).
  function _roomFullTestUnsent() {
    var controller = window.PracticeFullTest;
    if (!controller) return 0;
    try {
      if (typeof controller.getSnapshot === 'function') {
        var snap = controller.getSnapshot() || {};
        return (Number(snap.pendingCount) || 0) + (Number(snap.retryCount) || 0);
      }
      return typeof controller.hasUnsavedAudio === 'function' && controller.hasUnsavedAudio() ? 1 : 0;
    } catch (_) {
      return 0;
    }
  }

  // Part 2 speaks through its own recorder path, which leaves `_recSubState`
  // idle: without this the learner walks out mid-answer unasked, room or not.
  function _roomP2Recording() {
    return _currentState === 'p2c' && _roomRecorderActive();
  }

  function _hasUnsentWork() {
    if (_roomLeaving) return false;
    if (_recSubState === 'recording' || _recordingDirty || _roomP2Recording()) return true;
    if (_roomFullTestUnsent() > 0) return true;
    return !!(_sheet && Array.isArray(_sheet.slots)
      && _sheet.slots.some(function (slot) { return !!slot.retryBlob; }));
  }

  function _canLeave(href) {
    if (!_hasUnsentWork()) return true;
    if (_examRoomMode) return requestLeave(href);
    if (typeof window.confirm !== 'function') return false;
    return window.confirm(
      'Bạn có bản ghi chưa gửi. Nếu rời bài bây giờ, phần ghi âm này sẽ bị mất. Bạn vẫn muốn rời bài?'
    );
  }

  function _startManagedInterval(key, callback, milliseconds) {
    var nativePlayer = _getNativePlayer();
    return nativePlayer
      ? nativePlayer.startInterval(key, callback, milliseconds)
      : setInterval(callback, milliseconds);
  }

  function _startManagedTimeout(key, callback, milliseconds) {
    var nativePlayer = _getNativePlayer();
    return nativePlayer
      ? nativePlayer.startTimeout(key, callback, milliseconds)
      : setTimeout(callback, milliseconds);
  }

  function _clearManagedEffect(key, legacyHandle, kind) {
    var nativePlayer = _getNativePlayer();
    if (nativePlayer) return nativePlayer.clearEffect(key);
    if (!legacyHandle) return false;
    if (kind === 'timeout') clearTimeout(legacyHandle);
    else clearInterval(legacyHandle);
    return true;
  }

  function _startManagedCountdown(key, options) {
    var nativePlayer = _getNativePlayer();
    return nativePlayer ? nativePlayer.startCountdown(key, options) : null;
  }

  function _listenManaged(key, target, type, listener, options) {
    var nativePlayer = _getNativePlayer();
    if (nativePlayer) return nativePlayer.listen(key, target, type, listener, options);
    if (!target || !target.addEventListener) return false;
    target.addEventListener(type, listener, options);
    return true;
  }

  function _createManagedObjectUrl(key, blob) {
    var nativePlayer = _getNativePlayer();
    return nativePlayer ? nativePlayer.createObjectUrl(key, blob) : URL.createObjectURL(blob);
  }

  function _revokeManagedObjectUrl(key, url) {
    var nativePlayer = _getNativePlayer();
    if (nativePlayer) return nativePlayer.revokeObjectUrl(key, url);
    if (!url) return false;
    try { URL.revokeObjectURL(url); } catch (_) {}
    return true;
  }

  function _cancelSpeech() {
    var nativePlayer = _getNativePlayer();
    _browserTtsGeneration++;
    _clearManagedEffect('tts-browser-sequence-delay', null, 'timeout');
    _clearManagedEffect('tts-ai-sequence-delay', null, 'timeout');
    if (nativePlayer) nativePlayer.cancelSpeech();
    else if (window.speechSynthesis) window.speechSynthesis.cancel();
  }

  // ── Top-level state management ────────────────────────────────────────────────

  var _ALL_STATES = ['loading', 'error', 'mode-choice', 'prep', 'p2a', 'p2b', 'p2c', 'processing', 'feedback', 'test-results', 'completion', 'sheet'];


  /**
   * Chuyển giữa "đọc câu hỏi" và "nghe câu hỏi".
   *
   * Khối câu hỏi chữ bị ẨN HẲN chứ không để rỗng: một thẻ "Câu hỏi" trống là một
   * lời hứa hỏng — người học sẽ tưởng trang chưa tải xong.
   */
  function _applyListenOnlyUI(on) {
    var url = on ? ((_currentQ && _currentQ.audio_url) || '') : '';
    var nativeError = on && !url
      ? 'Bài này chưa có bản đọc đề. Báo giáo viên giúp nhé.'
      : '';
    if (_updateNativeView('prep', {
      listenOnly: !!on,
      listenAudioUrl: url,
      listenError: nativeError,
    })) return;

    var qCard = $('prep-q-card');
    var block = $('prep-listen');
    var audio = $('prep-listen-audio');
    var err   = $('prep-listen-error');
    if (qCard) qCard.classList.toggle('hidden', !!on);
    if (block) block.classList.toggle('hidden', !on);
    if (err) err.classList.add('hidden');
    if (!audio) return;

    if (!on) {
      audio.pause();
      audio.removeAttribute('src');
      return;
    }
    if (!url) {
      // Không có audio mà cũng không có chữ nghĩa là em ấy không có gì cả. Nói
      // ra, đừng để một ô trình phát rỗng.
      if (err) {
        err.textContent = 'Bài này chưa có bản đọc đề. Báo giáo viên giúp nhé.';
        err.classList.remove('hidden');
      }
      audio.removeAttribute('src');
      return;
    }
    if (audio.getAttribute('src') !== url) audio.setAttribute('src', url);
    audio.onerror = function () {
      if (err) {
        err.textContent = 'Chưa tải được câu hỏi. Kiểm tra kết nối rồi bấm phát lại.';
        err.classList.remove('hidden');
      }
    };
  }

  function showState(name) {
    if (!_playerActive && _playerGeneration > 0) return;
    if (name !== 'error' && _nextPartRetry) {
      _nextPartRetry = null;
      _updateNativeView('frame', { retryNextPartVisible: false });
    }
    var nativePlayer = _getNativePlayer();
    if (nativePlayer) {
      nativePlayer.showState(name);
      _currentState = name;
      return;
    }
    _ALL_STATES.forEach(function (s) {
      var el = $('state-' + s);
      if (!el) return;
      if (s === name) {
        el.classList.add('active');
      } else {
        el.classList.remove('active');
      }
    });
    _currentState = name;
  }

  // `nextPartRetry` ({ part, sessionId }) offers "Thử lại" for a Full Test Part
  // that did not open (D-716). Any other error withdraws an earlier offer.
  function showError(msg, nextPartRetry) {
    _nextPartRetry = nextPartRetry || null;
    if (!_updateNativeView('frame', { errorMessage: msg, retryNextPartVisible: !!nextPartRetry })) {
      var el = $('error-msg');
      if (el) el.textContent = msg;
    }
    showState('error');
  }

  function _setLoadingMessage(message) {
    if (!_updateNativeView('frame', { loadingMessage: message })) {
      var el = $('loading-msg');
      if (el) el.textContent = message;
    }
  }

  // ── Recording sub-state management ───────────────────────────────────────────

  function _showRecSub(name) {
    // name: 'idle' | 'recording' | 'recorded'
    if (!_updateNativeView('recording', { substate: name })) {
      ['idle', 'recording', 'recorded'].forEach(function (s) {
        var el = $('rec-' + s);
        if (!el) return;
        el.style.display = (s === name) ? '' : 'none';
      });
    }
    _recSubState = name;
  }

  // ── Header ────────────────────────────────────────────────────────────────────

  function _isFollowupQuestion(q) {
    return !!(q && q.question_type === 'followup');
  }

  function _regularQuestionCount() {
    var count = 0;
    for (var i = 0; i < _questions.length; i++) {
      if (!_isFollowupQuestion(_questions[i])) count++;
    }
    return count;
  }

  function _regularQuestionIndex(idx) {
    var count = 0;
    var limit = Math.min(idx, _questions.length - 1);
    for (var i = 0; i <= limit; i++) {
      if (!_isFollowupQuestion(_questions[i])) count++;
    }
    return count;
  }

  function _updateHeader() {
    if (!_sessionData) return;
    // For Full Test Part 1, the topic is a '|||'-joined string — show only the part number.
    var topicStr = (_sessionData.topic || '');
    var headerTopic = (topicStr.indexOf('|||') !== -1) ? '' : (' · ' + topicStr);
    var infoText = 'Part ' + _sessionData.part + headerTopic;
    var isFollowupQ = _isFollowupQuestion(_questions[_currentIdx]);
    var regularCount = _regularQuestionCount();
    var regularNumber = _regularQuestionIndex(_currentIdx);
    var progressText = isFollowupQ ? 'Câu hỏi nối tiếp' : (regularNumber + ' / ' + regularCount);
    var pct = 0;
    var labelText = '';
    if (_testMode === 'test_full') {
      // Cumulative questions before each part starts (Part 1: 9q, Part 2: 1q, Part 3: 5q → total 15)
      var _FT_BEFORE = { 1: 0, 2: 9, 3: 10 };
      var _FT_TOTAL  = 15;
      var currentPart        = _ftCurrentPart || _sessionData.part;
      var doneBeforeThisPart = _FT_BEFORE[currentPart] || 0;
      var overallDone        = doneBeforeThisPart + regularNumber;
      pct = Math.round((overallDone / _FT_TOTAL) * 100);
      labelText = 'Part ' + currentPart + ' / 3  ·  Câu ' + regularNumber + ' / ' + regularCount + '  ·  Tổng: ' + overallDone + ' / ' + _FT_TOTAL;
    } else if (_testMode) {
      pct = regularCount > 0 ? Math.round(regularNumber / regularCount * 100) : 0;
      labelText = isFollowupQ ? 'Câu hỏi nối tiếp' : ('Câu ' + regularNumber + ' / ' + regularCount);
    }

    if (_updateNativeView('header', {
      info: infoText,
      progress: progressText,
      visible: true,
      progressBarVisible: !!_testMode,
      progressBarLabel: labelText,
      progressBarPercent: pct,
    })) return;

    var info = $('hdr-info');
    if (info) {
      info.textContent = 'Part ' + _sessionData.part + headerTopic;
      info.classList.remove('hidden');
    }
    var prog = $('hdr-progress');
    if (prog) {
      prog.textContent = progressText;
      prog.classList.remove('hidden');
    }

    // Progress bar — only shown in test modes
    var barWrap  = $('progress-bar-wrap');
    var barFill  = $('progress-bar-fill');
    var barLabel = $('progress-bar-label');
    if (barWrap && barFill && barLabel) {
      if (_testMode) {
        barWrap.style.display = '';
        barFill.style.width = pct + '%';
        barLabel.textContent = labelText;
      } else {
        barWrap.style.display = 'none';
      }
    }
  }

  // ── STATE: Prep ───────────────────────────────────────────────────────────────

  function _showPrep() {
    _currentQ = _questions[_currentIdx];
    _clearRecError();
    _updateHeader();

    // Part 2 uses the dedicated cue-card flow
    if (_sessionData && _sessionData.part === 2) {
      _showP2Cue();
      return;
    }

    var isFollowupQ = _isFollowupQuestion(_currentQ);
    var counterText = isFollowupQ ? 'Câu hỏi nối tiếp' : ('Câu ' + _regularQuestionIndex(_currentIdx) + ' / ' + _regularQuestionCount());
    var partBadge = 'Part ' + (_sessionData ? _sessionData.part : '');

    // Full Test Part 1 — show subtopic group header
    var rawTopic = _sessionData ? (_sessionData.topic || '') : '';
    var displayTopic = rawTopic;
    if (_testMode === 'test_full' && _sessionData && _sessionData.part === 1) {
      // Prefer data-driven subtopic field (set by backend per question)
      if (_currentQ && _currentQ.subtopic) {
        var subtopics = rawTopic.indexOf('|||') !== -1
          ? rawTopic.split('|||').map(function (t) { return t.trim(); }).filter(Boolean)
          : [_currentQ.subtopic];
        var groupTopic = _currentQ.subtopic;
        // Determine group index by finding unique subtopic order
        var seenSubtopics = [];
        for (var si = 0; si <= _currentIdx; si++) {
          var st = _questions[si] && _questions[si].subtopic;
          if (st && seenSubtopics.indexOf(st) === -1) seenSubtopics.push(st);
        }
        var groupIdx = seenSubtopics.indexOf(groupTopic);
        if (groupIdx === -1) groupIdx = seenSubtopics.length - 1;
        var totalGroups = subtopics.length || 3;
        displayTopic = 'Nhóm ' + (groupIdx + 1) + '/' + totalGroups + ' · ' + groupTopic;
      } else if (rawTopic.indexOf('|||') !== -1) {
        // Fallback: positional grouping when subtopic field is absent
        var subtopics = rawTopic.split('|||').map(function (t) { return t.trim(); }).filter(Boolean);
        var groupIdx  = Math.floor(_currentIdx / 3);
        var groupTopic = subtopics[groupIdx] || subtopics[0] || rawTopic;
        displayTopic = 'Nhóm ' + (groupIdx + 1) + '/' + subtopics.length + ' · ' + groupTopic;
      }
    }
    // Bài tập lớp Part 1/3: câu hỏi giao BẰNG AUDIO và backend không gửi chữ.
    // Kiểm cờ chứ không kiểm chuỗi rỗng: một câu bình thường cũng có thể rỗng
    // vì lỗi, và khi đó phải hiện lỗi chứ không lặng lẽ chuyển sang chế độ nghe.
    var listenOnly = !!(_currentQ && _currentQ.listen_only);
    _applyListenOnlyUI(listenOnly);
    var questionText = listenOnly ? '' : (_currentQ.question_text || '');

    // Full Test: hide question text by default (listening/exam mode)
    var revealTextVisible = !listenOnly && _testMode !== 'test_full';
    var revealButtonVisible = !listenOnly && _testMode === 'test_full';
    var nativePrep = _updateNativeView('prep', {
      partBadge: partBadge,
      topic: displayTopic,
      counter: counterText,
      questionText: questionText,
      revealTextVisible: revealTextVisible,
      revealButtonVisible: revealButtonVisible,
      cueVisible: false,
      cueBullets: [],
      cueReflection: '',
      inlineRecordingVisible: false,
      startButtonVisible: true,
      resumeNote: _resumeNote(),
      finishGradedVisible: !isFollowupQ && _resumed.everySaved && _resumed.count > 0,
      minHint: _earlyMinSec() ? 'Mỗi câu cần nói ít nhất ' + _formatP2Seconds(_earlyMinSec()) + '.' : '',
      skipFollowupVisible: isFollowupQ,
      isFirstQuestion: _currentIdx === 0,
      focusEligible: !_testMode && !(_sessionData && _sessionData.sitting_id),
    });

    if (!nativePrep) {
      $('prep-q-counter').textContent = counterText;
      $('prep-part-badge').textContent = partBadge;
      $('prep-topic').textContent = displayTopic;
      $('prep-q-text').textContent = questionText;

      // Issue 2: Reset inline recording section when showing prep
      var inlineRec = $('inline-rec-section');
      if (inlineRec) inlineRec.style.display = 'none';
      var startBtn = $('prep-start-btn');
      if (startBtn) startBtn.style.display = '';
      var skipFollowupBtn = $('btn-skip-followup');
      if (skipFollowupBtn) skipFollowupBtn.style.display = isFollowupQ ? '' : 'none';

    var revealWrap = $('prep-text-reveal');
    var revealBtn  = $('prep-reveal-btn');
    if (listenOnly) {
      // Không có gì để hiện — chữ chưa từng rời máy chủ. Để nút "Hiện câu hỏi"
      // ở đây sẽ hứa một việc mà bấm vào không xảy ra.
      if (revealWrap) revealWrap.style.display = 'none';
      if (revealBtn)  revealBtn.style.display  = 'none';
    } else if (_testMode === 'test_full') {
      if (revealWrap) revealWrap.style.display = 'none';
      if (revealBtn)  revealBtn.style.display  = '';
    } else {
      if (revealWrap) revealWrap.style.display = '';
      if (revealBtn)  revealBtn.style.display  = 'none';
    }

    // Cue card — Part 2 only
    var cueBlock = $('prep-cue');
    var hasCue = _sessionData && _sessionData.part === 2
      && _currentQ.cue_card_bullets && _currentQ.cue_card_bullets.length;

    if (hasCue) {
      $('prep-cue-bullets').innerHTML = _currentQ.cue_card_bullets.map(function (b) {
        return '<div class="ds-cue-bullet">' + _esc(b) + '</div>';
      }).join('');
      var refl = $('prep-cue-reflection');
      if (refl) refl.textContent = _currentQ.cue_card_reflection || '';
      cueBlock && cueBlock.classList.remove('hidden');
    } else {
      cueBlock && cueBlock.classList.add('hidden');
    }
    }

    showState('prep');
    _applyQModeUI();   // render toggle + controls for current mode

    // Auto-play question in listening mode (exam simulation for test_full).
    // _ttsAI falls back to browser TTS automatically if the user hasn't yet
    // interacted with this page (first question), so no silence ever occurs.
    if (_qMode === 'listening' && _currentQ) {
      _ttsAI(_currentQ.question_text || '', _currentQ.id);
    }
  }

  /** Self-study with feedback after each question: no class work, mock exam or Full Test. */
  function _perQuestionSelfStudy() {
    var session = _sessionData || {};
    return session.mode === 'practice'
      && !session.class_assignment_item_id
      && !(session.class_task && session.class_task.item_id)
      && !session.sitting_id
      && !session.full_test_attempt_id;
  }

  function _questionGraded(question) {
    return !!(question && _resumed.graded[question.id || question.question_id]);
  }

  /** Index of the next question still to be graded, or -1 when none is left. */
  function _nextUngradedIdx(from) {
    for (var i = from; i < _questions.length; i++) {
      if (!_questionGraded(_questions[i])) return i;
    }
    return -1;
  }

  function _readResumed(responses) {
    var byQuestion = {};
    (responses || []).forEach(function (row) {
      if (row && row.question_id) byQuestion[row.question_id] = row;
    });
    var graded = {};
    var count = 0;
    var saved = 0;
    _questions.forEach(function (question) {
      var id = question.id || question.question_id;
      var core = !_isFollowupQuestion(question);
      if (core && byQuestion[id]) saved++;
      if (_respGraded(byQuestion[id])) { graded[id] = true; if (core) count++; }
    });
    _resumed = { graded: graded, count: count, openedAt: -1, openedFailed: false, everySaved: saved === _regularQuestionCount() };
    _resumed.openedAt = _nextUngradedIdx(0);
    var opened = _questions[_resumed.openedAt];
    _resumed.openedFailed = !!opened && _respFailed(byQuestion[opened.id || opened.question_id]);
  }

  function _resumeNote() {
    if (_currentIdx !== _resumed.openedAt) return '';
    if (_isFollowupQuestion(_currentQ)) {
      return _resumed.openedFailed
        ? 'Câu hỏi nối tiếp chưa chấm được, bạn có thể nói lại hoặc bỏ qua.'
        : 'Bạn đã trả lời đủ ' + _resumed.count + ' câu. Còn câu hỏi nối tiếp, bạn có thể bỏ qua.';
    }
    var number = _regularQuestionIndex(_currentIdx);
    var tally = _resumed.count + ' trên ' + _regularQuestionCount() + ' câu. ';
    if (_resumed.openedFailed) {
      return (_resumed.count ? 'Bạn đã xong ' + tally + 'Còn câu ' : 'Câu ') + number + ' chưa chấm được, mời bạn nói lại.';
    }
    return _resumed.count ? 'Bạn đã trả lời ' + tally + 'Làm tiếp từ câu ' + number + '.' : '';
  }

  // Called by prep button "Bắt đầu ghi âm"
  function goToRecording() {
    if (!_currentQ || _roomReadOnly()) return;
    _clearRecError();
    _resetRecorder();          // clean slate for this question

    // Show inline recording section; hide the start button
    if (!_updateNativeView('prep', {
      inlineRecordingVisible: true,
      startButtonVisible: false,
    })) {
      var inlineRec = $('inline-rec-section');
      if (inlineRec) inlineRec.style.display = '';
      var startBtn = $('prep-start-btn');
      if (startBtn) startBtn.style.display = 'none';
    }

    startRecording();          // begin recording immediately — no extra click needed
  }

  // ── Recording: start ──────────────────────────────────────────────────────────

  function _getNativeRecorder() {
    var recorder = window.PracticeRecorder;
    return recorder
      && typeof recorder.start === 'function'
      && typeof recorder.stop === 'function'
      && typeof recorder.reset === 'function'
      && typeof recorder.release === 'function'
      && typeof recorder.destroy === 'function'
      && typeof recorder.isStarting === 'function'
      && typeof recorder.getAnalyser === 'function'
      ? recorder
      : null;
  }

  var _nativeSubmissionSeen = false;

  function _getNativeSubmission() {
    var submission = window.PracticeSubmission;
    return submission
      && typeof submission.submit === 'function'
      && typeof submission.destroy === 'function'
      ? submission
      : null;
  }

  // `keepRedirect`: callers that cannot show the room's sign-in box (the full
  // test completes its parts after it has already moved to the result page)
  // keep the old 401 → /login bounce. Outside the room a 401 goes to the
  // page's own sign-in dialog (PUBLICSITE-0059 FR-018) and replies null.
  async function _completeSpeakingSession(sessionId, keepRedirect) {
    var nativeSubmission = _getNativeSubmission();
    if (nativeSubmission && typeof nativeSubmission.complete === 'function') {
      // FR-010: in the room a 401 must not bounce to /login and drop the page.
      if (_examRoomMode && keepRedirect !== true) return nativeSubmission.complete(sessionId, { noRedirect: true });
      return nativeSubmission.complete(sessionId);
    }
    // Existing legacy callers keep their original transport. Next supplies the
    // explicit adapter; no global api.patch interception or forced migration.
    return window.api.patch('/sessions/' + sessionId + '/complete', {});
  }

  function _normalizeSubmissionResult(data) {
    if (!(data && data._reconciled && data._persisted_response)) return data;
    var row = data._persisted_response;
    var recovered = _respToFeedbackData(row);
    // Persistence is confirmed, grading is not. Never render an empty feedback
    // screen or call the slot fully graded merely because the row has an id.
    if (!_respGraded(row) && !_respFailed(row)) {
      recovered._stub = true;
      recovered._error = 'Bản ghi đã lưu, nhưng máy đang hoàn tất chấm câu này.';
      recovered._reason = 'reconciled_pending_grading';
    }
    recovered._reconciled = true;
    return recovered;
  }

  function _submissionFilename(blob) {
    var mime = String((blob && blob.type) || '').split(';')[0].trim().toLowerCase();
    var extensions = {
      'audio/flac': 'flac', 'audio/mp3': 'mp3', 'audio/mp4': 'm4a',
      'audio/mpeg': 'mp3', 'audio/ogg': 'ogg', 'audio/wav': 'wav',
      'audio/wave': 'wav', 'audio/webm': 'webm', 'audio/x-m4a': 'm4a',
    };
    return 'response.' + (extensions[mime] || 'webm');
  }

  function _knownResponseId(questionId) {
    var responses = (_sessionData && _sessionData.responses) || [];
    for (var i = 0; i < responses.length; i++) {
      if (String(responses[i].question_id) === String(questionId) && responses[i].id) {
        return responses[i].id;
      }
    }
    return null;
  }

  function _submitResponseTransport(sessionId, questionId, blob, opts) {
    var nativeSubmission = _getNativeSubmission();
    if (nativeSubmission) {
      _nativeSubmissionSeen = true;
      return nativeSubmission.submit({
        sessionId: sessionId,
        questionId: questionId,
        blob: blob,
        priorResponseId: opts && opts.priorResponseId,
      }).then(_normalizeSubmissionResult);
    }

    // Once the native route has owned a mutation, losing its bridge must fail
    // closed. Falling back would silently remove ambiguity reconciliation and
    // can mislabel Safari MP4 audio while the long-lived legacy IIFE survives.
    if (_nativeSubmissionSeen) {
      var unavailable = Object.assign(
        new Error(
          'Bộ gửi bài tạm thời chưa sẵn sàng. Bản ghi vẫn còn trên trang này; '
          + 'hãy đăng nhập lại ở tab khác nếu cần.'
        ),
        { code: 'runtime_unavailable' }
      );
      return Promise.reject(unavailable);
    }

    // Legacy URL fallback. The App Router route always installs the native
    // transport before PracticeApp.init(), so FormData ownership is native there.
    var fd = new FormData();
    fd.append('question_id', questionId);
    fd.append('audio_file', blob, _submissionFilename(blob));
    return window.api.upload('/sessions/' + sessionId + '/responses', fd);
  }

  function _handleRecordedBlob(blob, elapsed) {
    _recordedBlob = blob;
    if (typeof elapsed === 'number') _elapsedSecs = elapsed;
    _stopWaveform();

    // Show recorded sub-state with duration
    var m = Math.floor(_elapsedSecs / 60);
    var s = _elapsedSecs % 60;
    var durationText = 'Thời lượng ghi âm: ' + m + ':' + (s < 10 ? '0' + s : s);
    if (!_updateNativeView('recording', { duration: durationText })) {
      var durEl = $('rec-duration-display');
      if (durEl) durEl.textContent = durationText;
    }
    // Phiếu làm bài nộp NGAY câu vừa ghi và trả quyền micro — không đi qua
    // màn "đã ghi / nộp" của luồng phễu, vì ở phiếu mỗi ô tự quản trạng thái.
    if (_sheetActive()) {
      _showRecSub('idle');
      _sheetOnRecorded(_recordedBlob);
      return;
    }
    _recMicLostAt = _micLostTake();
    _recordingDirty = true;
    _renderRecordedPlayback();
    _renderRecordedLengthHint();
    _showRecSub('recorded');
  }

  async function _startNativeRecording(nativeRecorder) {
    var generation = _playerGeneration;
    _audioChunks = [];
    _recordedBlob = null;
    _elapsedSecs = 0;
    _renderTimer();
    var micBefore = _roomMicBeforeStart();
    try {
      var started = await _roomStarting(function () {
        return nativeRecorder.start({
          maxSeconds: MAX_RECORD_SEC[_sessionData ? _sessionData.part : 1] || 90,
          onTick: function (seconds) {
            _elapsedSecs = seconds;
            _renderTimer();
          },
          onRecorded: _handleRecordedBlob,
        });
      });
      if (!_playerActive || generation !== _playerGeneration) {
        nativeRecorder.reset();
        return false;
      }
      _roomMicSettled(started, micBefore);
      if (started && _roomStartLost(nativeRecorder)) {
        if (!nativeRecorder.isStarting() && typeof window !== 'undefined' && typeof window.__averClearSpeakingVocabHintVeto === 'function') {
          window.__averClearSpeakingVocabHintVeto('prep');
        }
        return false;
      }
      if (!started) {
        // A concurrent click may still own the pending permission request; a
        // sheet slot may also deliberately cancel it. Neither is a mic error.
        var cancelled = nativeRecorder.isStarting()
          || (_sheetActive() && _sheet.recIdx === -1);
        if (!nativeRecorder.isStarting() && typeof window !== 'undefined' && typeof window.__averClearSpeakingVocabHintVeto === 'function') {
          window.__averClearSpeakingVocabHintVeto('prep');
        }
        if (!cancelled) {
          _showRecError('Không thể bắt đầu ghi âm. Hãy kiểm tra microphone rồi thử lại.');
        }
        return false;
      }
      _analyser = nativeRecorder.getAnalyser();
      _startWaveform();
      _showRecSub('recording');
      return true;
    } catch (err) {
      if (!_playerActive || generation !== _playerGeneration) return false;
      if (!nativeRecorder.isStarting() && typeof window !== 'undefined' && typeof window.__averClearSpeakingVocabHintVeto === 'function') {
        window.__averClearSpeakingVocabHintVeto('prep');
      }
      _roomMic(_roomMicFromError(err, micBefore));
      _showRecError(err && err.message ? err.message : 'Không thể mở microphone.');
      return false;
    }
  }

  async function startRecording() {
    if (_recSubState === 'recording') return false;
    if (_roomReadOnly()) return false;
    if (typeof window !== 'undefined' && typeof window.__averStopSpeakingVocabHintAudio === 'function') {
      window.__averStopSpeakingVocabHintAudio('prep');
    }
    _stopAITts();
    _cancelSpeech();
    _clearRecError();

    var nativeRecorder = _getNativeRecorder();
    if (nativeRecorder) return _startNativeRecording(nativeRecorder);

    // Check API availability
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      if (typeof window !== 'undefined' && typeof window.__averClearSpeakingVocabHintVeto === 'function') {
        window.__averClearSpeakingVocabHintVeto('prep');
      }
      _showRecError('Trình duyệt không hỗ trợ ghi âm. Hãy dùng Chrome, Firefox hoặc Edge phiên bản mới.');
      return false;
    }
    if (typeof MediaRecorder === 'undefined') {
      if (typeof window !== 'undefined' && typeof window.__averClearSpeakingVocabHintVeto === 'function') {
        window.__averClearSpeakingVocabHintVeto('prep');
      }
      _showRecError('Trình duyệt không hỗ trợ MediaRecorder. Hãy dùng Chrome, Firefox hoặc Edge phiên bản mới.');
      return false;
    }

    // Request mic (reuse existing stream across questions)
    if (!_stream || !_stream.active) {
      try {
        _stream = await _roomStarting(function () {
          return navigator.mediaDevices.getUserMedia({ audio: true, video: false });
        });
      } catch (err) {
        if (typeof window !== 'undefined' && typeof window.__averClearSpeakingVocabHintVeto === 'function') {
          window.__averClearSpeakingVocabHintVeto('prep');
        }
        var msg;
        if (err.name === 'NotAllowedError' || err.name === 'PermissionDeniedError') {
          msg = 'Bạn đã từ chối quyền microphone. Hãy cho phép trong thanh địa chỉ trình duyệt rồi thử lại.';
        } else if (err.name === 'NotFoundError' || err.name === 'DevicesNotFoundError') {
          msg = 'Không tìm thấy microphone. Hãy cắm thiết bị và thử lại.';
        } else if (err.name === 'NotReadableError') {
          msg = 'Microphone đang được dùng bởi ứng dụng khác. Hãy đóng ứng dụng đó và thử lại.';
        } else {
          msg = 'Không thể mở microphone: ' + err.message;
        }
        _showRecError(msg);
        return false;
      }
    }

    // AudioContext for waveform visualisation (optional — failure is non-fatal)
    try {
      if (!_audioCtx || _audioCtx.state === 'closed') {
        _audioCtx = new (window.AudioContext || window.webkitAudioContext)();
      }
      if (_audioCtx.state === 'suspended') await _roomStarting(function () { return _audioCtx.resume(); });
      var src = _audioCtx.createMediaStreamSource(_stream);
      _analyser = _audioCtx.createAnalyser();
      _analyser.fftSize = 256;
      src.connect(_analyser);
    } catch (_) {
      _analyser = null;
    }

    if (_roomStartLost(null)) {
      if (typeof window !== 'undefined' && typeof window.__averClearSpeakingVocabHintVeto === 'function') {
        window.__averClearSpeakingVocabHintVeto('prep');
      }
      return false;
    }

    // Pick supported MIME type (engine-aware — see _mimeCandidates)
    var mimeType = '';
    var candidates = _mimeCandidates();
    for (var i = 0; i < candidates.length; i++) {
      if (MediaRecorder.isTypeSupported(candidates[i])) { mimeType = candidates[i]; break; }
    }

    _audioChunks  = [];
    _recordedBlob = null;

    try {
      _recorder = new MediaRecorder(_stream, mimeType ? { mimeType: mimeType } : {});
    } catch (_) {
      _recorder = new MediaRecorder(_stream);
    }

    _recorder.ondataavailable = function (e) {
      if (e.data && e.data.size > 0) _audioChunks.push(e.data);
    };

    _recorder.onstop = function () {
      var type = (_recorder.mimeType && _recorder.mimeType !== '') ? _recorder.mimeType : 'audio/webm';
      _handleRecordedBlob(new Blob(_audioChunks, { type: type }), _elapsedSecs);
    };

    _recorder.start(250);   // fire ondataavailable every 250ms

    // Elapsed timer (counts up; hard-stop at MAX_RECORD_SEC)
    // Always clear any previous interval before starting a new one
    if (_timerId) { _clearManagedEffect('recording-elapsed', _timerId, 'interval'); _timerId = null; }
    _elapsedSecs = 0;
    _renderTimer();
    _timerId = _startManagedInterval('recording-elapsed', function () {
      _elapsedSecs++;
      _renderTimer();
      var maxSec = MAX_RECORD_SEC[_sessionData ? _sessionData.part : 1] || 90;
      if (_elapsedSecs >= maxSec) stopRecording();
    }, 1000);

    _startWaveform();
    _showRecSub('recording');

    // BÁO THÀNH CÔNG. Hàm này xử lý lỗi micro BÊN TRONG (hiện thông báo rồi
    // `return false`), nên caller không thể dùng `catch` để phân biệt "đã bắt
    // đầu ghi" với "micro bị từ chối" — chỉ có giá trị trả về nói được.
    // Thiếu dòng này thì phiếu làm bài coi MỌI lần ghi âm là hỏng micro, dù
    // micro đã mở và máy đang ghi thật.
    return true;
  }

  function _renderTimer() {
    var m = Math.floor(_elapsedSecs / 60);
    var s = _elapsedSecs % 60;
    var timerText = m + ':' + (s < 10 ? '0' + s : s);
    if (_updateNativeView('recording', { timer: timerText, minHint: _recordingMinHint() })) return;
    var el = $('rec-timer');
    if (el) el.textContent = timerText;
  }

  // ── Recording: stop ───────────────────────────────────────────────────────────

  function stopRecording() {
    if (_recSubState !== 'recording') return false;
    if (_timerId) { _clearManagedEffect('recording-elapsed', _timerId, 'interval'); _timerId = null; }
    _stopWaveform();
    var nativeRecorder = _getNativeRecorder();
    if (nativeRecorder) {
      if (nativeRecorder.stop()) return true;
      return _handleRecordingStopFailure();
    }
    if (_recorder && _recorder.state !== 'inactive') {
      try {
        _recorder.stop();
        // onstop callback → _showRecSub('recorded')
        return true;
      } catch (_) {
        return _handleRecordingStopFailure();
      }
    }
    return false;
  }

  function _handleRecordingStopFailure() {
    // The controller has already failed closed, but legacy MediaRecorder may
    // still own a stream. Cleanup is idempotent for both implementations.
    _releaseRecorderResources();
    _showRecSub('idle');
    var message = 'Không dừng được ghi âm. Hãy thử ghi lại.';
    if (_sheetActive() && _sheet.recIdx !== -1) {
      var slot = _sheet.slots[_sheet.recIdx];
      if (slot) {
        slot.state = slot.prevState || slot.hadWork || 'idle';
        slot.prevState = null;
        slot.error = message;
      }
      _sheet.recIdx = -1;
      _renderSheet();
    } else {
      _showRecError(message);
    }
    return false;
  }

  // ── Recording: reset (re-record) ──────────────────────────────────────────────

  function resetRecording() {
    if (_roomAskRerecord('recording')) return;
    _resetRecorder();
    _clearRecError();
    _showRecSub('idle');
  }

  function _resetRecorder() {
    if (_timerId) { _clearManagedEffect('recording-elapsed', _timerId, 'interval'); _timerId = null; }
    _stopWaveform();
    var nativeRecorder = _getNativeRecorder();
    if (nativeRecorder) {
      nativeRecorder.reset();
      _analyser = null;
    } else if (_recorder && _recorder.state !== 'inactive') {
      _recorder.onstop = null;   // prevent stale onstop from firing after reset
      try { _recorder.stop(); } catch (_) {}
    }
    _recorder     = null;
    _audioChunks  = [];
    _recordedBlob = null;
    _recordingDirty = false;
    _elapsedSecs  = 0;
    // Reset timer display
    if (!_updateNativeView('recording', { timer: '0:00', duration: '' })) {
      var timerEl = $('rec-timer');
      if (timerEl) timerEl.textContent = '0:00';
    }
    // Clear waveform canvas
    var canvas = $('rec-canvas');
    if (canvas) {
      var ctx2d = canvas.getContext('2d');
      ctx2d.clearRect(0, 0, canvas.width, canvas.height);
    }
    // Sprint 14.2 — tear down playback URL + length hint so the next
    // recording starts clean. Skipping the revoke leaks blob URLs and
    // (worse) leaves the previous take playable on the next "Đã ghi
    // âm xong!" screen — a misleading UX.
    _teardownRecordedPlayback();
  }

  // Sprint 14.2 — playback widget + length-hint helpers ────────────────────────

  // Blob URL held by the <audio id="rec-playback"> element. Tracked
  // separately from _feedbackAudioUrl because the feedback screen's
  // URL is created later (in _showFeedback) and revoked on next render;
  // mixing them double-revokes.
  var _recordedPlaybackUrl = null;

  function _renderRecordedPlayback() {
    if (!_recordedBlob) return;
    if (_recordedPlaybackUrl) {
      _revokeManagedObjectUrl('recorded-playback', _recordedPlaybackUrl);
      _recordedPlaybackUrl = null;
    }
    _recordedPlaybackUrl = _createManagedObjectUrl('recorded-playback', _recordedBlob);
    if (_updateNativeView('recording', { playbackUrl: _recordedPlaybackUrl || '' })) return;
    var audioEl = $('rec-playback');
    if (!audioEl) return;
    audioEl.src = _recordedPlaybackUrl;
    audioEl.style.display = '';
  }

  // Seconds at which the mic was lost for the take on the "recorded" screen
  // (practice outside the answer sheet), or null.
  var _recMicLostAt = null;

  function _micLostPracticeNote(seconds) {
    return 'Mất kết nối micro ở giây ' + Math.floor(seconds) + '. Nghe lại trước khi nộp.';
  }

  // Seconds at which the mic was lost for the take just recorded outside the
  // answer sheet and the exam room (R139 has its own path), or null; reports it.
  function _micLostTake() {
    if (_examRoomMode || !_streamTrackEnded()) return null;
    _reportMicLost(false, _elapsedSecs);
    return _elapsedSecs;
  }

  // One "speaking_mic_lost" report per cut take (no learner data, no PII).
  function _reportMicLost(sheet, elapsed) {
    try {
      var aver = window.aver;
      if (!aver || typeof aver.reportError !== 'function') return;
      aver.reportError('speaking_mic_lost', {
        type: 'speaking_mic_lost',
        part: _sessionData ? _sessionData.part : null,
        sheet: !!sheet,
        elapsed: Math.floor(typeof elapsed === 'number' ? elapsed : 0),
      });
    } catch (_) { /* reporting must never break the take */ }
  }

  function _renderRecordedLengthHint() {
    var part   = _sessionData ? _sessionData.part : null;
    var minSec = part ? (MIN_RECORD_SEC[part] || 0) : 0;
    if (!minSec || _elapsedSecs >= minSec) {
      _roomView('recording', { tooShort: null });
      // Reminder only: submit stays enabled, the learner decides after listening.
      if (_recMicLostAt !== null) {
        var lostText = _micLostPracticeNote(_recMicLostAt);
        if (_updateNativeView('recording', { lengthHint: lostText, lengthHintVisible: true, submitDisabled: false })) return;
        var lostEl = $('rec-length-hint');
        var lostSubmit = $('rec-submit-btn');
        if (!lostEl) return;
        lostEl.textContent = lostText;
        lostEl.style.display = '';
        if (lostSubmit) { lostSubmit.disabled = false; lostSubmit.removeAttribute('aria-disabled'); }
        return;
      }
      if (_updateNativeView('recording', {
        lengthHint: '',
        lengthHintVisible: false,
        submitDisabled: false,
      })) return;
      var hintEl = $('rec-length-hint');
      var submit = $('rec-submit-btn');
      if (!hintEl) return;
      hintEl.style.display = 'none';
      hintEl.textContent = '';
      if (submit) { submit.disabled = false; submit.removeAttribute('aria-disabled'); }
      return;
    }

    var needMore = minSec - _elapsedSecs;
    // Exam room (FR-005): the room words the reason; submit stays blocked.
    if (_roomTooShort('recording', part, _elapsedSecs, minSec)) {
      _updateNativeView('recording', { lengthHint: '', lengthHintVisible: false, submitDisabled: true });
      return;
    }
    var hintText =
      (_recMicLostAt !== null ? 'Mất kết nối micro ở giây ' + Math.floor(_recMicLostAt) + '. ' : '') +
      'Quá ngắn cho Part ' + part + ' — cần ít nhất ' + minSec +
      ' giây (còn thiếu ~' + needMore + 's). Hãy ghi lại trước khi nộp.';
    if (_updateNativeView('recording', {
      lengthHint: hintText,
      lengthHintVisible: true,
      submitDisabled: true,
    })) return;
    var hintEl = $('rec-length-hint');
    var submit = $('rec-submit-btn');
    if (!hintEl) return;
    hintEl.textContent = hintText;
    hintEl.style.display = '';
    if (submit) { submit.disabled = true; submit.setAttribute('aria-disabled', 'true'); }
  }

  function _teardownRecordedPlayback() {
    _recMicLostAt = null;
    var audioEl = $('rec-playback');
    if (audioEl) {
      try { audioEl.pause(); } catch (_) {}
      audioEl.removeAttribute('src');
      audioEl.style.display = 'none';
    }
    if (_recordedPlaybackUrl) {
      _revokeManagedObjectUrl('recorded-playback', _recordedPlaybackUrl);
      _recordedPlaybackUrl = null;
    }
    _roomView('recording', { tooShort: null });
    if (_updateNativeView('recording', {
      playbackUrl: '',
      lengthHint: '',
      lengthHintVisible: false,
      submitDisabled: false,
    })) return;
    var hintEl = $('rec-length-hint');
    if (hintEl) { hintEl.style.display = 'none'; hintEl.textContent = ''; }
    var submit = $('rec-submit-btn');
    if (submit) { submit.disabled = false; submit.removeAttribute('aria-disabled'); }
  }

  // ── Recording: submit for grading ─────────────────────────────────────────────

  function _checkRecordedLength() {
    var part = _sessionData && _sessionData.part;
    var minSec = MIN_RECORD_SEC[part];
    if (!minSec || typeof _elapsedSecs !== 'number' || _elapsedSecs >= minSec) return false;
    _handleAudioTooShort({ part: part, duration_seconds: _elapsedSecs, min_seconds: minSec });
    return true;
  }

  function submitRecording() {
    if (_roomReadOnly()) return;
    if (!_recordedBlob) {
      _showRecError('Chưa có bản ghi âm. Hãy nhấn "Bắt đầu ghi âm" và ghi âm câu trả lời trước.');
      return;
    }
    var questionId = _currentQ && (_currentQ.id || _currentQ.question_id);
    if (!questionId) {
      _showRecError('Lỗi: không xác định được câu hỏi hiện tại. Hãy tải lại trang.');
      return;
    }

    if (_checkRecordedLength()) return;

    // Test modes: advance immediately (no grading spinner)
    if (_testMode === 'test_full') {
      // Eager upload — fire and forget; backend finalize handles aggregation
      _submitGradingEager(_sessionId, questionId, _recordedBlob);
      // The upload queue holds this take now and guards it until the server
      // confirms it. Left dirty, the completion screen warned about recordings
      // the server already had.
      if (_getNativeFullTest()) _recordingDirty = false;
      _advanceTestMode();
      return;
    }
    // test_part falls through to the awaited practice path below: each
    // answer is graded + persisted before _showFeedback (test short-circuit)
    // advances, so a refresh can never lose a confirmed answer (review #749).

    _startProcessing(_recordedBlob, questionId);
  }

  // ── Error banner in recording state ──────────────────────────────────────────

  var _recErrorTimer = null;

  function _showRecError(msg, options) {
    _clearManagedEffect('recording-error-hide', _recErrorTimer, 'timeout');
    _recErrorTimer = null;
    if (!_updateNativeView('recording', { error: msg, errorVisible: true })) {
      var el = $('rec-error');
      if (!el) return;
      el.textContent = msg;
      el.style.display = '';
    }
    if (options && options.persist) return;
    // Transient errors (mic / stop-first hints) auto-hide after 7 s.
    _recErrorTimer = _startManagedTimeout('recording-error-hide', function () {
      _recErrorTimer = null;
      if (!_updateNativeView('recording', { errorVisible: false })) {
        var current = $('rec-error');
        if (current) current.style.display = 'none';
      }
    }, 7000);
  }

  function _clearRecError() {
    _clearManagedEffect('recording-error-hide', _recErrorTimer, 'timeout');
    _recErrorTimer = null;
    _roomView('recording', { tooShort: null });
    if (_updateNativeView('recording', { error: '', errorVisible: false })) return;
    var el = $('rec-error');
    if (el) {
      el.textContent = '';
      el.style.display = 'none';
    }
  }

  // ── STATE: Processing ─────────────────────────────────────────────────────────

  function _startProcessing(blob, questionId) {
    var generation = _playerGeneration;
    var processingRun = ++_processingRun;
    _clearRecError();
    showState('processing');
    var idx   = 0;
    var nativeProcessing = _updateNativeView('processing', { text: PROCESSING_TEXTS[0] });
    var textEl = nativeProcessing ? null : $('processing-text');
    if (textEl) textEl.textContent = PROCESSING_TEXTS[0];
    if (_processingTimer) {
      _clearManagedEffect('processing-copy', _processingTimer, 'interval');
    }
    _processingTimer = _startManagedInterval('processing-copy', function () {
      idx = (idx + 1) % PROCESSING_TEXTS.length;
      if (!_updateNativeView('processing', { text: PROCESSING_TEXTS[idx] }) && textEl) {
        textEl.textContent = PROCESSING_TEXTS[idx];
      }
    }, 2000);
    _uploadAndGrade(blob, questionId, generation, processingRun);
  }

  function _retrySubmitLabel(part) {
    return part === 2 ? 'Gửi lại bản ghi' : 'Nộp để chấm điểm';
  }

  async function _uploadAndGrade(blob, questionId, generation, processingRun) {
    var data = null;
    var nativeSubmission = _getNativeSubmission();
    try {
      if (_checkRecordedLength()) return;
      data = await _submitResponseTransport(_sessionId, questionId, blob, {
        priorResponseId: _knownResponseId(questionId),
      });
    } catch (err) {
      if (!_playerActive || generation !== _playerGeneration || processingRun !== _processingRun) return;
      // Sprint 14.2 — audio-too-short is a *recoverable* user error, not
      // a server failure: route back to the recorded sub-state with the
      // backend's structured 422 detail rendered as the rec-error banner.
      // Other errors keep the legacy "AI temporarily unavailable" stub only
      // on the legacy URL; native transport below fails closed.
      var detail = err && err.detail;
      if ((err && err.code === 'audio_too_short') || (detail && detail.code === 'audio_too_short')) {
        if (_processingTimer) { _clearManagedEffect('processing-copy', _processingTimer, 'interval'); _processingTimer = null; }
        _handleAudioTooShort(detail);
        return;
      }
      if ((err && err.code === 'no_answer') || (detail && detail.code === 'no_answer')) {
        if (_processingTimer) { _clearManagedEffect('processing-copy', _processingTimer, 'interval'); _processingTimer = null; }
        _handleNoAnswer(err, detail);
        return;
      }
      // P0-2: the grade was NOT persisted (backend now fails loud with a 500 +
      // error_code instead of the old silent 200/null). Show retry, never enter
      // feedback — no silent data loss, and /complete won't see 0 responses.
      if ((err && err.code === 'response_persist_failed')
          || (err && err.status === 500 && detail && detail.error_code === 'response_persist_failed')) {
        if (_processingTimer) { _clearManagedEffect('processing-copy', _processingTimer, 'interval'); _processingTimer = null; }
        _handlePersistFailure(detail);
        return;
      }
      // Native transport never converts an unconfirmed mutation into feedback.
      // Network/5xx/malformed success is first reconciled against canonical
      // session responses; if still unknown, keep the blob and offer retry.
      if (nativeSubmission || (err && err.code === 'runtime_unavailable')) {
        if (_processingTimer) { _clearManagedEffect('processing-copy', _processingTimer, 'interval'); _processingTimer = null; }
        var explicitStop = err && (
          err.code === 'auth_required'
          || err.code === 'submission_forbidden'
          || err.code === 'session_unavailable'
          || err.code === 'runtime_unavailable'
          || err.code === 'credits_exhausted'
          || err.code === 'no_entitlement'
          || err.code === 'class_archived'
          || err.code === 'access_lost'
          || err.code === 'session_expired'
          || err.code === 'rate_limited'
        );
        var retryLabel = _retrySubmitLabel(_sessionData ? _sessionData.part : null);
        var retryMessage = explicitStop
          ? err.message
          : (err && err.code === 'ambiguous_commit'
               ? 'Chưa thể xác nhận bản ghi đã được lưu. Bản ghi chỉ còn ở trang này, đừng tải lại hay đóng trang; hãy bấm “' + retryLabel + '” để kiểm tra và thử lại.'
               : 'Máy chủ chưa nhận bản ghi này. Bản ghi chỉ còn ở trang này, đừng tải lại hay đóng trang; hãy bấm “' + retryLabel + '” để thử lại.');
        if (err && (err.code === 'credits_exhausted' || err.code === 'no_entitlement')) {
          _handlePersistFailure({ message: retryMessage, skipRetryHint: true });
        } else if (err && (
          err.code === 'class_archived'
          || err.code === 'access_lost'
          || err.code === 'session_unavailable'
          || err.code === 'session_expired'
          || err.code === 'rate_limited'
        )) {
          _handlePersistFailure({ message: retryMessage }, { final: true });
        } else {
          _handlePersistFailure({ message: retryMessage });
        }
        _roomExpired(err);
        return;
      }
      var errMsg = err.message || 'Lỗi không xác định';
      if (errMsg === 'Failed to fetch' || errMsg.includes('NetworkError')) {
        errMsg = 'Không thể kết nối backend. Hãy kiểm tra server đang chạy.';
      }
      console.error('[practice] grading request failed:', err);
      data = { _stub: true, _error: errMsg };
    } finally {
      if (generation === _playerGeneration && processingRun === _processingRun && _processingTimer) {
        _clearManagedEffect('processing-copy', _processingTimer, 'interval');
        _processingTimer = null;
      }
    }
    if (!_playerActive || generation !== _playerGeneration || processingRun !== _processingRun) return;
    // P0-2 tolerant guard: a server 200 with no response_id means the grade was
    // NOT saved (old silent-fail backend, before this fix deployed). Treat it as
    // a persistence failure → retry, don't enter feedback with empty data.
    // Client-built error stubs carry `_error` and are exempt (legacy stub path).
    if (!_testMode && _gradeMissingPersist(data)) {
      _handlePersistFailure(null);
      return;
    }
    if (!(data && data._stub)) _recordingDirty = false;
    _clearP2SubmissionRetry();
    _showFeedback(data || { _stub: true, _error: 'Không có phản hồi từ server' });
  }

  // A server 200 whose payload has NO response_id = the grade was not saved (old
  // silent-fail backend). Client-built error stubs carry `_error` and are exempt
  // (they keep the legacy stub-feedback path). Pure → unit-testable (L20).
  function _gradeMissingPersist(data) {
    return !!(data && !data._error && !data.response_id);
  }

  // P0-2 — persistence failure: the grade was NOT saved. Keep the recording and
  // route back to the recorded sub-state so the existing "Gửi" button re-submits
  // (the retry), with a loud error banner. Never enter feedback (no silent loss).
  // Mirrors _handleAudioTooShort's recovery shape.
  function _handlePersistFailure(detail, options) {
    if (_processingTimer) { _clearManagedEffect('processing-copy', _processingTimer, 'interval'); _processingTimer = null; }
    var isFinal = Boolean((options && options.final) || (detail && detail.skipRetryHint));
    var part = _sessionData ? _sessionData.part : null;
    var retryLabel = _retrySubmitLabel(part);
    var msg = (detail && detail.message)
      || 'Lỗi lưu kết quả chấm — kết quả CHƯA được lưu.';
    if (!isFinal && msg.indexOf('“' + retryLabel + '”') === -1) msg += ' Hãy bấm “' + retryLabel + '” để thử lại.';
    if (part === 2) {
      // Keep the only local copy. Part 2 has no generic "recorded" sub-state,
      // so its cue-card screen owns an explicit replay / retry choice.
      _showP2SubmissionRetry(msg);
      return;
    }
    // The P1/P3 recorder lives in the 'prep' screen ('recording' is a
    // sub-state of it, not a screen): asking for a 'recording' screen threw on the Next
    // player and blanked the legacy page, losing the retry.
    showState('prep');
    _showRecSub('recorded');
    _renderRecordedPlayback();
    _showRecError(msg, { persist: true });
  }

  // audit #3.4 — partial save means detail data was LOST; surface it as a REAL,
  // visible warning, not a faint color-free note. Reuses .ds-warning-banner
  // (the off-topic/length warning style — theme-safe --ds-warning-* tokens,
  // WCAG-AA verified), so being visible does not reintroduce a contrast bug.
  // Idempotent: removed when !show.
  function _showPartialNote(show) {
    var host = $('state-feedback');
    var note = $('feedback-partial-note');
    if (!show) { if (note) note.parentNode.removeChild(note); return; }
    if (!host) return;
    if (!note) {
      note = document.createElement('div');
      note.id = 'feedback-partial-note';
      note.className = 'ds-warning-banner';
      note.setAttribute('role', 'alert');
      host.insertBefore(note, host.firstChild);
    }
    note.innerHTML =
      '<span class="ds-warning-icon" aria-hidden="true">⚠️</span>'
      + '<p class="ds-warning-message">Kết quả chỉ lưu được MỘT PHẦN — một số dữ liệu chấm '
      + 'chi tiết đã không lưu. Phần chấm bên dưới vẫn xem được; nếu cần đầy đủ, hãy chấm lại câu này.</p>';
  }

  // Sprint 14.2 — handle backend's HTTP 422 audio_too_short by returning
  // to the recorded sub-state with a clear, actionable error banner.
  // The backend is authoritative on duration (Whisper-decoded); this
  // path fires when the user beats the client-side hint (e.g. timer
  // skew, Chrome < 115 MediaRecorder clock issues).
  function _handleAudioTooShort(detail) {
    function _formatShortDuration(totalSeconds) {
      var secs = Math.max(0, Math.floor(Number(totalSeconds) || 0));
      var mins = Math.floor(secs / 60);
      var rem = secs % 60;
      if (mins > 0 && rem > 0) return mins + ' phút ' + (rem < 10 ? '0' + rem : rem) + ' giây';
      if (mins > 0) return mins + ' phút';
      return rem + ' giây';
    }
    var part = _sessionData ? _sessionData.part : null;
    if (part === 2) {
      _clearP2SubmissionRetry();
      _resetRecorder();   // discard blob + clear playback URL
      showState('p2a');
      // Exam room (EXAMSPEAK-0072 FR-005): the reason stays on the page.
      if (_roomTooShort('part2', 2, detail.duration_seconds, detail.min_seconds)) return;
      var minP2Sec = Math.max(0, Math.ceil(Number(detail.min_seconds)
        || (typeof MIN_RECORD_SEC !== 'undefined' && MIN_RECORD_SEC[2]) || 0));
      var p2Msg = 'Lần trước bạn nói ' + _formatShortDuration(detail.duration_seconds)
        + ', chưa đủ ' + _formatShortDuration(minP2Sec)
        + ' nên chưa chấm. Thử lại: bạn có thể ghi ý chính trong 1 phút chuẩn bị.';
      if (!(typeof _updateNativeView === 'function' && _updateNativeView('part2', { tooShortMessage: p2Msg }))) {
        var shortEl = typeof document !== 'undefined' ? document.querySelector('[data-p2a-too-short-msg]') : null;
        if (shortEl) {
          shortEl.textContent = p2Msg;
          shortEl.style.display = '';
        }
      }
      return;
    }
    var msg =
      'Bản ghi quá ngắn cho Part ' + detail.part + ' (' +
      Number(detail.duration_seconds).toFixed(1) + 's < ' +
      detail.min_seconds + 's tối thiểu). Hãy ghi lại với câu trả lời dài hơn.';
    // Practice mode P1/P3: snap back to the recorder screen ('prep') with
    // the recorded sub-state still showing the original blob + playback.
    // Submit stays disabled because _renderRecordedLengthHint will
    // re-check _elapsedSecs (which is < min_seconds, by definition).
    showState('prep');
    _showRecSub('recorded');
    _renderRecordedPlayback();
    _renderRecordedLengthHint();
    if (_roomTooShort('recording', part, detail.duration_seconds, detail.min_seconds)) return;
    _showRecError(msg, { persist: true });
  }

  function _handleNoAnswer(err, detail) {
    var msg = (detail && typeof detail.message === 'string' && detail.message.trim())
      || (err && typeof err.message === 'string' && err.message.trim())
      || 'Không nhận dạng được giọng nói. Hãy kiểm tra microphone và thử lại.';
    var part = _sessionData ? _sessionData.part : null;
    _clearP2SubmissionRetry();
    _resetRecorder();
    if (part === 2) {
      showState('p2a');
      if (!(typeof _updateNativeView === 'function' && _updateNativeView('part2', { tooShortMessage: msg }))) {
        var shortEl = typeof document !== 'undefined' ? document.querySelector('[data-p2a-too-short-msg]') : null;
        if (shortEl) {
          shortEl.textContent = msg;
          shortEl.style.display = '';
        }
      }
      return;
    }
    showState('prep');
    _showRecSub('idle');
    _showRecError(msg, { persist: true });
  }

  // ── STATE: Feedback ───────────────────────────────────────────────────────────

  function _nativeTextList(value) {
    return Array.isArray(value)
      ? value.filter(function (item) { return item != null && String(item).trim(); })
        .map(function (item) { return String(item); })
      : [];
  }

  function _nativeFiniteNumber(value) {
    var number = parseFloat(value);
    return isFinite(number) ? number : null;
  }

  // missingTitle: tooltip for a missing band. A `not_sampled` answer (cờ
  // pron_sample_window) was deliberately not sent to Azure, so its P is not
  // "chưa đánh giá" (pending) — the caller passes the honest reason instead.
  function _nativeBandView(label, value, missingTitle) {
    var number = _nativeFiniteNumber(value);
    return {
      label: label,
      tone: _pillColorMap[label] || 'fc',
      value: number == null ? null : Math.round(number * 2) / 2,
      display: number == null ? '—' : (Math.round(number * 2) / 2).toFixed(1),
      title: number == null ? (missingTitle || 'Chưa đánh giá phát âm') : '',
    };
  }

  function _nativeWarningViews(data) {
    if (!data) return [];
    var warnings = [];
    if (data.off_topic_verdict && data.off_topic_verdict.is_on_topic === false) {
      var reasoning = data.off_topic_verdict.reasoning || '';
      warnings.push({
        icon: '⚠️',
        message: 'Cảnh báo: Câu trả lời có thể chưa bám sát đề, nên band cho câu này đã bị giới hạn '
          + '(không phản ánh năng lực thật của bạn).'
          + (reasoning ? ' Lý do: ' + reasoning : ''),
      });
    }
    if (data.length_warning === true) {
      var duration = typeof data.audio_duration_seconds === 'number'
        ? data.audio_duration_seconds.toFixed(1) : '?';
      var threshold = typeof data.length_soft_threshold === 'number'
        ? Math.round(data.length_soft_threshold) : '?';
      warnings.push({
        icon: '⏱️',
        message: 'Cảnh báo: Câu trả lời chỉ ' + duration + 's, ngắn hơn ngưỡng '
          + 'tham khảo ' + threshold + 's. Có thể giới hạn band tối đa.',
      });
    }
    return warnings;
  }

  function _nativeReliabilityView(data) {
    var confidence = (data && data.score_confidence)
      || (data && data.assessment_confidence);
    if (!confidence || confidence === 'high') return null;
    var low = confidence === 'low';
    return {
      tone: low ? 'low' : 'medium',
      message: low
        ? 'Âm thanh ghi âm có chất lượng hạn chế — điểm số và nhận xét lần này chỉ mang tính tham khảo. '
          + 'Hãy thử ghi âm lại ở nơi yên tĩnh hơn hoặc nói to và rõ hơn để nhận được đánh giá chính xác hơn.'
        : 'Một số phần nhận xét có thể cần xem như gợi ý tham khảo — chất lượng âm thanh hoặc tốc độ nói '
          + 'có thể ảnh hưởng nhẹ đến độ chính xác của đánh giá.',
    };
  }

  function _nativeGrammarGroups(grammarCheck) {
    if (!grammarCheck || !Array.isArray(grammarCheck.errors)) {
      return { groups: [], moreCount: 0 };
    }
    var labels = {
      tense: 'Thì động từ',
      article: 'Mạo từ',
      preposition: 'Giới từ',
      missing_subject: 'Thiếu chủ ngữ',
      subject_verb_agreement: 'Sự hòa hợp chủ - động',
      verb_form: 'Dạng động từ',
      copula: 'Động từ to be',
      vocabulary: 'Từ vựng',
      punctuation: 'Dấu câu',
      spelling: 'Chính tả',
      style: 'Văn phong',
      grammar: 'Ngữ pháp',
      other: 'Khác',
    };
    var groups = [];
    var byCategory = {};
    grammarCheck.errors.forEach(function (error) {
      if (!error || typeof error !== 'object') return;
      var category = error.category || 'other';
      if (!byCategory[category]) {
        byCategory[category] = { category: category, label: labels[category] || category, errors: [] };
        groups.push(byCategory[category]);
      }
      var start = error.transcript_offset_start;
      var end = error.transcript_offset_end;
      byCategory[category].errors.push({
        id: String(start) + '-' + String(end),
        original: String(error.original_text || ''),
        suggestion: String(error.suggestion || '(?)'),
        explanation: String(error.explanation_vn || ''),
      });
    });
    var total = typeof grammarCheck.total_count === 'number' ? grammarCheck.total_count : 0;
    var displayed = typeof grammarCheck.displayed_count === 'number'
      ? grammarCheck.displayed_count : grammarCheck.errors.length;
    return { groups: groups, moreCount: Math.max(0, total - displayed) };
  }

  function _nativeTranscriptSegments(transcript, grammarCheck) {
    var raw = String(transcript == null ? '' : transcript);
    if (!raw) return [];
    var errors = grammarCheck && Array.isArray(grammarCheck.errors)
      ? grammarCheck.errors : [];
    var spans = errors.filter(function (error) {
      return error
        && typeof error.transcript_offset_start === 'number'
        && typeof error.transcript_offset_end === 'number'
        && error.transcript_offset_end > error.transcript_offset_start
        && error.transcript_offset_start >= 0
        && error.transcript_offset_end <= raw.length;
    }).slice().sort(function (a, b) {
      return a.transcript_offset_start - b.transcript_offset_start;
    });
    if (!spans.length) return [{ type: 'text', text: raw }];
    var segments = [];
    var cursor = 0;
    spans.forEach(function (error) {
      if (error.transcript_offset_start < cursor) return;
      if (error.transcript_offset_start > cursor) {
        segments.push({ type: 'text', text: raw.substring(cursor, error.transcript_offset_start) });
      }
      var text = raw.substring(error.transcript_offset_start, error.transcript_offset_end);
      var suggestion = String(error.suggestion || '');
      var explanation = String(error.explanation_vn || '');
      segments.push({
        type: 'error',
        text: text,
        id: error.transcript_offset_start + '-' + error.transcript_offset_end,
        suggestion: suggestion,
        tooltip: (suggestion || '(?)') + (explanation ? ' • ' + explanation : ''),
      });
      cursor = error.transcript_offset_end;
    });
    if (cursor < raw.length) segments.push({ type: 'text', text: raw.substring(cursor) });
    return segments;
  }

  function _nativeGrammarIssueViews(issues, recommendations) {
    var recMap = {};
    (Array.isArray(recommendations) ? recommendations : []).forEach(function (rec) {
      if (rec && rec.issue) recMap[rec.issue] = rec;
    });
    return _nativeTextList(issues).map(function (issue) {
      var rec = recMap[issue];
      var href = rec ? _grammarRecHref(rec) : '';
      return {
        text: issue,
        recommendation: href ? {
          href: href,
          title: String(rec.title || rec.slug || ''),
          recId: rec.rec_id || null,
          slug: rec.slug || null,
        } : null,
      };
    });
  }

  function _nativePronunciationView(pronunciation, responseId) {
    if (pronunciation && pronunciation.status === 'not_sampled') {
      // By design, not a failure: one answer per session carries the Azure
      // sample. Never blame a technical fault or ask for a re-record here.
      return responseId ? {
        visible: true,
        status: 'not_sampled',
        message: 'Câu này không được chọn để chấm phát âm: mỗi phiên chỉ chấm phát âm '
          + 'trên một câu trả lời đủ dài, nên câu này không có điểm phát âm riêng.',
      } : { visible: false, status: 'hidden' };
    }
    if (!pronunciation || pronunciation.status !== 'completed'
        || _nativeFiniteNumber(pronunciation.pronunciation_score) == null) {
      return responseId ? {
        visible: true,
        status: 'unavailable',
        message: 'Chưa phân tích được phát âm cho câu này — có thể do sự cố kỹ thuật tạm thời, '
          + 'không hẳn do cách bạn nói. Nếu tình trạng lặp lại ở câu sau, thử ghi âm nơi yên tĩnh và nói rõ hơn.',
      } : { visible: false, status: 'hidden' };
    }
    var scoreDefs = [
      ['Tổng thể', pronunciation.pronunciation_score],
      ['Lưu loát', pronunciation.fluency_score],
      ['Chính xác', pronunciation.accuracy_score],
      ['Đầy đủ', pronunciation.completeness_score],
      ['Ngữ điệu', pronunciation.prosody_score],
    ];
    var weakWords = (Array.isArray(pronunciation.words) ? pronunciation.words : [])
      .filter(function (word) { return word && word.error_type && word.error_type !== 'None'; })
      .slice(0, 6)
      .map(function (word) {
        return {
          word: String(word.word || ''),
          phonemes: Array.isArray(word.phonemes) ? word.phonemes.map(function (phoneme) {
            return {
              symbol: String(phoneme && phoneme.symbol || ''),
              score: _nativeFiniteNumber(phoneme && phoneme.score),
            };
          }) : [],
        };
      });
    return {
      visible: true,
      status: 'completed',
      scores: scoreDefs.map(function (definition) {
        var value = _nativeFiniteNumber(definition[1]);
        return { label: definition[0], value: value == null ? null : Math.round(value) };
      }),
      summary: _nativeTextList(pronunciation.short_summary),
      weakWords: weakWords,
    };
  }

  // Stub "AI tạm gián đoạn": backend (grading.py, ghim bởi
  // speaking-stub-contract) gửi cờ `_ai_unavailable` kèm câu tiếng Việt; stub
  // dựng lại từ dòng đã lưu đánh dấu bằng cờ `_aiUnavailable`. Câu tiếng Anh
  // cũ vẫn được nhận theo chữ cho backend chưa deploy bản mới.
  function _isAiUnavailableStub(data) {
    if (!data) return false;
    if (data._aiUnavailable || data._ai_unavailable) return true;
    return !!(data._error && String(data._error).includes('temporarily unavailable'));
  }

  function _nativeFeedbackDetails(data) {
    var payload = data || {};
    var grammar = _nativeGrammarGroups(payload.grammar_check);
    var kind = payload._stub ? 'stub'
      : payload.grammar_issues ? 'practice'
      : payload.fc_feedback ? 'formal'
      : 'empty';
    var sample = null;
    if (kind === 'practice') {
      sample = payload.sample_answer
        ? { title: 'Bài nói mẫu', text: String(payload.sample_answer), unavailable: false }
        : payload.sample_answer_status
          ? { title: 'Bài nói mẫu', text: '', unavailable: true }
          : null;
    } else if (kind === 'formal') {
      sample = payload.improved_response
        ? { title: 'Câu trả lời mẫu Band 7+', text: String(payload.improved_response), unavailable: false }
        : payload.improved_response_status
          ? { title: 'Bài nói mẫu', text: '', unavailable: true }
          : null;
    }
    return {
      warnings: _nativeWarningViews(payload),
      reliability: _nativeReliabilityView(payload),
      kind: kind,
      stub: kind === 'stub' ? {
        aiUnavailable: _isAiUnavailableStub(payload),
        error: String(payload._error || ''),
      } : null,
      criteria: kind === 'formal' ? [
        { title: 'Fluency & Coherence', text: String(payload.fc_feedback || '') },
        { title: 'Lexical Resource', text: String(payload.lr_feedback || '') },
        { title: 'Grammar & Accuracy', text: String(payload.gra_feedback || '') },
        { title: 'Pronunciation', text: String(payload.p_feedback || '') },
      ].filter(function (item) { return item.text; }) : [],
      strengths: _nativeTextList(payload.strengths),
      improvements: _nativeTextList(payload.improvements),
      grammarIssues: _nativeGrammarIssueViews(payload.grammar_issues, payload.grammar_recommendations),
      grammarGroups: grammar.groups,
      grammarMoreCount: grammar.moreCount,
      vocabularyIssues: _nativeTextList(payload.vocabulary_issues),
      vocabRecommendations: (Array.isArray(payload.vocab_recommendations)
        ? payload.vocab_recommendations : []).slice(0, 2).map(function (item) {
          if (!item || typeof item !== 'object') return null;
          var slug = String(item.unit_slug || '').trim();
          if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug)) return null;
          return {
            recId: item.rec_id ? String(item.rec_id) : null,
            slug: slug,
            title: String(item.title || slug),
            reason: String(item.reason_vi || ''),
            evidence: String(item.evidence || ''),
            corrected: String(item.corrected || ''),
            href: '/vocabulary/learn/' + encodeURIComponent(slug)
              + (item.rec_id ? '?recommendation=' + encodeURIComponent(String(item.rec_id)) : ''),
          };
        }).filter(Boolean),
      corrections: (Array.isArray(payload.corrections) ? payload.corrections : [])
        .filter(function (item) { return item && typeof item === 'object'; })
        .map(function (item) {
          return {
            original: String(item.original || ''),
            corrected: String(item.corrected || ''),
            explanation: String(item.explanation || ''),
          };
        }),
      sample: sample,
    };
  }

  function _nativeGrammarResource(data) {
    var recommendations = data && Array.isArray(data.grammar_recommendations)
      ? data.grammar_recommendations : [];
    var match = null;
    if (recommendations.length) {
      var rec = recommendations[0];
      var meta = _grMeta(rec.slug)
        || { category: rec.category, title: rec.title || rec.slug, summary: '' };
      match = {
        slug: rec.slug,
        meta: meta,
        topField: 'gi',
        topic: rec.issue,
        anchor: rec.anchor || null,
        rec_id: rec.rec_id || null,
      };
    } else {
      var matched = _matchGrArticles(_grTexts(data), 1);
      if (matched.length) match = matched[0];
    }
    if (!match || !match.meta) return null;
    var href = _grammarRecHref({
      category: match.meta.category,
      slug: match.slug,
      anchor: match.anchor,
    });
    if (!href) return null;
    _GR_TRACKER.track([match]);
    return {
      href: href,
      title: String(match.meta.title || match.slug || ''),
      summary: String(match.meta.summary || ''),
      reason: _grReason(match.topField, match.topic),
      recId: match.rec_id || null,
      slug: match.slug || null,
    };
  }

  function _prepareNativeFeedbackAudio(data) {
    if (_feedbackAudioUrl) {
      if (_feedbackAudioIsBlob) {
        _revokeManagedObjectUrl('feedback-audio', _feedbackAudioUrl);
      }
      _feedbackAudioUrl = null;
    }
    if (data && data._reviewAudioUrl) {
      _feedbackAudioUrl = data._reviewAudioUrl;
      _feedbackAudioIsBlob = false;
      return true;
    }
    if (data && data._review) return false;
    if (_recordedBlob) {
      _feedbackAudioUrl = _createManagedObjectUrl('feedback-audio', _recordedBlob);
      _feedbackAudioIsBlob = true;
      return !!_feedbackAudioUrl;
    }
    return false;
  }

  var FINISH_LABEL = 'Xem kết quả toàn session';

  function _showFeedbackNative(data) {
    if (!_getNativeView()) return false;
    var payload = data || {};
    var details = _nativeFeedbackDetails(payload);
    var overallNumber = _nativeFiniteNumber(payload.overall_band);
    var isLast = _nextUngradedIdx(_currentIdx + 1) < 0;
    var reviewingSheet = _sheetReviewIdx >= 0;
    var showFollowup = _canOfferFollowup();
    var finishName = showFollowup ? 'Xong phiên' : FINISH_LABEL;
    var pronunciation = _nativePronunciationView(payload.pronunciation, _currentResponseId);
    var weakWords = pronunciation.status === 'completed' ? pronunciation.weakWords : [];
    window.__pronSessionId = _sessionId;
    window.__pronWeakWords = weakWords;
    var updated = _updateNativeView('feedback', Object.assign({}, details, {
      partialVisible: !!payload.partial,
      overallBand: overallNumber == null ? null : overallNumber.toFixed(1),
      bands: payload.band_fc != null ? [
        _nativeBandView('FC', payload.band_fc),
        _nativeBandView('LR', payload.band_lr),
        _nativeBandView('GRA', payload.band_gra),
        _nativeBandView('P', payload.band_p,
          payload.pronunciation && payload.pronunciation.status === 'not_sampled'
            ? 'Câu này không được chọn để chấm phát âm' : ''),
      ] : [],
      transcriptVisible: !!payload.transcript,
      transcriptSegments: _nativeTranscriptSegments(payload.transcript, payload.grammar_check),
      audioVisible: _prepareNativeFeedbackAudio(payload),
      grammarResource: _nativeGrammarResource(payload),
      pronunciation: pronunciation,
      backToSheetVisible: reviewingSheet,
      nextVisible: !reviewingSheet && !isLast,
      finishVisible: !reviewingSheet && isLast,
      finishLabel: isLast ? finishName + (showFollowup ? '' : ' →') : 'Hoàn thành phiên luyện',
      deadlineNote: !reviewingSheet && isLast && payload.response_id
        ? _classDeadlineNote('“' + finishName + '”', 'bài') : '',
      followupVisible: showFollowup,
      followupLoading: _followupLoading,
      followupError: _followupError,
      finishNote: !reviewingSheet && isLast && _perQuestionSelfStudy()
        ? (showFollowup ? 'Bấm “Xong phiên”' : 'Bấm nút này') + ' để lưu bài vào Lịch sử và Tiến độ. Quá 24 giờ kể từ lúc bắt đầu bài thì không lưu được nữa.'
        : '',
    }));
    if (!updated) return false;
    showState('feedback');
    return true;
  }

  function _showFeedback(data) {
    // ── Test mode: skip feedback, accumulate and advance ──────────────────────
    if (_testMode) {
      _testResults.push({
        part:         _sessionData.part,
        questionText: _currentQ ? (_currentQ.question_text || '') : '',
        response:     data,
        sessionId:    _sessionId,
      });
      _advanceTestMode();
      return;
    }

    // ── Capture response_id for on-demand pronunciation ───────────────────────
    _currentResponseId = (data && data.response_id) ? data.response_id : null;

    // On the App Router route React owns the complete feedback surface. Keep
    // the legacy DOM renderer below as the rollback path for practice.html.
    if (_showFeedbackNative(data)) return;

    // P0-2 — partial save (core row only, full metadata lost): show the feedback
    // but with a soft warning. Tolerant: data.partial is absent on old backends.
    _showPartialNote(!!(data && data.partial));

    // ── Overall band circle ──────────────────────────────────────────────────
    var bandWrapper = $('feedback-band-wrapper');
    var bandEl      = $('feedback-band');
    var band        = (data && data.overall_band != null) ? data.overall_band : null;

    if (band != null && bandWrapper && bandEl) {
      bandEl.textContent = parseFloat(band).toFixed(1);
      bandWrapper.style.display = 'block';
    } else if (bandWrapper) {
      bandWrapper.style.display = 'none';
    }

    // ── Per-criterion band pills ─────────────────────────────────────────────
    var bandsRow = $('feedback-bands-row');
    if (bandsRow) {
      if (data && data.band_fc != null) {
        bandsRow.innerHTML =
          _bandPill('FC',  data.band_fc)  +
          _bandPill('LR',  data.band_lr)  +
          _bandPill('GRA', data.band_gra) +
          _bandPill('P',   data.band_p, _pronMissingTitle(data));
        bandsRow.style.display = 'flex';
      } else {
        bandsRow.style.display = 'none';
      }
    }

    // ── Comments / feedback blocks ───────────────────────────────────────────
    var commentsEl = $('feedback-comments');
    if (commentsEl) {
      // Sprint 14.7 — warning banners stack above EVERY feedback
      // branch so off-topic/short-length signals surface even when AI
      // grading itself was stubbed. _warningBannerBlock returns '' when
      // no warnings fire so this is a zero-cost prefix in the common
      // case.
      var warningsHtml = _warningBannerBlock(data);
      if (data && data._stub) {
        var isAiDown = _isAiUnavailableStub(data);
        // Sprint 14.6.1 — Andy 2026-05-22 — migrate hardcoded
        // rgba(255,255,255,X) text colors to --ds-* tokens so they
        // flip per theme (Sprint 14.1 wired the tokens; this branch
        // was outside that PR's source-set). Banner background colors
        // (amber-tinted #fbbf24-based rgba) stay literal — they're
        // semantic surfaces, not text.
        commentsEl.innerHTML = warningsHtml + (isAiDown
          ? '<div style="background:rgba(251,191,36,0.08);border:1px solid rgba(251,191,36,0.25);'
            + 'border-radius:10px;padding:12px 14px;">'
            + '<p style="font-size:13px;font-weight:600;color:#fbbf24;margin:0 0 4px;">AI chấm điểm tạm thời không khả dụng</p>'
            + '<p style="font-size:13px;color:var(--ds-muted);margin:0;">'
            + 'Bản ghi âm và văn bản của bạn đã được lưu thành công. '
            + 'Chấm điểm sẽ khả dụng khi dịch vụ AI được khôi phục.</p>'
            + '</div>'
          : '<p style="font-size:13px;font-style:italic;color:var(--ds-faint);">'
            + 'Câu trả lời đã được ghi lại nhưng chưa thể chấm điểm ngay lúc này.'
            + (data._error ? ' (' + _esc(data._error) + ')' : '')
            + '</p>');
      } else if (data && data.grammar_issues) {
        // ── Practice mode coaching feedback ──────────────────────────────────
        // Sprint 14.8 — _grammarCheckBlock(data.grammar_check) renders
        // the structured LanguageTool + VI-learner regex output next
        // to Claude's qualitative `_grammarIssuesBlock` text. Both
        // surfaces coexist; the LT block returns '' when no errors.
        commentsEl.innerHTML = warningsHtml +
          '<div id="score-confidence-note">' + _reliabilityNote(data) + '</div>' +
          _listBlock('Điểm mạnh', data.strengths, '#4ade80') +
          _grammarIssuesBlock(data.grammar_issues, data.grammar_recommendations) +
          _grammarCheckBlock(data.grammar_check) +
          _listBlock('Lỗi từ vựng', data.vocabulary_issues, '#fb923c') +
          _correctionsBlock(data.corrections) +
          (data.sample_answer ? _sampleAnswerBlock(data.sample_answer) : (data.sample_answer_status ? _sampleUnavailableBlock() : ''));
      } else if (data && data.fc_feedback) {
        // ── Test mode formal IELTS feedback ──────────────────────────────────
        commentsEl.innerHTML = warningsHtml +
          '<div id="score-confidence-note">' + _reliabilityNote(data) + '</div>' +
          _criterionBlock('Fluency &amp; Coherence', data.fc_feedback)  +
          _criterionBlock('Lexical Resource',        data.lr_feedback)  +
          _criterionBlock('Grammar &amp; Accuracy',  data.gra_feedback) +
          _criterionBlock('Pronunciation',           data.p_feedback)   +
          _listBlock('Điểm mạnh',      data.strengths,    '#4ade80')    +
          _listBlock('Cần cải thiện',  data.improvements, '#fb923c')    +
          (data.improved_response ? _improvedBlock(data.improved_response) : (data.improved_response_status ? _sampleUnavailableBlock() : ''));
      } else {
        commentsEl.innerHTML =
          '<p style="font-size:13px;font-style:italic;color:var(--ds-faint);">Không có nhận xét.</p>';
      }
    }

    // ── Transcript ───────────────────────────────────────────────────────────
    // Sprint 14.8 — when grammar_check.errors is present we render the
    // transcript with wavy-underline highlights so the learner can
    // SEE the offending spans. Falls back to plain textContent (the
    // pre-14.8 path) when no errors fire or grammar_check is null —
    // preserves the L16 backward-compat contract for old payloads.
    var transcriptWrap = $('feedback-transcript');
    var transcriptText = $('feedback-transcript-text');
    if (transcriptWrap && transcriptText) {
      if (data && data.transcript) {
        var gc = data.grammar_check;
        var hasGrammarErrors = gc && Array.isArray(gc.errors) && gc.errors.length > 0;
        if (hasGrammarErrors) {
          transcriptText.innerHTML = _renderTranscriptWithHighlights(data.transcript, gc);
        } else {
          // textContent path stays the canonical "no highlight" branch
          // — safer than innerHTML for arbitrary transcript content.
          transcriptText.textContent = data.transcript;
        }
        transcriptWrap.style.display = '';
      } else {
        transcriptWrap.style.display = 'none';
      }
    }

    // ── Audio replay / download ──────────────────────────────────────────────
    // Revoke any URL from the previous question before creating a new one
    if (_feedbackAudioUrl) {
      // CHỈ thu hồi URL do mình tạo. Gọi revokeObjectURL lên một URL đã ký của
      // máy chủ là vô hại nhưng sai nghĩa; và nếu sau này URL ấy được dùng lại
      // thì đây là chỗ nó chết một cách khó hiểu.
      if (_feedbackAudioIsBlob) {
        _revokeManagedObjectUrl('feedback-audio', _feedbackAudioUrl);
      }
      _feedbackAudioUrl = null;
    }
    var audioSection = $('feedback-audio-section');
    if (audioSection) {
      // Xem lại một ô của PHIẾU thì phát audio CỦA CHÍNH Ô ẤY, không phải
      // `_recordedBlob` — biến ấy luôn giữ bản ghi GẦN NHẤT, nên ghi câu 1, ghi
      // câu 2, rồi xem lại câu 1 sẽ nghe ra câu 2 (codex #931). Có bản ghi thật
      // thì phát nó; không có thì ẩn hẳn chứ không phát nhầm.
      if (data && data._reviewAudioUrl) {
        _feedbackAudioUrl = data._reviewAudioUrl;   // URL đã ký, KHÔNG revoke
        _feedbackAudioIsBlob = false;
        audioSection.style.display = '';
      } else if (data && data._review) {
        audioSection.style.display = 'none';
      } else if (_recordedBlob) {
        _feedbackAudioUrl = _createManagedObjectUrl('feedback-audio', _recordedBlob);
        _feedbackAudioIsBlob = true;
        audioSection.style.display = '';
      } else {
        audioSection.style.display = 'none';
      }
    }

    // ── Next / Finish buttons ────────────────────────────────────────────────
    var isLast    = _nextUngradedIdx(_currentIdx + 1) < 0;
    var showFollowup = _canOfferFollowup();
    var btnNext   = $('btn-next-q');
    var btnFinish = $('btn-finish');
    var btnFollowup = $('btn-followup');
    if (btnNext)   { btnNext.style.display   = isLast ? 'none' : ''; }
    if (btnFollowup) {
      btnFollowup.style.display = showFollowup ? '' : 'none';
      btnFollowup.disabled = _followupLoading;
      btnFollowup.textContent = _followupLoading ? 'Đang tạo câu hỏi…' : 'Trả lời câu hỏi nối tiếp';
    }
    if (btnFinish) {
      btnFinish.style.display = isLast ? '' : 'none';
      if (isLast) {
        btnFinish.textContent = showFollowup ? 'Xong phiên' : 'Xem kết quả toàn session →';
      }
    }

    // ── Grammar Resources ────────────────────────────────────────────────────
    _showGrammarResources(data);

    // ── Pronunciation: render from the grade response (server-side Azure) ────
    // Audit 2026-07-02 — pronunciation is now measured server-side DURING
    // grading and returned in data.pronunciation, so we render it directly
    // instead of firing a redundant second Azure call. When the server couldn't
    // assess it (status !== 'completed'), show an honest note — never a
    // fabricated score.
    var pronSection = $('pronunciation-section');
    var pronLoading = $('pron-loading-block');
    var pronResult  = $('pron-result-block');
    if (pronSection) {
      var pron = data && data.pronunciation;
      if (pronLoading) { pronLoading.style.display = 'none'; }
      if (pron && pron.status === 'completed' && pron.pronunciation_score != null) {
        _renderPronBlock(pronResult, pron);
        if (pronResult) { pronResult.style.display = ''; }
        pronSection.style.display = '';
      } else if (_currentResponseId && pron && pron.status === 'not_sampled') {
        if (pronResult) {
          pronResult.innerHTML =
            '<p style="font-size:12px;color:rgba(255,255,255,0.28);line-height:1.6;font-style:italic;">'
            + _esc(_nativePronunciationView(pron, _currentResponseId).message) + '</p>';
          pronResult.style.display = '';
        }
        pronSection.style.display = '';
      } else if (_currentResponseId) {
        if (pronResult) {
          pronResult.innerHTML =
            '<p style="font-size:12px;color:rgba(255,255,255,0.28);line-height:1.6;font-style:italic;">'
            + 'Chưa phân tích được phát âm cho câu này — có thể do sự cố kỹ thuật tạm thời, '
            + 'không hẳn do cách bạn nói. Nếu tình trạng lặp lại ở câu sau, thử ghi âm nơi yên tĩnh và nói rõ hơn.</p>';
          pronResult.style.display = '';
        }
        pronSection.style.display = '';
      } else {
        pronSection.style.display = 'none';
        if (pronResult) { pronResult.style.display = 'none'; }
      }
    }

    showState('feedback');
  }

  // ── Grammar Resources v3 ─────────────────────────────────────────────────────

  // Keyword index: slug + Vietnamese topic label + keywords
  var _GR_KW = [
    { slug: 'articles',              topic: 'mạo từ',                  kw: ['article', ' a ', ' an ', ' the ', 'definite', 'indefinite', 'mạo từ'] },
    { slug: 'present-perfect',       topic: 'thì hiện tại hoàn thành', kw: ['present perfect', 'have been', 'has been', 'have + past participle', 'for and since', 'already', 'just', 'yet'] },
    { slug: 'present-continuous',    topic: 'thì hiện tại tiếp diễn',  kw: ['present continuous', 'present progressive', 'is + v-ing', 'are + v-ing', 'am + v-ing'] },
    { slug: 'present-simple',        topic: 'thì hiện tại đơn',        kw: ['present simple', 'simple present', 'third person', 's-form', 'frequency adverb'] },
    { slug: 'past-simple',           topic: 'thì quá khứ đơn',         kw: ['past simple', 'simple past', 'past tense', 'irregular verb', 'regular verb', 'v2'] },
    { slug: 'future-forms',          topic: 'thì tương lai',            kw: ['future', 'going to', "won't", 'will be'] },
    { slug: 'gerund',                topic: 'danh động từ',             kw: ['gerund', 'v-ing form', '-ing form', 'enjoy', 'avoid', 'finish', 'after preposition'] },
    { slug: 'infinitive',            topic: 'to-infinitive',            kw: ['to-infinitive', 'to infinitive', 'want to', 'hope to', 'plan to', 'decide to', 'need to'] },
    { slug: 'bare-infinitive',       topic: 'bare infinitive',          kw: ['bare infinitive', 'modal verb', 'after modal', 'can swim', 'should study', 'must use'] },
    { slug: 'gerund-vs-infinitive',  topic: 'gerund và infinitive',     kw: ['gerund or infinitive', 'gerund vs infinitive', 'stop doing', 'stop to', 'remember doing', 'remember to', 'try doing', 'try to'] },
    { slug: 'adjectives',            topic: 'tính từ',                  kw: ['adjective', 'describing noun', 'attributive', 'predicative'] },
    { slug: 'adverbs',               topic: 'trạng từ',                 kw: ['adverb', 'adverbs', 'manner adverb', 'frequency adverb', 'adverbial'] },
    { slug: 'adjective-vs-adverb',   topic: 'tính từ và trạng từ',     kw: ['adjective or adverb', 'adjective vs adverb', 'adjective instead of adverb', 'good or well', 'linking verb', 'look good', 'feel bad', 'sounds great'] },
    { slug: 'sentence-elements',     topic: 'thành phần câu',           kw: ['subject', 'subject-verb agreement', 'verb agreement', 'sentence element', 'subject and verb'] },
    { slug: 'countable-vs-uncountable', topic: 'danh từ đếm được',     kw: ['countable', 'uncountable', 'count noun', 'mass noun', 'much or many', 'little or few'] },
    { slug: 'singular-vs-plural',    topic: 'số ít / số nhiều',        kw: ['singular', 'plural', 'singular verb', 'plural verb', 'verb agreement'] },
    { slug: 'compound-sentence',     topic: 'câu ghép',                 kw: ['compound sentence', 'coordinating conjunction', 'fanboys', 'run-on sentence'] },
    { slug: 'complex-sentence',      topic: 'câu phức',                 kw: ['complex sentence', 'subordinate', 'subordinating conjunction', 'relative clause', 'because', 'although', 'even though'] },
  ];

  // Fallback metadata (used if API fetch fails or hasn't resolved yet)
  var _GR_META_FALLBACK = {
    'articles':              { category: 'foundations',         title: 'Articles (a / an / the)',    summary: 'Dùng đúng mạo từ trong mọi ngữ cảnh' },
    'present-perfect':       { category: 'tenses',              title: 'Present Perfect',             summary: 'Hiện tại hoàn thành — cấu trúc, cách dùng và phân biệt với past simple' },
    'present-continuous':    { category: 'tenses',              title: 'Present Continuous',          summary: 'Thì hiện tại tiếp diễn — hành động đang xảy ra hoặc kế hoạch tương lai' },
    'present-simple':        { category: 'tenses',              title: 'Present Simple',              summary: 'Thì hiện tại đơn — thói quen, sự thật và trạng thái thường trực' },
    'past-simple':           { category: 'tenses',              title: 'Past Simple',                 summary: 'Thì quá khứ đơn — sự kiện và hành động đã hoàn thành' },
    'future-forms':          { category: 'tenses',              title: 'Future Forms',                summary: 'Các dạng tương lai — will, going to và present continuous' },
    'gerund':                { category: 'verb-patterns',       title: 'Gerund (V-ing)',              summary: 'Danh động từ — khi nào dùng V-ing thay vì to-infinitive' },
    'infinitive':            { category: 'verb-patterns',       title: 'To-Infinitive',               summary: 'Động từ nguyên thể có "to" — cấu trúc và cách dùng' },
    'bare-infinitive':       { category: 'verb-patterns',       title: 'Bare Infinitive',             summary: 'Động từ nguyên thể không có "to" — sau modal verbs và let/make' },
    'gerund-vs-infinitive':  { category: 'verb-patterns',       title: 'Gerund vs. Infinitive',       summary: 'Khi nào dùng V-ing, khi nào dùng to-V — và các động từ có nghĩa khác nhau' },
    'adjectives':            { category: 'modifiers',           title: 'Adjectives',                  summary: 'Tính từ — vị trí, thứ tự và cách dùng trong tiếng Anh' },
    'adverbs':               { category: 'modifiers',           title: 'Adverbs',                     summary: 'Trạng từ — các loại và vị trí đúng trong câu' },
    'adjective-vs-adverb':   { category: 'modifiers',           title: 'Adjective vs. Adverb',        summary: 'Phân biệt tính từ và trạng từ — lỗi phổ biến nhất trong speaking' },
    'sentence-elements':     { category: 'foundations',         title: 'Sentence Elements',           summary: 'Các thành phần câu cơ bản — subject, verb, object, complement' },
    'countable-vs-uncountable': { category: 'foundations',      title: 'Countable vs. Uncountable',   summary: 'Danh từ đếm được và không đếm được — dùng how much hay how many?' },
    'singular-vs-plural':    { category: 'foundations',         title: 'Singular & Plural',           summary: 'Số ít và số nhiều — cách chia động từ cho đúng' },
    'compound-sentence':     { category: 'sentence-structures', title: 'Compound Sentence',           summary: 'Câu ghép — nối hai mệnh đề độc lập bằng coordinating conjunctions' },
    'complex-sentence':      { category: 'sentence-structures', title: 'Complex Sentence',            summary: 'Câu phức — mệnh đề chính và mệnh đề phụ thuộc' },
  };

  // Dynamic metadata fetched from /api/grammar/categories (slug → {category, title, summary})
  var _grArticleIndex = null; // null = not yet fetched; {} = fetched (may be empty on error)

  // Eager-fetch article index so it's ready when feedback is shown
  function _fetchGrArticleIndex() {
    var base = (window.api && window.api.base) ? window.api.base : '';
    fetch(base + '/api/grammar/categories')
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (data) {
        var idx = {};
        if (data && Array.isArray(data.categories)) {
          data.categories.forEach(function (cat) {
            if (Array.isArray(cat.articles)) {
              cat.articles.forEach(function (art) {
                idx[art.slug] = { category: art.category, title: art.title, summary: art.summary };
              });
            }
          });
        }
        _grArticleIndex = idx;
      })
      .catch(function () { _grArticleIndex = {}; });
  }

  // Resolve metadata for a slug: prefer live index, fall back to hardcoded
  function _grMeta(slug) {
    var live = _grArticleIndex && _grArticleIndex[slug];
    if (live && live.category) return live;
    return _GR_META_FALLBACK[slug] || null;
  }

  // ── Grammar Resources Tracker ─────────────────────────────────────────────────
  // sessionStorage-based; structured for easy backend/dashboard integration later
  var _GR_TRACKER = {
    _key: 'gr_shown_v1',
    track: function (matches) {
      try {
        var hist = this._load();
        var ts = Date.now();
        matches.forEach(function (m) {
          if (!hist[m.slug]) hist[m.slug] = { first: ts, count: 0, viewed: false };
          hist[m.slug].count += 1;
          hist[m.slug].last = ts;
        });
        sessionStorage.setItem(this._key, JSON.stringify(hist));
      } catch (e) {}
    },
    markViewed: function (slug) {
      try {
        var hist = this._load();
        if (hist[slug]) { hist[slug].viewed = true; sessionStorage.setItem(this._key, JSON.stringify(hist)); }
      } catch (e) {}
    },
    getHistory: function () { return this._load(); },
    _load: function () {
      try { return JSON.parse(sessionStorage.getItem(this._key) || '{}'); } catch (e) { return {}; }
    },
  };

  // Collect feedback text into 4 weighted buckets
  // grammar_issues ×4 | corrections ×3 | improvements ×2 | gra_feedback ×1
  // Excluded: sample_answer, strengths, lr_feedback, p_feedback, fc_feedback, vocabulary_issues
  function _grTexts(data) {
    if (!data || data._stub) return { gi: '', co: '', im: '', gf: '' };
    var gi = [], co = [], im = [], gf = [];
    if (Array.isArray(data.grammar_issues)) data.grammar_issues.forEach(function (s) { if (s) gi.push(String(s)); });
    if (Array.isArray(data.corrections)) {
      data.corrections.forEach(function (c) {
        if (c.explanation) co.push(String(c.explanation));
        if (c.original)    co.push(String(c.original));
        if (c.corrected)   co.push(String(c.corrected));
      });
    }
    if (Array.isArray(data.improvements)) data.improvements.forEach(function (s) { if (s) im.push(String(s)); });
    if (data.improved_response) im.push(String(data.improved_response));
    if (data.gra_feedback) gf.push(String(data.gra_feedback));
    return {
      gi: gi.join(' ').toLowerCase(),
      co: co.join(' ').toLowerCase(),
      im: im.join(' ').toLowerCase(),
      gf: gf.join(' ').toLowerCase(),
    };
  }

  // Score each keyword entry across 4 buckets; track which bucket drove the match
  function _matchGrArticles(texts, maxCount) {
    if (!texts.gi && !texts.co && !texts.im && !texts.gf) return [];
    var scored = [];
    _GR_KW.forEach(function (entry) {
      var sgi = 0, sco = 0, sim = 0, sgf = 0;
      entry.kw.forEach(function (kw) {
        var k = kw.toLowerCase();
        if (texts.gi && texts.gi.indexOf(k) !== -1) sgi += 4;
        if (texts.co && texts.co.indexOf(k) !== -1) sco += 3;
        if (texts.im && texts.im.indexOf(k) !== -1) sim += 2;
        if (texts.gf && texts.gf.indexOf(k) !== -1) sgf += 1;
      });
      var total = sgi + sco + sim + sgf;
      if (total > 0) {
        var meta = _grMeta(entry.slug);
        if (meta) {
          var buckets = [{ f: 'gi', s: sgi }, { f: 'co', s: sco }, { f: 'im', s: sim }, { f: 'gf', s: sgf }];
          var topField = buckets.reduce(function (best, cur) { return cur.s > best.s ? cur : best; }).f;
          scored.push({ slug: entry.slug, meta: meta, score: total, topField: topField, topic: entry.topic || '' });
        }
      }
    });
    scored.sort(function (a, b) { return b.score - a.score; });
    return scored.slice(0, maxCount);
  }

  // Human-readable reason text explaining why an article was matched
  function _grReason(topField, topic) {
    var t = topic ? ' về ' + topic : '';
    if (topField === 'gi') return 'Gợi ý vì bài có lỗi ngữ pháp' + t;
    if (topField === 'co') return 'Gợi ý vì có correction liên quan' + t;
    if (topField === 'im') return 'Gợi ý để cải thiện' + t;
    return 'Gợi ý dựa trên grammar feedback' + t;
  }

  function _grammarRecHref(rec) {
    if (!rec || !rec.slug || !rec.category) return '';
    return '/grammar/' + encodeURIComponent(rec.category)
      + '/' + encodeURIComponent(rec.slug)
      + (rec.anchor ? '#' + encodeURIComponent(rec.anchor) : '');
  }

  // The click PATCH and the card hover are delegated listeners
  // (_bindPlayerEffects), not inline on* attributes: a nonce-based CSP blocks
  // those (PC-J38).
  function _grammarRecTelemetryAttrs(rec) {
    if (!rec || !rec.rec_id) return '';
    return ' data-rec-id="' + _esc(rec.rec_id) + '"';
  }

  var _GR_CARD_HOVER = {
    primary: {
      over: { background: 'rgba(20,184,166,0.12)' },
      out: { background: 'rgba(20,184,166,0.07)' },
    },
    secondary: {
      over: { borderColor: 'rgba(20,184,166,0.25)', background: 'rgba(20,184,166,0.05)' },
      out: { borderColor: 'rgba(255,255,255,0.07)', background: 'rgba(255,255,255,0.02)' },
    },
  };

  function _closestFromEvent(event, selector) {
    var target = event.target;
    return target && typeof target.closest === 'function' ? target.closest(selector) : null;
  }

  function _handleGrammarRecClick(event) {
    var link = _closestFromEvent(event, 'a[data-rec-id]');
    if (link && link.dataset.recId) _trackGrammarResource(link.dataset.recId, null);
  }

  function _handleGrammarCardHover(event) {
    var card = _closestFromEvent(event, 'a[data-gr-card]');
    var hover = card && _GR_CARD_HOVER[card.dataset.grCard];
    if (hover) Object.assign(card.style, event.type === 'mouseover' ? hover.over : hover.out);
  }

  // Card HTML: primary = full treatment with summary, secondary = compact muted
  function _grammarCardHtml(match, isPrimary) {
    var slug   = match.slug, meta = match.meta;
    var href   = _grammarRecHref({
      category: meta.category,
      slug: slug,
      anchor: match.anchor,
    });
    var telemetryAttrs = _grammarRecTelemetryAttrs(match);
    var reason = _grReason(match.topField, match.topic);

    if (isPrimary) {
      return '<a href="' + href + '" target="_blank" rel="noopener"' + telemetryAttrs
        + ' data-gr-card="primary"'
        + ' style="display:flex;align-items:flex-start;gap:12px;padding:14px 16px;'
        + 'background:rgba(20,184,166,0.07);border:1px solid rgba(20,184,166,0.28);'
        + 'border-left:3px solid #14b8a6;border-radius:14px;text-decoration:none;'
        + 'transition:background 0.15s;">'
        + '<div style="flex:1;min-width:0;">'
        + '<p style="font-size:13px;font-weight:600;color:var(--ds-text);margin:0 0 3px;'
        + 'white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">' + _esc(meta.title) + '</p>'
        + '<p style="font-size:12px;color:var(--ds-muted);margin:0 0 6px;line-height:1.4;">'
        + _esc(meta.summary) + '</p>'
        + '<p style="font-size:11px;color:rgba(20,184,166,0.7);margin:0;">' + _esc(reason) + '</p>'
        + '</div>'
        + '<span style="flex-shrink:0;font-size:11px;font-weight:700;color:#14b8a6;'
        + 'background:rgba(20,184,166,0.14);border-radius:8px;padding:5px 10px;'
        + 'white-space:nowrap;align-self:center;">Học ngay →</span>'
        + '</a>';
    }
    return '<a href="' + href + '" target="_blank" rel="noopener"' + telemetryAttrs
      + ' data-gr-card="secondary"'
      + ' style="display:flex;align-items:center;gap:10px;padding:10px 14px;'
      + 'background:rgba(255,255,255,0.02);border:1px solid rgba(255,255,255,0.07);'
      + 'border-radius:12px;text-decoration:none;transition:border-color 0.15s,background 0.15s;">'
      + '<div style="flex:1;min-width:0;">'
      + '<p style="font-size:12px;font-weight:600;color:var(--ds-text);margin:0 0 2px;'
      + 'white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">' + _esc(meta.title) + '</p>'
      + '<p style="font-size:11px;color:var(--ds-faint);margin:0;">' + _esc(reason) + '</p>'
      + '</div>'
      + '<span style="flex-shrink:0;font-size:11px;color:var(--ds-faint);">→</span>'
      + '</a>';
  }

  // Practice: show 1 Quick Grammar Tip (top match only, primary styling)
  function _showGrammarResources(data) {
    var wrap  = $('grammar-resources');
    var cards = $('grammar-resources-cards');
    if (!wrap || !cards) return;

    // Primary path: use backend grammar_recommendations when available
    var recs = Array.isArray(data.grammar_recommendations) ? data.grammar_recommendations : [];
    if (recs.length) {
      var rec  = recs[0];
      var meta = _grMeta(rec.slug) || { category: rec.category, title: rec.title, summary: '' };
      var match = { slug: rec.slug, meta: meta, topField: 'gi', topic: rec.issue, anchor: rec.anchor || null, rec_id: rec.rec_id || null };
      _GR_TRACKER.track([match]);
      cards.innerHTML = _grammarCardHtml(match, true);
      wrap.style.display = '';
      return;
    }

    // Fallback: keyword matching via _GR_KW (test mode / no recs)
    var texts   = _grTexts(data);
    var matched = _matchGrArticles(texts, 1);
    if (!matched.length) { wrap.style.display = 'none'; return; }
    _GR_TRACKER.track(matched);
    cards.innerHTML = _grammarCardHtml(matched[0], true);
    wrap.style.display = '';
  }

  function _trackGrammarResource(recId, slug) {
    if (slug) _GR_TRACKER.markViewed(slug);
    if (!recId || !window.api || typeof window.api.patch !== 'function') return;
    window.api.patch(
      '/api/grammar/recommendations/' + encodeURIComponent(recId) + '/clicked',
      {},
    ).catch(function () { /* recommendation telemetry is best-effort */ });
  }

  // ── Audio replay / download (practice feedback screen) ───────────────────────

  function _replayAudio() {
    if (!_feedbackAudioUrl) return;
    if (_feedbackReplayAudio) {
      try { _feedbackReplayAudio.pause(); } catch (_) {}
      _feedbackReplayAudio = null;
    }
    var audio = new Audio(_feedbackAudioUrl);
    _feedbackReplayAudio = audio;
    audio.onended = function () {
      if (_feedbackReplayAudio === audio) _feedbackReplayAudio = null;
    };
    audio.onerror = function () {
      if (_feedbackReplayAudio === audio) _feedbackReplayAudio = null;
    };
    audio.play().catch(function (e) {
      if (_feedbackReplayAudio === audio) _feedbackReplayAudio = null;
      console.warn('[audio] replay failed:', e);
    });
  }

  function _downloadAudio() {
    if (!_feedbackAudioUrl) return;
    // Ở lượt XEM LẠI, `_feedbackAudioUrl` là URL đã ký và `_recordedBlob` là
    // null (tải lại trang xong thì bản ghi trong bộ nhớ không còn) — đọc
    // `_recordedBlob.type` ở đây là nổ ngay khi bấm Tải (codex #931). Đuôi tệp
    // suy từ chính URL, không cần bản ghi cục bộ.
    var ext = 'webm';
    if (_feedbackAudioIsBlob) {
      if (!_recordedBlob) return;
      ext = (_recordedBlob.type || 'audio/webm').split('/')[1].split(';')[0] || 'webm';
    } else {
      var m = /\.([a-z0-9]{2,5})(?:[?#]|$)/i.exec(String(_feedbackAudioUrl));
      if (m) ext = m[1].toLowerCase();
    }
    var ts   = new Date().toISOString().slice(0, 19).replace(/[T:]/g, '-');
    var a    = document.createElement('a');
    a.href   = _feedbackAudioUrl;
    a.download = 'ielts_answer_' + ts + '.' + ext;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
  }

  // ── Feedback render helpers ───────────────────────────────────────────────────

  var _pillColorMap = { FC: 'fc', LR: 'lr', GRA: 'gra', P: 'p' };
  function _pronMissingTitle(data) {
    return data && data.pronunciation && data.pronunciation.status === 'not_sampled'
      ? 'Câu này không được chọn để chấm phát âm' : '';
  }

  function _bandPill(label, value, missingTitle) {
    var cls = _pillColorMap[label] || 'fc';
    // Audit 2026-07-02 — a null/NaN band (e.g. P when Azure pronunciation
    // hasn't been assessed) must render an HONEST placeholder ("—", tooltip
    // "chưa đánh giá"), never "NaN" and never a fabricated number.
    var num = parseFloat(value);
    var display = isFinite(num)
      ? (Math.round(num * 2) / 2).toFixed(1)
      : '—';
    var titleAttr = isFinite(num) ? '' : ' title="' + _esc(missingTitle || 'Chưa đánh giá phát âm') + '"';
    return '<div data-criterion="' + label + '"' + titleAttr + ' style="display:inline-flex;flex-direction:column;align-items:center;'
      + 'border-radius:10px;padding:6px 14px;margin:0 3px;" class="ds-band-pill ds-band-pill-' + cls + '">'
      + '<span style="font-size:10px;text-transform:uppercase;letter-spacing:.06em;'
      + 'margin-bottom:2px;opacity:0.6;">' + label + '</span>'
      + '<span style="font-size:20px;font-weight:700;">'
      + display + '</span></div>';
  }

  function _reliabilityNote(data) {
    // Use score_confidence (multi-signal) when available; fall back to assessment_confidence.
    var conf = (data && data.score_confidence) || (data && data.assessment_confidence);
    if (!conf || conf === 'high') return '';

    var isLow = conf === 'low';
    var borderColor = isLow ? '#f87171' : '#fbbf24';
    var bgColor     = isLow ? 'rgba(248,113,113,0.06)' : 'rgba(251,191,36,0.06)';
    var bdColor     = isLow ? 'rgba(248,113,113,0.22)' : 'rgba(251,191,36,0.22)';

    var msg = isLow
      ? 'Âm thanh ghi âm có chất lượng hạn chế — điểm số và nhận xét lần này chỉ mang tính tham khảo. '
        + 'Hãy thử ghi âm lại ở nơi yên tĩnh hơn hoặc nói to và rõ hơn để nhận được đánh giá chính xác hơn.'
      : 'Một số phần nhận xét có thể cần xem như gợi ý tham khảo — chất lượng âm thanh hoặc tốc độ nói '
        + 'có thể ảnh hưởng nhẹ đến độ chính xác của đánh giá.';

    // Sprint 14.6.1 — migrate body-text rgba(255,255,255,X) → --ds-* tokens
    // so the reliability note reads on both themes. Background + border
    // colours come in via the bg/bd/borderColor args (semantic by reliability
    // level) and stay literal — they're tinted surface, not text.
    return '<div style="background:' + bgColor + ';border:1px solid ' + bdColor + ';'
      + 'border-left:3px solid ' + borderColor + ';border-radius:10px;'
      + 'padding:11px 14px;margin-bottom:14px;'
      + 'font-size:12.5px;line-height:1.6;color:var(--ds-muted);">'
      + msg
      + '</div>';
  }

  function _criterionBlock(title, text) {
    if (!text) return '';
    return '<div style="margin-bottom:14px;">' +
      '<p style="font-size:11px;font-weight:700;color:#14b8a6;text-transform:uppercase;' +
      'letter-spacing:.06em;margin:0 0 5px;">' + title + '</p>' +
      '<p style="font-size:13px;line-height:1.65;color:var(--ds-text);margin:0;">' +
      _esc(text) + '</p></div>';
  }

  /**
   * Sprint 14.8 — grammar check block (structured errors from
   * services.grammar_check; LanguageTool + VI-learner regex asset).
   *
   * Distinct from Sprint 14.5's `_grammarIssuesBlock(issues, recs)`
   * which renders Claude's qualitative coaching text — both surfaces
   * coexist in the practice-mode panel.
   *
   * Renders errors grouped by category (L5) with the original-text →
   * suggestion pair + the VN explanation. Bidirectional linking
   * (Pattern #32): each <li> carries data-error-id matching the
   * transcript highlight's data-error-id so clicking the highlight
   * scrolls here and flashes the entry.
   *
   * Pattern #26 (L14) — pure CSS-class styling; no inline colour or
   * background literals so the light-theme flip works on first load.
   */
  function _grammarCheckBlock(gc) {
    if (!gc || !Array.isArray(gc.errors) || gc.errors.length === 0) {
      return '';
    }
    // Group by category — insertion order is preserved across the
    // priority sort the backend already applied, so the high-severity
    // groups land on top of the panel naturally.
    var groups = {};
    var order  = [];
    for (var i = 0; i < gc.errors.length; i++) {
      var e = gc.errors[i];
      var cat = e.category || 'other';
      if (!groups[cat]) { groups[cat] = []; order.push(cat); }
      groups[cat].push(e);
    }

    var labels = {
      tense:                  'Thì động từ',
      article:                'Mạo từ',
      preposition:            'Giới từ',
      missing_subject:        'Thiếu chủ ngữ',
      subject_verb_agreement: 'Sự hòa hợp chủ - động',
      verb_form:              'Dạng động từ',
      copula:                 'Động từ to be',
      vocabulary:             'Từ vựng',
      punctuation:            'Dấu câu',
      spelling:               'Chính tả',
      style:                  'Văn phong',
      grammar:                'Ngữ pháp',
      other:                  'Khác',
    };

    var groupsHtml = order.map(function (cat) {
      var items = groups[cat].map(function (e) {
        var id  = e.transcript_offset_start + '-' + e.transcript_offset_end;
        var pair = '<div class="ds-grammar-error-pair">' +
          '<span class="ds-grammar-error-original">' + _esc(e.original_text || '') + '</span>' +
          '<span class="ds-grammar-error-arrow" aria-hidden="true">→</span>' +
          '<span class="ds-grammar-error-suggestion">' + _esc(e.suggestion || '(?)') + '</span>' +
        '</div>';
        var exp = e.explanation_vn
          ? '<p class="ds-grammar-error-explanation">' + _esc(e.explanation_vn) + '</p>'
          : '';
        return '<li class="ds-grammar-error-item" data-error-id="' + _esc(id) + '">' +
          pair + exp + '</li>';
      }).join('');
      return '<div class="ds-grammar-category">' +
        '<p class="ds-grammar-category-title">' + _esc(labels[cat] || cat) + '</p>' +
        '<ul class="ds-grammar-error-list">' + items + '</ul>' +
        '</div>';
    }).join('');

    var more = '';
    if (typeof gc.total_count === 'number' &&
        typeof gc.displayed_count === 'number' &&
        gc.total_count > gc.displayed_count) {
      more = '<p class="ds-grammar-more-info">+' +
        (gc.total_count - gc.displayed_count) +
        ' lỗi khác đã được phát hiện.</p>';
    }

    return '<div class="ds-grammar-section">' +
      '<p class="ds-grammar-section-head">Lỗi ngữ pháp (LanguageTool)</p>' +
      groupsHtml + more +
      '</div>';
  }

  /**
   * Sprint 14.8 — transcript with positional grammar highlights.
   *
   * Each error span is wrapped in a <mark class="ds-grammar-highlight">
   * carrying data-error-id (matching the inline list entry's id) and
   * data-tooltip (suggestion + VN explanation). The tooltip + the
   * flash animation live in ds.css; the click handler down below
   * wires the bidirectional jump (Pattern #32).
   *
   * Returns plain-escaped HTML when no errors fire so old / cached
   * results render identically to pre-14.8 (L16 backward compat).
   *
   * @param {string} transcript
   * @param {object|null} grammarCheck
   * @returns {string} innerHTML for the transcript surface
   */
  function _renderTranscriptWithHighlights(transcript, grammarCheck) {
    var raw = String(transcript == null ? '' : transcript);
    if (!grammarCheck || !Array.isArray(grammarCheck.errors) || grammarCheck.errors.length === 0) {
      return _esc(raw);
    }
    // Sort by offset asc; drop malformed/overlapping spans defensively.
    var spans = grammarCheck.errors
      .filter(function (e) {
        return typeof e.transcript_offset_start === 'number' &&
               typeof e.transcript_offset_end   === 'number' &&
               e.transcript_offset_end > e.transcript_offset_start &&
               e.transcript_offset_start >= 0 &&
               e.transcript_offset_end   <= raw.length;
      })
      .slice()
      .sort(function (a, b) {
        return a.transcript_offset_start - b.transcript_offset_start;
      });

    var out    = '';
    var cursor = 0;
    for (var i = 0; i < spans.length; i++) {
      var e = spans[i];
      if (e.transcript_offset_start < cursor) {
        // Overlapping span — skip to keep offsets sane.
        continue;
      }
      if (e.transcript_offset_start > cursor) {
        out += _esc(raw.substring(cursor, e.transcript_offset_start));
      }
      var errText = raw.substring(e.transcript_offset_start, e.transcript_offset_end);
      var id      = e.transcript_offset_start + '-' + e.transcript_offset_end;
      var tip     = (e.suggestion || '(?)') +
        (e.explanation_vn ? ' • ' + e.explanation_vn : '');
      out += '<mark class="ds-grammar-highlight"' +
        ' data-error-id="' + _esc(id) + '"' +
        ' data-tooltip="'  + _esc(tip) + '"' +
        ' tabindex="0"' +
        ' role="button"' +
        ' aria-label="Lỗi ngữ pháp: ' + _esc(errText) +
        ' — gợi ý: ' + _esc(e.suggestion || '') + '">' +
        _esc(errText) +
        '</mark>';
      cursor = e.transcript_offset_end;
    }
    if (cursor < raw.length) {
      out += _esc(raw.substring(cursor));
    }
    return out;
  }

  /**
   * Sprint 14.7 — warning banner block.
   *
   * Renders off-topic + length warnings as stacked yellow banners
   * above the per-criterion feedback (L5/L9). Pattern #26 (Sprint
   * 14.6.1 lesson): use CSS classes only, NO inline color/background
   * styles — else light-theme flip breaks.
   *
   * Banner colours + contrast live in ds.css under .ds-warning-banner
   * (--ds-warning-bg/border/text tokens). The light-theme flip is
   * driven by [data-theme="light"] aliasing those tokens to amber-100/
   * 800/700 (WCAG AA verified).
   *
   * @param {object} data — the grading endpoint response payload.
   * @returns {string} HTML for the banner block, or '' when no warnings fire.
   */
  function _warningBannerBlock(data) {
    if (!data) return '';
    var warnings = [];

    // L3 — off_topic_verdict is {is_on_topic, reasoning} or null
    // (judge silent-skipped per L11/L13). Only render when the judge
    // produced a verdict AND it flagged off-topic.
    if (data.off_topic_verdict &&
        data.off_topic_verdict.is_on_topic === false) {
      var reasoning = data.off_topic_verdict.reasoning || '';
      warnings.push({
        icon: '⚠️',
        // audit #3.3 — say the band was CAPPED so a low hero band isn't
        // misread as weak ability. Cap fires under this same off-topic
        // condition (grading.py _apply_off_topic_penalty).
        message: 'Cảnh báo: Câu trả lời có thể chưa bám sát đề, nên band cho câu này đã bị giới hạn ' +
                 '(không phản ánh năng lực thật của bạn).' +
                 (reasoning ? ' Lý do: ' + reasoning : ''),
      });
    }

    // L7 — length_warning fires when duration is above the Sprint 14.2
    // hard reject but below the 2× soft threshold. Frontend shows the
    // numbers so the user knows exactly how short the response was.
    if (data.length_warning === true) {
      var dur = (typeof data.audio_duration_seconds === 'number')
        ? data.audio_duration_seconds.toFixed(1) : '?';
      var thr = (typeof data.length_soft_threshold === 'number')
        ? Math.round(data.length_soft_threshold) : '?';
      warnings.push({
        icon: '⏱️',
        message: 'Cảnh báo: Câu trả lời chỉ ' + dur + 's, ngắn hơn ngưỡng ' +
                 'tham khảo ' + thr + 's. Có thể giới hạn band tối đa.',
      });
    }

    if (warnings.length === 0) return '';

    var html = warnings.map(function (w) {
      return '<div class="ds-warning-banner" role="alert" ' +
             'aria-label="Cảnh báo kết quả">' +
        '<span class="ds-warning-icon" aria-hidden="true">' + w.icon + '</span>' +
        '<p class="ds-warning-message">' + _esc(w.message) + '</p>' +
        '</div>';
    }).join('');
    return '<div class="ds-result-warnings">' + html + '</div>';
  }

  function _listBlock(title, items, color) {
    if (!items || !items.length) return '';
    var lis = items.map(function (item) {
      // Sprint 14.6.1 — bullet text uses --ds-text so it flips per theme.
      // The leading `›` glyph keeps its semantic colour (the `color` arg —
      // mint for strengths, orange for vocab issues) which already reads
      // on both themes.
      return '<li style="font-size:13px;color:var(--ds-text);margin-bottom:5px;">' +
        '<span style="color:' + color + ';margin-right:6px;">›</span>' + _esc(item) + '</li>';
    }).join('');
    return '<div style="margin-bottom:14px;">' +
      '<p style="font-size:11px;font-weight:700;color:' + color + ';text-transform:uppercase;' +
      'letter-spacing:.06em;margin:0 0 6px;">' + title + '</p>' +
      '<ul style="list-style:none;padding:0;margin:0;">' + lis + '</ul></div>';
  }

  function _grammarIssuesBlock(issues, recs) {
    if (!issues || !issues.length) return '';
    var recMap = {};
    (recs || []).forEach(function (r) { if (r.issue) recMap[r.issue] = r; });
    var lis = issues.map(function (issue) {
      var rec = recMap[issue];
      var link = '';
      if (rec && rec.slug && rec.category) {
        var recHref = _grammarRecHref(rec);
        var recClick = _grammarRecTelemetryAttrs(rec);
        link = ' <a href="' + recHref + '" target="_blank" rel="noopener"' + recClick
          + ' style="font-size:11px;color:#14b8a6;text-decoration:none;white-space:nowrap;">'
          + '→ Học bài: ' + _esc(rec.title) + '</a>';
      }
      // Sprint 14.6.1 — bullet text uses --ds-text (theme-flipping); the
      // `›` glyph keeps its semantic red (#f87171) which is readable on
      // both surfaces.
      return '<li style="font-size:13px;color:var(--ds-text);margin-bottom:5px;">' +
        '<span style="color:#f87171;margin-right:6px;">›</span>' + _esc(issue) + link + '</li>';
    }).join('');
    return '<div style="margin-bottom:14px;">' +
      '<p style="font-size:11px;font-weight:700;color:#f87171;text-transform:uppercase;' +
      'letter-spacing:.06em;margin:0 0 6px;">Lỗi ngữ pháp</p>' +
      '<ul style="list-style:none;padding:0;margin:0;">' + lis + '</ul></div>';
  }

  function _improvedBlock(text) {
    return '<div style="margin-top:16px;background:rgba(20,184,166,0.08);' +
      'border-left:3px solid #14b8a6;border-radius:0 6px 6px 0;padding:12px 14px;">' +
      '<p style="font-size:11px;font-weight:700;color:#14b8a6;text-transform:uppercase;' +
      'letter-spacing:.06em;margin:0 0 7px;">Câu trả lời mẫu Band 7+</p>' +
      '<p style="font-size:13px;line-height:1.7;color:var(--ds-text);margin:0;">' +
      _esc(text) + '</p></div>';
  }

  function _correctionsBlock(corrections) {
    if (!corrections || corrections.length === 0) return '';
    // Sprint 14.6.1 — row background + italic explanation use --ds-*
    // tokens (Sprint 14.1 wired the light-theme overrides). The
    // red ❌ + green ✓ lines stay literal — they're semantic colours
    // that read on both themes (and matched Andy's 2026-05-22 screenshot
    // observation that corrections was the only readable section).
    var rows = corrections.map(function (c) {
      return '<div style="margin-bottom:10px;padding:10px 12px;background:var(--ds-surface);border-radius:8px;">'
        + '<div style="font-size:12px;color:#f87171;margin-bottom:3px;">'
        + '<span style="opacity:0.6;">❌ </span>' + _esc(c.original) + '</div>'
        + '<div style="font-size:12px;color:#4ade80;margin-bottom:4px;">'
        + '<span style="opacity:0.6;">✓ </span>' + _esc(c.corrected) + '</div>'
        + '<div style="font-size:12px;color:var(--ds-muted);font-style:italic;">'
        + _esc(c.explanation) + '</div>'
        + '</div>';
    }).join('');
    return '<div style="margin-bottom:14px;">'
      + '<p style="font-size:11px;font-weight:700;color:#fb923c;text-transform:uppercase;'
      + 'letter-spacing:.06em;margin:0 0 8px;">Sửa lỗi</p>'
      + rows + '</div>';
  }

  function _sampleAnswerBlock(text) {
    return '<div style="margin-top:16px;background:rgba(20,184,166,0.08);'
      + 'border-left:3px solid #14b8a6;border-radius:0 6px 6px 0;padding:12px 14px;">'
      + '<p style="font-size:11px;font-weight:700;color:#14b8a6;text-transform:uppercase;'
      + 'letter-spacing:.06em;margin:0 0 7px;">Bài nói mẫu</p>'
      + '<p style="font-size:13px;line-height:1.7;color:var(--ds-text);margin:0;">'
      + _esc(text) + '</p></div>';
  }

  // Mục 21 — the grader drops the sample/improved answer when it can't ground a
  // version in what the candidate said (or regeneration timed out). Explain WHY
  // instead of showing nothing. NEUTRAL wording (PR #594 review): the status is
  // "low relevance of the GENERATED answer", which is NOT the same as the learner
  // being off-topic — so don't blame their answer.
  function _sampleUnavailableBlock() {
    return '<div style="margin-top:16px;background:rgba(148,163,184,0.10);'
      + 'border-left:3px solid #94a3b8;border-radius:0 6px 6px 0;padding:12px 14px;">'
      + '<p style="font-size:11px;font-weight:700;color:#94a3b8;text-transform:uppercase;'
      + 'letter-spacing:.06em;margin:0 0 7px;">Bài nói mẫu</p>'
      + '<p style="font-size:13px;line-height:1.7;color:var(--ds-text-secondary,#94a3b8);margin:0;">'
      + 'Chưa tạo được mẫu câu trả lời phù hợp cho phần này. '
      + 'Bạn có thể thử lại để nhận mẫu sát với câu trả lời của mình hơn.</p></div>';
  }

  // ── Part 2 flow ───────────────────────────────────────────────────────────────

  // ── TTS helpers ───────────────────────────────────────────────────────────────

  // Ordered preference list: names that match (case-insensitive substring) are tried
  // first. Falls back to the first en-* voice, then whatever the browser defaults to.
  var _TTS_VOICE_PREFS = [
    'samantha',        // macOS / iOS — the most natural built-in English voice
    'karen',           // macOS Australian
    'daniel',          // macOS British
    'google uk english female',
    'google us english',
    'microsoft aria',  // Windows 11
    'microsoft jenny',
    'microsoft guy',
  ];

  var _ttsVoice = null;   // cached after first selection

  function _pickVoice() {
    if (_ttsVoice) return _ttsVoice;
    var voices = window.speechSynthesis.getVoices();
    if (!voices || voices.length === 0) return null;

    // Try preferred voices in order
    for (var pi = 0; pi < _TTS_VOICE_PREFS.length; pi++) {
      var pref = _TTS_VOICE_PREFS[pi];
      for (var vi = 0; vi < voices.length; vi++) {
        if (voices[vi].name.toLowerCase().indexOf(pref) !== -1) {
          _ttsVoice = voices[vi];
          return _ttsVoice;
        }
      }
    }

    // Fallback: first en-GB, then en-US, then any en-*
    var enGB = voices.filter(function (v) { return v.lang === 'en-GB'; });
    var enUS = voices.filter(function (v) { return v.lang === 'en-US'; });
    var enAny = voices.filter(function (v) { return v.lang.indexOf('en') === 0; });
    _ttsVoice = (enGB[0] || enUS[0] || enAny[0]) || null;
    return _ttsVoice;
  }

  // Re-pick if voices load asynchronously (common on Chrome). The listener is
  // bound from init through the Next-owned effect registry so soft navigation
  // cannot leave an old player callback installed.
  function _handleVoicesChanged() { _ttsVoice = null; }

  function _ttsPreprocess(text) {
    return text
      // Part labels → spoken words
      .replace(/\bPart\s*1\b/gi, 'Part one')
      .replace(/\bPart\s*2\b/gi, 'Part two')
      .replace(/\bPart\s*3\b/gi, 'Part three')
      // Common abbreviations that browsers mis-read
      .replace(/\be\.g\./gi, 'for example')
      .replace(/\bi\.e\./gi, 'that is')
      .replace(/\betc\./gi, 'and so on')
      // Trim extra whitespace / newlines → single space (TTS will pause at commas/periods)
      .replace(/\s+/g, ' ')
      .trim();
  }

  function _makeUtterance(text) {
    var utt = new SpeechSynthesisUtterance(_ttsPreprocess(text));
    utt.lang   = 'en-GB';
    utt.rate   = 0.88;    // slightly slower than default feels more examiner-like
    utt.pitch  = 1.0;
    utt.volume = 1.0;
    var v = _pickVoice();
    if (v) utt.voice = v;
    return utt;
  }

  // Speak a single string (cancel any ongoing speech first)
  function _tts(text) {
    if (!window.speechSynthesis) return;
    _cancelSpeech();
    if (!text || !text.trim()) return;
    window.speechSynthesis.speak(_makeUtterance(text));
  }

  // Speak an ordered array of segments with a natural pause between each.
  // pauseMs — gap in milliseconds between segments (default 600 ms).
  function _ttsSequence(segments, pauseMs) {
    if (!window.speechSynthesis) return;
    _cancelSpeech();
    var sequenceGeneration = _browserTtsGeneration;
    if (!segments || segments.length === 0) return;
    pauseMs = pauseMs || 600;

    var filtered = segments.filter(function (s) { return s && s.trim(); });
    if (filtered.length === 0) return;

    var idx = 0;
    function speakNext() {
      if (!_playerActive || sequenceGeneration !== _browserTtsGeneration || idx >= filtered.length) return;
      var utt = _makeUtterance(filtered[idx]);
      idx++;
      if (idx < filtered.length) {
        utt.onend = function () {
          _startManagedTimeout('tts-browser-sequence-delay', speakNext, pauseMs);
        };
      }
      window.speechSynthesis.speak(utt);
    }
    speakNext();
  }

  // ── AI TTS (OpenAI nova voice, falls back to browser TTS) ────────────────────

  var _ttsAudio      = null;   // current HTMLAudioElement for AI TTS playback
  var _ttsAudioUrlKey = null;
  var _ttsAudioUrl    = null;
  var _ttsGeneration = 0;      // incremented on every _ttsAI() call; stale fetches abort
  var _browserTtsGeneration = 0;

  // In-memory TTS audio cache (session-scoped, cleared on page unload).
  // Key: 'q:<questionId>' when available, else 't:<djb2hash>'.
  // Value: Blob (audio/mpeg) — a fresh blob URL is created per play and revoked after.
  var _ttsCache = new Map();

  // Returns a Promise<object> with the auth headers needed for /tts fetch calls.
  // window.api._apiRequest can't be reused here because it calls .json() on the
  // response, but /tts returns audio/mpeg. We build the headers manually instead.
  function _ttsAuthHeaders() {
    var sb = window.getSupabase ? window.getSupabase() : null;
    if (!sb) return Promise.resolve({ 'Content-Type': 'application/json' });
    return sb.auth.getSession().then(function (result) {
      var headers = { 'Content-Type': 'application/json' };
      var token = result.data && result.data.session && result.data.session.access_token;
      if (token) headers['Authorization'] = 'Bearer ' + token;
      return headers;
    }).catch(function () {
      return { 'Content-Type': 'application/json' };
    });
  }

  // /tts body. session_id lets the backend admit a class-assignment session
  // without a Speaking access-code scope; without it any Speaking scope is
  // required.
  function _ttsRequestBody(text, questionId) {
    var body = { text: text, voice: 'nova' };
    if (questionId) body.question_id = questionId;
    if (_sessionId) body.session_id = _sessionId;
    return JSON.stringify(body);
  }

  // Track whether the user has performed a gesture on this document.
  // Browsers block HTMLAudioElement.play() until a gesture occurs.
  // Web Speech API (browser TTS) is not subject to this restriction.
  var _userHasInteracted = false;
  function _markInteracted() { _userHasInteracted = true; }

  // Stop playback before revoking the owned blob URL. Removing `src` first
  // detaches the media element, so a soft navigation cannot leave either a
  // decoder or an object URL alive after the Next bridge is destroyed.
  function _stopAITts() {
    if (_ttsAudio) {
      _ttsAudio.onended = null;   // prevent ghost callbacks after stop
      _ttsAudio.onerror = null;
      _ttsAudio.pause();
      try { _ttsAudio.removeAttribute('src'); } catch (_) {}
      _ttsAudio = null;
    }
    if (_ttsAudioUrlKey) {
      _revokeManagedObjectUrl(_ttsAudioUrlKey, _ttsAudioUrl);
      _ttsAudioUrlKey = null;
      _ttsAudioUrl = null;
    }
  }

  // Cache key: stable per question ID (preferred) or per text content (fallback).
  function _ttsCacheKey(text, questionId) {
    if (questionId) return 'q:' + questionId;
    // djb2-style hash — not cryptographic, just for deduplication
    var h = 5381;
    for (var i = 0; i < text.length; i++) {
      h = ((h << 5) + h) ^ text.charCodeAt(i);
      h = h & h;
    }
    return 't:' + (h >>> 0).toString(16);
  }

  // Play a Blob as audio. Guards against stale generation. Falls back to browser TTS.
  function _playTtsBlob(blob, text, gen) {
    if (!_playerActive || gen !== _ttsGeneration || !blob) return;
    var urlKey = 'tts-single-' + gen;
    var url = _createManagedObjectUrl(urlKey, blob);
    if (!url) return;
    var audio = new Audio(url);
    _ttsAudio = audio;
    _ttsAudioUrlKey = urlKey;
    _ttsAudioUrl = url;
    audio.onended = function () {
      _revokeManagedObjectUrl(urlKey, url);
      _ttsAudioUrlKey = null;
      _ttsAudioUrl = null;
      _ttsAudio = null;
    };
    audio.onerror = function () {
      _revokeManagedObjectUrl(urlKey, url);
      _ttsAudioUrlKey = null;
      _ttsAudioUrl = null;
      _ttsAudio = null;
    };
    audio.play().catch(function (err) {
      if (
        !_playerActive
        || gen !== _ttsGeneration
        || _ttsAudio !== audio
        || _ttsAudioUrlKey !== urlKey
        || _ttsAudioUrl !== url
      ) return;
      _stopAITts();
      console.warn('[tts] play() rejected, falling back to browser TTS:', err);
      _tts(text);
    });
  }

  // Speak text using the backend /tts endpoint (OpenAI nova voice).
  // Checks _ttsCache first — a cache hit skips the API call entirely.
  // Falls back to browser TTS if not yet interacted or if fetch/play fails.
  // questionId: optional — used as cache key; pass _currentQ.id when available.
  function _ttsAI(text, questionId) {
    if (!text || !text.trim()) return;
    _stopAITts();
    _cancelSpeech();

    var gen = ++_ttsGeneration;
    var cacheKey = _ttsCacheKey(text, questionId);
    console.debug('[tts] _ttsAI gen=%d key=%s text="%s"', gen, cacheKey, text.slice(0, 40));

    // No user gesture yet → browser will block Audio.play(); use browser TTS instead.
    if (!_userHasInteracted) {
      _tts(text);
      return;
    }

    // Cache hit → play from stored Blob; no API call needed.
    if (_ttsCache.has(cacheKey)) {
      console.debug('[tts] cache HIT key=%s', cacheKey);
      _playTtsBlob(_ttsCache.get(cacheKey), text, gen);
      return;
    }

    // Cache miss → fetch from backend, cache the Blob, then play.
    var base = window.api && window.api.base ? window.api.base : '';
    _ttsAuthHeaders().then(function (headers) {
      return fetch(base + '/tts', {
        method: 'POST',
        headers: headers,
        body: _ttsRequestBody(text, questionId),
      });
    })
      .then(function (res) {
        if (!res.ok) throw new Error('TTS HTTP ' + res.status);
        return res.blob();
      })
      .then(function (blob) {
        // Stale — a newer _ttsAI() call superseded this one; discard silently.
        if (gen !== _ttsGeneration) {
          console.debug('[tts] gen=%d stale (current=%d), discarding', gen, _ttsGeneration);
          return;
        }
        _ttsCache.set(cacheKey, blob);
        console.debug('[tts] cache SET key=%s (%d bytes)', cacheKey, blob.size);
        _playTtsBlob(blob, text, gen);
      })
      .catch(function (err) {
        if (!_playerActive || gen !== _ttsGeneration) return;
        console.warn('[tts] AI TTS fetch failed, falling back to browser TTS:', err);
        _tts(text);
      });
  }

  // Speak an ordered array of segments via AI TTS with a pause between each.
  // Falls back to _ttsSequence (browser TTS) when not yet safe to play or on error.
  function _ttsAISequence(segments, pauseMs) {
    if (!segments || segments.length === 0) return;
    pauseMs = pauseMs || 650;
    var filtered = segments.filter(function (s) { return s && s.trim(); });
    if (filtered.length === 0) return;

    _stopAITts();
    _cancelSpeech();

    // Bump generation so any in-flight fetch from a previous call knows it is stale.
    var gen = ++_ttsGeneration;
    console.debug('[tts] _ttsAISequence gen=%d segments=%d', gen, filtered.length);

    // No user gesture yet → fall back to browser TTS sequence.
    if (!_userHasInteracted) {
      _ttsSequence(filtered, pauseMs);
      return;
    }

    var base = window.api && window.api.base ? window.api.base : '';
    var idx = 0;
    var usedFallback = false;

    function _fallback(fromIdx) {
      if (usedFallback || !_playerActive || gen !== _ttsGeneration) return;
      usedFallback = true;
      _ttsSequence(filtered.slice(fromIdx), pauseMs);
    }

    function playNext() {
      if (usedFallback || !_playerActive || gen !== _ttsGeneration || idx >= filtered.length) return;
      var seg = filtered[idx];
      var segIdx = idx;   // capture for fallback slice
      idx++;

      _ttsAuthHeaders().then(function (headers) {
        return fetch(base + '/tts', {
          method: 'POST',
          headers: headers,
          body: _ttsRequestBody(seg),
        });
      })
        .then(function (res) {
          if (!res.ok) throw new Error('TTS HTTP ' + res.status);
          return res.blob();
        })
        .then(function (blob) {
          if (usedFallback) return;
          // Stale — a newer TTS call superseded this sequence; discard silently.
          if (gen !== _ttsGeneration) {
            console.debug('[tts] sequence gen=%d stale (current=%d), discarding', gen, _ttsGeneration);
            return;
          }
          var urlKey = 'tts-sequence-' + gen;
          var url = _createManagedObjectUrl(urlKey, blob);
          if (!url) return;
          var audio = new Audio(url);
          _ttsAudio = audio;
          _ttsAudioUrlKey = urlKey;
          _ttsAudioUrl = url;

          audio.onended = function () {
            _revokeManagedObjectUrl(urlKey, url);
            _ttsAudioUrlKey = null;
            _ttsAudioUrl = null;
            _ttsAudio = null;
            if (!usedFallback && gen === _ttsGeneration && idx < filtered.length) {
              _startManagedTimeout('tts-ai-sequence-delay', playNext, pauseMs);
            }
          };
          audio.onerror = function () {
            _revokeManagedObjectUrl(urlKey, url);
            _ttsAudioUrlKey = null;
            _ttsAudioUrl = null;
            _ttsAudio = null;
            _fallback(idx);   // continue remaining from next segment via browser TTS
          };
          console.debug('[tts] sequence playing gen=%d seg=%d', gen, segIdx);
          audio.play().catch(function (err) {
            if (
              usedFallback
              || !_playerActive
              || gen !== _ttsGeneration
              || _ttsAudio !== audio
              || _ttsAudioUrlKey !== urlKey
              || _ttsAudioUrl !== url
            ) return;
            _stopAITts();
            console.warn('[tts] sequence play() rejected, falling back:', err);
            _fallback(segIdx);   // retry this segment and rest via browser TTS
          });
        })
        .catch(function (err) {
          if (!_playerActive || gen !== _ttsGeneration) return;
          console.warn('[tts] AI TTS sequence fetch failed, falling back:', err);
          _fallback(segIdx);
        });
    }

    playNext();
  }

  // ── END AI TTS ────────────────────────────────────────────────────────────────

  // ── Question mode (Visual / Listening) ────────────────────────────────────────
  // Applies to Part 1 & 3 only. Part 2 ignores this toggle entirely.

  function _applyQModeUI() {
    var isListening = (_qMode === 'listening');
    var instruction = isListening
      ? 'Nghe câu hỏi rồi nhấn ghi âm. Nhấn ↺ để nghe lại.'
      : 'Đọc câu hỏi kỹ, sau đó nhấn nút để bắt đầu ghi âm.';
    if (_updateNativeView('prep', {
      modeToggleVisible: false,
      listeningBarVisible: isListening,
      qCardOpacity: isListening ? 0.35 : 1,
      instruction: instruction,
      playLabel: 'Nghe câu hỏi',
      playIsReplay: false,
    })) return;

    // Mode toggle is never useful — all flows force their mode programmatically
    var toggleWrap = $('prep-mode-toggle');
    if (toggleWrap) toggleWrap.style.display = 'none';

    // Toggle button highlight
    var vBtn = $('prep-mode-visual');
    var lBtn = $('prep-mode-listening');
    if (vBtn) {
      vBtn.style.background = isListening ? 'transparent' : 'rgba(20,184,166,0.18)';
      vBtn.style.color      = isListening ? 'rgba(255,255,255,0.4)' : '#14b8a6';
    }
    if (lBtn) {
      lBtn.style.background = isListening ? 'rgba(20,184,166,0.18)' : 'transparent';
      lBtn.style.color      = isListening ? '#14b8a6' : 'rgba(255,255,255,0.4)';
    }

    // Show/hide listening bar
    var listenBar = $('prep-listen-bar');
    if (listenBar) listenBar.style.display = isListening ? '' : 'none';

    // Dim question text in listening mode (UX: listening is the focus)
    var qCard = $('prep-q-card');
    if (qCard) qCard.style.opacity = isListening ? '0.35' : '1';

    // Swap instruction text
    var inst = $('prep-instruction');
    if (inst) {
      inst.textContent = instruction;
    }

    // Reset play button label to default
    var playBtn = $('prep-play-btn');
    if (playBtn) playBtn.textContent = '🔊 Nghe câu hỏi';
  }

  // Called by mode toggle buttons (onclick="PracticeApp.setQMode(...)).
  function _setQMode(mode) {
    _qMode = mode;
    try { sessionStorage.setItem('ielts_qmode', mode); } catch (e) { /* storage not available */ }

    // Switching to visual → stop any playing TTS immediately
    if (mode === 'visual') {
      _stopAITts();
      _cancelSpeech();
    }

    _applyQModeUI();

    // Switching to listening mid-question → play right away (test_full only)
    if (mode === 'listening' && _currentQ && _testMode === 'test_full') {
      _ttsAI(_currentQ.question_text || '', _currentQ.id);
    }
  }

  // Called by the "🔊 Nghe câu hỏi / ↺ Phát lại" button (test_full only).
  function _playQuestion() {
    if (!_currentQ || _testMode !== 'test_full') return;
    if (!_updateNativeView('prep', { playLabel: 'Phát lại', playIsReplay: true })) {
      var btn = $('prep-play-btn');
      if (btn) btn.textContent = '↺ Phát lại';
    }
    _ttsAI(_currentQ.question_text || '', _currentQ.id);
  }

  // Called by the mode-choice screen buttons at session start.
  // Sets mode, persists it, then proceeds to the first question prep screen.
  // Because this is triggered by a user click, _userHasInteracted is already true,
  // so AI TTS will fire immediately when listening mode is chosen.
  function _chooseModeAndStart(mode) {
    _qMode = mode;
    try { sessionStorage.setItem('ielts_qmode', mode); } catch (e) {}
    if (mode === 'visual') {
      _stopAITts();
      _cancelSpeech();
    }
    _applyQModeUI();
    _showPrep();   // _showPrep() auto-plays TTS when _qMode === 'listening'
  }

  // ── END Question mode ─────────────────────────────────────────────────────────

  function _showP2Cue() {
    _clearP2SubmissionRetry();
    var q = _currentQ;
    var topic = _sessionData ? (_sessionData.topic || '') : '';
    var question = q.question_text || '';
    var bullets = q.cue_card_bullets && q.cue_card_bullets.length
      ? q.cue_card_bullets.slice()
      : [];
    var reflection = q.cue_card_reflection || '';
    if (!_updateNativeView('part2', {
      topic: topic,
      question: question,
      bullets: bullets,
      reflection: reflection,
      speakNotes: '',
    })) {
      var topicEl = $('p2a-topic');
      if (topicEl) topicEl.textContent = topic;

      var qEl = $('p2a-question');
      if (qEl) qEl.textContent = question;

      var bulletsEl = $('p2a-bullets');
      if (bulletsEl) {
        bulletsEl.innerHTML = bullets.map(function (b) {
          return '<div class="ds-cue-bullet">' + _esc(b) + '</div>';
        }).join('');
      }

      var reflEl = $('p2a-reflection');
      if (reflEl) reflEl.textContent = reflection;
    }

    showState('p2a');
  }

  var _p2RetryPlaybackUrl = null;
  var _p2RetryQuestionId = null;
  var _p2NotesRevision = 0;
  var _p2SpeakingStartedAt = null;
  var _p2EarlyStopDialogOpen = false;
  var _p2DiscardRequested = false;

  function _clearP2SubmissionRetry() {
    var audio = $('p2a-submit-retry-audio');
    if (audio) {
      try { audio.pause(); } catch (e) {}
      audio.removeAttribute('src');
    }
    if (_p2RetryPlaybackUrl) {
      _revokeManagedObjectUrl('p2-retry-playback', _p2RetryPlaybackUrl);
      _p2RetryPlaybackUrl = null;
    }
    _p2RetryQuestionId = null;
    if (_updateNativeView('part2', {
      retryVisible: false,
      retryMessage: '',
      retryPlaybackUrl: '',
      tooShortMessage: '',
      startVisible: true,
    })) return;
    var wrap = $('p2a-submit-retry');
    var shortEl = typeof document !== 'undefined' ? document.querySelector('[data-p2a-too-short-msg]') : null;
    var start = $('p2a-start-btn');
    if (wrap) wrap.style.display = 'none';
    if (shortEl) { shortEl.textContent = ''; shortEl.style.display = 'none'; }
    if (start) start.style.display = '';
  }

  function _showP2SubmissionRetry(message) {
    // Render the canonical cue first, then replace its start action with the
    // preserved-take recovery actions.
    _showP2Cue();
    _p2RetryQuestionId = _currentQ && (_currentQ.id || _currentQ.question_id);
    var audio = $('p2a-submit-retry-audio');
    if (_recordedBlob) {
      _p2RetryPlaybackUrl = _createManagedObjectUrl('p2-retry-playback', _recordedBlob);
    }
    if (!_updateNativeView('part2', {
      retryVisible: true,
      retryMessage: message,
      retryPlaybackUrl: _p2RetryPlaybackUrl || '',
      startVisible: false,
    })) {
      var wrap = $('p2a-submit-retry');
      var msg = $('p2a-submit-retry-msg');
      var start = $('p2a-start-btn');
      if (msg) msg.textContent = message;
      if (start) start.style.display = 'none';
      if (wrap) wrap.style.display = '';
      if (audio && _p2RetryPlaybackUrl) audio.src = _p2RetryPlaybackUrl;
    }
    showState('p2a');
  }

  function retryP2Submission() {
    if (_roomReadOnly()) return;
    if (!_recordedBlob || !_p2RetryQuestionId) {
      discardP2SubmissionRetry();
      showError('Không còn bản ghi để gửi lại. Hãy ghi âm lại câu trả lời.');
      return;
    }
    if (_roomSendHeldP2Take()) return;
    _startProcessing(_recordedBlob, _p2RetryQuestionId);
  }

  function discardP2SubmissionRetry() {
    if (_roomAskRerecord('part2')) return;
    _clearP2SubmissionRetry();
    _resetRecorder();
    _showP2Cue();
  }
  function _captureP2PrepNotes() {
    var notesEl = typeof $ === 'function' ? $('p2b-notes') : null;
    if (notesEl && typeof notesEl.value === 'string') {
      _updateNativeView('part2', { speakNotes: notesEl.value });
    }
  }
  function startP2Prep() {
    if (_roomReadOnly()) return;
    _clearP2SubmissionRetry();
    _roomView('part2', { tooShort: null });
    _stopAITts();
    _cancelSpeech();

    var question = _currentQ ? (_currentQ.question_text || '') : '';
    _p2NotesRevision++;
    if (!_updateNativeView('part2', {
      prepQuestion: question,
      notesRevision: _p2NotesRevision,
      tooShortMessage: '',
      speakNotes: '',
    })) {
      var qEl = $('p2b-question');
      if (qEl) qEl.textContent = question;
      var notes = $('p2b-notes');
      if (notes) notes.value = '';
      var shortEl = typeof document !== 'undefined' ? document.querySelector('[data-p2a-too-short-msg]') : null;
      if (shortEl) { shortEl.textContent = ''; shortEl.style.display = 'none'; }
    }

    _p2PrepSecsLeft = P2_PREP_SEC;
    _renderP2PrepTimer();
    showState('p2b');

    if (_p2PrepTimerId) {
      _clearManagedEffect('p2-prep-countdown', _p2PrepTimerId, 'interval');
    }
    var nativePlayer = _getNativePlayer();
    if (nativePlayer) {
      _p2PrepTimerId = _startManagedCountdown('p2-prep-countdown', {
        seconds: P2_PREP_SEC,
        onTick: function (remaining) {
          _p2PrepSecsLeft = remaining;
          _renderP2PrepTimer();
        },
        onDone: function () {
          _p2PrepTimerId = null;
          _startP2Speaking();
        },
      });
    } else {
      _p2PrepTimerId = _startManagedInterval('p2-prep-countdown', function () {
        _p2PrepSecsLeft--;
        _renderP2PrepTimer();
        if (_p2PrepSecsLeft <= 0) {
          _clearManagedEffect('p2-prep-countdown', _p2PrepTimerId, 'interval');
          _p2PrepTimerId = null;
          _startP2Speaking();
        }
      }, 1000);
    }
  }

  function _renderP2PrepTimer() {
    var m = Math.floor(_p2PrepSecsLeft / 60);
    var s = _p2PrepSecsLeft % 60;
    var timerText = m + ':' + (s < 10 ? '0' + s : s);
    if (_updateNativeView('part2', {
      prepTimer: timerText,
      prepUrgent: _p2PrepSecsLeft <= 10,
    })) return;
    var el = $('p2b-timer');
    if (!el) return;
    el.textContent = timerText;
    el.dataset.urgent = String(_p2PrepSecsLeft <= 10);
  }

  function startP2SpeakingEarly() {
    _captureP2PrepNotes();
    if (_p2PrepTimerId) {
      _clearManagedEffect('p2-prep-countdown', _p2PrepTimerId, 'interval');
      _p2PrepTimerId = null;
    }
    _startP2Speaking();
  }

  function _handleP2RecordedBlob(blob, elapsed) {
    if (typeof _p2DiscardRequested !== 'undefined' && _p2DiscardRequested) {
      _p2DiscardRequested = false;
      return;
    }
    _recordedBlob = blob;
    if (typeof elapsed === 'number') _elapsedSecs = elapsed;
    _p2SpeakingStartedAt = null;
    _p2EarlyStopDialogOpen = false;
    _p2DiscardRequested = false;
    if (typeof _updateNativeView === 'function') {
      _updateNativeView('part2', {
        speakMinHint: '',
        earlyStopDialogVisible: false,
        earlyStopSpokenText: '',
        earlyStopMinText: '',
      });
    }
    _stopWaveform();
    var questionId = _currentQ && (_currentQ.id || _currentQ.question_id);

    if (_checkRecordedLength()) return;
    if (_roomHoldLostP2Take()) return;

    // Test modes: advance immediately (no grading spinner)
    if (_testMode === 'test_full') {
      // Eager upload — fire and forget; backend finalize handles aggregation
      _submitGradingEager(_sessionId, questionId, _recordedBlob);
      _advanceTestMode();
      return;
    }

    _recordingDirty = true;
    _startProcessing(_recordedBlob, questionId);
  }

  async function _startP2Speaking() {
    if (_roomReadOnly()) return;
    if (typeof window !== 'undefined' && typeof window.__averStopSpeakingVocabHintAudio === 'function') {
      window.__averStopSpeakingVocabHintAudio('p2');
    }
    var generation = _playerGeneration;
    // Part 2 has its own recorder entry point, so clear any previous take even
    // when the native controller owns the device lifecycle.
    _audioChunks = [];
    _recordedBlob = null;
    _recordingDirty = false;
    _elapsedSecs = 0;
    _p2SpeakingStartedAt = null;
    _p2EarlyStopDialogOpen = false;
    _p2DiscardRequested = false;
    var nativeRecorder = _getNativeRecorder();
    if (nativeRecorder) {
      var micBefore = _roomMicBeforeStart();
      try {
        var started = await _roomStarting(function () {
          return nativeRecorder.start({
            // Part 2 owns its 120-second countdown + "Thank you" delay below.
            maxSeconds: 0,
            onRecorded: _handleP2RecordedBlob,
          });
        });
        if (!_playerActive || generation !== _playerGeneration) {
          nativeRecorder.reset();
          return;
        }
        _roomMicSettled(started, micBefore);
        if (started && _roomStartLost(nativeRecorder)) {
          if (!nativeRecorder.isStarting() && typeof window !== 'undefined' && typeof window.__averClearSpeakingVocabHintVeto === 'function') {
            window.__averClearSpeakingVocabHintVeto('p2');
          }
          return;
        }
        if (!started) {
          // A concurrent start is still in charge and should stay silent. Any
          // settled false result otherwise needs a visible recovery path.
          if (!nativeRecorder.isStarting()) {
            if (typeof window !== 'undefined' && typeof window.__averClearSpeakingVocabHintVeto === 'function') {
              window.__averClearSpeakingVocabHintVeto('p2');
            }
            showError('Không thể bắt đầu ghi âm. Hãy kiểm tra microphone rồi thử lại.');
          }
          return;
        }
        _p2SpeakingStartedAt = Date.now();
        _analyser = nativeRecorder.getAnalyser();
      } catch (err) {
        if (!_playerActive || generation !== _playerGeneration) return;
        if (!nativeRecorder.isStarting() && typeof window !== 'undefined' && typeof window.__averClearSpeakingVocabHintVeto === 'function') {
          window.__averClearSpeakingVocabHintVeto('p2');
        }
        _roomMic(_roomMicFromError(err, micBefore));
        // Exam room: a known mic case stays on the preparation screen, whose
        // mic box shows the steps and "Thử lại"; "Bắt đầu nói ngay" starts again.
        if (_roomMicBlocked()) return;
        showError(err && err.message ? err.message : 'Không thể mở microphone.');
        return;
      }
    } else {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      if (typeof window !== 'undefined' && typeof window.__averClearSpeakingVocabHintVeto === 'function') {
        window.__averClearSpeakingVocabHintVeto('p2');
      }
      showError('Trình duyệt không hỗ trợ ghi âm.');
      return;
    }

    if (!_stream || !_stream.active) {
      try {
        _stream = await _roomStarting(function () {
          return navigator.mediaDevices.getUserMedia({ audio: true, video: false });
        });
      } catch (err) {
        if (typeof window !== 'undefined' && typeof window.__averClearSpeakingVocabHintVeto === 'function') {
          window.__averClearSpeakingVocabHintVeto('p2');
        }
        showError('Không thể mở microphone: ' + err.message);
        return;
      }
    }

    try {
      if (!_audioCtx || _audioCtx.state === 'closed') {
        _audioCtx = new (window.AudioContext || window.webkitAudioContext)();
      }
      if (_audioCtx.state === 'suspended') await _roomStarting(function () { return _audioCtx.resume(); });
      var src = _audioCtx.createMediaStreamSource(_stream);
      _analyser = _audioCtx.createAnalyser();
      _analyser.fftSize = 256;
      src.connect(_analyser);
    } catch (_) {
      _analyser = null;
    }

    if (_roomStartLost(null)) return;

    var mimeType = '';
    var candidates = _mimeCandidates();
    for (var i = 0; i < candidates.length; i++) {
      if (MediaRecorder.isTypeSupported(candidates[i])) { mimeType = candidates[i]; break; }
    }

    _audioChunks  = [];
    _recordedBlob = null;
    try {
      _recorder = new MediaRecorder(_stream, mimeType ? { mimeType: mimeType } : {});
    } catch (_) {
      _recorder = new MediaRecorder(_stream);
    }

    _recorder.ondataavailable = function (e) {
      if (e.data && e.data.size > 0) _audioChunks.push(e.data);
    };

    var p2RecordingStartedAt = Date.now();
    _p2SpeakingStartedAt = p2RecordingStartedAt;
    _recorder.onstop = function () {
      var type = (_recorder.mimeType && _recorder.mimeType !== '') ? _recorder.mimeType : 'audio/webm';
      _handleP2RecordedBlob(new Blob(_audioChunks, { type: type }),
        Math.floor((Date.now() - p2RecordingStartedAt) / 1000));
    };

    _recorder.start(250);
    }

    _p2SpeakSecsLeft = P2_SPEAK_SEC;
    _renderP2SpeakTimer();
    if (typeof _renderP2SpeakMinHint === 'function') _renderP2SpeakMinHint();
    if (typeof _captureP2PrepNotes === 'function') _captureP2PrepNotes();
    showState('p2c');
    _startP2Waveform();

    if (_p2SpeakTimerId) {
      _clearManagedEffect('p2-speak-countdown', _p2SpeakTimerId, 'interval');
    }
    var nativePlayer = _getNativePlayer();
    var onSpeakingDone = function () {
      _p2SpeakTimerId = null;
      _p2EarlyStopDialogOpen = false;
      if (typeof _closeP2SpeakOverlays === 'function') _closeP2SpeakOverlays();
      _tts('Thank you.');
      _startManagedTimeout('p2-thank-you-delay', _stopP2SpeakingInternal, 1500);
    };
    if (nativePlayer) {
      _p2SpeakTimerId = _startManagedCountdown('p2-speak-countdown', {
        seconds: P2_SPEAK_SEC,
        onTick: function (remaining) {
          _p2SpeakSecsLeft = remaining;
          _renderP2SpeakTimer();
          if (typeof _renderP2SpeakMinHint === 'function') _renderP2SpeakMinHint();
        },
        onDone: onSpeakingDone,
      });
    } else {
      _p2SpeakTimerId = _startManagedInterval('p2-speak-countdown', function () {
        _p2SpeakSecsLeft--;
        _renderP2SpeakTimer();
        if (typeof _renderP2SpeakMinHint === 'function') _renderP2SpeakMinHint();
        if (_p2SpeakSecsLeft <= 0) {
          _clearManagedEffect('p2-speak-countdown', _p2SpeakTimerId, 'interval');
          onSpeakingDone();
        }
      }, 1000);
    }
  }

  function _renderP2SpeakTimer() {
    var m = Math.floor(_p2SpeakSecsLeft / 60);
    var s = _p2SpeakSecsLeft % 60;
    var timerText = m + ':' + (s < 10 ? '0' + s : s);
    if (_updateNativeView('part2', {
      speakTimer: timerText,
      speakUrgent: _p2SpeakSecsLeft < 30,
    })) return;
    var el = $('p2c-timer');
    if (!el) return;
    el.textContent = timerText;
    el.dataset.urgent = String(_p2SpeakSecsLeft < 30);
  }

  function _renderP2SpeakMinHint() {
    // Practice always counts down; a single-Part test does outside class and mock runs.
    if (_testMode && !_earlyMinSec()) {
      if (typeof _updateNativeView === 'function') _updateNativeView('part2', { speakMinHint: '' });
      return;
    }
    var minSec = MIN_RECORD_SEC[2];
    var spoken = Math.max(0, P2_SPEAK_SEC - _p2SpeakSecsLeft);
    var remaining = minSec - spoken;
    var hint = remaining > 0
      ? 'Nói ít nhất ' + _formatP2Seconds(minSec) + ' để được chấm. Còn ' + remaining + ' giây nữa là đủ.'
      : 'Đã đủ thời gian tối thiểu. Bạn có thể dừng hoặc nói tiếp tới ' + _formatP2Seconds(P2_SPEAK_SEC) + '.';
    if (typeof _updateNativeView === 'function') {
      _updateNativeView('part2', { speakMinHint: hint });
    }
  }

  /** Seconds this take needs, when the page says so ahead of time; 0 when it does not. */
  function _earlyMinSec() {
    var session = _sessionData || {};
    if (_testMode === 'test_full' || session.sitting_id || session.class_assignment_item_id) return 0;
    return MIN_RECORD_SEC[session.part] || 0;
  }

  function _recordingMinHint() {
    var minSec = _earlyMinSec();
    if (!minSec) return '';
    return _elapsedSecs < minSec
      ? 'Nói ít nhất ' + _formatP2Seconds(minSec) + ' để được chấm. Còn ' + (minSec - _elapsedSecs) + ' giây nữa là đủ.'
      : 'Đã đủ thời gian tối thiểu. Bạn có thể dừng hoặc nói tiếp.';
  }

  function _formatP2Seconds(totalSeconds) {
    var secs = Math.max(0, Math.floor(Number(totalSeconds) || 0));
    var mins = Math.floor(secs / 60);
    var rem = secs % 60;
    if (mins > 0 && rem > 0) return mins + ' phút ' + (rem < 10 ? '0' + rem : rem) + ' giây';
    if (mins > 0) return mins + ' phút';
    return rem + ' giây';
  }

  function _closeP2SpeakOverlays() {
    _p2EarlyStopDialogOpen = false;
    if (typeof _updateNativeView === 'function') {
      _updateNativeView('part2', {
        speakMinHint: '',
        earlyStopDialogVisible: false,
        earlyStopSpokenText: '',
        earlyStopMinText: '',
      });
    }
  }

  function stopP2SpeakingEarly() {
    if (!_testMode) {
      var minSec = MIN_RECORD_SEC[2];
      var spoken = _getP2SpokenSeconds();
      if (spoken < minSec && typeof _updateNativeView === 'function') {
        if (_updateNativeView('part2', {
          earlyStopDialogVisible: true,
          earlyStopSpokenText: _formatP2Seconds(spoken),
          earlyStopMinText: _formatP2Seconds(minSec),
        })) {
          _p2EarlyStopDialogOpen = true;
          return;
        }
      }
    }
    _stopP2SpeakingNow();
  }

  function _getP2SpokenSeconds() {
    var nativeRecorder = typeof _getNativeRecorder === 'function' ? _getNativeRecorder() : null;
    if (nativeRecorder && typeof nativeRecorder.getElapsed === 'function') {
      return Math.max(0, Number(nativeRecorder.getElapsed()) || 0);
    }
    if (typeof _p2SpeakingStartedAt !== 'undefined' && _p2SpeakingStartedAt !== null) {
      return Math.max(0, Math.floor((Date.now() - _p2SpeakingStartedAt) / 1000));
    }
    return Math.max(0, P2_SPEAK_SEC - _p2SpeakSecsLeft);
  }

  function _stopP2SpeakingNow() {
    if (_p2SpeakTimerId) {
      _clearManagedEffect('p2-speak-countdown', _p2SpeakTimerId, 'interval');
      _p2SpeakTimerId = null;
    }
    _clearManagedEffect('p2-thank-you-delay', null, 'timeout');
    _p2EarlyStopDialogOpen = false;
    if (typeof _updateNativeView === 'function') {
      _updateNativeView('part2', {
        speakMinHint: '',
        earlyStopDialogVisible: false,
        earlyStopSpokenText: '',
        earlyStopMinText: '',
      });
    }
    _stopP2SpeakingInternal();
  }

  function _discardP2SpeakingEarly() {
    if (_p2SpeakTimerId) {
      _clearManagedEffect('p2-speak-countdown', _p2SpeakTimerId, 'interval');
      _p2SpeakTimerId = null;
    }
    _clearManagedEffect('p2-thank-you-delay', null, 'timeout');
    _p2SpeakingStartedAt = null;
    _p2EarlyStopDialogOpen = false;
    _p2DiscardRequested = true;
    _closeP2SpeakOverlays();
    // The cue card says one thing: an older too-short reason is not about this take.
    _roomView('part2', { tooShort: null });
    _resetRecorder();
    _clearP2SubmissionRetry();
    _showP2Cue();
    showState('p2a');
  }

  function confirmP2EarlyStop(stopNow) {
    if (!_p2EarlyStopDialogOpen) {
      if (stopNow !== true && typeof _updateNativeView === 'function') {
        _updateNativeView('part2', {
          earlyStopDialogVisible: false,
          earlyStopSpokenText: '',
          earlyStopMinText: '',
        });
      }
      return;
    }
    _p2EarlyStopDialogOpen = false;
    if (stopNow !== true) {
      if (typeof _updateNativeView === 'function') {
        _updateNativeView('part2', {
          earlyStopDialogVisible: false,
          earlyStopSpokenText: '',
          earlyStopMinText: '',
        });
      }
      return;
    }
    _discardP2SpeakingEarly();
  }

  function _stopP2SpeakingInternal() {
    _stopWaveform();
    var nativeRecorder = _getNativeRecorder();
    if (nativeRecorder) {
      if (!nativeRecorder.stop()) {
        _releaseRecorderResources();
        showError('Không dừng được ghi âm. Hãy thử lại phần nói này.');
      }
      return;
    }
    if (_recorder && _recorder.state !== 'inactive') {
      try {
        _recorder.stop();
        // onstop → _startProcessing
      } catch (_) {
        _releaseRecorderResources();
        showError('Không dừng được ghi âm. Hãy thử lại phần nói này.');
      }
    }
  }

  function _startP2Waveform() {
    _startRoomLevel();
    var canvas = $('p2c-canvas');
    if (!canvas || !_analyser) return;
    var ctx = canvas.getContext('2d');
    var buf = new Uint8Array(_analyser.frequencyBinCount);

    function draw() {
      _waveAnimId = requestAnimationFrame(draw);
      _analyser.getByteTimeDomainData(buf);
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      ctx.beginPath();
      ctx.strokeStyle = 'rgba(20,184,166,0.85)';
      ctx.lineWidth   = 2;
      var sliceW = canvas.width / buf.length;
      var x = 0;
      for (var i = 0; i < buf.length; i++) {
        var v = buf[i] / 128.0;
        var y = (v * canvas.height) / 2;
        if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
        x += sliceW;
      }
      ctx.lineTo(canvas.width, canvas.height / 2);
      ctx.stroke();
    }
    draw();
  }

  // ── Test Mode logic ───────────────────────────────────────────────────────────

  // Fire a single grading request immediately (eager upload for test_full).
  // Returns a Promise that resolves/rejects when the upload completes.
  function _submitGradingEager(sessionId, questionId, blob, opts) {
    var generation = _playerGeneration;
    var submitOpts = Object.assign({}, opts || {});
    if (!submitOpts.priorResponseId) {
      submitOpts.priorResponseId = _knownResponseId(questionId);
    }
    var submitKey = String(sessionId) + '\u0000' + String(questionId);
    if (_testMode === 'test_full' && !_ftSubmitKeys[submitKey]) {
      _ftSubmitKeys[submitKey] = true;
      _ftSubmitTotal++;
    }
    var nativeFullTest = _testMode === 'test_full' ? _getNativeFullTest() : null;
    var operation = nativeFullTest
      ? nativeFullTest.submitAnswer({
          sessionId: sessionId,
          questionId: questionId,
          blob: blob,
          priorResponseId: submitOpts.priorResponseId,
          part: _sessionData && _sessionData.part != null ? _sessionData.part : null,
        })
      : _submitResponseTransport(sessionId, questionId, blob, submitOpts);
    var tracked = operation
      .then(function (result) {
        if (!_playerActive || generation !== _playerGeneration) return result;
        if (_testMode === 'test_full' && _ftSubmitFailureKeys[submitKey]) {
          delete _ftSubmitFailureKeys[submitKey];
          var failureIndex = _ftSubmitFailures.indexOf(questionId);
          if (failureIndex !== -1) _ftSubmitFailures.splice(failureIndex, 1);
        }
        return result;
      })
      .catch(function (err) {
        if (!_playerActive || generation !== _playerGeneration) return;
        // B1: don't just warn — in a Full Test a failed upload means this
        // answer never reaches the server aggregate. Record it so the
        // completion screen can tell the user, instead of it vanishing silently.
        console.warn('[practice] eager grading failed for q', questionId, err);
        if (_testMode === 'test_full') {
          var failureKey = String(sessionId) + '\u0000' + String(questionId);
          if (!_ftSubmitFailureKeys[failureKey]) {
            _ftSubmitFailureKeys[failureKey] = true;
            // Preserve the historical array contract: consumers receive raw
            // question ids; the separate map owns session-aware deduplication.
            _ftSubmitFailures.push(questionId);
          }
          // This upload can reject AFTER the completion screen is already shown
          // (the final Part 3 answer starts uploading, then _fireAndForget…
          // renders immediately). Re-render the notice so the warning actually
          // appears — otherwise the dropped answer stays silent. Idempotent, and
          // a no-op while #state-completion is still hidden mid-test.
          _renderSubmitFailureNotice();
        }
        // NUỐT LỖI LÀ CHỦ ĐÍCH cho Full Test: ở đó màn hoàn thành đã hiện và
        // cảnh báo được vẽ riêng. Nhưng phiếu làm bài DỰA VÀO promise này để
        // quyết định ô có "đã lưu" hay không — nuốt ở đó nghĩa là ô hỏng vẫn
        // xanh, học viên bấm Nộp và mất câu trả lời mà không biết.
        if (submitOpts.rethrow) throw err;
      });
    if (_testMode === 'test_full' && !nativeFullTest) {
      _ftLegacyPending[submitKey] = tracked;
      void tracked.finally(function () {
        if (_ftLegacyPending[submitKey] === tracked) delete _ftLegacyPending[submitKey];
      }).catch(function () {});
    }
    return tracked;
  }

  function _restoreFtReturn() {
    var back = _ftReRecordReturn;
    _ftReRecordActive = false;
    _ftReRecordReturn = null;
    _ftReRecordQueue = [];
    if (back) {
      _sessionId = back.sessionId;
      _sessionData = back.sessionData;
      _questions = back.questions;
      _currentIdx = back.currentIdx;
      _currentQ = back.currentQ;
      _ftCurrentPart = back.ftCurrentPart;
    }
    return back;
  }

  function _advanceTestMode() {
    if (_ftReRecordActive) {
      if (_ftReRecordQueue.length > 0) {
        _openNextReRecordTarget();
        return;
      }
      _restoreFtReturn();
      _fireAndForgetFullTestGrading();
      return;
    }

    var isLastQ = (_currentIdx >= _questions.length - 1);

    if (!isLastQ) {
      // More questions in this part — go to next
      _currentIdx++;
      _showPrep();
      return;
    }

    // Last question in this part
    if (_testMode === 'test_part') {
      // Every answer was graded + persisted before we got here (awaited
      // practice path) — hand straight off to the canonical result page.
      _finishTestAndShowResults();
    } else {
      // Full Test: do NOT grade between parts — go directly to next part
      var nextPart = _ftCurrentPart + 1;
      if (nextPart > 3) {
        // All parts done — fire grading in background, show completion screen immediately
        _fireAndForgetFullTestGrading();
      } else {
        // Transition directly to next part, no break screen, no mid-test grading
        _startNextPartInFullTest(nextPart);
      }
    }
  }

  // ── A5: reporting Speaking back to the mock sitting ─────────────────
  //
  // This call used to be fire-and-forget inside a swallowed .catch(). If it
  // failed, the sitting stayed `speaking_pending` FOREVER: _reconcile_terminal
  // never ran, no review row was created, the result was never released, and
  // nobody — student or admin — had any way to fix it. The speaking work itself
  // was fine; only the last hop was lost.
  //
  // Now: retry, and persist the debt so a reload finishes the job. The admin
  // also has POST /admin/mock-exams/sittings/{id}/record-speaking as the
  // last-resort unstick.
  // The queue itself lives in speaking-debt.js — practice.js is loaded only by
  // the practice pages, so a student who closed the completion tab and came
  // back through Home or the mock-exam page would never have settled the debt
  // (Codex review, PR #847). These thin wrappers keep the call sites here
  // unchanged and degrade to no-ops if the shared script is ever missing.
  var _currentUserId = null;

  function _reportSpeakingToSitting(sittingId, ids) {
    if (!window.SpeakingDebt) return Promise.resolve();
    return window.SpeakingDebt.report(sittingId, ids, 0, _currentUserId);
  }

  function _retryOwedSpeakingReport() {
    if (window.SpeakingDebt) window.SpeakingDebt.retryAll();
  }

  var _DEFINITIVE_SPEAKING_RETRY_CODES = {
    credits_exhausted: true,
    no_entitlement: true,
    class_archived: true,
    access_lost: true,
    submission_forbidden: true,
    session_unavailable: true,
    auth_required: true,
    session_expired: true,
    rate_limited: true,
  };
  var FT_COMPLETENESS_DELAYS_MS = [5000, 10000, 15000, 15000, 15000];

  function _cacheFtPart(sessionId, sessionData, questions) {
    if (!sessionId || !sessionData || !Array.isArray(questions)) return;
    var saved = Object.assign({}, sessionData);
    if (!saved.mode) saved.mode = 'test_full';
    _ftPartCache[sessionId] = { sessionData: saved, questions: questions.slice() };
  }

  function _questionIdOf(q) {
    return q ? String(q.id || q.question_id || '').trim() : '';
  }

  function _confirmedIdsFromSession(sessionData) {
    var ids = {};
    var rows = ((sessionData && sessionData.responses) || []).concat(
      (sessionData && sessionData.response_receipts) || []
    );
    for (var i = 0; i < rows.length; i++) {
      var r = rows[i];
      if (r && r.id && r.question_id) ids[String(r.question_id).trim()] = true;
    }
    return ids;
  }

  function _rejectedReasonText(code) {
    if (code === 'no_answer') return 'không nghe được tiếng nói';
    if (code === 'audio_too_short') return 'bản ghi quá ngắn';
    if (code === 'missing_response') return 'chưa có bản ghi';
    return 'cần ghi lại';
  }

  function _formatRejectedItem(item) {
    var cached = _ftPartCache[item.sessionId];
    var part = item.part != null ? item.part : (cached && cached.sessionData ? cached.sessionData.part : null);
    var qNum = null;
    if (cached && Array.isArray(cached.questions)) {
      for (var i = 0; i < cached.questions.length; i++) {
        if (_questionIdOf(cached.questions[i]) === String(item.questionId || '').trim()) {
          qNum = i + 1;
          break;
        }
      }
    }
    var prefix = part != null
      ? (qNum != null ? 'Part ' + part + ', câu ' + qNum : 'Part ' + part)
      : (qNum != null ? 'Câu ' + qNum : 'Câu trả lời');
    return prefix + ': ' + _rejectedReasonText(item.code);
  }

  var _ftCompletenessTimer = null;
  var _ftCompletenessCancel = null;
  var FT_COMPLETENESS_GET_TIMEOUT_MS = 15000;
  var _ftCompletenessGetTimer = null;
  var _ftCompletenessGetCancel = null;

  function _cancelFtCompletenessGet() {
    var hadTimer = _ftCompletenessGetTimer !== null;
    if (hadTimer) {
      _clearManagedEffect('ft-completeness-get', _ftCompletenessGetTimer, 'timeout');
      _ftCompletenessGetTimer = null;
    }
    if (typeof _ftCompletenessGetCancel === 'function') {
      var cancel = _ftCompletenessGetCancel;
      _ftCompletenessGetCancel = null;
      cancel();
    }
  }

  function _cancelFtCompletenessWait() {
    var hadWait = _ftCompletenessTimer !== null || _ftCompletenessCancel !== null;
    if (hadWait) {
      _clearManagedEffect('ft-completeness-poll', _ftCompletenessTimer, 'timeout');
      _ftCompletenessTimer = null;
    }
    if (typeof _ftCompletenessCancel === 'function') {
      var done = _ftCompletenessCancel;
      _ftCompletenessCancel = null;
      done();
    }
    _cancelFtCompletenessGet();
  }

  function _waitMs(ms) {
    _cancelFtCompletenessWait();
    return new Promise(function (resolve) {
      var settled = false;
      function finish() {
        if (settled) return;
        settled = true;
        _ftCompletenessTimer = null;
        _ftCompletenessCancel = null;
        resolve();
      }
      _ftCompletenessCancel = finish;
      var handle = _startManagedTimeout('ft-completeness-poll', finish, ms);
      if (!settled) _ftCompletenessTimer = handle;
    });
  }

  function _completenessGetTimeoutMs() {
    var override = (typeof window !== 'undefined' && window.__FT_COMPLETENESS_GET_TIMEOUT_MS);
    return (typeof override === 'number' && isFinite(override) && override > 0)
      ? override
      : FT_COMPLETENESS_GET_TIMEOUT_MS;
  }

  function _ftGetWithTimeout(path, generation) {
    _cancelFtCompletenessGet();
    if (!_playerActive || generation !== _playerGeneration) {
      return Promise.reject(_playerInactiveError());
    }
    var timeoutMs = _completenessGetTimeoutMs();
    var controller = (typeof AbortController === 'function') ? new AbortController() : null;
    return new Promise(function (resolve, reject) {
      var settled = false;
      function cleanup() {
        var timer = _ftCompletenessGetTimer;
        _ftCompletenessGetTimer = null;
        if (timer !== null) {
          _clearManagedEffect('ft-completeness-get', timer, 'timeout');
        }
        _ftCompletenessGetCancel = null;
      }
      function finishResolve(value) {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(value);
      }
      function finishReject(err) {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      }
      _ftCompletenessGetCancel = function () {
        if (controller) {
          try { controller.abort(); } catch (_) {}
        }
        finishReject(_playerInactiveError());
      };
      var handle = _startManagedTimeout('ft-completeness-get', function () {
        if (controller) {
          try { controller.abort(); } catch (_) {}
        }
        var timeoutErr = new Error('Timeout');
        timeoutErr.name = 'TimeoutError';
        timeoutErr.code = 'timeout';
        finishReject(timeoutErr);
      }, timeoutMs);
      if (!settled) _ftCompletenessGetTimer = handle;
      var req;
      try {
        req = (controller && typeof window.api.getWith === 'function')
          ? window.api.getWith(path, null, { signal: controller.signal })
          : window.api.get(path);
      } catch (syncErr) {
        finishReject(syncErr);
        return;
      }
      Promise.resolve(req).then(finishResolve, finishReject);
    });
  }

  function _completenessDelays() {
    var override = (typeof window !== 'undefined' && window.__FT_COMPLETENESS_DELAYS_MS);
    return Array.isArray(override) ? override : FT_COMPLETENESS_DELAYS_MS;
  }

  function _reportMockReRecordBeacon(sessionId, questionId, part) {
    if (!_sittingId) return;
    try {
      var aver = window.aver;
      if (!aver || typeof aver.reportError !== 'function') return;
      aver.reportError('speaking_fulltest_rerecord', {
        type: 'speaking_fulltest_rerecord',
        part: part != null ? part : null,
        sitting: true,
      }, {
        dedupeKey: 'speaking_fulltest_rerecord:' + String(sessionId) + ':' + String(questionId),
      });
    } catch (e) { /* telemetry must never break re-recording */ }
  }

  async function _drainControllerPending(nativeFullTest) {
    while (nativeFullTest && nativeFullTest.pending && nativeFullTest.pending.size) {
      var inflight = [];
      nativeFullTest.pending.forEach(function (entry) { inflight.push(entry.promise); });
      await Promise.allSettled(inflight);
    }
  }

  function _trackedKeysFromController(nativeFullTest) {
    var map = {};
    var snap = nativeFullTest.getSnapshot();
    (snap.failures || []).forEach(function (f) { map[f.sessionId + '\u0000' + f.questionId] = 'retryable'; });
    (snap.rejected || []).forEach(function (r) { map[r.sessionId + '\u0000' + r.questionId] = 'rejected'; });
    if (nativeFullTest.pending && typeof nativeFullTest.pending.forEach === 'function') {
      nativeFullTest.pending.forEach(function (_v, k) { map[k] = 'pending'; });
    }
    return map;
  }

  function _playerInactiveError() {
    var err = new Error('Phiên làm bài đã dừng.');
    err.code = 'player_inactive';
    return err;
  }

  async function _checkFullTestCompleteness(sessionIds, nativeFullTest, generation) {
    var ids = (sessionIds || []).filter(Boolean);
    if (!ids.length) return true;
    var delays = _completenessDelays();
    var sessionsToCheck = ids.slice();

    for (var attempt = 0; attempt <= delays.length; attempt++) {
      if (!_playerActive || generation !== _playerGeneration) throw _playerInactiveError();
      var missing = [];
      var nextToCheck = [];

      for (var i = 0; i < sessionsToCheck.length; i++) {
        var sid = sessionsToCheck[i];
        var sess;
        try {
          sess = await _ftGetWithTimeout('/sessions/' + encodeURIComponent(sid), generation);
        } catch (err) {
          if (!_playerActive || generation !== _playerGeneration) throw _playerInactiveError();
          var getErr = new Error('Chưa kiểm tra được đủ câu trả lời. Hãy thử lại.');
          getErr.code = 'response_lookup_failed';
          getErr.cause = err;
          throw getErr;
        }
        if (!_playerActive || generation !== _playerGeneration) throw _playerInactiveError();
        // C4 (L1): skip any session that has left in_progress and clear stale rejected entries for it.
        var status = sess && sess.status ? String(sess.status).trim() : '';
        if (status && status !== 'in_progress') {
          if (typeof nativeFullTest.clearRejectedForSession === 'function') {
            nativeFullTest.clearRejectedForSession(sid);
          }
          continue;
        }
        if (sess && sess.response_lookup_failed === true) {
          var lookupErr = new Error('Chưa kiểm tra được đủ câu trả lời. Hãy thử lại.');
          lookupErr.code = 'response_lookup_failed';
          throw lookupErr;
        }
        var cached = _ftPartCache[sid];
        var qs = cached && Array.isArray(cached.questions) && cached.questions.length ? cached.questions : null;
        if (!qs) {
          try {
            qs = await _ftGetWithTimeout('/sessions/' + encodeURIComponent(sid) + '/questions', generation);
          } catch (err) {
            if (!_playerActive || generation !== _playerGeneration) throw _playerInactiveError();
            var qGetErr = new Error('Chưa kiểm tra được đủ câu trả lời. Hãy thử lại.');
            qGetErr.code = 'question_lookup_failed';
            qGetErr.cause = err;
            throw qGetErr;
          }
          if (!_playerActive || generation !== _playerGeneration) throw _playerInactiveError();
          if (!Array.isArray(qs) || !qs.length) {
            var qErr = new Error('Chưa kiểm tra được đủ câu trả lời. Hãy thử lại.');
            qErr.code = 'question_lookup_failed';
            throw qErr;
          }
          var partMax = FULL_TEST_Q_COUNT[sess && sess.part] || qs.length;
          qs = qs.slice(0, partMax);
        }
        _cacheFtPart(sid, sess || (cached && cached.sessionData) || {}, qs);

        var confirmed = _confirmedIdsFromSession(sess);
        // M1: mark every server-confirmed receipt and drop any stale rejected entry for it.
        if (typeof nativeFullTest.markServerConfirmed === 'function') {
          nativeFullTest.markServerConfirmed(sid, Object.keys(confirmed));
        }
        var localConfirmed = nativeFullTest.confirmedQuestionIds(sid);
        for (var c = 0; c < localConfirmed.length; c++) confirmed[localConfirmed[c]] = true;
        var tracked = _trackedKeysFromController(nativeFullTest);

        var sessMissing = false;
        for (var q = 0; q < qs.length; q++) {
          var qid = _questionIdOf(qs[q]);
          if (!qid || confirmed[qid]) continue;
          if (tracked[sid + '\u0000' + qid]) continue;
          sessMissing = true;
          missing.push({
            sessionId: sid,
            questionId: qid,
            part: (sess && sess.part != null) ? sess.part : (cached && cached.sessionData ? cached.sessionData.part : null),
            code: 'missing_response',
          });
        }
        if (sessMissing) nextToCheck.push(sid);
      }

      if (!missing.length) return true;
      if (attempt >= delays.length) {
        if (typeof nativeFullTest.replaceRejected === 'function') {
          nativeFullTest.replaceRejected(missing);
        }
        var snapAfter = nativeFullTest.getSnapshot();
        var rejErr = new Error('Còn câu cần ghi lại trước khi chốt bài.');
        rejErr.code = 'answers_rejected';
        rejErr.rejected = snapAfter.rejected || missing;
        throw rejErr;
      }
      sessionsToCheck = nextToCheck;
      _setFullTestCompletionPhase('sending');
      await _waitMs(delays[attempt]);
      if (!_playerActive || generation !== _playerGeneration) throw _playerInactiveError();
    }
    return true;
  }

  async function _openNextReRecordTarget() {
    var generation = _playerGeneration;
    var target = _ftReRecordQueue.shift();
    if (!target) {
      _restoreFtReturn();
      _fireAndForgetFullTestGrading();
      return;
    }
    try {
      var cached = _ftPartCache[target.sessionId];
      if (!cached || !Array.isArray(cached.questions) || !cached.questions.length) {
        showState('loading');
        var sess = await _ftGetWithTimeout('/sessions/' + encodeURIComponent(target.sessionId), generation);
        if (!_playerActive || generation !== _playerGeneration) return;
        var qs = await _ftGetWithTimeout('/sessions/' + encodeURIComponent(target.sessionId) + '/questions', generation);
        if (!_playerActive || generation !== _playerGeneration) return;
        var partMax = FULL_TEST_Q_COUNT[sess && sess.part] || (qs ? qs.length : 0);
        _cacheFtPart(target.sessionId, sess, (qs || []).slice(0, partMax));
        cached = _ftPartCache[target.sessionId];
      }
      var idx = -1;
      for (var i = 0; i < cached.questions.length; i++) {
        if (_questionIdOf(cached.questions[i]) === String(target.questionId || '').trim()) {
          idx = i;
          break;
        }
      }
      if (idx === -1) {
        throw new Error('Không tìm thấy câu hỏi cần ghi lại. Hãy thử lại.');
      }
      // C5: swap all 6 fields together without cutting _ftAllSessionIds or changing the URL.
      _sessionId = target.sessionId;
      _sessionData = cached.sessionData;
      _questions = cached.questions;
      _currentIdx = idx;
      _currentQ = cached.questions[idx];
      _ftCurrentPart = target.part != null ? target.part : cached.sessionData.part;
      _reportMockReRecordBeacon(_sessionId, _questionIdOf(_currentQ), _ftCurrentPart);
      _showPrep();
    } catch (err) {
      if (!_playerActive || generation !== _playerGeneration) return;
      _ftReRecordQueue.unshift(target);
      _restoreFtReturn();
      showState('completion');
      _setFullTestCompletionPhase('error', err);
    }
  }

  async function reRecordRejectedAnswer() {
    if (_roomReadOnly()) return;
    if (_ftReRecordChecking) return;
    var nativeFullTest = _getNativeFullTest();
    if (!nativeFullTest) return;
    var generation = _playerGeneration;
    var snap = nativeFullTest.getSnapshot();
    var initialRejected = Array.isArray(snap.rejected) ? snap.rejected : [];
    if (!initialRejected.length) return;
    // M1: re-check server receipts for rejected sessions before forcing a re-record.
    var seenSessions = {};
    var uniqueSessions = [];
    for (var s = 0; s < initialRejected.length; s++) {
      var rSid = initialRejected[s] && initialRejected[s].sessionId;
      if (rSid && !seenSessions[rSid]) {
        seenSessions[rSid] = true;
        uniqueSessions.push(rSid);
      }
    }
    _ftReRecordChecking = true;
    try {
      for (var u = 0; u < uniqueSessions.length; u++) {
        var checkSid = uniqueSessions[u];
        var sess = await _ftGetWithTimeout('/sessions/' + encodeURIComponent(checkSid), generation);
        if (!_playerActive || generation !== _playerGeneration) return;
        var st = sess && sess.status ? String(sess.status).trim() : '';
        if (st && st !== 'in_progress') {
          if (typeof nativeFullTest.clearRejectedForSession === 'function') {
            nativeFullTest.clearRejectedForSession(checkSid);
          }
          continue;
        }
        if (sess && sess.response_lookup_failed === true) {
          var lErr = new Error('Chưa kiểm tra được đủ câu trả lời. Hãy thử lại.');
          lErr.code = 'response_lookup_failed';
          throw lErr;
        }
        var confirmed = _confirmedIdsFromSession(sess);
        if (typeof nativeFullTest.markServerConfirmed === 'function') {
          nativeFullTest.markServerConfirmed(checkSid, Object.keys(confirmed));
        }
      }
    } catch (err) {
      if (!_playerActive || generation !== _playerGeneration) return;
      showState('completion');
      _setFullTestCompletionPhase('error', err);
      return;
    } finally {
      if (generation === _playerGeneration) _ftReRecordChecking = false;
    }
    if (!_playerActive || generation !== _playerGeneration) return;
    var rejected = Array.isArray(nativeFullTest.getSnapshot().rejected)
      ? nativeFullTest.getSnapshot().rejected
      : [];
    if (!rejected.length) {
      return _fireAndForgetFullTestGrading();
    }
    if (!_ftReRecordActive) {
      _ftReRecordReturn = {
        sessionId: _sessionId,
        sessionData: _sessionData,
        questions: _questions,
        currentIdx: _currentIdx,
        currentQ: _currentQ,
        ftCurrentPart: _ftCurrentPart,
      };
    }
    _ftReRecordActive = true;
    _ftReRecordQueue = rejected.slice();
    return _openNextReRecordTarget();
  }

  // Called when the last Part 3 question is submitted in test_full mode.
  // Calls the backend finalize endpoint — server handles all aggregation.
  // Browser is free to close immediately after this returns.
  function _fireAndForgetFullTestGrading() {
    var generation = _playerGeneration;
    _releaseRecorderResources();
    // Show completion screen immediately — no waiting
    showState('completion');
    _renderSubmitFailureNotice();

    // Tell backend to finalize: it marks sessions 'submitted', then polls DB until
    // all eager-upload grading requests complete, then aggregates band scores.
    var p1 = _ftAllSessionIds[0] || _sessionId;
    var p2 = _ftAllSessionIds[1] || null;
    var p3 = _ftAllSessionIds[2] || null;
    var sittingId = _sittingId;

    var body = { p1_id: p1 };
    if (p2) body.p2_id = p2;
    if (p3) body.p3_id = p3;

    var nativeFullTest = _getNativeFullTest();
    if (nativeFullTest) {
      var chainIds = [p1, p2, p3].filter(Boolean);
      nativeFullTest.replaceChain(chainIds);
      _setFullTestCompletionPhase('sending');
      return _drainControllerPending(nativeFullTest)
        .then(function () {
          return _checkFullTestCompleteness(chainIds, nativeFullTest, generation);
        })
        .then(function () {
          return nativeFullTest.finalizeFullTest();
        })
        .then(function () {
          return _onFullTestFinalizeAccepted(
            p1, p2, p3, sittingId,
            _playerActive && generation === _playerGeneration,
            nativeFullTest,
          );
        })
        .catch(function (err) {
          if (err && err.code === 'player_inactive') return;
          if (!_playerActive || generation !== _playerGeneration) return;
          console.warn('[practice] native full-test finalize paused:', err);
          _setFullTestCompletionPhase('error', err);
        });
    }

    // Legacy transport does not own retry blobs. Wait for every admitted eager
    // upload before finalizing, so "accepted" can never outrun a late failure.
    var pendingLegacy = Object.keys(_ftLegacyPending).map(function (key) {
      return _ftLegacyPending[key];
    });
    _setFullTestCompletionPhase('sending');
    return Promise.allSettled(pendingLegacy)
      .then(function () {
        if (_ftSubmitFailures.length) {
          _renderSubmitFailureNotice();
          _setFullTestCompletionPhase('legacy-upload-error');
          return null;
        }
        // Preserve the chain and completion screen on an expired token.
        return window.api.postWith(
          '/sessions/finalize-full-test', body, {}, { noRedirect: true }
        );
      })
      .then(function () {
        if (_ftSubmitFailures.length) return;
        // Spike-2 fix (review #748): clear the persisted chain only AFTER
        // the backend ACCEPTED finalize. Clearing before the call meant a
        // failed finalize (network/5xx — the catch below deliberately keeps
        // sessions in_progress for retry) lost the only persisted copy: a
        // Part-3 refresh would rebuild the chain as [p3] and the retried
        // finalize would aggregate WITHOUT Part 1/2.
        return _onFullTestFinalizeAccepted(
          p1, p2, p3, sittingId,
          _playerActive && generation === _playerGeneration,
        );
      })
      .catch(function (err) {
        if (!_playerActive || generation !== _playerGeneration) return;
        console.warn('[practice] finalize-full-test failed (non-fatal):', err);
        _setFullTestCompletionPhase('error', err);
      });
  }

  function _onFullTestFinalizeAccepted(
    p1, p2, p3, sittingId, renderUI, acceptedController
  ) {
    // Never look up the controller again after an async finalize. The route may
    // have remounted and installed a newer Full Test while the accepted request
    // was settling; only the controller captured by that request may clear.
    if (acceptedController) acceptedController.clear();
    else _clearFtChain();
    var resultUrl = (!sittingId && p1 && p2 && p3) ? _fullTestResultUrl([p1, p2, p3]) : '';
    if (renderUI !== false) _setFullTestCompletionPhase('accepted', null, resultUrl);
    // 4-skill mock: report the completed speaking sessions to the sitting
    // and hand back to the orchestrator. The durable debt queue owns retries.
    if (!sittingId) return Promise.resolve();
    return _reportSpeakingToSitting(sittingId, [p1, p2, p3].filter(Boolean))
      .then(function () {
        if (renderUI !== false) {
          window.location.href = '/mock-exam?sitting=' + encodeURIComponent(sittingId);
        }
      });
  }

  function _setFullTestCompletionPhase(phase, error, resultUrl) {
    var nativeFullTest = _getNativeFullTest();
    var snapshot = nativeFullTest ? nativeFullTest.getSnapshot() : null;

    if (phase === 'accepted') {
      var acceptedResultUrl = resultUrl || '';
      if (_updateNativeView('completion', {
        submitted: true,
        eyebrowVisible: true,
        title: 'Bạn đã nộp bài nói!',
        description: 'Hệ thống đã nhận đủ bản ghi và đang tổng hợp band score cùng nhận xét chi tiết.',
        statusTone: 'success',
        statusText: 'Đã xác nhận toàn bộ bản ghi trên máy chủ.',
        rejectedItems: [],
        reRecordVisible: false,
        retryVisible: false,
        retryDisabled: false,
        retryLabel: 'Gửi lại và chốt bài',
        infoVisible: true,
        ctasVisible: true,
        resultUrl: acceptedResultUrl,
      })) return;
      var title = $('completion-title');
      var desc = $('completion-desc');
      var status = $('completion-submit-status');
      var retry = $('completion-retry-btn');
      var ctas = $('completion-ctas');
      var info = $('completion-info');
      if (title) title.textContent = 'Bạn đã nộp bài nói!';
      if (desc) desc.textContent = 'Hệ thống đã nhận đủ bản ghi và đang tổng hợp band score cùng nhận xét chi tiết.';
      if (status) {
        status.className = 'practice-completion-submit-status is-success';
        status.textContent = 'Đã xác nhận toàn bộ bản ghi trên máy chủ.';
      }
      if (retry) retry.style.display = 'none';
      if (ctas) {
        var existingResultLink = ctas.querySelector ? ctas.querySelector('[data-completion-result-link]') : null;
        if (acceptedResultUrl) {
          if (!existingResultLink && typeof document !== 'undefined') {
            existingResultLink = document.createElement('a');
            existingResultLink.setAttribute('data-completion-result-link', 'true');
            existingResultLink.className = 'practice-completion-cta practice-completion-cta--primary';
            existingResultLink.textContent = 'Xem kết quả tổng hợp';
            ctas.insertBefore(existingResultLink, ctas.firstChild);
          }
          if (existingResultLink) existingResultLink.href = acceptedResultUrl;
        } else if (existingResultLink && existingResultLink.parentNode) {
          existingResultLink.parentNode.removeChild(existingResultLink);
        }
        ctas.style.display = '';
      }
      if (info) info.style.display = '';
      return;
    }

    if (phase === 'legacy-upload-error') {
      _updateNativeView('completion', { submitted: false });
      var title = $('completion-title');
      var desc = $('completion-desc');
      var status = $('completion-submit-status');
      var retry = $('completion-retry-btn');
      var ctas = $('completion-ctas');
      var info = $('completion-info');
      var failedLegacy = _ftSubmitFailures.length;
      if (title) title.textContent = 'Có bản ghi chưa gửi được';
      if (desc) {
        desc.textContent = 'Bài thi chưa được chốt. Hãy quay lại Speaking và làm lại bài; các phần đã lưu vẫn có trong lịch sử.';
      }
      if (status) {
        status.className = 'practice-completion-submit-status is-error';
        status.textContent = failedLegacy + ' bản ghi chưa được máy chủ xác nhận.';
      }
      if (retry) retry.style.display = 'none';
      if (ctas) ctas.style.display = '';
      if (info) info.style.display = 'none';
      return;
    }

    if (phase === 'error') {
      var isLookupError = !!(error && (
        error.code === 'response_lookup_failed' || error.code === 'question_lookup_failed'
      ));
      var rejected = (snapshot && Array.isArray(snapshot.rejected) && snapshot.rejected.length)
        ? snapshot.rejected
        : ((error && Array.isArray(error.rejected)) ? error.rejected : []);
      var retryCount = snapshot ? snapshot.retryCount : 0;
      var definitiveMsg = '';
      if (retryCount && snapshot && Array.isArray(snapshot.failures)) {
        for (var fi = 0; fi < snapshot.failures.length; fi++) {
          var fail = snapshot.failures[fi];
          if (fail && _DEFINITIVE_SPEAKING_RETRY_CODES[fail.code] && fail.message) {
            definitiveMsg = fail.message;
            break;
          }
        }
      }
      if (!isLookupError && rejected.length > 0) {
        var rejectedItems = rejected.map(function (item) {
          return {
            sessionId: item.sessionId,
            questionId: item.questionId,
            label: _formatRejectedItem(item),
          };
        });
        var rejTitle = 'Còn ' + rejectedItems.length + ' câu cần ghi lại';
        var rejDesc = retryCount
          ? 'Bài chưa được chốt. Còn bản ghi chưa gửi được trên thiết bị; hãy gửi lại và ghi lại các câu dưới đây.'
          : 'Bài chưa được chốt. Hãy kiểm tra micro rồi ghi lại các câu dưới đây.';
        var rejStatusText = retryCount
          ? (definitiveMsg || (retryCount + ' bản ghi cần gửi lại.'))
          : '';
        if (_updateNativeView('completion', {
          submitted: false,
          eyebrowVisible: false,
          title: rejTitle,
          description: rejDesc,
          statusTone: 'error',
          statusText: rejStatusText,
          rejectedItems: rejectedItems,
          reRecordVisible: true,
          retryVisible: retryCount > 0,
          retryDisabled: false,
          retryLabel: 'Gửi lại và chốt bài',
          infoVisible: false,
          ctasVisible: false,
        })) return;
        var title = $('completion-title');
        var desc = $('completion-desc');
        var status = $('completion-submit-status');
        var retry = $('completion-retry-btn');
        var ctas = $('completion-ctas');
        var info = $('completion-info');
        if (title) title.textContent = rejTitle;
        if (desc) desc.textContent = rejDesc;
        if (status) {
          status.className = 'practice-completion-submit-status is-error';
          status.textContent = rejStatusText
            ? (rejStatusText + ' · ' + rejectedItems.map(function (x) { return x.label; }).join(' · '))
            : rejectedItems.map(function (x) { return x.label; }).join(' · ');
        }
        if (retry) retry.style.display = retryCount > 0 ? '' : 'none';
        if (ctas) ctas.style.display = 'none';
        if (info) info.style.display = 'none';
        return;
      }

      var errorTitle = isLookupError
        ? 'Chưa kiểm tra được đủ câu trả lời'
        : (retryCount ? 'Còn bản ghi chưa gửi được' : 'Chưa chốt được bài thi');
      var errorDescription = isLookupError
        ? 'Chưa kiểm tra được đủ câu trả lời. Hãy thử lại.'
        : (retryCount
          ? 'Bản ghi vẫn còn trên thiết bị này. Đừng đóng trang; hãy gửi lại để bài thi đủ câu.'
          : 'Các bản ghi đã gửi, nhưng máy chủ chưa xác nhận chốt bài. Hãy thử lại.');
      var errorStatus = isLookupError
        ? ((error && error.message) || 'Chưa kiểm tra được đủ câu trả lời. Hãy thử lại.')
        : (retryCount
          ? (definitiveMsg || (retryCount + ' bản ghi cần gửi lại.'))
          : ((error && error.message) || 'Chưa thể xác nhận yêu cầu chốt bài.'));
      var retryLabel = isLookupError
        ? 'Thử kiểm tra lại'
        : (retryCount ? 'Gửi lại và chốt bài' : 'Thử chốt bài lại');
      if (_updateNativeView('completion', {
        submitted: false,
        eyebrowVisible: false,
        title: errorTitle,
        description: errorDescription,
        statusTone: 'error',
        statusText: errorStatus,
        rejectedItems: [],
        reRecordVisible: false,
        retryVisible: true,
        retryDisabled: false,
        retryLabel: retryLabel,
        infoVisible: false,
        ctasVisible: false,
      })) return;
      var title = $('completion-title');
      var desc = $('completion-desc');
      var status = $('completion-submit-status');
      var retry = $('completion-retry-btn');
      var ctas = $('completion-ctas');
      var info = $('completion-info');
      if (title) title.textContent = errorTitle;
      if (desc) desc.textContent = errorDescription;
      if (status) {
        status.className = 'practice-completion-submit-status is-error';
        status.textContent = errorStatus;
      }
      if (retry) {
        retry.style.display = '';
        retry.disabled = false;
        retry.textContent = retryLabel;
      }
      if (ctas) ctas.style.display = 'none';
      if (info) info.style.display = 'none';
      return;
    }

    if (_updateNativeView('completion', {
      submitted: false,
      eyebrowVisible: false,
      title: 'Đang gửi nốt bài thi…',
      description: 'Hãy giữ trang này mở cho tới khi máy chủ xác nhận đủ tất cả bản ghi.',
      statusTone: 'pending',
      statusText: 'Đang kiểm tra và gửi nốt các câu trả lời…',
      rejectedItems: [],
      reRecordVisible: false,
      retryVisible: false,
      retryDisabled: false,
      retryLabel: 'Gửi lại và chốt bài',
      infoVisible: false,
      ctasVisible: false,
      resultUrl: '',
    })) return;
    var title = $('completion-title');
    var desc = $('completion-desc');
    var status = $('completion-submit-status');
    var retry = $('completion-retry-btn');
    var ctas = $('completion-ctas');
    var info = $('completion-info');
    if (title) title.textContent = 'Đang gửi nốt bài thi…';
    if (desc) desc.textContent = 'Hãy giữ trang này mở cho tới khi máy chủ xác nhận đủ tất cả bản ghi.';
    if (status) {
      status.className = 'practice-completion-submit-status is-pending';
      status.textContent = 'Đang kiểm tra và gửi nốt các câu trả lời…';
    }
    if (retry) retry.style.display = 'none';
    if (ctas) ctas.style.display = 'none';
    if (info) info.style.display = 'none';
  }

  function retryFullTestSubmissions() {
    if (_roomReadOnly()) return;
    if (_fullTestRetryInFlight) return;
    var nativeFullTest = _getNativeFullTest();
    if (!nativeFullTest) return;
    _fullTestRetryInFlight = true;
    var generation = _playerGeneration;
    var sittingId = _sittingId;
    _setFullTestCompletionPhase('sending');
    if (!_updateNativeView('completion', {
      retryVisible: true,
      retryDisabled: true,
      retryLabel: 'Đang gửi lại…',
    })) {
      var btn = $('completion-retry-btn');
      if (btn) {
        btn.style.display = '';
        btn.disabled = true;
        btn.textContent = 'Đang gửi lại…';
      }
    }
    return nativeFullTest.retryFailed()
      .then(function () {
        var ids = nativeFullTest.getSnapshot().sessionIds;
        return _checkFullTestCompleteness(ids, nativeFullTest, generation);
      })
      .then(function () { return nativeFullTest.finalizeFullTest(); })
      .then(function () {
        if (_playerActive && generation === _playerGeneration) {
          _fullTestRetryInFlight = false;
        }
        var ids = nativeFullTest.getSnapshot().sessionIds;
        return _onFullTestFinalizeAccepted(
          ids[0], ids[1], ids[2], sittingId,
          _playerActive && generation === _playerGeneration,
          nativeFullTest,
        );
      })
      .catch(function (err) {
        if (err && err.code === 'player_inactive') return;
        if (!_playerActive || generation !== _playerGeneration) return;
        _fullTestRetryInFlight = false;
        console.warn('[practice] full-test retry failed:', err);
        _setFullTestCompletionPhase('error', err);
      });
  }

  // B1: surface eager-upload / complete failures on the completion screen so a
  // dropped answer isn't silently absent from the aggregate. Idempotent — safe
  // to call whether or not there were failures (removes a stale notice).
  function _renderSubmitFailureNotice() {
    // Native Full Test has a retryable, blob-owning status card. The legacy
    // warning below is intentionally informational only and cannot recover a
    // recording, so never render it over the native state.
    if (_getNativeFullTest()) return;
    var host = $('state-completion');
    if (!host) return;
    var existing = host.querySelector('.practice-submit-warning');
    if (existing) existing.remove();

    var failed = _ftSubmitFailures.length;
    if (failed === 0 && _ftCompleteFailures === 0) return;

    var ok = Math.max(0, _ftSubmitTotal - failed);
    var lines = [];
    if (failed > 0) {
      lines.push('Đã gửi thành công <strong>' + ok + '/' + _ftSubmitTotal +
        '</strong> câu. <strong>' + failed + '</strong> câu gặp lỗi mạng — ' +
        'điểm tổng có thể thiếu phần này.');
    }
    if (_ftCompleteFailures > 0) {
      lines.push('<strong>' + _ftCompleteFailures + '</strong> phần chưa chốt được điểm ' +
        '(lỗi kết nối). Kết quả có thể hiển thị thiếu — thử tải lại sau ít phút.');
    }
    lines.push('Nếu kết quả thiếu, liên hệ hỗ trợ để được chấm lại — không mất bài đã ghi.');

    var el = document.createElement('div');
    el.className = 'practice-submit-warning';
    el.setAttribute('role', 'alert');
    el.style.cssText =
      'margin:16px auto 0;max-width:520px;padding:12px 16px;border-radius:12px;' +
      'border:1px solid var(--av-warning);background:var(--av-warning-soft,rgba(251,146,60,0.12));' +
      'color:var(--av-text-primary);font-size:13px;line-height:1.6;text-align:left;';
    el.innerHTML = '<strong style="color:var(--av-warning);">⚠ Một số câu chưa gửi được</strong><br>' +
      lines.join('<br>');
    host.appendChild(el);
  }

  async function _startNextPartInFullTest(part) {
    var generation = _playerGeneration;
    var priorChain = _ftAllSessionIds.slice();
    var nativeFullTest = _getNativeFullTest();
    // The API call being awaited. Only its rejection can mean a lost
    // connection; an error this page throws itself never does.
    var apiStep = null;
    showState('loading');

    try {
      // Validate local routing state before creating a durable child session.
      // After /sessions succeeds, every exit path below must preserve that child.
      if (_rendererAffinity !== 'legacy' && _rendererAffinity !== 'next') {
        throw new Error('Player chưa có renderer ổn định cho Part ' + part);
      }

      // NOTE: do NOT complete the current session here.
      // All part sessions are completed together at the very end (_finishTestAndShowResults).

      // Topic selection:
      //  Part 2 → stored dashboard topic (_ftP2Topic), or mock unchanged (#9762),
      //           or random Part 2 topic for non-mock Full Test (never Part 1's ||| topic).
      //  Part 3 → inherit Part 2 session's topic (already in _sessionData.topic).
      var existingNextPart = _findServerFullTestPart(part);
      if (existingNextPart && existingNextPart.status && existingNextPart.status !== 'in_progress') {
        _redirectFullTestResult(_ftAllSessionIds.concat([existingNextPart.id]), existingNextPart.id);
        return;
      }
      var nextTopic;
      if (part === 2) {
        if (_sittingId) {
          // Mục 847: never let a stale tab ielts_ft_p2topic leak into a mock exam;
          // the server overrides topic canonically from speaking_topic_set.
          nextTopic = 'General';
        } else if (_ftP2Topic) {
          nextTopic = _ftP2Topic;
        } else if (existingNextPart) {
          nextTopic = 'General';
        } else {
          nextTopic = await _pickRandomPart2Topic();
          if (!_playerActive || generation !== _playerGeneration) return;
        }
      } else {
        nextTopic = _sessionData.topic || 'General';
      }

      _setLoadingMessage('Đang tạo Part ' + part + '...');
      var _createBody = { mode: 'test_full', part: part, topic: nextTopic };
      // The server derives the canonical Full Test attempt from the immediately
      // preceding owned session. Never send or trust a client-chosen attempt id.
      _createBody.previous_session_id = _sessionId;
      // Mock sitting: link later parts too, so their per-response grading is
      // sealed like the opening session.
      if (_sittingId) _createBody.sitting_id = _sittingId;
      apiStep = 'session';
      var newSession = await window.api.post('/sessions', _createBody);
      apiStep = null;

      var newId = newSession && (newSession.id || newSession.session_id);
      if (!newId) throw new Error('Server không trả về session_id cho Part ' + part);

      // Session creation is a committed mutation even if the claim below is
      // slow or fails. Keep one guarded persistence path so a disposed player
      // cannot orphan this child from its canonical predecessors.
      var nextChain = priorChain.concat([newId]);
      function persistCreatedChain() {
        var stillOwnsRoute = _playerActive && generation === _playerGeneration;
        if (nativeFullTest) {
          if (stillOwnsRoute) nativeFullTest.replaceChain(nextChain);
          else nativeFullTest.replaceChainIfCurrent(priorChain, nextChain);
        }
        else {
          if (stillOwnsRoute) {
            try { sessionStorage.setItem(FT_CHAIN_KEY, JSON.stringify(nextChain)); } catch (e) {}
          } else {
            _replaceLegacyFtChainIfCurrent(priorChain, nextChain);
          }
        }
        return stillOwnsRoute;
      }

      // On the normal path, claim the child before it enters the durable chain
      // or becomes the routing source of truth. A failed claim is the exception:
      // preserve the committed child so a later reload can retry it safely.
      var childAffinityClaim;
      apiStep = 'affinity';
      try {
        childAffinityClaim = await window.api.post(
          '/sessions/' + encodeURIComponent(newId) + '/renderer-affinity',
          { renderer_affinity: _rendererAffinity }
        );
      } catch (claimError) {
        persistCreatedChain();
        throw claimError;
      }
      apiStep = null;
      var playerStillOwnsRoute = persistCreatedChain();
      if (!playerStillOwnsRoute) return;
      var childRenderer = childAffinityClaim && childAffinityClaim.renderer_affinity;
      if (childRenderer !== 'legacy' && childRenderer !== 'next') {
        throw new Error('Server không trả về renderer hợp lệ cho Part ' + part);
      }

      // A replayed/concurrently opened child may already belong to the other
      // renderer. Its complete predecessor chain must be durable before the
      // full-document handoff, or the destination will adopt [newId] alone.
      if (childRenderer !== _rendererAffinity) {
        window.location.replace(_practiceSessionUrlForRenderer(newId, childRenderer));
        return;
      }

      // Commit module, chain and URL state together before the next network
      // mutation. The error screen then also refers to the session that truly
      // needs question generation retried.
      _sessionId     = newId;
      _sessionData   = newSession;
      _ftCurrentPart = part;
      if (!_sessionData.mode) _sessionData.mode = 'test_full';
      _ftAllSessionIds = nextChain;
      _saveFtChain(); // spike-2 fix: the chain must survive a refresh
      // Commit the routing source of truth in the SAME transition as the chain.
      // If question generation below fails or the tab reloads mid-request, the
      // native bootstrap resumes this new session and retries its empty question
      // set instead of returning to the old part and minting an orphan session.
      try {
        history.replaceState(null, '', '?session_id=' + encodeURIComponent(newId));
      } catch (e) { /* older browsers: refresh keeps legacy behavior */ }
    } catch (err) {
      if (!_playerActive || generation !== _playerGeneration) return;
      _failNextPart(part, err, apiStep, null);
      return;
    }

    await _openNextPartQuestions(part, generation);
  }

  // The question step of a Part whose session is already committed: the first
  // run and "Thử lại" both go through here, so a retry never creates a session.
  async function _openNextPartQuestions(part, generation) {
    var sessionId = _sessionId;
    var apiStep = null;
    try {
      var existingPart = _findServerFullTestPart(part);
      var isKnownExisting = Boolean(existingPart && (!existingPart.id || existingPart.id === sessionId));
      var questions = null;
      var nativeFullTest = _getNativeFullTest();
      if (isKnownExisting) {
        _setLoadingMessage('Đang tải Part ' + part + '...');
        apiStep = 'session';
        var existingSession = await window.api.get('/sessions/' + encodeURIComponent(sessionId));
        apiStep = null;
        if (!_playerActive || generation !== _playerGeneration) return;
        _assertFullTestResponseLookup(existingSession);
        if (existingSession && Array.isArray(existingSession.full_test_parts)) {
          _ftServerParts = existingSession.full_test_parts.slice();
        }
        if (existingSession && existingSession.status && existingSession.status !== 'in_progress') {
          _redirectFullTestResult(_ftAllSessionIds, sessionId);
          return;
        }
        if (existingSession) {
          _sessionData = existingSession;
          if (!_sessionData.mode) _sessionData.mode = 'test_full';
        }
        apiStep = 'questions';
        questions = await window.api.get('/sessions/' + sessionId + '/questions');
        apiStep = null;
        if (!_playerActive || generation !== _playerGeneration) return;
      }

      if (!questions || questions.length === 0) {
        _setLoadingMessage('Đang tạo câu hỏi Part ' + part + '...');
        apiStep = 'questions';
        questions = await window.api.post('/sessions/' + sessionId + '/questions/generate', {});
        apiStep = null;
        if (!_playerActive || generation !== _playerGeneration) return;
      }
      if (!questions || questions.length === 0) throw new Error('Không tạo được câu hỏi Part ' + part);

      // Slice to full test exam count
      var maxQ = FULL_TEST_Q_COUNT[part] || questions.length;
      questions = questions.slice(0, maxQ);

      // Never start a persisted short exam. New backend generations are exact;
      // this also stops historical 3-question Part 3 fallbacks from being
      // presented as a complete Full Test.
      if (questions.length < maxQ) {
        throw new Error(
          'Không tạo đủ câu hỏi cho Full Test Part ' + part + ' (cần ' + maxQ +
          ', nhận được ' + questions.length + '). ' +
          'Vui lòng thử lại.'
        );
      }

      // Update question state for the already-committed new part.
      _questions   = questions;
      _currentIdx  = 0;
      _cacheFtPart(_sessionId, _sessionData, _questions);

      if (isKnownExisting && nativeFullTest) {
        nativeFullTest.confirmCanonical(
          _sessionId,
          ((_sessionData && _sessionData.responses) || []).concat(
            (_sessionData && _sessionData.response_receipts) || []
          )
        );
        var existingConfirmedIds = nativeFullTest.confirmedQuestionIds(_sessionId);
        var existingConfirmedSet = {};
        existingConfirmedIds.forEach(function (id) { existingConfirmedSet[id] = true; });
        while (_currentIdx < _questions.length &&
               existingConfirmedSet[_questions[_currentIdx].id || _questions[_currentIdx].question_id]) {
          _currentIdx++;
        }
        if (_currentIdx >= _questions.length) {
          if (part < 3) {
            await _startNextPartInFullTest(part + 1);
          } else {
            _fireAndForgetFullTestGrading();
          }
          return;
        }
      }

      _showPrep();

    } catch (err) {
      if (!_playerActive || generation !== _playerGeneration) return;
      _failNextPart(part, err, apiStep, sessionId);
    }
  }

  // `apiStep` names the call that failed ('session' | 'affinity' | 'questions'),
  // or is null when the page itself threw. `sessionId` is the committed child
  // to resume from, or null when the Part has to be opened from POST /sessions
  // (the server replays a child it already created for the same predecessor).
  function _failNextPart(part, err, apiStep, sessionId) {
    var status = Number(err && err.status) || 0;
    var lost = !!apiStep && !status;
    var busy = !!apiStep && status >= 500;
    // 429 on POST /sessions is a spent quota: trying again cannot help.
    var again = !!apiStep && (status === 408 || (status === 429 && apiStep !== 'session'));
    var message = (lost || busy)
      ? 'Chưa mở được Part ' + part + (lost ? ' vì mất kết nối.' : ' vì máy chủ đang bận.') +
        ' Kiểm tra mạng rồi bấm Thử lại.'
      : 'Không thể bắt đầu Part ' + part + ': ' + ((err && err.message) || 'Lỗi không xác định');
    if (!lost && !busy && !again) {
      showError(message);
      return;
    }
    var nativeFullTest = _getNativeFullTest();
    if (nativeFullTest && nativeFullTest.hasUnsavedAudio()) {
      message += ' Bản ghi vừa rồi vẫn được giữ trong trang này, đừng tải lại hoặc đóng trang.';
    }
    showError(message, { part: part, sessionId: sessionId });
  }

  // "Thử lại" on that error screen. The kept answers go again in the
  // background: an answer the server refuses, or one that fails again, must not
  // hold the next Part. The completion screen still lists both.
  async function retryNextPart() {
    var target = _nextPartRetry;
    if (!target || _nextPartRetryInFlight || _roomReadOnly() || !_playerActive) return;
    _nextPartRetryInFlight = true;
    var generation = _playerGeneration;
    var nativeFullTest = _getNativeFullTest();
    if (nativeFullTest) nativeFullTest.retryFailed().catch(function () { /* kept by the controller */ });
    try {
      if (target.sessionId) {
        showState('loading');
        await _openNextPartQuestions(target.part, generation);
      } else {
        await _startNextPartInFullTest(target.part);
      }
    } finally {
      if (generation === _playerGeneration) _nextPartRetryInFlight = false;
    }
  }

  // Mục 1030: a session leaves for /result only once the server has closed it;
  // the result page reads it on arrival, so leaving earlier showed "chưa hoàn
  // tất" and no band. The last answer of a test_part, a reopened session,
  // "Hoàn thành" in practice (mục 1167) and the retry button all come through here.
  var PART_COMPLETION_WAIT_MS = 20000;
  var PART_COMPLETION_RESEND_MS = 2000;
  var _partCompletionRun = 0;
  var _partCompletionWaiting = false;
  var _partCompletionLeft = false;

  // Resolves when the learner should see the result page, rejects when the
  // same request can still succeed later (network, 5xx, 408, 429, 401).
  async function _sendPartCompletion(sessionId, isCurrent, run) {
    for (var resent = false; ; resent = true) {
      try {
        var reply = await _completeSpeakingSession(sessionId);
        if (reply && reply.status === 'completed' && (reply.session_id || reply.id) === sessionId) return;
        throw new Error('Completion unconfirmed');
      } catch (err) {
        var status = Number(err && err.status) || 0;
        // 404, 409, 410: asking again changes nothing.
        if (status === 404 || status === 409 || status === 410) return;
        if (status !== 422) throw err;
        // 422 is also what a failed read of the bands looks like: ask once more.
        if (resent) return;
        await new Promise(function (resolve) {
          _startManagedTimeout('part-completion-resend-' + run, resolve, PART_COMPLETION_RESEND_MS);
        });
        if (!isCurrent()) return;
      }
    }
  }

  async function _confirmPartCompletion(sessionId, message) {
    if (_partCompletionWaiting || _roomReadOnly() || !_playerActive) return;
    var generation = _playerGeneration;
    var isCurrent = function () {
      return _playerActive && generation === _playerGeneration && sessionId === _sessionId && !_partCompletionLeft;
    };
    _partCompletionWaiting = true;
    _roomResumeCompletionPending = false;
    _updateNativeView('frame', { retryResumeCompletionVisible: false });
    _setLoadingMessage(message);
    showState('loading');

    var timer = null;
    var late = new Promise(function (resolve, reject) {
      timer = _startManagedTimeout('part-completion-wait', function () {
        reject(new Error('Completion timed out'));
      }, PART_COMPLETION_WAIT_MS);
    });
    // An answer that arrives after the wait still opens the result page, and
    // the room keeps the write right here until the request really ends.
    var opened = _roomAwaitCompletion(_sendPartCompletion(sessionId, isCurrent, ++_partCompletionRun)).then(function () {
      if (!isCurrent()) return;
      if (_roomReadOnly()) {
        _roomResumeCompletionPending = true;
        return;
      }
      _partCompletionLeft = true;
      // Back from the result can restore this page as it was left, waiting: open it afresh.
      _listenManaged('part-completion-restored', window, 'pageshow', function (event) {
        if (event.persisted) window.location.reload();
      });
      _navigateTo(_singleSessionResultUrl(sessionId));
    });
    try {
      await Promise.race([opened, late]);
    } catch (err) {
      if (!isCurrent()) return;
      _roomResumeCompletionPending = true;
      _updateNativeView('frame', { retryResumeCompletionVisible: true });
      showError('Máy chủ chưa xác nhận hoàn tất bài Speaking. Các câu trả lời đã được lưu.');
      _roomExpired(err);
    } finally {
      if (generation === _playerGeneration) {
        _clearManagedEffect('part-completion-wait', timer, 'timeout');
        _partCompletionWaiting = false;
      }
    }
  }

  function retryResumeCompletion() {
    if (!_roomResumeCompletionPending) return Promise.resolve();
    return _confirmPartCompletion(_sessionId, 'Đang xác nhận hoàn tất bài Speaking…');
  }

  function _finishTestAndShowResults() {
    if (_roomReadOnly()) return;
    _releaseRecorderResources();
    if (_testMode === 'test_part' && _sessionId) {
      _confirmPartCompletion(_sessionId, 'Đang tổng hợp kết quả…');
      return;
    }
    // Complete ALL part sessions best-effort (fire and forget).
    var toComplete = _ftAllSessionIds.length > 0 ? _ftAllSessionIds : [_sessionId];
    toComplete.forEach(function (sid) {
      _completeSpeakingSession(sid, true).catch(function (err) {
        // B1: a failed /complete means that part's band never aggregates. Log
        // it (was a no-op catch) and count it so it isn't invisible.
        console.warn('[practice] session complete failed', sid, err);
        _ftCompleteFailures++;
      });
    });

    if (_testMode === 'test_full' && _ftAllSessionIds.length > 0) {
      // Redirect to dedicated full-test result page
      _navigateTo(_fullTestResultUrl(_ftAllSessionIds));
      return;
    }

    // The canonical result page, so the post-session summary matches what the
    // user sees from "Lịch sử sessions" (single source of truth).
    if (_sessionId) {
      _navigateTo(_singleSessionResultUrl(_sessionId));
      return;
    }

    // Defensive fallback: if for any reason _sessionId is missing, fall back
    // to the legacy inline render so the user still sees something.
    _renderTestResults();
    showState('test-results');
  }

  function _nativeTestResultsView(results) {
    var source = Array.isArray(results) ? results : [];
    var nativeBands = source.map(function (result) {
      return _nativeFiniteNumber(result && result.response && result.response.overall_band);
    }).filter(function (band) { return band != null; });
    var nativeOverall = '—';
    if (nativeBands.length) {
      var nativeAverage = nativeBands.reduce(function (sum, band) {
        return sum + band;
      }, 0) / nativeBands.length;
      nativeOverall = (Math.round(nativeAverage * 2) / 2).toFixed(1);
    }
    var nativeCards = source.map(function (result, index) {
      var payload = result.response || {};
      var band = _nativeFiniteNumber(payload.overall_band);
      var details = _nativeFeedbackDetails(payload);
      var errorPrefix = 'test-result-' + index + '-';
      details.grammarGroups = details.grammarGroups.map(function (group) {
        return Object.assign({}, group, {
          errors: group.errors.map(function (error) {
            return Object.assign({}, error, { id: errorPrefix + error.id });
          }),
        });
      });
      var transcriptSegments = _nativeTranscriptSegments(payload.transcript, payload.grammar_check)
        .map(function (segment) {
          return segment.type === 'error'
            ? Object.assign({}, segment, { id: errorPrefix + segment.id })
            : segment;
        });
      return Object.assign({}, details, {
        key: String(result.sessionId || '') + ':' + index,
        part: result.part,
        questionNumber: index + 1,
        questionText: String(result.questionText || ''),
        overallBand: band == null ? null : band.toFixed(1),
        bands: payload.band_fc != null ? [
          _nativeBandView('FC', payload.band_fc),
          _nativeBandView('LR', payload.band_lr),
          _nativeBandView('GRA', payload.band_gra),
          _nativeBandView('P', payload.band_p,
            payload.pronunciation && payload.pronunciation.status === 'not_sampled'
              ? 'Câu này không được chọn để chấm phát âm' : ''),
        ] : [],
        transcriptVisible: !!payload.transcript,
        transcriptSegments: transcriptSegments,
      });
    });
    return {
      overallBand: nativeOverall,
      cards: nativeCards,
    };
  }

  function _renderTestResults() {
    if (_updateNativeView('testResults', _nativeTestResultsView(_testResults))) return;

    // Compute overall band from all graded responses
    var bands = _testResults
      .map(function (r) { return _nativeFiniteNumber(r.response && r.response.overall_band); })
      .filter(function (b) { return b != null; });

    var overallEl = $('test-overall-band');
    if (overallEl) {
      if (bands.length > 0) {
        var avg = bands.reduce(function (a, b) { return a + b; }, 0) / bands.length;
        var rounded = Math.round(avg * 2) / 2;
        overallEl.textContent = parseFloat(rounded).toFixed(1);
      } else {
        overallEl.textContent = '—';
      }
    }

    var listEl = $('test-results-list');
    if (!listEl) return;
    listEl.innerHTML = _testResults.map(function (r, i) {
      return _testResultCard(r, i);
    }).join('');
  }

  function _testResultCard(r, idx) {
    var data = r.response || {};
    var band = data.overall_band != null ? parseFloat(data.overall_band).toFixed(1) : '—';
    // A3: canonical 4-tier token scale (≥7 success · 6–6.5 primary · 5–5.5
    // warning · <5 error), replacing the old hardcoded hex (fail-contrast on
    // light theme + a 4th, divergent band-colour system).
    var _b = data.overall_band;
    var bandColor = _b == null ? 'var(--av-text-muted)'
      : _b >= 7 ? 'var(--av-success)'
      : _b >= 6 ? 'var(--av-primary)'
      : _b >= 5 ? 'var(--av-warning)'
      : 'var(--av-error)';

    var criteriaHtml = '';
    if (data.band_fc != null) {
      criteriaHtml = '<div style="display:flex;gap:8px;flex-wrap:wrap;margin:8px 0;">' +
        _bandPill('FC',  data.band_fc)  +
        _bandPill('LR',  data.band_lr)  +
        _bandPill('GRA', data.band_gra) +
        _bandPill('P',   data.band_p, _pronMissingTitle(data))   +
        '</div>';
    }

    // Detailed feedback section
    var feedbackHtml = '';
    if (data._stub) {
      feedbackHtml = '<p style="font-size:12px;font-style:italic;color:rgba(255,255,255,0.35);margin:8px 0 0;">' +
        (data._error ? _esc(data._error) : 'Chưa thể chấm điểm câu này.') + '</p>';
    } else if (data.fc_feedback) {
      // Test mode formal feedback (criterion blocks)
      feedbackHtml =
        '<div style="margin-top:12px;border-top:1px solid rgba(255,255,255,0.07);padding-top:12px;">' +
        _criterionBlock('Fluency &amp; Coherence', data.fc_feedback) +
        _criterionBlock('Lexical Resource',        data.lr_feedback) +
        _criterionBlock('Grammar &amp; Accuracy',  data.gra_feedback) +
        _criterionBlock('Pronunciation',           data.p_feedback) +
        _listBlock('Điểm mạnh',     data.strengths,    '#4ade80') +
        _listBlock('Cần cải thiện', data.improvements, '#fb923c') +
        (data.improved_response ? _improvedBlock(data.improved_response) : (data.improved_response_status ? _sampleUnavailableBlock() : '')) +
        '</div>';
    } else if (data.grammar_issues) {
      // Practice mode coaching feedback
      feedbackHtml =
        '<div style="margin-top:12px;border-top:1px solid rgba(255,255,255,0.07);padding-top:12px;">' +
        _listBlock('Điểm mạnh',          data.strengths,             '#4ade80') +
        _grammarIssuesBlock(data.grammar_issues, data.grammar_recommendations) +
        _listBlock('Lỗi từ vựng',  data.vocabulary_issues,     '#fb923c') +
        _correctionsBlock(data.corrections) +
        (data.sample_answer ? _sampleAnswerBlock(data.sample_answer) : (data.sample_answer_status ? _sampleUnavailableBlock() : '')) +
        '</div>';
    }

    var transcriptHtml = '';
    if (data.transcript) {
      transcriptHtml = '<p style="font-size:12px;color:rgba(255,255,255,0.4);margin:8px 0 0;' +
        'border-top:1px solid rgba(255,255,255,0.07);padding-top:8px;line-height:1.5;">' +
        _esc(data.transcript) + '</p>';
    }

    return '<div style="background:rgba(255,255,255,0.04);border:1px solid rgba(255,255,255,0.08);' +
      'border-radius:14px;padding:14px 16px;">' +
      '<div style="display:flex;align-items:flex-start;justify-content:space-between;gap:10px;">' +
        '<div style="flex:1;min-width:0;">' +
          '<p style="font-size:10px;font-weight:700;color:rgba(255,255,255,0.3);text-transform:uppercase;' +
          'letter-spacing:.07em;margin:0 0 4px;">Part ' + r.part + ' · Câu ' + (idx + 1) + '</p>' +
          '<p style="font-size:13px;font-weight:600;color:rgba(255,255,255,0.85);margin:0;line-height:1.45;">' +
          _esc(r.questionText) + '</p>' +
        '</div>' +
        '<div style="text-align:center;flex-shrink:0;">' +
          '<div style="font-size:28px;font-weight:800;color:' + bandColor + ';">' + band + '</div>' +
          '<div style="font-size:9px;color:rgba(255,255,255,0.3);text-transform:uppercase;letter-spacing:.06em;">band</div>' +
        '</div>' +
      '</div>' +
      criteriaHtml +
      feedbackHtml +
      transcriptHtml +
      '</div>';
  }

  // ── Pronunciation Assessment ──────────────────────────────────────────────────

  /**
   * Compact score chip: label (Vietnamese) + value/100 or "—"
   */
  function _pronChip(label, value) {
    var display = (value != null) ? Math.round(value) : '—';
    var color   = (value != null && value >= 75) ? '#4ade80'
                : (value != null && value >= 55) ? '#14b8a6'
                : (value != null)               ? '#fb923c'
                :                                 'var(--ds-faint)';
    return '<div style="display:inline-flex;flex-direction:column;align-items:center;'
      + 'background:rgba(255,255,255,0.04);border:1px solid rgba(255,255,255,0.09);'
      + 'border-radius:10px;padding:6px 10px;min-width:64px;">'
      + '<span style="font-size:18px;font-weight:800;color:' + color + ';line-height:1;">' + display + '</span>'
      + '<span style="font-size:9px;color:var(--ds-muted);text-transform:uppercase;'
      + 'letter-spacing:.06em;margin-top:3px;">' + _esc(label) + '</span>'
      + '</div>';
  }

  /**
   * Render single-response pronunciation result into a container element.
   * pronData: the API response from /pronunciation
   */
  function _renderPronBlock(el, pronData) {
    if (!el) return;
    var summary = (pronData.short_summary || []).map(function (s) {
      return '<li style="margin-bottom:4px;">' + _esc(s) + '</li>';
    }).join('');

    var words = (pronData.words || [])
      .filter(function (w) { return w.error_type && w.error_type !== 'None'; })
      .slice(0, 6);
    // Sprint 15.1 — expose this render's weak words + their phonemes so the
    // drill-down modal (pronunciation-drilldown.js) can open from a badge.
    window.__pronSessionId = _sessionId;
    window.__pronWeakWords = words.map(function (w) {
      return { word: w.word, phonemes: w.phonemes || [] };
    });
    var wordHtml = words.length
      ? '<p style="font-size:11px;color:var(--ds-muted);margin:10px 0 4px;">Từ cần chú ý:</p>'
        + '<div style="display:flex;gap:6px;flex-wrap:wrap;">'
        + words.map(function (w, i) {
            var badge = 'background:rgba(251,146,60,0.12);border:1px solid rgba(251,146,60,0.3);'
              + 'border-radius:6px;padding:2px 8px;font-size:11px;color:#fb923c;';
            // Phoneme data present → clickable drill-down; else plain badge (old sessions, graceful).
            if (w.phonemes && w.phonemes.length) {
              return '<button type="button" class="ds-pron-weak-word" data-pron-idx="' + i + '"'
                + ' title="Xem âm cần luyện" style="' + badge + 'cursor:pointer;">'
                + _esc(w.word) + ' ⓘ</button>';
            }
            return '<span style="' + badge + '">' + _esc(w.word) + '</span>';
          }).join('')
        + '</div>'
      : '';

    el.innerHTML =
      '<div style="padding:14px 16px;background:rgba(20,184,166,0.05);'
      + 'border:1px solid rgba(20,184,166,0.2);border-radius:12px;">'
      + '<div style="display:flex;gap:8px;flex-wrap:wrap;margin-bottom:12px;">'
      + _pronChip('Tổng thể',   pronData.pronunciation_score)
      + _pronChip('Lưu loát',   pronData.fluency_score)
      + _pronChip('Chính xác',  pronData.accuracy_score)
      + _pronChip('Đầy đủ',     pronData.completeness_score)
      + _pronChip('Ngữ điệu',   pronData.prosody_score)
      + '</div>'
      + '<p style="font-size:10px;color:var(--ds-muted);margin:-4px 0 10px;">'
      + 'Điểm phát âm theo thang Azure 0–100 (khác thang band 0–9).</p>'
      + (summary ? '<ul style="font-size:12px;color:var(--ds-text);'
          + 'padding-left:16px;margin:0 0 4px;line-height:1.7;">' + summary + '</ul>' : '')
      + wordHtml
      // Sprint 15.3 — inline phoneme accordion (replaces the 15.1.2 modal). The
      // weak-word badges above scroll to + expand the matching sub-section.
      + (window.PronunciationDrilldown
          ? window.PronunciationDrilldown.renderPronunciationAccordion(window.__pronWeakWords)
          : '')
      + '</div>';
  }

  /**
   * Render full-test pronunciation block into #full-pron-block.
   * fullData: response from POST /sessions/{id}/pronunciation/full
   */
  function _nativeFullPronunciationView(fullData) {
    var data = fullData || {};
    var partDefs = [
      { key: 'part1', label: 'Phần 1' },
      { key: 'part2', label: 'Phần 2' },
      { key: 'part3', label: 'Phần 3' },
    ];
    var parts = partDefs.map(function (definition) {
      var sample = data.samples && data.samples[definition.key];
      if (!sample) return { key: definition.key, label: definition.label, available: false };
      var words = (Array.isArray(sample.words) ? sample.words : [])
        .filter(function (word) { return word && word.error_type && word.error_type !== 'None'; })
        .slice(0, 5)
        .map(function (word) { return String(word.word || ''); });
      return {
        key: definition.key,
        label: definition.label,
        available: true,
        selectionReason: String(sample.selection_reason || ''),
        segment: definition.key === 'part2'
          && _nativeFiniteNumber(sample.audio_start_s) != null
          && _nativeFiniteNumber(sample.audio_end_s) != null
          ? '⏱ Đoạn phân tích: ' + Math.round(sample.audio_start_s)
            + 's – ' + Math.round(sample.audio_end_s) + 's'
          : '',
        lowConfidence: !!sample.low_confidence_sample,
        pronunciationScore: _nativeFiniteNumber(sample.pronunciation_score),
        scores: [
          ['Lưu loát', sample.fluency_score],
          ['Chính xác', sample.accuracy_score],
          ['Đầy đủ', sample.completeness_score],
          ['Ngữ điệu', sample.prosody_score],
        ].map(function (score) {
          var value = _nativeFiniteNumber(score[1]);
          return { label: score[0], value: value == null ? null : Math.round(value) };
        }),
        weakWords: words,
      };
    });
    var assessed = typeof data.samples_assessed === 'number' ? data.samples_assessed : 0;
    return {
      visible: true,
      status: 'ready',
      overallScore: _nativeFiniteNumber(data.overall_pron_score),
      subtitle: assessed >= 3 ? '3 mẫu đại diện (Phần 1 + 2 + 3)'
        : assessed > 0 ? assessed + '/3 phần có dữ liệu'
        : 'Không đủ dữ liệu',
      parts: parts,
      reliability: _nativeReliabilityView({ score_confidence: data.overall_confidence }),
    };
  }

  function _renderFullPronBlock(el, fullData) {
    if (!el) return;

    var overallScore = fullData.overall_pron_score;
    var overallColor = (overallScore != null && overallScore >= 75) ? '#4ade80'
                     : (overallScore != null && overallScore >= 55) ? '#14b8a6'
                     : (overallScore != null)                       ? '#fb923c'
                     :                                                'var(--ds-muted)';

    var partDefs = [
      { key: 'part1', label: 'Phần 1', note: '1 câu trả lời' },
      { key: 'part2', label: 'Phần 2', note: '1 đoạn nói dài' },
      { key: 'part3', label: 'Phần 3', note: '1 câu trả lời' },
    ];

    var partsHtml = partDefs.map(function (def) {
      var s = fullData.samples && fullData.samples[def.key];
      if (!s) {
        return '<div style="background:rgba(255,255,255,0.03);border:1px solid rgba(255,255,255,0.07);'
          + 'border-radius:10px;padding:12px 14px;margin-bottom:10px;">'
          + '<p style="font-size:11px;font-weight:700;color:var(--ds-muted);margin:0 0 4px;">'
          + _esc(def.label) + '</p>'
          + '<p style="font-size:11px;color:var(--ds-faint);margin:0;font-style:italic;">Không có dữ liệu</p>'
          + '</div>';
      }

      // Segment line for Part 2
      var segHtml = '';
      if (def.key === 'part2') {
        if (s.audio_start_s != null && s.audio_end_s != null) {
          segHtml = '<p style="font-size:10px;color:var(--ds-faint);margin:2px 0 0;">'
            + '⏱ Đoạn phân tích: ' + Math.round(s.audio_start_s) + 's – ' + Math.round(s.audio_end_s) + 's'
            + '</p>';
        }
      }

      var lowConfHtml = s.low_confidence_sample
        ? '<p style="font-size:10px;background:rgba(251,191,36,0.08);border:1px solid rgba(251,191,36,0.25);'
          + 'border-radius:6px;padding:4px 8px;color:#fbbf24;margin:6px 0 0;">'
          + '⚠ Phần trả lời khá ngắn — nhận xét mang tính tham khảo, bạn nên luyện nói dài hơn để được đánh giá chính xác hơn</p>'
        : '';

      var words = (s.words || [])
        .filter(function (w) { return w.error_type && w.error_type !== 'None'; })
        .slice(0, 5);
      var wordHtml = words.length
        ? '<div style="display:flex;gap:5px;flex-wrap:wrap;margin-top:8px;">'
          + words.map(function (w) {
              return '<span style="background:rgba(251,146,60,0.1);border:1px solid rgba(251,146,60,0.25);'
                + 'border-radius:5px;padding:1px 7px;font-size:10px;color:#fb923c;">'
                + _esc(w.word) + '</span>';
            }).join('')
          + '</div>'
        : '';

      return '<div style="background:rgba(255,255,255,0.035);border:1px solid rgba(255,255,255,0.08);'
        + 'border-radius:10px;padding:12px 14px;margin-bottom:10px;">'
        + '<div style="display:flex;align-items:flex-start;justify-content:space-between;gap:8px;">'
          + '<div style="flex:1;min-width:0;">'
            + '<p style="font-size:11px;font-weight:700;color:#14b8a6;margin:0 0 2px;">' + _esc(def.label) + '</p>'
            + '<p style="font-size:10px;color:var(--ds-muted);margin:0;line-height:1.4;">'
            + _esc(s.selection_reason) + '</p>'
            + segHtml
          + '</div>'
          + '<div style="text-align:center;flex-shrink:0;">'
            + '<div style="font-size:24px;font-weight:800;color:' + overallColor + ';line-height:1;">'
            + (s.pronunciation_score != null ? Math.round(s.pronunciation_score) : '—') + '</div>'
            + '<div style="font-size:8px;color:var(--ds-faint);text-transform:uppercase;">/ 100</div>'
          + '</div>'
        + '</div>'
        + '<div style="display:flex;gap:6px;flex-wrap:wrap;margin-top:10px;">'
        + _pronChip('Lưu loát',  s.fluency_score)
        + _pronChip('Chính xác', s.accuracy_score)
        + _pronChip('Đầy đủ',    s.completeness_score)
        + _pronChip('Ngữ điệu',  s.prosody_score)
        + '</div>'
        + lowConfHtml
        + wordHtml
        + '</div>';
    }).join('');

    var assessed = fullData.samples_assessed || 0;
    var subtitle = assessed >= 3 ? '3 mẫu đại diện (Phần 1 + 2 + 3)'
                 : assessed > 0  ? assessed + '/3 phần có dữ liệu'
                 :                 'Không đủ dữ liệu';

    el.innerHTML =
      '<div style="border:1px solid rgba(20,184,166,0.25);border-radius:14px;overflow:hidden;">'
      + '<div style="background:rgba(20,184,166,0.08);padding:14px 16px;display:flex;'
        + 'align-items:center;justify-content:space-between;gap:10px;">'
        + '<div>'
          + '<p style="font-size:11px;font-weight:700;color:#14b8a6;text-transform:uppercase;'
            + 'letter-spacing:.08em;margin:0 0 2px;">Phân tích phát âm chuyên sâu</p>'
          + '<p style="font-size:10px;color:var(--ds-muted);margin:0;">' + _esc(subtitle) + '</p>'
        + '</div>'
        + '<div style="text-align:center;">'
          + '<div style="font-size:32px;font-weight:900;color:' + overallColor + ';line-height:1;">'
          + (overallScore != null ? Math.round(overallScore) : '—') + '</div>'
          + '<div style="font-size:9px;color:var(--ds-faint);text-transform:uppercase;letter-spacing:.05em;">/100</div>'
        + '</div>'
      + '</div>'
      + '<div style="padding:14px 16px;">' + partsHtml + '</div>'
      + '</div>';

    el.style.display = '';
  }

  /**
   * Async: call pronunciation/full, render into #full-pron-block.
   * Uses _ftAllSessionIds[0] as primary session, rest as extra_session_ids.
   * Non-blocking — shows spinner while loading.
   */
  function _fetchAndRenderFullPron() {
    var generation = _playerGeneration;
    var el      = $('full-pron-block');
    var section = $('full-pron-section');
    var nativeView = _getNativeView();
    if (!el && !nativeView) return;

    if (!_ftAllSessionIds.length) return;

    var primarySid = _ftAllSessionIds[0];
    var extraSids  = _ftAllSessionIds.slice(1);

    // Show wrapper section + loading state inside the block.
    if (nativeView) {
      _updateNativeView('testResults', {
        fullPronunciation: { visible: true, status: 'loading' },
      });
    } else {
      if (section) { section.style.display = ''; }
      el.innerHTML =
        '<div style="border:1px solid rgba(20,184,166,0.15);border-radius:14px;padding:20px 16px;'
        + 'text-align:center;">'
        + '<div class="spinner" style="width:22px;height:22px;border-width:2px;margin:0 auto 10px;"></div>'
        + '<p style="font-size:12px;color:var(--ds-muted);margin:0;">Đang tổng hợp phân tích phát âm cho toàn bài...</p>'
        + '</div>';
    }

    // F2: route through the canonical window.api.post — it attaches the Bearer
    // token, bounces to /login on 401, and parses 422 detail bodies, instead of
    // this module re-implementing the getSession→fetch→r.json() dance.
    window.api.post('/sessions/' + primarySid + '/pronunciation/full', { extra_session_ids: extraSids })
      .then(function (data) {
        if (!_playerActive || generation !== _playerGeneration) return;
        if (!data) return;  // 401 → api.post redirected to /login and resolved null
        if (_updateNativeView('testResults', {
          fullPronunciation: _nativeFullPronunciationView(data),
          overallBand: _nativeFiniteNumber(data.final_overall_band) != null
            ? _nativeFiniteNumber(data.final_overall_band).toFixed(1)
            : nativeView.getViewSnapshot().testResults.overallBand,
        })) return;
        _renderFullPronBlock(el, data);
        // Surface aggregate confidence as a contextual note below the full pron block
        if (data && data.overall_confidence && data.overall_confidence !== 'high') {
          var confHtml = _reliabilityNote({ score_confidence: data.overall_confidence });
          if (confHtml) {
            var noteEl = document.createElement('div');
            noteEl.innerHTML = confHtml;
            el.appendChild(noteEl.firstChild);
          }
        }
        // Post-hoc band adjustment: update overall band in full-test summary
        if (data && data.final_overall_band != null) {
          var overallEl = $('test-overall-band');
          if (overallEl) {
            overallEl.textContent = parseFloat(data.final_overall_band).toFixed(1);
          }
        }
      })
      .catch(function (err) {
        if (!_playerActive || generation !== _playerGeneration) return;
        console.warn('[practice] full pron fetch failed:', err);
        if (_updateNativeView('testResults', {
          fullPronunciation: {
            visible: true,
            status: 'error',
            message: 'Chưa tổng hợp được phân tích phát âm cho bài này — nếu muốn xem kết quả, bạn thử lại sau nhé.',
          },
        })) return;
        el.innerHTML =
          '<div style="border:1px solid rgba(255,255,255,0.07);border-radius:14px;padding:14px 16px;">'
          + '<p style="font-size:12px;color:var(--ds-faint);margin:0;line-height:1.6;font-style:italic;">'
          + 'Chưa tổng hợp được phân tích phát âm cho bài này — nếu muốn xem kết quả, bạn thử lại sau nhé.</p>'
          + '</div>';
        el.style.display = '';
      });
  }


  // ── Navigation ────────────────────────────────────────────────────────────────

  // ── PHIẾU LÀM BÀI (bài tập lớp nhiều câu) ───────────────────────────────────
  //
  // Màn phễu cũ ép làm tuần tự: nghe câu 1 → ghi âm → nộp → nhận xét → câu 2.
  // Phiếu này cho cả hai ô cùng hiện, làm ô nào trước cũng được, và LƯU TỪNG Ô.
  //
  // Vì sao lưu-từng-ô đáng làm: nộp một câu là chấm ĐỒNG BỘ (15–30 giây). Ở màn
  // phễu, học viên ngồi nhìn màn hình chờ. Ở đây họ ghi âm ô kia trong lúc ô này
  // đang chấm — thời gian chờ biến mất mà không phải làm gì cho nhanh hơn.
  //
  // Một micro nên chỉ ghi âm được MỘT ô tại một thời điểm; chấm thì chạy song
  // song thoải mái.

  var _sheet = null;   // { slots: [{q, state, band, error, replays}], recIdx }
  var _sheetSubmitting = false;

  function _sheetActive() {
    return !!_sheet;
  }

  function _initSheet() {
    // Chỉ dùng cho bài tập lớp NHIỀU CÂU. Một câu thì phiếu không hơn gì màn cũ,
    // và luyện tự do vẫn đi luồng cũ — đổi cả hai cùng lúc là mở rộng phạm vi
    // sang thứ không ai yêu cầu.
    var isClassTask = !!(_sessionData && _sessionData.class_assignment_item_id);
    if (!isClassTask || !_questions || _questions.length < 2) return false;
    // DỰNG LẠI TỪ BÀI ĐÃ NỘP. `GET /sessions/{id}` vốn đã trả kèm `responses`,
    // nhưng phiếu trước đây dựng mọi ô ở 'idle' — nên tải lại trang là học viên
    // thấy bài mình vừa làm biến mất, dù server vẫn giữ đủ. Một em nhìn thấy
    // "Chưa làm" ở câu vừa nộp sẽ ghi âm lại, và mất luôn bản cũ.
    var byQid = {};
    (_sessionData.responses || []).forEach(function (r) {
      if (r && r.question_id) byQid[r.question_id] = r;
    });
    _sheet = {
      slots: _questions.map(function (q) {
        var r = byQid[q.id];
        if (!r) return { q: q, state: 'idle', band: null, error: null, replays: 0 };
        return {
          q: q,
          // Ba trạng thái khác nhau, đừng gộp: chấm xong = 'saved'; máy chấm
          // HỎNG = 'ungraded' (map nó vào 'grading' thì ô kẹt ở "Đang chấm…"
          // vĩnh viễn và khoá luôn nút Nộp); còn lại là đang chạy thật.
          state: _respGraded(r) ? 'saved' : (_respFailed(r) ? 'ungraded' : 'grading'),
          band:  _respBand(r),
          error: null,
          replays: 0,
          resp:  r,          // để xem lại nhận xét, không phải tải lại gì thêm
        };
      }),
      recIdx: -1,
    };
    _renderSheet();
    showState('sheet');
    // Thanh ngữ cảnh cao lên khi chữ xuống dòng ở màn hẹp, nên số đo phải theo
    // được. Gắn một lần cho cả vòng đời trang — trang này không unmount.
    if (!_meterTopBound) {
      _meterTopBound = true;
      _listenManaged('sheet-resize', window, 'resize', _syncMeterTop, { passive: true });
    }
    return true;
  }
  var _meterTopBound = false;

  var _SHEET_LABEL = {
    idle:      'Chưa làm',
    retry:     'Chưa gửi · có bản ghi',
    recording: 'Đang ghi âm',
    grading:   'Đang chấm…',
    saved:     'Đã lưu',
    // Bài ĐÃ LÊN SERVER nhưng máy chấm hỏng. Khác 'saved' (có điểm) và khác
    // 'grading' (còn đang chạy) — 3,8% lượt chấm trên prod rơi vào đây, và gộp
    // nó vào một trong hai kia đều là nói sai với học viên.
    ungraded:  'Đã lưu · chưa chấm được',
  };

  /**
   * Phiếu còn nhận bài không.
   *
   * Câu trả lời do BACKEND đưa (`class_task.accepting`, tính bằng chính hàm mà
   * lệnh nộp dùng) — không tự so `due_at` với đồng hồ máy học viên, vì đồng hồ
   * ấy sai được và hạn nộp là giờ Việt Nam do máy chủ chốt.
   *
   * Thiếu khối `class_task` (backend cũ, hoặc đọc hỏng) → KHÔNG khoá: khoá oan
   * một bài còn hạn tệ hơn để lệnh nộp từ chối một bài đã muộn.
   */
  function _sheetLocked() {
    var t = _sessionData && _sessionData.class_task;
    if (t && t.accepting === false) return true;
    if (t && t.submitted_at) return true;
    return !!(_sessionData && _sessionData.status === 'completed');
  }

  function _sheetLockNote(done, total) {
    var t = (_sessionData && _sessionData.class_task) || {};
    if (t.submitted_at || (_sessionData && _sessionData.status === 'completed')) {
      return 'Bài này đã nộp. Bạn vẫn xem lại nhận xét từng câu bất cứ lúc nào.';
    }
    return 'Đã hết hạn nộp — không nhận thêm bài. '
      + 'Đã lưu ' + done + '/' + total + ' câu, và bạn vẫn xem lại được.';
  }

  // ── Bài lớp: hạn phải bấm nộp, và bài cũ chưa được nộp (mục 1290) ─────────
  //
  // Phiên nói hết hạn sau 24 giờ và cổng nộp đóng ở hạn của lớp; mốc nào tới
  // trước thì bài chưa nộp mất ở mốc đó. Hai câu dưới đây dùng chung cho phiếu
  // nhiều câu (cả hai bộ vẽ) và bài lớp một câu.

  /** "14:20, 29/12" theo giờ Việt Nam; thêm năm khi khác năm nay. */
  function _vnWhen(ms) {
    var parts = function (value) {
      var out = {};
      new Intl.DateTimeFormat('en-GB', {
        timeZone: 'Asia/Ho_Chi_Minh', hourCycle: 'h23', year: 'numeric',
        month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
      }).formatToParts(value).forEach(function (part) { out[part.type] = part.value; });
      return out;
    };
    var at = parts(ms);
    return at.hour + ':' + at.minute + ', ' + at.day + '/' + at.month
      + (at.year === parts(Date.now()).year ? '' : '/' + at.year);
  }

  /**
   * Câu nhắc bấm nộp trước mốc, rỗng khi không có gì để hứa.
   * Thiếu `class_task` là không biết hạn của lớp: im lặng, vì nói một giờ muộn
   * hơn hạn thật thì em ấy tin và mất bài.
   */
  function _classDeadlineNote(buttonLabel, noun) {
    var t = _sessionData && _sessionData.class_task;
    if (!t || _sheetLocked()) return '';
    var ends = [_sessionData.resume_expires_at, t.due_at]
      .map(function (iso) { return iso ? new Date(iso).getTime() : NaN; })
      .filter(function (ms) { return !isNaN(ms); });
    var end = ends.length ? Math.min.apply(null, ends) : NaN;
    if (!(end > Date.now())) return '';
    return 'Nhớ bấm ' + buttonLabel + ' trước ' + _vnWhen(end) + '. Sau giờ đó '
      + noun + ' này không nộp được nữa.';
  }

  /**
   * Buổi cũ đã lưu mà quá 24 giờ chưa nộp (`class_task.expired_work`), hoặc null.
   * `buttonLabel` rỗng: màn này tự nộp sau câu cuối, không có nút để nhắc.
   */
  function _classExpiredWork(buttonLabel, noun, where) {
    var t = _sessionData && _sessionData.class_task;
    var old = t && t.expired_work;
    if (!old || !old.session_id || !(old.saved > 0) || _sheetLocked()) return null;
    var started = old.started_at ? new Date(old.started_at).getTime() : NaN;
    return {
      text: 'Bài bạn làm ' + (isNaN(started) ? 'lần trước' : 'lúc ' + _vnWhen(started))
        + ' đã lưu ' + old.saved + ' câu nhưng '
        + (buttonLabel
            ? 'chưa bấm ' + buttonLabel + ' trong 24 giờ, nên chưa được nộp.'
            : 'chưa nộp xong trong 24 giờ, nên không được tính.')
        + ' Bạn cần làm lại ' + where + noun + ' này'
        + (buttonLabel ? ' rồi bấm ' + buttonLabel : '') + '.',
      href: old.reviewable === false
        ? '' : '/result?session_id=' + encodeURIComponent(old.session_id),
    };
  }

  // ── Đọc một dòng `responses` đã lưu ────────────────────────────────────────
  //
  // `responses.feedback` giữ NGUYÊN hình dạng mà `_showFeedback` nhận lúc chấm
  // xong (band_fc/lr/gra/p, các đoạn nhận xét, strengths, improvements…), nên
  // xem lại KHÔNG cần một bộ vẽ thứ hai — dựng lại đúng object ấy là đủ. Hai
  // bộ vẽ song song cho cùng một nội dung là hai chỗ để trôi khỏi nhau.

  function _respFeedback(r) {
    var raw = r && r.feedback;
    if (!raw) return null;
    if (typeof raw === 'object') return raw;
    try { return JSON.parse(raw); } catch (e) { return null; }
  }

  function _respGraded(r) {
    // 'completed' là trạng thái duy nhất có nhận xét để đọc. Thiếu cột (dữ liệu
    // cũ) thì suy từ chỗ có nhận xét hay không, chứ không mặc định là xong.
    if (!r) return false;
    if (r.grading_status) return r.grading_status === 'completed';
    return !!_respFeedback(r);
  }

  /** Đã ghi âm và đã lưu, nhưng bộ chấm hỏng — KHÁC hẳn "đang chấm". */
  function _respFailed(r) {
    return !!(r && r.grading_status === 'failed');
  }

  function _respBand(r) {
    // Ưu tiên band ĐÃ HIỆU CHỈNH theo phát âm — đó là con số trang kết quả và
    // bảng của giáo viên dùng; hiện số thô ở đây sẽ mâu thuẫn với cả hai.
    if (!r) return null;
    var b = (r.final_overall_band != null) ? r.final_overall_band : r.overall_band;
    return (b == null || isNaN(parseFloat(b))) ? null : parseFloat(b);
  }

  /**
   * `pronunciation_payload` là một CHUỖI JSON nằm trong cột jsonb (4696/4696
   * dòng trên prod) — đọc thẳng ra sẽ là chuỗi, và `.words` thành undefined.
   */
  function _pronPayload(r) {
    var raw = r && r.pronunciation_payload;
    if (!raw) return {};
    if (typeof raw === 'string') {
      try { raw = JSON.parse(raw); } catch (e) { return {}; }
    }
    return (raw && typeof raw === 'object') ? raw : {};
  }

  /** Dòng đã lưu → đúng object `_showFeedback` nhận lúc vừa chấm xong. */
  function _respToFeedbackData(r) {
    var fb = _respFeedback(r) || {};
    var failed = r && (r.grading_status === 'failed' || fb._failed);
    return Object.assign({}, fb, failed ? {
      _stub: true,
      _aiUnavailable: true,
      _error: 'Chấm điểm AI đang tạm gián đoạn. Bản ghi âm và transcript của bạn đã được lưu.',
    } : {}, {
      response_id:      r.id,
      transcript:       r.transcript || fb.transcript || '',
      duration_seconds: r.duration_seconds != null ? r.duration_seconds : fb.duration_seconds,
      overall_band:     _respBand(r),
      // Phát âm được đo lúc chấm và lưu thành cột riêng; `_showFeedback` đọc
      // `data.pronunciation`, nên gói lại đúng hình dạng ấy. Chưa đo được thì
      // để trống — hàm kia đã có nhánh nói thật về việc thiếu.
      pronunciation: (r.pronunciation_status === 'completed'
                      && r.pronunciation_score != null)
        // Tên cột DB KHÁC tên bộ vẽ đọc (`_renderPronBlock` dùng
        // fluency_score/accuracy_score/completeness_score). Đưa nguyên tên cột
        // xuống thì điểm tổng hiện ra còn ba ô con thành dấu gạch — trong khi
        // dữ liệu vẫn nằm đó. Ánh xạ y như trang kết quả đang làm.
        ? Object.assign({
            status:              'completed',
            pronunciation_score: r.pronunciation_score,
            fluency_score:       r.pronunciation_fluency,
            accuracy_score:      r.pronunciation_accuracy,
            completeness_score:  r.pronunciation_completeness,
          }, _pronPayload(r))
        : null,
    });
  }

  function _renderSheet() {
    if (!_sheet) return;
    var nativeLocked = _sheetLocked();
    var nativeDone = _sheet.slots.filter(function (s) {
      return s.state === 'saved' || s.state === 'ungraded';
    }).length;
    var nativeTotal = _sheet.slots.length;
    var nativeReady = nativeDone === nativeTotal;
    var nativeUngraded = _sheet.slots.filter(function (s) {
      return s.state === 'ungraded';
    }).length;
    var nativeSubmitNote = nativeLocked
      ? _sheetLockNote(nativeDone, nativeTotal)
      : (nativeReady
          ? (nativeUngraded
              ? 'Đã lưu cả ' + nativeTotal + ' câu, nhưng ' + nativeUngraded + ' câu máy chưa '
                + 'chấm được. Bạn vẫn nộp được — điểm những câu ấy sẽ để trống.'
              : 'Đã lưu cả ' + nativeTotal + ' câu. Nộp để chốt bài.')
          : 'Đã lưu ' + nativeDone + '/' + nativeTotal + ' câu — lưu nốt rồi mới nộp được.');
    var deadlineNote = nativeDone > 0 ? _classDeadlineNote('Nộp bài', 'phiếu') : '';
    var expiredWork = _classExpiredWork('Nộp bài', 'phiếu', 'ở ');
    var nativeSlots = _sheet.slots.map(function (s, i) {
      var recording = s.state === 'recording';
      var busy = _sheet.recIdx !== -1 && _sheet.recIdx !== i;
      var recordLabel = recording ? 'Dừng ghi âm'
        : (s.state === 'retry' ? 'Ghi lại'
          : ((s.state === 'saved' || s.state === 'ungraded') ? 'Ghi âm lại' : 'Ghi âm'));
      return Object.freeze({
        key: (s.q && s.q.id) || String(i),
        index: i,
        state: s.state,
        status: _SHEET_LABEL[s.state] || s.state,
        audioAvailable: !!(s.q && s.q.audio_url),
        isCueCard: !!(s.q && s.q.question_type === 'cuecard'),
        questionText: (s.q && s.q.question_text) || '',
        cueBullets: (s.q && Array.isArray(s.q.cue_card_bullets))
          ? s.q.cue_card_bullets.slice() : [],
        cueReflection: (s.q && s.q.cue_card_reflection) || '',
        replays: s.replays || 0,
        recording: recording,
        busy: busy,
        recordLabel: recordLabel,
        canRetry: !nativeLocked && !!s.retryBlob && s.retryReason !== 'session_expired',
        retryLabel: s.retryReason === 'mic_lost' ? 'Gửi bản này' : 'Gửi lại bản ghi',
        canReview: s.state === 'saved' && !!s.resp,
        band: (s.band === null || s.band === undefined) ? null : Number(s.band),
        note: s.error || (s.state === 'grading'
          ? 'Bạn làm câu kia được ngay, không phải chờ.'
          : ''),
        noteTone: s.error ? 'error' : '',
      });
    });
    if (_updateNativeView('sheet', {
      slots: nativeSlots,
      meterVisible: nativeTotal >= 4,
      done: nativeDone,
      total: nativeTotal,
      ready: nativeReady && !nativeLocked,
      locked: nativeLocked,
      submitNote: nativeSubmitNote,
      deadlineNote: deadlineNote,
      expiredWork: expiredWork,
      submitLabel: nativeLocked ? 'Đã chốt' : 'Nộp bài',
    })) {
      _syncMeterTop();
      return;
    }
    var wrap = $('sheet-slots');
    if (!wrap) return;

    wrap.innerHTML = (expiredWork
      ? '<p class="ds-callout practice-warning-callout">' + _esc(expiredWork.text)
        + (expiredWork.href ? ' <a href="' + _esc(expiredWork.href) + '">Xem lại bài cũ</a>' : '')
        + '</p>'
      : '') + _sheet.slots.map(function (s, i) {
      var recording = s.state === 'recording';
      var busy = _sheet.recIdx !== -1 && _sheet.recIdx !== i;
      // Nút ghi âm nói ĐÚNG việc nó làm ở trạng thái hiện tại — "Ghi âm" khi
      // chưa làm, "Dừng" khi đang ghi, "Ghi âm lại" khi đã lưu. Một nhãn dùng
      // chung cho ba việc là bắt người ta đoán.
      var recLabel = recording ? 'Dừng ghi âm'
        : (s.state === 'retry' ? 'Ghi lại'
          : ((s.state === 'saved' || s.state === 'ungraded') ? 'Ghi âm lại' : 'Ghi âm'));
      // Hết hạn / đã chốt: phiếu thành CHỈ ĐỌC. Bài cũ vẫn xem lại được, chỉ
      // không nhận bài mới — để học viên khỏi nói xong mười câu rồi mới biết
      // là muộn.
      var locked = _sheetLocked();
      var band = (s.band === null || s.band === undefined) ? ''
        : '<span class="av-slot__band">' + Number(s.band).toFixed(1) + '</span>';
      var note = s.error
        ? '<p class="av-slot__note" data-tone="error">' + _esc(s.error) + '</p>'
        : (s.state === 'grading'
            ? '<p class="av-slot__note">Bạn làm câu kia được ngay, không phải chờ.</p>'
            : '');
      var replays = s.replays
        ? '<span class="av-slot__replays">đã nghe ' + s.replays + ' lần</span>' : '';
      // XEM NHẬN XÉT — chỉ khi thật sự có gì để đọc. Một điểm số trần trụi
      // không nói được vì sao; ở các chế độ luyện tập khác học viên luôn được
      // đọc nhận xét đầy đủ sau mỗi câu, và bài tập lớp không có lý do gì
      // nghèo hơn.
      var review = (s.state === 'saved' && s.resp)
        ? '<button type="button" class="btn btn-ghost" data-review="' + i + '">Xem nhận xét</button>'
        : '';
      var retry = (!locked && s.retryBlob && s.retryReason !== 'session_expired')
        ? '<button type="button" class="btn btn-primary" data-retry="' + i + '"'
          + (busy ? ' disabled' : '') + '>' + (s.retryReason === 'mic_lost' ? 'Gửi bản này' : 'Gửi lại bản ghi') + '</button>'
        : '';

      var cue = s.q && s.q.question_type === 'cuecard'
        ? '<div class="av-slot__cue">'
          + '<p class="av-slot__cue-question">' + _esc(s.q.question_text || '') + '</p>'
          + '<p class="av-slot__cue-label">You should say:</p>'
          + '<ul>' + ((s.q.cue_card_bullets || []).map(function (bullet) {
            return '<li>' + _esc(bullet) + '</li>';
          }).join('')) + '</ul>'
          + (s.q.cue_card_reflection
            ? '<p class="av-slot__cue-reflection">' + _esc(s.q.cue_card_reflection) + '</p>'
            : '')
          + '</div>'
        : '<button type="button" class="av-slot__listen" data-listen="' + i + '"'
          + (s.q.audio_url ? '' : ' disabled') + '>'
          + '<span class="av-slot__listen-icon" aria-hidden="true">▶</span>'
          + '<span>' + (s.q.audio_url ? 'Nghe câu hỏi' : 'Chưa có bản đọc đề') + '</span>'
          + replays
          + '</button>';

      return '<section class="av-slot" data-state="' + s.state + '" data-idx="' + i + '">'
        + '<span class="av-slot__spine" aria-hidden="true"></span>'
        + '<div class="av-slot__body">'
        +   '<div class="av-slot__head">'
        +     '<span class="av-slot__no">Câu ' + (i + 1) + '</span>'
        +     '<span class="av-slot__status">' + _SHEET_LABEL[s.state] + '</span>'
        +   '</div>'
        +   cue
        +   '<div class="av-slot__actions">'
        +     (locked ? ''
        :       '<button type="button" class="btn ' + (recording ? 'btn-danger' : 'btn-secondary')
              +   '" data-rec="' + i + '"' + (busy ? ' disabled' : '') + '>' + recLabel + '</button>')
        +     retry
        +     review
        +     band
        +   '</div>'
        +   note
        + '</div></section>';
    }).join('');

    // 'ungraded' TÍNH LÀ XONG. Bài đã lên máy chủ rồi; máy chấm hỏng là việc
    // của hệ thống, không phải việc học viên phải sửa. Không tính thì nút Nộp
    // khoá vĩnh viễn và em ấy bị nhốt trong một bài không có lối ra.
    var done = _sheet.slots.filter(function (s) {
      return s.state === 'saved' || s.state === 'ungraded';
    }).length;
    var total = _sheet.slots.length;
    var ready = done === total;
    var lockedNow = _sheetLocked();
    $('sheet-submit').dataset.ready = String(ready && !lockedNow);
    // NÓI RÕ còn thiếu gì. Một nút mờ không lý do khiến học viên bấm mấy lần
    // rồi tưởng trang hỏng.
    // Nói RÕ khi có câu chưa chấm được. "Đã lưu cả 12 câu" mà thiếu điểm sẽ
    // khiến học viên tưởng mình bị chấm 0 — trong khi bài các em không sai gì.
    var ungraded = _sheet.slots.filter(function (s) {
      return s.state === 'ungraded';
    }).length;
    $('sheet-submit-note').textContent = lockedNow
      ? _sheetLockNote(done, total)
      : (ready
          ? (ungraded
              ? 'Đã lưu cả ' + total + ' câu, nhưng ' + ungraded + ' câu máy chưa '
                + 'chấm được. Bạn vẫn nộp được — điểm những câu ấy sẽ để trống.'
              : 'Đã lưu cả ' + total + ' câu. Nộp để chốt bài.')
          : 'Đã lưu ' + done + '/' + total + ' câu — lưu nốt rồi mới nộp được.')
        + (deadlineNote ? ' ' + deadlineNote : '');
    $('btn-sheet-submit').disabled = !ready || lockedNow;
    $('btn-sheet-submit').textContent = lockedNow ? 'Đã chốt' : 'Nộp bài';
    _renderSheetMeter(done, total);
  }

  // Từ mấy câu trở lên thì đáy phiếu ra khỏi màn hình. Bốn là chỗ điều đó bắt
  // đầu đúng trên điện thoại; dưới ngưỡng ấy thanh tiến độ chỉ là thứ nhắc lại
  // những gì đã nằm sẵn trong tầm mắt.
  var _SHEET_METER_FROM = 4;

  // Thanh ngữ cảnh của trang cũng `sticky top-0`, và nó nằm ở z-30 — cao hơn
  // thanh tiến độ. Hai thứ cùng dính ở đỉnh thì thanh tiến độ chui xuống dưới
  // và biến mất đúng lúc cần nhất: khi học viên đã cuộn qua vài ô.
  //
  // Đo thay vì đoán: thanh ấy cao bao nhiêu là do `py-3` cộng nội dung bên
  // trong, không có con số nào trong CSS. Ghim một hằng số ở đây là ghim một
  // giá trị sẽ sai ngay lần đầu ai đó đổi cỡ chữ trong thanh.
  function _syncMeterTop() {
    // The exam room (EXAMSPEAK-0072) swaps the context bar for FocusShell's
    // sticky bar, which mounts lazily; the next render or resize measures it.
    var bar = document.querySelector('.practice-context-bar')
      || document.querySelector('[data-speaking-room-root] header');
    var sheet = $('state-sheet');
    if (!bar || !sheet) return;
    sheet.style.setProperty('--practice-meter-top', bar.offsetHeight + 'px');
  }

  function _renderSheetMeter(done, total) {
    var box = $('sheet-meter');
    if (!box) return;
    if (total < _SHEET_METER_FROM) { box.hidden = true; return; }
    box.hidden = false;
    _syncMeterTop();
    // Mỗi vạch là MỘT câu, đúng thứ tự. "3/12" không nói được các em đã bỏ qua
    // câu nào, mà làm câu nào trước cũng được — nên dãy vạch mới là thứ trả lời
    // câu hỏi thật: "còn câu nào chưa làm?".
    $('sheet-ticks').innerHTML = _sheet.slots.map(function (s) {
      return '<i data-state="' + s.state + '"></i>';
    }).join('');
    $('sheet-meter-count').innerHTML =
      'Đã lưu <strong>' + done + '/' + total + '</strong>';
  }

  function _sheetListen(i) {
    var s = _sheet && _sheet.slots[i];
    if (!s || !s.q.audio_url) return;
    s.replays += 1;
    // Một trình phát dùng chung: hai câu phát chồng nhau thì không nghe được câu
    // nào, và học viên tưởng audio hỏng.
    if (!_sheetAudio) _sheetAudio = new Audio();
    _sheetAudio.pause();
    _sheetAudio.src = s.q.audio_url;
    _sheetAudio.play().catch(function () {
      s.error = 'Trình duyệt chặn phát tự động — bấm lại giúp nhé.';
      _renderSheet();
    });
    _renderSheet();
  }
  var _sheetAudio = null;

  async function _sheetToggleRec(i) {
    var generation = _playerGeneration;
    var s = _sheet && _sheet.slots[i];
    if (!s) return;
    if (_roomReadOnly() && _sheet.recIdx !== i) return; // R149: stop only
    if (_sheet.recIdx === i) {
      var pendingRecorder = _getNativeRecorder();
      if (pendingRecorder && pendingRecorder.isStarting()) {
        pendingRecorder.reset();
        _analyser = null;
        s.state = s.prevState || s.hadWork || 'idle';
        s.prevState = null;
        s.error = null;
        _sheet.recIdx = -1;
        _renderSheet();
        return;
      }
      stopRecording();
      return;
    }
    if (_sheet.recIdx !== -1) return;      // một micro: ô khác đang ghi
    // Nhớ trạng thái CŨ để trả lại nguyên vẹn nếu micro không mở được.
    var prevState = s.state;
    // Và ghi lên chính ô ấy: `onstop` chạy SAU khi ô đã sang 'recording', nên
    // đọc `s.state` ở đó luôn ra 'recording' và không bao giờ biết ô này vốn đã
    // có bài trên máy chủ (codex PR 942 — lỗi trong chính bản vá vòng trước).
    //
    // Giữ nguyên TÊN trạng thái chứ không rút thành true/false: một ô 'saved'
    // ghi lại mà hỏng phải quay về 'saved' — hạ nó xuống 'ungraded' là giấu mất
    // nút "Xem nhận xét" của một bài ĐÃ CHẤM XONG trên máy chủ.
    s.hadWork = (prevState === 'saved' || prevState === 'ungraded') ? prevState : null;
    s.prevState = prevState;
    s.error = null;
    s.state = 'recording';
    _sheet.recIdx = i;
    _renderSheet();
    // Kiểm GIÁ TRỊ TRẢ VỀ, không chỉ bắt ngoại lệ: startRecording xử lý lỗi
    // micro bên trong (hiện thông báo) rồi trả về bình thường, nên `catch` một
    // mình sẽ không bao giờ chạy — và ô kẹt ở "đang ghi âm" với mọi nút khác
    // bị khoá cho tới khi tải lại trang.
    var ok = false;
    try {
      ok = await startRecording();
    } catch (err) {
      ok = false;
    }
    if (!_playerActive || generation !== _playerGeneration) return;
    // The same button can cancel a native start while getUserMedia is pending.
    // Its original invocation resumes later and must not overwrite that reset.
    if (_sheet.recIdx !== i) return;
    if (!ok) {
      // Trả về ĐÚNG trạng thái trước đó, đừng suy từ `band`. Ô 'ungraded' cố ý
      // không có band, nên suy-từ-band sẽ hạ nó xuống 'idle' — tức là vứt một
      // bài ĐÃ LÊN MÁY CHỦ khỏi số đếm và khoá lại nút Nộp, chỉ vì micro không
      // mở được ở lần thử lại (codex #942).
      s.state = prevState;
      s.prevState = null;
      s.error = 'Không ghi âm được. Kiểm tra quyền dùng micro rồi thử lại.';
      _sheet.recIdx = -1;
      _renderSheet();
    } else {
      // Starting a fresh take is the learner's explicit decision to replace the
      // locally retained failed take. Do not discard it before the microphone
      // actually starts: permission failure must leave the retry option intact.
      s.retryBlob = null;
      s.retryDuration = null;
      s.retryHadWork = null;
      s.retryReason = null;
    }
  }

  function _sheetOnRecorded(blob) {
    var i = _sheet.recIdx;
    var s = _sheet.slots[i];
    // Ô ĐÃ CÓ BÀI TRÊN MÁY CHỦ trước lần ghi này — cờ do `_sheetToggleRec` đặt
    // LÚC BẤM. Không đọc `s.state` ở đây: lúc này ô đã sang 'recording'.
    var hadWork = (s && s.hadWork) || null;   // 'saved' | 'ungraded' | null
    // Máy có thể dừng ghi khi phiếu đã nhả ô ra (hết giờ tối đa, hoặc một lỗi
    // trước đó đã đặt lại recIdx). Không có ô để gắn thì bỏ bản ghi còn hơn
    // `slots[-1].state = …` làm nổ trang giữa lúc học viên đang làm bài.
    if (!s) return;
    s.prevState = null;
    _sheet.recIdx = -1;
    _sheetSubmitOrHold(s, blob, hadWork);
  }

  function _sheetRetrySubmission(i) {
    if (_roomReadOnly()) return;
    var s = _sheet && _sheet.slots[i];
    if (!s || !s.retryBlob || s.retryReason === 'session_expired' || s.state === 'grading') return;
    _sheetSubmitBlob(s, s.retryBlob, s.retryHadWork || null, s.retryDuration);
  }

  function _sheetSubmitBlob(s, blob, hadWork, duration) {
    var generation = _playerGeneration;
    if (_sheetCheckLength(s, blob, hadWork, duration)) return;
    s.retryBlob = null;
    s.retryDuration = null;
    s.retryHadWork = null;
    s.retryReason = null;
    s.state = 'grading';
    s.error = null;
    _renderSheet();

    _submitGradingEager(_sessionId, s.q.id, blob, {
      rethrow: true,
      priorResponseId: s.resp && (s.resp.id || s.resp.response_id),
    })
      .then(function (res) {
        if (!_playerActive || generation !== _playerGeneration) return;
        var g = (res && res.grading) ? res.grading : res;
        // `_stub` = máy chủ đã LƯU bài nhưng bộ chấm hỏng (200, không phải lỗi
        // mạng — nên `catch` bên dưới không bao giờ chạy). Không đọc cờ này thì
        // ô hiện "Đã lưu" mà không có điểm, không một lời giải thích nào.
        var stub = !!(g && g._stub);
        _roomSessionBack();
        s.state = stub ? 'ungraded' : 'saved';
        s.band = (g && g.overall_band) || null;
        if (stub && g._reason === 'reconciled_pending_grading') {
          s.error = (g._error || 'Bản ghi đã lưu, máy đang hoàn tất chấm câu này.')
            + ' Bạn vẫn có thể nộp bài; điểm sẽ cập nhật từ bản đã lưu.';
        } else {
          s.error = stub
            ? 'Bài của bạn đã lưu, nhưng máy chưa chấm được câu này. Bạn vẫn nộp '
              + 'được — hoặc ghi âm lại để thử chấm lần nữa.'
            : null;
        }
        // Giữ lý do máy chủ đưa để lượt điều tra sau đọc được từ console, mà
        // KHÔNG bày ra màn hình: học viên không cần đọc lỗi kỹ thuật.
        if (stub && g._reason) {
          try { console.warn('[sheet] chấm hỏng câu', s.q.id, '—', g._reason); } catch (e) {}
        }
        // Giữ NGUYÊN phản hồi chấm để "Xem nhận xét" đọc được ngay, không bắt
        // học viên tải lại trang mới thấy nhận xét của câu mình vừa nói.
        // Hình dạng ở đây đã là hình dạng `_showFeedback` nhận, nên đánh dấu
        // để `_sheetReview` khỏi cố dựng lại từ một dòng cơ sở dữ liệu.
        s.resp = g ? Object.assign({}, g, { _live: true }) : null;
        s.retryBlob = null;
        s.retryDuration = null;
        s.retryHadWork = null;
        s.retryReason = null;
      })
      .catch(function (err) {
        if (!_playerActive || generation !== _playerGeneration) return;
        var detail = err && err.detail;
        if ((err && err.code === 'audio_too_short') || (detail && detail.code === 'audio_too_short')) {
          _sheetAudioTooShort(s, blob, hadWork, Object.assign({ duration_seconds: duration }, detail || {}));
          return;
        }
        if ((err && err.code === 'no_answer') || (detail && detail.code === 'no_answer')) {
          _sheetNoAnswer(s, blob, hadWork, err, detail);
          return;
        }
        // KHÔNG để ô về "đã lưu": bài này chưa tới server, và để nó xanh nghĩa
        // là học viên bấm Nộp rồi mất câu trả lời mà không biết.
        //
        // Nhưng nếu ô ĐÃ CÓ bài từ trước thì bản cũ vẫn còn nguyên trên server:
        // hạ nó về 'chưa làm' là nói sai và khoá luôn nút Nộp. Chỉ lần ghi ĐẦU
        // TIÊN giữ trạng thái retry cùng chính blob ấy.
        s.state = hadWork || 'retry';
        s.retryBlob = blob;
        s.retryDuration = duration;
        s.retryHadWork = hadWork;
        var clearReason = Boolean(err && err.code && _DEFINITIVE_SPEAKING_RETRY_CODES[err.code]);
        // C3: session_expired keeps the local blob for replay while hiding "Gửi lại".
        s.retryReason = (clearReason && err.code === 'session_expired') ? 'session_expired' : null;
        if (clearReason) {
          var reasonMsg = (typeof err.message === 'string' && err.message.trim()) || 'Chưa gửi được câu này.';
          s.error = hadWork
            ? 'Lần ghi âm lại này chưa gửi được, bản ghi trước vẫn còn. ' + reasonMsg
            : reasonMsg;
        } else {
          s.error = hadWork
            ? 'Lần ghi âm lại này chưa gửi được — bản ghi trước vẫn còn. Bạn có thể gửi lại bản mới.'
            : 'Chưa gửi được câu này. Bản ghi vẫn còn trên thiết bị — hãy gửi lại.';
        }
        _reportSpeakingUploadRetryKept(
          'sheet',
          typeof _sessionId !== 'undefined' ? _sessionId : null,
          s && s.q ? s.q.id : null,
          typeof _sessionData !== 'undefined' && _sessionData ? _sessionData.part : null,
          typeof _sessionData !== 'undefined' && _sessionData ? _sessionData.mode : null,
          err
        );
        _roomExpired(err);
      })
      .then(function () {
        if (_playerActive && generation === _playerGeneration) _renderSheet();
      });
  }

  function _reportSpeakingUploadRetryKept(surface, sessionId, questionId, part, mode, err) {
    try {
      var seen = _reportSpeakingUploadRetryKept._seen
        || (_reportSpeakingUploadRetryKept._seen = new Set());
      var key = String(sessionId == null ? '' : sessionId) + ':'
        + String(questionId == null ? '' : questionId);
      if (seen.has(key)) return;
      if (typeof window === 'undefined' || !window || !window.aver
          || typeof window.aver.reportError !== 'function') {
        return;
      }
      seen.add(key);
      var detail = err && err.detail;
      var status = err && typeof err.status === 'number' && isFinite(err.status)
        ? err.status : null;
      var rawCode = err && (err.code || (detail && detail.code));
      var code = typeof rawCode === 'string' && rawCode.trim()
        ? rawCode.trim().slice(0, 64)
        : null;
      window.aver.reportError('speaking upload kept for retry', {
        type: 'speaking_upload_retry_kept',
        surface: surface,
        part: part != null ? part : null,
        mode: mode != null ? mode : null,
        status: status,
        code: code,
      }, { dedupeKey: 'speaking_upload_retry_kept:' + surface + ':' + key });
    } catch (_e) {}
  }

  function _sheetNoAnswer(s, blob, hadWork, err, detail) {
    var msg = (detail && typeof detail.message === 'string' && detail.message.trim())
      || (err && typeof err.message === 'string' && err.message.trim())
      || 'Không nhận dạng được giọng nói. Hãy kiểm tra microphone và thử lại.';
    s.state = hadWork || 'idle';
    // C4: clear all 4 retry fields so unsent count & submit dialog stay truthful.
    s.retryBlob = null;
    s.retryDuration = null;
    s.retryHadWork = null;
    s.retryReason = null;
    s.error = msg + (hadWork ? ' Bản ghi trước vẫn còn.' : '');
    if (_recordedBlob === blob) _resetRecorder();
  }

  function _sheetAudioTooShort(s, blob, hadWork, detail) {
    var part = detail.part || (_sessionData && _sessionData.part);
    s.state = hadWork || 'idle';
    s.retryBlob = null;
    s.retryDuration = null;
    s.retryHadWork = null;
    s.retryReason = null;
    s.error = 'Bản ghi quá ngắn cho Part ' + part + ' (' +
      Number(detail.duration_seconds).toFixed(1) + 's < ' +
      (detail.min_seconds || MIN_RECORD_SEC[part]) + 's tối thiểu). Hãy ghi âm lại';
    // A late rejection must not reset another slot's newer recording.
    if (_recordedBlob === blob) _resetRecorder();
  }

  function _sheetCheckLength(s, blob, hadWork, duration) {
    if (typeof duration !== 'number') return false;
    var part = _sessionData && _sessionData.part;
    if (!MIN_RECORD_SEC[part] || duration >= MIN_RECORD_SEC[part]) return false;
    _sheetAudioTooShort(s, blob, hadWork, {
      part: part, duration_seconds: duration, min_seconds: MIN_RECORD_SEC[part],
    });
    _renderSheet();
    return true;
  }

  // Answer sheet, outside the exam room: the mic track ended mid-take, so the
  // take is cut. Do NOT submit it (it could replace an answer already saved);
  // hold it on the device like a failed send. "Gửi bản này" goes through
  // _sheetRetrySubmission → _sheetSubmitBlob, so the length gate still applies.
  function _sheetSubmitOrHold(s, blob, hadWork) {
    var elapsed = typeof _elapsedSecs === 'number' ? _elapsedSecs : undefined;
    if (!_examRoomMode && _streamTrackEnded()) _sheetHoldMicLost(s, blob, hadWork, elapsed);
    else _sheetSubmitBlob(s, blob, hadWork, elapsed);
  }

  function _sheetHoldMicLost(s, blob, hadWork, elapsed) {
    s.state = hadWork || 'retry';
    s.retryBlob = blob;
    s.retryDuration = elapsed;
    s.retryHadWork = hadWork;
    s.retryReason = 'mic_lost';
    s.error = 'Mất kết nối micro ở giây ' + Math.floor(typeof elapsed === 'number' ? elapsed : 0)
      + '. Bản ghi chưa gửi'
      + (hadWork ? ', bài trước vẫn giữ nguyên' : '')
      + '. Bấm Gửi bản này, hoặc Ghi lại.';
    _reportMicLost(true, elapsed);
    _renderSheet();
  }

  /**
   * Xem lại một câu của phiếu: DÙNG LẠI đúng màn nhận xét của luồng luyện tập.
   *
   * Không dựng một bộ vẽ rút gọn riêng — học viên đã quen màn kia, và hai bộ
   * vẽ cho cùng một nội dung là hai chỗ để trôi khỏi nhau.
   */
  var _sheetAudioUrls = null;      // question_id → URL đã ký
  var _sheetReviewRun = 0;

  /**
   * URL phát lại của các câu trong phiên. Nạp MỘT lần, lúc cần đầu tiên: bài
   * tập lớp có tới 12 câu và phần lớn lượt mở phiếu không xem lại câu nào.
   * Hỏng thì trả `{}` — màn xem lại vẫn có nhận xét, chỉ thiếu nút nghe.
   */
  async function _loadSheetAudioUrls() {
    if (_sheetAudioUrls) return _sheetAudioUrls;
    var generation = _playerGeneration;
    var sessionId = _sessionId;
    try {
      // Endpoint trả một MẢNG [{question_id, url}], không phải object — dựng
      // bảng tra ở đây thay vì đoán hình dạng.
      var rows = await window.api.get('/sessions/' + sessionId + '/audio-urls');
      if (!_playerActive || generation !== _playerGeneration || sessionId !== _sessionId) return {};
      var map = {};
      (rows || []).forEach(function (x) {
        if (x && x.question_id && x.url) map[x.question_id] = x.url;
      });
      _sheetAudioUrls = map;
    } catch (e) {
      if (!_playerActive || generation !== _playerGeneration || sessionId !== _sessionId) return {};
      _sheetAudioUrls = {};
    }
    return _sheetAudioUrls;
  }

  async function _sheetReview(i) {
    var generation = _playerGeneration;
    var reviewRun = ++_sheetReviewRun;
    var s = _sheet && _sheet.slots[i];
    if (!s || !s.resp) return;
    _sheetReviewIdx = i;
    var urls = await _loadSheetAudioUrls();
    if (!_playerActive || generation !== _playerGeneration || reviewRun !== _sheetReviewRun) return;
    // TẮT test-mode trong lúc xem lại. `_showFeedback` mở đầu bằng một nhánh
    // test-mode gom kết quả rồi `_advanceTestMode()` — bài giao lớp HOÀN TOÀN
    // có thể mang mode `test_part` (admin chọn "Luyện từng Part"), nên bấm
    // "Xem nhận xét" sẽ đá học viên sang luồng tuần tự cũ thay vì hiện nhận
    // xét em ấy vừa xin xem.
    var savedMode = _testMode;
    _testMode = null;
    try {
      // `_live` = phản hồi vừa chấm xong (đã đúng hình dạng); còn lại là dòng
      // đọc từ cơ sở dữ liệu, phải dựng lại.
      var data = s.resp._live ? Object.assign({}, s.resp) : _respToFeedbackData(s.resp);
      data._review = true;
      data._reviewAudioUrl = urls[s.q.id]
        || (s.resp.audio_url && !s.resp._live ? s.resp.audio_url : null);
      _showFeedback(data);
    } finally {
      _testMode = savedMode;
    }
    // `_showFeedback` bật hai nút điều hướng của luồng phễu. Ở đây không có
    // "câu tiếp theo" — học viên đang xem lại MỘT ô và cần về đúng chỗ cũ.
    var n = $('btn-next-q'); if (n) n.style.display = 'none';
    var f = $('btn-finish'); if (f) f.style.display = 'none';
    var b = $('btn-back-sheet'); if (b) b.style.display = '';
    if (window.lucide && window.lucide.createIcons) window.lucide.createIcons();
    window.scrollTo({ top: 0, behavior: 'instant' });
  }

  function _backToSheet() {
    _sheetReviewRun++;
    var b = $('btn-back-sheet'); if (b) b.style.display = 'none';
    _sheetReviewIdx = -1;
    _renderSheet();
    showState('sheet');
  }

  var _sheetReviewIdx = -1;

  async function _sheetSubmit() {
    if (_sheetSubmitting) return;
    // R149 CR: only the writing tab may complete the session (0066 FR-017); a
    // read-only tab does not see the other tab's unsent takes.
    if (_roomReadOnly()) return;
    var generation = _playerGeneration;
    var sessionId = _sessionId;
    var unsent = _sheet && _sheet.slots
      ? _sheet.slots.filter(function (s) { return !!s.retryBlob; }).length
      : 0;
    if (_examRoomMode && _roomSignedOut && _roomUnsentCount() > 0) {
      _roomDialog('expired', _roomUnsentCount());
      return;
    }
    if (unsent && _examRoomMode && !_roomConfirmed) {
      _roomDialog('submit', unsent);
      return;
    }
    if (unsent && !_examRoomMode) {
      if (typeof window.confirm !== 'function') {
        var unavailableMessage =
          'Còn bản ghi mới chưa gửi được. Hãy gửi lại bản ghi trước khi nộp bài.';
        if (!_updateNativeView('sheet', { submitNote: unavailableMessage })) {
          var unavailableNote = $('sheet-submit-note');
          if (unavailableNote) unavailableNote.textContent = unavailableMessage;
        }
        return;
      }
      var confirmSubmit = window.confirm(
          'Còn ' + unsent + ' bản ghi mới chưa gửi được. Nộp bây giờ sẽ dùng '
          + 'bản cũ trên máy chủ và bỏ các bản ghi mới. Bạn vẫn muốn nộp?'
      );
      if (!confirmSubmit) return;
    }
    _sheetSubmitting = true;
    var nativeSubmit = _updateNativeView('sheet', { submitting: true });
    var btn = nativeSubmit ? null : $('btn-sheet-submit');
    if (btn) { btn.disabled = true; btn.textContent = 'Đang nộp…'; }
    // Completion may fail and leave the learner on this page. Release rather
    // than destroy so the microphone indicator always turns off and a retry or
    // re-record can still acquire a fresh controller session.
    _releaseRecorderResources();
    try {
      await _roomAwaitCompletion(_completeSpeakingSession(sessionId));
    } catch (err) {
      if (!_playerActive || generation !== _playerGeneration) return;
      _sheetSubmitting = false;
      console.warn('[practice] sheet submit failed:', err);
      var failureMessage = speakingSubmitFailureCopy(err);
      _roomExpired(err);
      if (_updateNativeView('sheet', {
        submitting: false,
        submitNote: failureMessage,
      })) return;
      if (btn) { btn.disabled = false; btn.textContent = 'Nộp bài'; }
      $('sheet-submit-note').textContent = failureMessage;
      return;
    }
    if (!_playerActive || generation !== _playerGeneration || sessionId !== _sessionId) return;
    _navigateTo(_singleSessionResultUrl(sessionId));
  }

  // Item 127 (ERR-VI-COPY-1-B2): one Vietnamese sentence per completion
  // failure, chosen by HTTP status; never the raw server text or "HTTP …".
  // PATCH /complete answers 422 both for missing/ungraded responses and for a
  // band computation failure, with no code to tell them apart, so the 422
  // sentence stays neutral and never asks for a new recording.
  function speakingSubmitFailureCopy(err) {
    var status = err && typeof err === 'object' ? Number(err.status) || 0 : 0;
    if (status === 422) return 'Chưa nộp được: máy chủ chưa chốt được kết quả của phiếu này. Xem trạng thái từng câu trong phiếu, rồi bấm nộp lại sau ít phút.';
    // Final refusals: reloading or retrying cannot help, so do not suggest it.
    if (status === 409 && err.code === 'cohort_archived') return 'Chưa nộp được: lớp đã lưu trữ nên không nhận bài nộp mới. Bài của bạn vẫn được giữ.';
    if (status === 410) return 'Chưa nộp được: phiên làm bài đã hết thời gian tiếp tục. Dữ liệu cũ vẫn được lưu; hãy bắt đầu một phiên mới.';
    if (status === 409) return 'Chưa nộp được: bài làm vừa thay đổi ở nơi khác. Tải lại trang rồi nộp lại nhé.';
    if (status === 404) return 'Chưa nộp được: không tìm thấy bài làm này. Tải lại trang rồi thử lại nhé.';
    if (status === 401) return 'Chưa nộp được: phiên đăng nhập đã hết. Đăng nhập lại rồi bấm nộp lại.';
    if (status) return 'Chưa nộp được (mã ' + status + '). Bấm nộp lại sau ít phút nhé.';
    return 'Chưa nộp được: mất kết nối mạng. Kiểm tra mạng rồi bấm nộp lại.';
  }

  function _canOfferFollowup() {
    if (!_sessionData || _sessionData.followup_enabled !== true) return false;
    if (_sessionData.part !== 3) return false;
    if (_testMode || _sessionData.mode !== 'practice') return false;
    if (_sessionData.sitting_id || _sessionData.class_assignment_item_id) return false;
    if (_sheetReviewIdx >= 0) return false;
    if (_nextUngradedIdx(_currentIdx + 1) >= 0) return false;
    return !_questions.some(function (q) { return q && q.question_type === 'followup'; });
  }

  async function requestFollowup() {
    if (_followupLoading || !_canOfferFollowup()) return;
    var generation = _playerGeneration;
    var sessionId = _sessionId;
    _followupLoading = true;
    _followupError = '';
    _updateNativeView('feedback', {
      followupVisible: true,
      followupLoading: true,
      followupError: '',
    });
    var btnFollowup = $('btn-followup');
    if (btnFollowup) {
      btnFollowup.disabled = true;
      btnFollowup.textContent = 'Đang tạo câu hỏi…';
    }
    try {
      var res = await window.api.post('/sessions/' + sessionId + '/questions/followup', {});
      if (generation !== _playerGeneration || sessionId !== _sessionId) return;
      var q = res && res.question;
      if (!q || !q.id) {
        throw new Error('Phản hồi câu hỏi nối tiếp không hợp lệ.');
      }
      var existingIdx = _questions.findIndex(function (item) { return item && item.id === q.id; });
      if (existingIdx === -1) {
        _questions.push(q);
        _currentIdx = _questions.length - 1;
      } else {
        _currentIdx = existingIdx;
      }
      _followupLoading = false;
      _followupError = '';
      _updateNativeView('feedback', {
        followupVisible: false,
        followupLoading: false,
        followupError: '',
      });
      _showPrep();
    } catch (err) {
      if (generation !== _playerGeneration || sessionId !== _sessionId) return;
      _followupLoading = false;
      _followupError = 'Chưa tạo được câu hỏi nối tiếp. Bạn có thể chọn "Xong phiên" để xem kết quả.';
      _updateNativeView('feedback', {
        followupVisible: _canOfferFollowup(),
        followupLoading: false,
        followupError: _followupError,
      });
      if (btnFollowup) {
        btnFollowup.disabled = false;
        btnFollowup.textContent = 'Trả lời câu hỏi nối tiếp';
      }
    }
  }

  async function skipFollowup() {
    if (_roomReadOnly()) return;
    if (!_isFollowupQuestion(_currentQ)) return;
    _releaseRecorderResources();
    _recSubState = 'idle';
    _recordingDirty = false;
    _recordedBlob = null;
    await finishSession();
  }

  function nextQuestion() {
    if (_recSubState === 'recording') {
      _showRecError('Hãy nhấn "Dừng ghi âm" trước khi sang câu tiếp theo.');
      return;
    }
    var next = _nextUngradedIdx(_currentIdx + 1);
    if (next < 0) return;
    _currentIdx = next;
    _showPrep();
  }

  function _releaseRecorderResources() {
    if (_timerId) { _clearManagedEffect('recording-elapsed', _timerId, 'interval'); _timerId = null; }
    _stopWaveform();
    _clearP2SubmissionRetry();
    var nativeRecorder = _getNativeRecorder();
    if (nativeRecorder) {
      nativeRecorder.release();
    } else {
      if (_recorder && _recorder.state !== 'inactive') {
        _recorder.onstop = null;
        try { _recorder.stop(); } catch (_) {}
      }
      _recorder = null;
      if (_stream) {
        _stream.getTracks().forEach(function (t) { try { t.stop(); } catch (_) {} });
        _stream = null;
      }
      if (_audioCtx) { try { _audioCtx.close(); } catch (_) {} _audioCtx = null; }
    }
    _analyser = null;
  }

  async function finishSession() {
    if (_roomReadOnly()) return;
    if (_recSubState === 'recording') {
      _showRecError('Hãy nhấn "Dừng ghi âm" trước khi hoàn thành phiên.');
      return;
    }

    // Clean up timers and TTS
    if (_p2PrepTimerId)  {
      _clearManagedEffect('p2-prep-countdown', _p2PrepTimerId, 'interval');
      _p2PrepTimerId = null;
    }
    if (_p2SpeakTimerId) {
      _clearManagedEffect('p2-speak-countdown', _p2SpeakTimerId, 'interval');
      _p2SpeakTimerId = null;
    }
    _clearManagedEffect('p2-thank-you-delay', null, 'timeout');
    _stopAITts();
    _cancelSpeech();

    // Release mic and AudioContext (native route + legacy fallback).
    _releaseRecorderResources();

    // Release feedback audio blob URL
    if (_feedbackAudioUrl && _feedbackAudioIsBlob) {
      _revokeManagedObjectUrl('feedback-audio', _feedbackAudioUrl);
    }
    _feedbackAudioUrl = null;
    _feedbackAudioIsBlob = false;

    await _confirmPartCompletion(_sessionId, 'Đang tổng hợp kết quả…');
  }

  function destroy() {
    if (!_playerActive) return;
    _playerActive = false;
    _roomResumeCompletionPending = false;
    _playerGeneration++;
    _processingRun++;
    _sheetReviewRun++;

    if (_processingTimer) {
      _clearManagedEffect('processing-copy', _processingTimer, 'interval');
      _processingTimer = null;
    }
    if (_p2PrepTimerId) {
      _clearManagedEffect('p2-prep-countdown', _p2PrepTimerId, 'interval');
      _p2PrepTimerId = null;
    }
    if (_p2SpeakTimerId) {
      _clearManagedEffect('p2-speak-countdown', _p2SpeakTimerId, 'interval');
      _p2SpeakTimerId = null;
    }
    _clearManagedEffect('p2-thank-you-delay', null, 'timeout');
    _clearManagedEffect('recording-error-hide', null, 'timeout');
    _clearManagedEffect('grammar-entry-flash', null, 'timeout');
    _cancelFtCompletenessWait();
    if (_roomLevelTimer) { _clearManagedEffect('recording-level', _roomLevelTimer, 'interval'); _roomLevelTimer = null; }

    _ttsGeneration++;
    _stopAITts();
    _cancelSpeech();
    _ttsCache.clear();
    _releaseRecorderResources();
    _teardownRecordedPlayback();
    _applyListenOnlyUI(false);

    if (_feedbackReplayAudio) {
      _feedbackReplayAudio.onended = null;
      _feedbackReplayAudio.onerror = null;
      try { _feedbackReplayAudio.pause(); } catch (_) {}
      _feedbackReplayAudio = null;
    }
    if (_feedbackAudioUrl && _feedbackAudioIsBlob) {
      _revokeManagedObjectUrl('feedback-audio', _feedbackAudioUrl);
    }
    _feedbackAudioUrl = null;
    _feedbackAudioIsBlob = false;

    if (_sheetAudio) {
      _sheetAudio.onended = null;
      _sheetAudio.onerror = null;
      try { _sheetAudio.pause(); } catch (_) {}
      try { _sheetAudio.removeAttribute('src'); } catch (_) {}
      _sheetAudio = null;
    }

    _currentState = null;
    _recSubState = 'idle';
    _recordedBlob = null;
    _sessionId = null;
    _sessionData = null;
    _rendererAffinity = null;
    _navigate = null;
    _recordingDirty = false;
    _questions = [];
    _currentQ = null;
    _currentIdx = 0;
    _followupLoading = false;
    _followupError = '';
    _testMode = null;
    _testResults = [];
    _ftAllSessionIds = [];
    _ftServerParts = null;
    _ftPartCache = {};
    _ftReRecordActive = false;
    _ftReRecordChecking = false;
    _ftReRecordQueue = [];
    _ftReRecordReturn = null;
    _sittingId = null;
    _sheet = null;
    _sheetSubmitting = false;
    _fullTestRetryInFlight = false;
    _nextPartRetry = null;
    _nextPartRetryInFlight = false;
    _sheetAudioUrls = null;
    _sheetReviewIdx = -1;
    _meterTopBound = false;
    _currentUserId = null;
    if (_grammarFlashEntry) {
      _grammarFlashEntry.classList.remove('is-flash');
      _grammarFlashEntry = null;
    }
  }

  // ── Waveform visualiser ───────────────────────────────────────────────────────

  function _startWaveform() {
    _startRoomLevel();
    var canvas = $('rec-canvas');
    if (!canvas || !_analyser) return;
    var ctx = canvas.getContext('2d');
    var buf = new Uint8Array(_analyser.frequencyBinCount);

    function draw() {
      _waveAnimId = requestAnimationFrame(draw);
      _analyser.getByteTimeDomainData(buf);
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      ctx.beginPath();
      ctx.strokeStyle = 'rgba(20,184,166,0.85)';
      ctx.lineWidth   = 2;
      var sliceW = canvas.width / buf.length;
      var x = 0;
      for (var i = 0; i < buf.length; i++) {
        var v = buf[i] / 128.0;
        var y = (v * canvas.height) / 2;
        if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
        x += sliceW;
      }
      ctx.lineTo(canvas.width, canvas.height / 2);
      ctx.stroke();
    }
    draw();
  }

  function _stopWaveform() {
    _stopRoomLevel();
    if (_waveAnimId) { cancelAnimationFrame(_waveAnimId); _waveAnimId = null; }
  }

  // ── Reveal question text (Full Test) ─────────────────────────────────────────

  function _revealQuestionText() {
    if (_updateNativeView('prep', {
      revealTextVisible: true,
      revealButtonVisible: false,
    })) return;
    var revealWrap = $('prep-text-reveal');
    var revealBtn  = $('prep-reveal-btn');
    if (revealWrap) revealWrap.style.display = '';
    if (revealBtn)  revealBtn.style.display  = 'none';
  }

  // ── Escape HTML ───────────────────────────────────────────────────────────────

  function _esc(s) {
    // C4: delegate to the shared escaper (window.WC.escapeHtml, api.js);
    // local fallback kept so this module is safe if window.WC hasn't loaded.
    return (typeof window !== 'undefined' && window.WC && window.WC.escapeHtml)
      ? window.WC.escapeHtml(s)
      : String(s == null ? '' : s)
        .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  // ── Init ──────────────────────────────────────────────────────────────────────

  function _handleSheetSlotsClick(e) {
    var listen = e.target.closest('[data-listen]');
    if (listen) { _sheetListen(Number(listen.dataset.listen)); return; }
    var rev = e.target.closest('[data-review]');
    if (rev) { _sheetReview(Number(rev.dataset.review)); return; }
    var retry = e.target.closest('[data-retry]');
    if (retry && !retry.disabled) {
      _sheetRetrySubmission(Number(retry.dataset.retry));
      return;
    }
    var rec = e.target.closest('[data-rec]');
    if (rec && !rec.disabled) _sheetToggleRec(Number(rec.dataset.rec));
  }

  function _bindSheet() {
    var slots = $('sheet-slots');
    if (!slots) return;
    // React buttons call the public actions directly. Binding this delegated
    // legacy listener as well would execute listen/record/retry twice.
    if (_getNativeView()) return;
    // Uỷ quyền: phiếu được vẽ lại sau MỖI thay đổi trạng thái, nên nút gắn tay
    // sẽ mất ngay ở lần vẽ kế tiếp.
    _listenManaged('sheet-slots-click', slots, 'click', _handleSheetSlotsClick);
    var btn = $('btn-sheet-submit');
    if (btn) _listenManaged('sheet-submit-click', btn, 'click', _sheetSubmit);
  }

  function _isNextPracticeBootstrap(bootstrap) {
    return !!bootstrap
      && bootstrap.source === 'next-native-bootstrap-v1'
      && bootstrap.rendererAffinity === 'next'
      && typeof bootstrap.sessionId === 'string'
      && bootstrap.sessionId.length > 0
      && !!bootstrap.sessionData
      && typeof bootstrap.sessionData === 'object'
      && !Array.isArray(bootstrap.sessionData)
      && Array.isArray(bootstrap.questions)
      && bootstrap.questions.length > 0;
  }

  function _assertFullTestResponseLookup(sessionData) {
    if (!sessionData
        || sessionData.mode !== 'test_full'
        || sessionData.response_lookup_failed !== true) return;
    var lookupError = /** @type {any} */ (
      new Error('Không thể đọc tiến độ bài thi. Hãy tải lại trang trước khi ghi âm tiếp.')
    );
    lookupError.code = 'response_lookup_failed';
    throw lookupError;
  }

  async function init(bootstrap) {
    var generation = ++_playerGeneration;
    _playerActive = true;
    _roomResumeCompletionPending = false;
    _resumed = { graded: {}, count: 0, openedAt: -1, openedFailed: false, everySaved: false };
    _partCompletionWaiting = false;
    _partCompletionLeft = false;
    _sittingId = null;
    _ftAllSessionIds = [];
    _ftServerParts = null;
    _ftPartCache = {};
    _ftReRecordActive = false;
    _ftReRecordChecking = false;
    _ftReRecordQueue = [];
    _ftReRecordReturn = null;
    _sheet = null;
    _sheetSubmitting = false;
    _fullTestRetryInFlight = false;
    _nextPartRetry = null;
    _nextPartRetryInFlight = false;
    _testMode = null;
    _rendererAffinity = null;
    _navigate = null;
    _recordingDirty = false;
    _examRoomMode = false;
    _roomMicState = 'unknown';
    _roomDialogKind = null;
    _roomLeaveHref = '';
    _roomLeaving = false;
    _roomConfirmed = false;
    _roomSignedOut = false;
    _bindPlayerEffects();
    _bindSheet();
    showState('loading');

    // Kick off grammar article index fetch in background (ready before feedback shown)
    _fetchGrArticleIndex();

    // The Next route owns auth + session/question loading. Legacy pages still
    // call init() with no argument and retain the exact existing bootstrap.
    // Fail closed if a caller tries to pass a partial/forged handoff: falling
    // back to a second network bootstrap would hide a broken route contract.
    var hasNextBootstrap = _isNextPracticeBootstrap(bootstrap);

    if (bootstrap && !hasNextBootstrap) {
      var handoffError = /** @type {any} */ (new Error('invalid-next-practice-bootstrap'));
      handoffError.code = 'invalid_handoff';
      handoffError.userMessage = 'Dữ liệu khởi động bài luyện không hợp lệ. Hãy tải lại trang.';
      throw handoffError;
    }

    if (hasNextBootstrap) {
      _currentUserId = bootstrap.userId || null;
      _sessionId = bootstrap.sessionId;
      _rendererAffinity = 'next';
      _navigate = typeof bootstrap.navigate === 'function' ? bootstrap.navigate : null;
      _examRoomMode = bootstrap.examRoomMode === true;
      // R149 CR: with the room on, nothing records or sends until the tab
      // lock answers; the room grants the right (writer, or no lock to take).
      _roomWriteRight = !_examRoomMode;
      _publishWriteRight();
      _roomDetectMic();
    } else {
      var sb = window.getSupabase && window.getSupabase();
      if (!sb) { showError('Không thể khởi tạo Supabase.'); return; }

      var result = await sb.auth.getSession();
      if (!_playerActive || generation !== _playerGeneration) return;
      if (!result.data.session) {
        window.location.href = '/login';
        return;
      }
      // Stamp any debt WE create with the owner, so a shared browser cannot let
      // one account's 403 delete another account's record.
      _currentUserId = (result.data.session.user && result.data.session.user.id) || null;

      var params = new URLSearchParams(window.location.search);
      _sessionId = params.get('session_id');
    }

    // Settle an unpaid Speaking report from a previous visit — AFTER the
    // session check, never at top level. practice.js is deferred while
    // initSupabase() runs in a later inline script, so a top-level call carries
    // no Bearer token: it 401s, api.js redirects to login and resolves null,
    // and the success handler then CLEARS the debt (Codex review, PR #847).
    _retryOwedSpeakingReport();

    if (!_sessionId) {
      showError('Thiếu session_id trong URL. Hãy bắt đầu phiên mới từ Dashboard.');
      return;
    }

    // Load stored Part 2 topic for Full Test chaining
    try { _ftP2Topic = sessionStorage.getItem('ielts_ft_p2topic') || null; } catch (_) {}

    var loadMsg = $('loading-msg');

    try {
      var questions;
      if (!hasNextBootstrap) {
        var affinityClaim = await window.api.post(
          '/sessions/' + encodeURIComponent(_sessionId) + '/renderer-affinity',
          { renderer_affinity: 'legacy' }
        );
        if (!_playerActive || generation !== _playerGeneration) return;
        var claimedRenderer = affinityClaim && affinityClaim.renderer_affinity;
        if (claimedRenderer === 'next') {
          window.location.replace(
            '/practice/session?session_id=' + encodeURIComponent(_sessionId)
          );
          return;
        }
        if (claimedRenderer !== 'legacy') {
          throw new Error('Server không trả về renderer hợp lệ cho session.');
        }
        _rendererAffinity = claimedRenderer;
      }
      var ftServerCheck = { ok: true, kind: 'none' };
      if (hasNextBootstrap) {
        _sessionData = bootstrap.sessionData;
        _assertFullTestResponseLookup(_sessionData);
        ftServerCheck = _checkFullTestServerPartsBeforeStart(_sessionData, _sessionId);
        if (!ftServerCheck.ok) return;
        _roomView('frame', { examRoomSessionMode: (_sessionData && _sessionData.mode) || '' });
        questions = bootstrap.questions.slice();
      } else {
        if (loadMsg) loadMsg.textContent = 'Đang tải session...';
        _sessionData = await window.api.get('/sessions/' + _sessionId);
        if (!_playerActive || generation !== _playerGeneration) return;
        _assertFullTestResponseLookup(_sessionData);
        ftServerCheck = _checkFullTestServerPartsBeforeStart(_sessionData, _sessionId);
        if (!ftServerCheck.ok) return;

        if (loadMsg) loadMsg.textContent = 'Đang tải câu hỏi...';
        questions = await window.api.get('/sessions/' + _sessionId + '/questions');
        if (!_playerActive || generation !== _playerGeneration) return;

        if (!questions || questions.length === 0) {
          if (loadMsg) loadMsg.textContent = 'Đang tạo câu hỏi với AI...';
          questions = await window.api.post('/sessions/' + _sessionId + '/questions/generate', {});
          if (!_playerActive || generation !== _playerGeneration) return;
        }
      }

      var classTask = _sessionData && _sessionData.class_task;
      var classItemId = (classTask && classTask.item_id)
        || (_sessionData && _sessionData.class_assignment_item_id);
      _updateNativeView('frame', {
        sessionId: _sessionId || (_sessionData && (_sessionData.id || _sessionData.session_id)) || null,
        sessionPart: _sessionData ? (_sessionData.part || null) : null,
        sessionMode: _sessionData && _sessionData.mode ? _sessionData.mode : 'practice',
        sessionTopic: _sessionData && _sessionData.topic ? _sessionData.topic : '',
        sittingId: _sittingId || (_sessionData && _sessionData.sitting_id) || null,
        isClassAssignment: Boolean(classItemId),
        returnHref: classItemId ? '/course/assigned' : '/speaking',
        returnLabel: classItemId ? 'Về lớp học' : 'Quay lại',
        contextLabel: classItemId ? 'Bài tập theo buổi' : 'Speaking',
      });

      if (!questions || questions.length === 0) {
        showError('Không thể tạo câu hỏi. Hãy kiểm tra kết nối mạng và thử lại.');
        return;
      }

      // Detect test mode
      _testMode = (_sessionData.mode === 'test_part' || _sessionData.mode === 'test_full')
        ? _sessionData.mode : null;
      _testResults = [];

      // 4-skill mock: this speaking full-test belongs to a sealed sitting (the
      // opening session was created with sitting_id). Carry it so later parts
      // are created linked too, and so we can complete Speaking at the end.
      if (_sessionData.sitting_id) _sittingId = _sessionData.sitting_id;
      // Full Test: initialise multi-part tracking on the opening session.
      // Spike-2 fix: RESTORE the chain persisted by earlier parts so a
      // refresh (or same-tab handoff) mid full-test keeps Part 1's session
      // id and finalize aggregates the right sessions. Membership check
      // keeps a stale chain from an OLDER full test out; anything after the
      // current session is truncated — those parts are being redone, and
      // advancing will mint fresh sessions for them.
      if (_testMode === 'test_full' && _ftAllSessionIds.length === 0) {
        var storedChain = _loadFtChain();
        var chainPos    = storedChain ? storedChain.indexOf(_sessionId) : -1;
        _ftCurrentPart   = _sessionData.part;
        _ftAllSessionIds = (chainPos !== -1)
          ? storedChain.slice(0, chainPos + 1)
          : [_sessionId];
        if (ftServerCheck.kind === 'lookup_failed'
            && _ftCurrentPart >= 2
            && _ftAllSessionIds.length < _ftCurrentPart) {
          showError('Chưa tải được các phần trước. Hãy thử lại.');
          return;
        }
        _saveFtChain();
        // B1: reset submit-failure trackers for a fresh full test.
        _ftSubmitTotal      = 0;
        _ftSubmitFailures   = [];
        _ftSubmitKeys       = {};
        _ftSubmitFailureKeys = {};
        _ftLegacyPending    = {};
        _ftCompleteFailures = 0;
      }

      if (_testMode) {
        if (!_updateNativeView('frame', { testModeBannerVisible: true, fullTestMode: _testMode === 'test_full' })) {
          var banner = $('test-mode-banner');
          if (banner) banner.style.display = '';
        }
        // Slice questions to official exam count for test mode
        var qCountTable = (_testMode === 'test_full') ? FULL_TEST_Q_COUNT : TEST_Q_COUNT;
        var partKey     = (_testMode === 'test_full') ? _ftCurrentPart : _sessionData.part;
        var maxQ = qCountTable[partKey] || questions.length;
        questions = questions.slice(0, maxQ);

        // A historical incomplete persisted set must not run as a shorter exam.
        if (_testMode === 'test_full' && questions.length < maxQ) {
          showError(
            'Không tạo đủ câu hỏi cho Full Test Part ' + partKey + ' (cần ' + maxQ +
            ', nhận được ' + questions.length + '). ' +
            'Vui lòng quay lại Dashboard và thử lại.'
          );
          return;
        }
      }

      _questions  = questions;
      _currentIdx = 0;
      if (_testMode === 'test_full') {
        _cacheFtPart(_sessionId, _sessionData, _questions);
      }

      // Native Full Test persists confirmed question ids as they upload. This
      // works even for sealed mock sittings where GET /sessions intentionally
      // withholds response rows until release. Resume at the first unconfirmed
      // answer; if this part was already done, continue/finalize idempotently.
      var nativeFullTest = _testMode === 'test_full' ? _getNativeFullTest() : null;
      if (nativeFullTest) {
        nativeFullTest.confirmCanonical(
          _sessionId,
          ((_sessionData && _sessionData.responses) || []).concat(
            (_sessionData && _sessionData.response_receipts) || []
          )
        );
        var confirmedIds = nativeFullTest.confirmedQuestionIds(_sessionId);
        var confirmedSet = {};
        confirmedIds.forEach(function (id) { confirmedSet[id] = true; });
        while (_currentIdx < _questions.length &&
               confirmedSet[_questions[_currentIdx].id || _questions[_currentIdx].question_id]) {
          _currentIdx++;
        }
        if (_currentIdx >= _questions.length) {
          if (_ftCurrentPart < 3) {
            _startNextPartInFullTest(_ftCurrentPart + 1);
          } else {
            _fireAndForgetFullTestGrading();
          }
          return;
        }
      }

      // Spike-2 fix (defect g): with eager uploads, answered test_part
      // questions are already graded server-side — resume at the first
      // UNANSWERED question instead of forcing a redo from Q1 (which would
      // re-grade every answer). test_part only: practice keeps its flow;
      // sealed mock sittings return responses=[] and start at 0 as before.
      if (_testMode === 'test_part' && _sessionData.responses && _sessionData.responses.length) {
        var _answeredQ = {};
        _sessionData.responses.forEach(function (r) {
          if (r.question_id) _answeredQ[r.question_id] = true;
        });
        while (_currentIdx < _questions.length &&
               _answeredQ[_questions[_currentIdx].id || _questions[_currentIdx].question_id]) {
          _currentIdx++;
        }
        if (_currentIdx >= _questions.length) {
          // Refresh landed AFTER the last answer was submitted: everything
          // is graded — complete the session and go straight to the
          // canonical result page once this tab has the write right.
          if (_examRoomMode) {
            _roomResumeCompletionPending = true;
            retryResumeCompletion();
          } else {
            _finishTestAndShowResults();
          }
          return;
        }
      }

      // Per-question self-study reopens at the first question without a
      // finished grade: a graded one is not spoken (or graded) again. With every
      // core question graded that is the optional Part 3 follow-up, if any.
      if (_perQuestionSelfStudy()) {
        if (_sessionData.response_lookup_failed === true) {
          showError('Chưa tải được các câu đã trả lời. Hãy thử lại.');
          return;
        }
        _readResumed(_sessionData.responses);
        if (_resumed.openedAt < 0) {
          _roomResumeCompletionPending = true;
          retryResumeCompletion();
          return;
        }
        _currentIdx = _resumed.openedAt;
      }

      // Show a warning banner if Gemini was unavailable and fallback questions are being used
      var isFallback = questions.some(function (q) { return q._fallback; });
      if (!_updateNativeView('prep', { fallbackWarningVisible: isFallback })) {
        var fallbackBanner = $('prep-fallback-warning');
        if (fallbackBanner) {
          fallbackBanner.style.display = isFallback ? '' : 'none';
        }
      }

      // Routing to first question:
      //  • BÀI TẬP LỚP nhiều câu → PHIẾU LÀM BÀI (hai ô cùng hiện, lưu từng ô)
      //  • Part 2        → cue card flow; skip mode-choice
      //  • test_full     → force listening (exam mode); hide question text
      //  • test_part     → force listening
      //  • practice      → default visual; skip mode-choice screen
      //
      // Phiếu đứng TRƯỚC mọi nhánh khác: nó là hình dạng của bài tập lớp, và
      // các nhánh dưới đều giả định màn phễu một-câu-một-lúc.
      // Bài lớp một câu không có phiếu: khung "bài cũ chưa được nộp" đứng ở màn
      // chuẩn bị. Đặt ở đây, sau nhánh tự chốt bên trên, để không chớp lên rồi
      // chuyển trang.
      _updateNativeView('prep', {
        expiredWork: _classExpiredWork(
          _testMode ? '' : '“' + FINISH_LABEL + '”', 'bài', ''),
      });
      if (_initSheet()) {
        // phiếu đã dựng xong
      } else if (_sessionData && _sessionData.part === 2) {
        _showPrep();
      } else if (_testMode === 'test_full') {
        // Full Test: listening/exam mode — examiner reads the question aloud
        _qMode = 'listening';
        try { sessionStorage.setItem('ielts_qmode', 'listening'); } catch (e) {}
        _applyQModeUI();
        _showPrep();
      } else if (_testMode === 'test_part') {
        // Part test: visual mode — no TTS
        _qMode = 'visual';
        try { sessionStorage.setItem('ielts_qmode', 'visual'); } catch (e) {}
        _applyQModeUI();
        _showPrep();
      } else {
        // Practice mode: always visual, skip mode-choice screen
        _qMode = 'visual';
        try { sessionStorage.setItem('ielts_qmode', 'visual'); } catch (e) {}
        _applyQModeUI();
        _showPrep();
      }

    } catch (err) {
      if (!_playerActive || generation !== _playerGeneration) return;
      showError('Không thể tải session: ' + (err.message || 'Lỗi không xác định'));
    }
  }

  // ── PDF Export ────────────────────────────────────────────────────────────────

  // Download PDF for each session in the test (or just the current session).
  // btn — the button element (disabled during download to prevent double-click).
  async function _downloadPDFs(btn) {
    var generation = _playerGeneration;
    _clearManagedEffect('pdf-button-reset', null, 'timeout');
    if (btn) { btn.disabled = true; btn.textContent = '⏳ Đang tạo PDF...'; }

    var sessionIds = _ftAllSessionIds.length > 0 ? _ftAllSessionIds : [_sessionId];
    // F2 note: this path deliberately uses a raw authed fetch (not window.api.*)
    // because the response is a binary PDF blob — api.js's helpers JSON-parse the
    // body, which would corrupt the download. Only the Bearer token is reused.
    var sb = window.getSupabase && window.getSupabase();
    var token = '';
    try {
      if (sb) {
        var sess = await sb.auth.getSession();
        token = sess.data && sess.data.session && sess.data.session.access_token || '';
      }
    } catch (_) {}

    var base = window.api && window.api.base ? window.api.base : '';
    var errors = [];

    for (var i = 0; i < sessionIds.length; i++) {
      var sid = sessionIds[i];
      try {
        var res = await fetch(base + '/sessions/' + sid + '/export/pdf', {
          headers: token ? { 'Authorization': 'Bearer ' + token } : {},
        });
        if (!_playerActive || generation !== _playerGeneration) return;
        if (!res.ok) throw new Error('HTTP ' + res.status);
        var blob = await res.blob();
        if (!_playerActive || generation !== _playerGeneration) return;
        var urlKey = 'pdf-download-' + i + '-' + Date.now();
        var url = _createManagedObjectUrl(urlKey, blob);
        var a = document.createElement('a');
        a.href = url;
        a.download = 'IELTS_Report_Part' + (i + 1) + '_' + new Date(Date.now() + 7 * 3600 * 1000).toISOString().slice(0, 10) + '.pdf';
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        (function (ownedKey, ownedUrl) {
          _startManagedTimeout('revoke-' + ownedKey, function () {
            _revokeManagedObjectUrl(ownedKey, ownedUrl);
          }, 3000);
        }(urlKey, url));
      } catch (err) {
        errors.push('Part ' + (i + 1) + ': ' + (err.message || 'Lỗi'));
      }
    }

    if (btn) {
      btn.disabled = false;
      if (errors.length > 0) {
        btn.textContent = '⚠️ ' + errors.join(', ');
      } else {
        btn.textContent = '✅ Đã tải xuống';
        _startManagedTimeout('pdf-button-reset', function () {
          if (btn) btn.textContent = '📄 Tải xuống báo cáo PDF';
        }, 3000);
      }
    }
  }

  // ── Public API ────────────────────────────────────────────────────────────────

  window.PracticeApp = {
    init:                 init,
    destroy:              destroy,
    hasUnsavedWork:       _hasUnsentWork,
    retainExpiredSession: retainExpiredSession,
    canLeave:             _canLeave,
    requestMicrophone:    requestMicrophone,
    setWriteRight:        setWriteRight,
    retryResumeCompletion: retryResumeCompletion,
    retryNextPart:        retryNextPart,
    roomFlush:            roomFlush,
    requestLeave:         requestLeave,
    confirmLeave:         confirmLeave,
    leaveConfirmed:       leaveConfirmed,
    confirmRerecord:      confirmRerecord,
    confirmSubmitWithUnsent: confirmSubmitWithUnsent,
    goToRecording:        goToRecording,
    startRecording:       startRecording,
    stopRecording:        stopRecording,
    resetRecording:       resetRecording,
    submitRecording:      submitRecording,
    nextQuestion:         nextQuestion,
    requestFollowup:      requestFollowup,
    skipFollowup:         skipFollowup,
    finishSession:        finishSession,
    backToSheet:          _backToSheet,
    sheetListen:          _sheetListen,
    sheetReview:          _sheetReview,
    sheetRetrySubmission: _sheetRetrySubmission,
    sheetToggleRecording: _sheetToggleRec,
    submitSheet:          _sheetSubmit,
    startP2Prep:          startP2Prep,
    startP2SpeakingEarly: startP2SpeakingEarly,
    stopP2SpeakingEarly:  stopP2SpeakingEarly,
    confirmP2EarlyStop:   confirmP2EarlyStop,
    retryP2Submission:    retryP2Submission,
    discardP2SubmissionRetry: discardP2SubmissionRetry,
    reRecordRejectedAnswer:   reRecordRejectedAnswer,
    retryFullTestSubmissions: retryFullTestSubmissions,
    // Question mode (Part 1 & 3)
    setQMode:             _setQMode,
    playQuestion:         _playQuestion,
    chooseModeAndStart:   _chooseModeAndStart,
    revealQuestionText:   _revealQuestionText,
    // Audio replay / download on feedback screen
    replayAudio:          _replayAudio,
    downloadAudio:        _downloadAudio,
    trackGrammarResource: _trackGrammarResource,
    // PDF export
    downloadPDFs:         _downloadPDFs,
    // Sprint 14.8 — exposed for the cue-card / part-router tests +
    // future re-use. Pure functions, no DOM access.
    _grammarCheckBlock:                _grammarCheckBlock,
    _renderTranscriptWithHighlights:   _renderTranscriptWithHighlights,
    _nativeFeedbackDetails:            _nativeFeedbackDetails,
    _nativeTranscriptSegments:         _nativeTranscriptSegments,
    _nativePronunciationView:          _nativePronunciationView,
    _nativeTestResultsView:            _nativeTestResultsView,
  };

  // Sprint 14.8 — bidirectional linking (Pattern #32) between the
  // transcript highlights and the inline grammar list. A single
  // delegated click listener handles both directions: clicking a
  // <mark class="ds-grammar-highlight"> scrolls + flashes the matching
  // <li class="ds-grammar-error-item">; clicking the <li> itself does
  // the same (so the link is reciprocal for users who notice the list
  // first). Keyboard accessibility: Enter / Space on a focused span
  // performs the same scroll.
  function _scrollToGrammarEntry(errorId) {
    if (!errorId) return;
    var entry = document.querySelector(
      '.ds-grammar-error-item[data-error-id="' + errorId + '"]'
    );
    if (!entry) return;
    if (_grammarFlashEntry && _grammarFlashEntry !== entry) {
      _grammarFlashEntry.classList.remove('is-flash');
    }
    _grammarFlashEntry = entry;
    entry.scrollIntoView({ behavior: 'smooth', block: 'center' });
    entry.classList.add('is-flash');
    _startManagedTimeout('grammar-entry-flash', function () {
      entry.classList.remove('is-flash');
      if (_grammarFlashEntry === entry) _grammarFlashEntry = null;
    }, 1500);
  }
  var _grammarFlashEntry = null;

  function _handleGrammarClick(e) {
    var hl = e.target.closest && e.target.closest('.ds-grammar-highlight');
    if (hl) {
      _scrollToGrammarEntry(hl.getAttribute('data-error-id'));
      return;
    }
    // Reverse direction — click on the list entry scrolls to the
    // first matching highlight on the transcript. Skipped when the
    // transcript surface isn't in view (e.g. test mode hides it).
    var li = e.target.closest && e.target.closest('.ds-grammar-error-item');
    if (li) {
      var id = li.getAttribute('data-error-id');
      var mark = id && document.querySelector(
        '.ds-grammar-highlight[data-error-id="' + id + '"]'
      );
      if (mark) {
        mark.scrollIntoView({ behavior: 'smooth', block: 'center' });
      }
    }
  }

  function _handleGrammarKeydown(e) {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    var hl = e.target && e.target.closest && e.target.closest('.ds-grammar-highlight');
    if (!hl) return;
    e.preventDefault();
    _scrollToGrammarEntry(hl.getAttribute('data-error-id'));
  }

  function _bindPlayerEffects() {
    var onceCapture = { once: true, capture: true };
    _listenManaged('interaction-click', document, 'click', _markInteracted, onceCapture);
    _listenManaged('interaction-keydown', document, 'keydown', _markInteracted, onceCapture);
    _listenManaged('interaction-touchstart', document, 'touchstart', _markInteracted, onceCapture);
    _listenManaged('grammar-click', document, 'click', _handleGrammarClick);
    _listenManaged('grammar-keydown', document, 'keydown', _handleGrammarKeydown);
    _listenManaged('grammar-rec-click', document, 'click', _handleGrammarRecClick);
    _listenManaged('grammar-card-mouseover', document, 'mouseover', _handleGrammarCardHover);
    _listenManaged('grammar-card-mouseout', document, 'mouseout', _handleGrammarCardHover);
    if (window.speechSynthesis) {
      _listenManaged(
        'tts-voiceschanged',
        window.speechSynthesis,
        'voiceschanged',
        _handleVoicesChanged,
      );
    }
  }

})();
