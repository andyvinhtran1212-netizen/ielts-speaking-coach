import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import vm from 'node:vm';

import { SpeakingFullTestController } from '../public/js/speaking-full-test-controller.mjs';
import { SpeakingSubmissionController } from '../public/js/speaking-submission-controller.mjs';

class FakeFormData {
  constructor() { this.entries = []; }
  append(...args) { this.entries.push(args); }
}

function makeRealSubmitter({ sessions, upload }) {
  const sub = new SpeakingSubmissionController({
    FormDataCtor: FakeFormData,
    getSession: async (url) => {
      const m = /^\/sessions\/([^/]+)$/.exec(url);
      const sid = m ? decodeURIComponent(m[1]) : '';
      const raw = typeof sessions[sid] === 'function' ? await sessions[sid]() : sessions[sid];
      return { submission_retry_safe: true, ...raw };
    },
    upload,
  });
  return (req) => sub.submit({
    sessionId: req.sessionId,
    questionId: req.questionId,
    blob: req.blob,
    filename: req.filename,
    priorResponseId: req.priorResponseId,
  });
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PRACTICE_SRC = readFileSync(path.join(__dirname, '..', 'public', 'js', 'practice.js'), 'utf8');

function createHarness({ sessions, questionsBySession, finalizeImpl, submitImpl, sittingId = null, delays = [0, 0], getTimeoutMs = null }) {
  const storageMap = new Map();
  const storage = {
    getItem: (k) => (storageMap.has(k) ? storageMap.get(k) : null),
    setItem: (k, v) => { storageMap.set(k, String(v)); },
    removeItem: (k) => { storageMap.delete(k); },
  };
  const viewSnapshots = [];
  const beacons = [];
  const apiCalls = [];
  const replacedUrls = [];
  const clearedEffects = [];
  const startedTimeouts = [];
  const realTimers = new Map();
  let customStartTimeout = null;

  const controller = new SpeakingFullTestController({
    storage,
    submit: submitImpl || (async () => ({ ok: true })),
    finalize: finalizeImpl || (async (body) => ({
      accepted: true,
      session_ids: [body.p1_id, body.p2_id, body.p3_id].filter(Boolean),
    })),
    getSession: async (sid) => {
      const s = sessions[sid];
      return typeof s === 'function' ? s() : s;
    },
  });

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

  const elements = new Map();
  const document = {
    getElementById(id) {
      if (!elements.has(id)) elements.set(id, makeEl());
      return elements.get(id);
    },
    createElement: () => makeEl(),
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener() {},
    removeEventListener() {},
    body: makeEl(),
    documentElement: makeEl(),
  };

  const windowObj = {
    __FT_COMPLETENESS_DELAYS_MS: delays,
    __FT_COMPLETENESS_GET_TIMEOUT_MS: getTimeoutMs,
    PracticeFullTest: controller,
    PracticeSubmission: { ownerId: 'u1', submit: (req) => controller.submitAnswer(req) },
    __aver_view: null,
    location: {
      href: 'https://app.invalid/practice/session?session_id=p3',
      pathname: '/practice/session',
      search: '?session_id=p3',
      replace(url) { replacedUrls.push(url); },
    },
    history: {
      replaceState(_s, _t, url) { replacedUrls.push(url); },
    },
    sessionStorage: storage,
    localStorage: storage,
    navigator: { mediaDevices: null, onLine: true },
    aver: {
      reportError(msg, extra, opts) {
        beacons.push({ msg, extra, opts });
      },
    },
    SpeakingDebt: {
      report: async () => {},
      retryAll: () => {},
    },
    api: {
      async get(url) {
        apiCalls.push({ method: 'GET', url });
        const qMatch = /^\/sessions\/([^/]+)\/questions$/.exec(url);
        if (qMatch) {
          const sid = decodeURIComponent(qMatch[1]);
          const q = questionsBySession[sid];
          return typeof q === 'function' ? q() : q;
        }
        const sMatch = /^\/sessions\/([^/]+)$/.exec(url);
        if (sMatch) {
          const sid = decodeURIComponent(sMatch[1]);
          const s = sessions[sid];
          return typeof s === 'function' ? s() : s;
        }
        throw new Error(`Unexpected GET ${url}`);
      },
      async getWith(url, _hdrs, opts) {
        apiCalls.push({ method: 'GET', url, signal: opts && opts.signal });
        const qMatch = /^\/sessions\/([^/]+)\/questions$/.exec(url);
        if (qMatch) {
          const sid = decodeURIComponent(qMatch[1]);
          const q = questionsBySession[sid];
          return typeof q === 'function' ? q(opts) : q;
        }
        const sMatch = /^\/sessions\/([^/]+)$/.exec(url);
        if (sMatch) {
          const sid = decodeURIComponent(sMatch[1]);
          const s = sessions[sid];
          return typeof s === 'function' ? s(opts) : s;
        }
        throw new Error(`Unexpected GET ${url}`);
      },
      async post(url, body) {
        apiCalls.push({ method: 'POST', url, body });
        throw new Error(`Unexpected POST ${url}`);
      },
      async postWith(url, body) {
        apiCalls.push({ method: 'POST', url, body });
        if (url === '/sessions/finalize-full-test') {
          return controller.finalize(body);
        }
        throw new Error(`Unexpected postWith ${url}`);
      },
    },
    PracticePlayer: {
      showState(state) {
        viewSnapshots.push({ section: 'state', patch: { state } });
        return true;
      },
      clearEffect(key) {
        clearedEffects.push(key);
        if (realTimers.has(key)) {
          clearTimeout(realTimers.get(key));
          realTimers.delete(key);
        }
      },
      startInterval() {},
      startTimeout(key, fn, ms) {
        startedTimeouts.push({ key, ms });
        if (customStartTimeout) {
          const res = customStartTimeout(key, fn, ms);
          if (res !== undefined) return res;
        }
        if (key === 'ft-completeness-get') {
          const timerId = setTimeout(() => {
            realTimers.delete(key);
            fn();
          }, ms);
          realTimers.set(key, timerId);
          return timerId;
        }
        fn();
        return startedTimeouts.length;
      },
      startCountdown() {},
      listen() {},
      createObjectUrl() { return 'blob:fake'; },
      revokeObjectUrl() {},
      cancelSpeech() {},
      updateView(section, patch) {
        viewSnapshots.push({ section, patch });
        return true;
      },
      getViewSnapshot() { return {}; },
    },
  };
  windowObj.window = windowObj;
  windowObj.globalThis = windowObj;

  if (sittingId) {
    for (const sid of Object.keys(sessions)) {
      if (typeof sessions[sid] === 'object' && sessions[sid]) {
        sessions[sid].sitting_id = sittingId;
      }
    }
  }

  const context = vm.createContext({
    window: windowObj,
    document,
    sessionStorage: storage,
    localStorage: storage,
    history: windowObj.history,
    location: windowObj.location,
    navigator: windowObj.navigator,
    console,
    setTimeout: (fn) => { fn(); return 1; },
    clearTimeout: () => {},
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
    AbortController,
  });

  // Expose minimal state hook at end of IIFE only inside the sandbox copy to inspect completion deterministically.
  const injected = PRACTICE_SRC.replace(
    '    submitRecording:      submitRecording,',
    `    __test: {
      setChain(ids, part, sData, qs, idx) {
        _ftAllSessionIds = ids.slice();
        _ftCurrentPart = part;
        _testMode = 'test_full';
        _playerActive = true;
        _sessionId = sData.id;
        _sessionData = sData;
        _questions = qs;
        _currentIdx = idx;
        _currentQ = qs[idx];
        _sittingId = sData.sitting_id || null;
        _cacheFtPart(sData.id, sData, qs);
      },
      setCachedPart(sid, sData, qs) { _cacheFtPart(sid, sData, qs); },
      getState() {
        return {
          sessionId: _sessionId,
          part: _ftCurrentPart,
          idx: _currentIdx,
          chain: _ftAllSessionIds.slice(),
          reRecordActive: _ftReRecordActive,
          remainingQueue: _ftReRecordQueue.length,
          currentQuestionId: _currentQ ? _currentQ.id : null,
        };
      },
      finalize: _fireAndForgetFullTestGrading,
      advance: _advanceTestMode,
      setCompletionPhase: _setFullTestCompletionPhase,
      deactivate() { _playerActive = false; },
    },
    submitRecording:      submitRecording,`,
  );
  vm.runInContext(injected, context);

  return {
    app: windowObj.PracticeApp,
    controller,
    storage,
    viewSnapshots,
    beacons,
    apiCalls,
    replacedUrls,
    elements,
    clearedEffects,
    startedTimeouts,
    setStartTimeout: (fn) => { customStartTimeout = fn; },
    lastCompletion: () => [...viewSnapshots].reverse().find((v) => v.section === 'completion')?.patch || null,
  };
}

const makeQuestions = (part, count) => Array.from({ length: count }, (_, i) => ({
  id: `p${part}-q${i + 1}`,
  question_text: `Question ${part}.${i + 1}`,
}));

const makeSession = (id, part, status, receipts = [], extra = {}) => ({
  id,
  part,
  mode: 'test_full',
  status,
  topic: 'Travel',
  responses: [],
  response_receipts: receipts.map((qid, i) => ({ id: `rec-${id}-${i}`, question_id: qid })),
  ...extra,
});

describe('SPK-FULLTEST-REJECTED-ANSWER-1 practice flow (#452, D-514)', () => {
  test('missing Part 1 answer after reload triggers completeness check, shows Còn 1 câu cần ghi lại, and re-records in place without touching chain or URL', async () => {
    const q1 = makeQuestions(1, 2);
    const q2 = makeQuestions(2, 1);
    const q3 = makeQuestions(3, 2);
    const sessions = {
      p1: makeSession('p1', 1, 'in_progress', ['p1-q1']),
      p2: makeSession('p2', 2, 'in_progress', ['p2-q1']),
      p3: makeSession('p3', 3, 'in_progress', ['p3-q1', 'p3-q2']),
    };
    const finalized = [];
    const h = createHarness({
      sessions,
      questionsBySession: { p1: q1, p2: q2, p3: q3 },
      finalizeImpl: async (body) => {
        finalized.push(body);
        return { accepted: true, session_ids: [body.p1_id, body.p2_id, body.p3_id] };
      },
    });
    h.controller.restore({ ownerId: 'u1', currentSessionId: 'p3' });
    h.controller.replaceChain(['p1', 'p2', 'p3']);
    h.app.__test.setChain(['p1', 'p2', 'p3'], 3, sessions.p3, q3, 1);

    await h.app.__test.finalize();

    assert.equal(finalized.length, 0);
    const snap = h.lastCompletion();
    assert.equal(snap.title, 'Còn 1 câu cần ghi lại');
    assert.equal(snap.eyebrowVisible, false);
    assert.equal(snap.reRecordVisible, true);
    assert.equal(snap.retryVisible, false);
    assert.equal(snap.rejectedItems[0].label, 'Part 1, câu 2: chưa có bản ghi');
    assert.equal(snap.description.includes('Đừng đóng trang'), false);

    // Re-record in place: swaps all 6 fields to p1-q2 without cutting _ftAllSessionIds or touching URL.
    await h.app.reRecordRejectedAnswer();
    const mid = h.app.__test.getState();
    assert.equal(mid.sessionId, 'p1');
    assert.equal(mid.part, 1);
    assert.equal(mid.idx, 1);
    assert.deepEqual(mid.chain, ['p1', 'p2', 'p3']);
    assert.equal(mid.reRecordActive, true);
    assert.equal(h.replacedUrls.length, 0);

    // Simulate successful upload of re-recorded answer, then advance -> restores Part 3 & finalizes once.
    sessions.p1.response_receipts.push({ id: 'rec-new', question_id: 'p1-q2' });
    await h.controller.submitAnswer({ sessionId: 'p1', questionId: 'p1-q2', blob: { ok: 1 }, part: 1 });
    h.app.__test.advance();
    await new Promise((r) => setTimeout(r, 10));

    assert.equal(finalized.length, 1);
    assert.deepEqual(finalized[0], { p1_id: 'p1', p2_id: 'p2', p3_id: 'p3' });
    assert.equal(h.app.__test.getState().sessionId, 'p3');
    assert.equal(h.app.__test.getState().reRecordActive, false);
  });

  test('late receipt arriving on second poll finalizes straight through without inviting re-record (C2)', async () => {
    let p1Reads = 0;
    const q1 = makeQuestions(1, 2);
    const q2 = makeQuestions(2, 1);
    const q3 = makeQuestions(3, 1);
    const sessions = {
      p1: () => {
        p1Reads += 1;
        return makeSession('p1', 1, 'in_progress', p1Reads >= 2 ? ['p1-q1', 'p1-q2'] : ['p1-q1']);
      },
      p2: makeSession('p2', 2, 'in_progress', ['p2-q1']),
      p3: makeSession('p3', 3, 'in_progress', ['p3-q1']),
    };
    const finalized = [];
    const h = createHarness({
      sessions,
      questionsBySession: { p1: q1, p2: q2, p3: q3 },
      finalizeImpl: async (body) => {
        finalized.push(body);
        return { accepted: true, session_ids: [body.p1_id, body.p2_id, body.p3_id] };
      },
    });
    h.controller.restore({ ownerId: 'u1', currentSessionId: 'p3' });
    h.controller.replaceChain(['p1', 'p2', 'p3']);
    h.app.__test.setChain(['p1', 'p2', 'p3'], 3, sessions.p3, q3, 0);

    await h.app.__test.finalize();

    assert.ok(p1Reads >= 2);
    assert.equal(finalized.length, 1);
    assert.equal(h.controller.getSnapshot().rejectedCount, 0);
  });

  test('all three non-in_progress sessions skip completeness check and call finalize (C4)', async () => {
    const sessions = {
      p1: makeSession('p1', 1, 'submitted', []),
      p2: makeSession('p2', 2, 'completed', []),
      p3: makeSession('p3', 3, 'analysis_failed', []),
    };
    const finalized = [];
    const h = createHarness({
      sessions,
      questionsBySession: { p1: [], p2: [], p3: [] },
      finalizeImpl: async (body) => {
        finalized.push(body);
        return { accepted: true, session_ids: [body.p1_id, body.p2_id, body.p3_id] };
      },
    });
    h.controller.restore({ ownerId: 'u1', currentSessionId: 'p3' });
    h.controller.replaceChain(['p1', 'p2', 'p3']);
    h.app.__test.setChain(['p1', 'p2', 'p3'], 3, sessions.p3, makeQuestions(3, 1), 0);

    await h.app.__test.finalize();

    assert.equal(finalized.length, 1);
    assert.equal(h.apiCalls.some((c) => c.url.endsWith('/questions')), false);
  });

  test('sealed mock sitting passes via response_receipts and fires rerecord beacon once per rejected question (C7)', async () => {
    const q1 = makeQuestions(1, 2);
    const q2 = makeQuestions(2, 1);
    const q3 = makeQuestions(3, 1);
    const sessions = {
      p1: makeSession('p1', 1, 'in_progress', ['p1-q1'], { sitting_id: 'sit-1' }),
      p2: makeSession('p2', 2, 'in_progress', ['p2-q1'], { sitting_id: 'sit-1' }),
      p3: makeSession('p3', 3, 'in_progress', ['p3-q1'], { sitting_id: 'sit-1' }),
    };
    const h = createHarness({
      sessions,
      questionsBySession: { p1: q1, p2: q2, p3: q3 },
      sittingId: 'sit-1',
    });
    h.controller.restore({ ownerId: 'u1', currentSessionId: 'p3' });
    h.controller.replaceChain(['p1', 'p2', 'p3']);
    h.app.__test.setChain(['p1', 'p2', 'p3'], 3, sessions.p3, q3, 0);

    await h.app.__test.finalize();
    assert.equal(h.lastCompletion().title, 'Còn 1 câu cần ghi lại');

    await h.app.reRecordRejectedAnswer();
    assert.equal(h.beacons.length, 1);
    assert.equal(h.beacons[0].msg, 'speaking_fulltest_rerecord');
    assert.equal(h.beacons[0].extra.sitting, true);
  });

  test('definitive retryable error shows controller message instead of N bản ghi cần gửi lại (C6)', async () => {
    const h = createHarness({
      sessions: { p1: makeSession('p1', 1, 'in_progress', []) },
      questionsBySession: { p1: makeQuestions(1, 1) },
      submitImpl: async () => {
        throw Object.assign(new Error('Bạn đã hết lượt chấm hôm nay.'), {
          status: 402,
          code: 'credits_exhausted',
        });
      },
    });
    h.controller.restore({ ownerId: 'u1', currentSessionId: 'p1' });
    await assert.rejects(h.controller.submitAnswer({ sessionId: 'p1', questionId: 'p1-q1', blob: {}, part: 1 }));
    h.app.__test.setCompletionPhase('error', new Error('answers_pending'));
    assert.equal(h.lastCompletion().statusText, 'Bạn đã hết lượt chấm hôm nay.');
    assert.equal(h.lastCompletion().eyebrowVisible, false);
  });

  test('M1: receipt arriving after final poll clears stale rejected and finalizes on retry or re-record click', async () => {
    const q1 = makeQuestions(1, 2);
    const q2 = makeQuestions(2, 1);
    const q3 = makeQuestions(3, 1);
    const sessions = {
      p1: makeSession('p1', 1, 'in_progress', ['p1-q1']),
      p2: makeSession('p2', 2, 'in_progress', ['p2-q1']),
      p3: makeSession('p3', 3, 'in_progress', ['p3-q1']),
    };
    const finalized = [];
    const h = createHarness({
      sessions,
      questionsBySession: { p1: q1, p2: q2, p3: q3 },
      finalizeImpl: async (body) => {
        finalized.push(body);
        return { accepted: true, session_ids: [body.p1_id, body.p2_id, body.p3_id] };
      },
    });
    h.controller.restore({ ownerId: 'u1', currentSessionId: 'p3' });
    h.controller.replaceChain(['p1', 'p2', 'p3']);
    h.app.__test.setChain(['p1', 'p2', 'p3'], 3, sessions.p3, q3, 0);

    await h.app.__test.finalize();
    assert.equal(finalized.length, 0);
    assert.equal(h.controller.getSnapshot().rejectedCount, 1);

    // Late receipt arrives AFTER the final poll finished.
    sessions.p1.response_receipts.push({ id: 'rec-late', question_id: 'p1-q2' });

    // Clicking "Ghi lại câu này" re-checks server first, clears rejected, and finalizes without re-recording.
    await h.app.reRecordRejectedAnswer();
    assert.equal(h.controller.getSnapshot().rejectedCount, 0);
    assert.equal(h.app.__test.getState().reRecordActive, false);
    assert.equal(finalized.length, 1);
  });

  test('M1+L1: C4 session leaving in_progress clears stale rejected entries for that session', async () => {
    const q1 = makeQuestions(1, 2);
    const q2 = makeQuestions(2, 1);
    const q3 = makeQuestions(3, 1);
    const sessions = {
      p1: makeSession('p1', 1, 'in_progress', ['p1-q1']),
      p2: makeSession('p2', 2, 'in_progress', ['p2-q1']),
      p3: makeSession('p3', 3, 'in_progress', ['p3-q1']),
    };
    const finalized = [];
    const h = createHarness({
      sessions,
      questionsBySession: { p1: q1, p2: q2, p3: q3 },
      finalizeImpl: async (body) => {
        finalized.push(body);
        return { accepted: true, session_ids: [body.p1_id, body.p2_id, body.p3_id] };
      },
    });
    h.controller.restore({ ownerId: 'u1', currentSessionId: 'p3' });
    h.controller.replaceChain(['p1', 'p2', 'p3']);
    h.app.__test.setChain(['p1', 'p2', 'p3'], 3, sessions.p3, q3, 0);

    await h.app.__test.finalize();
    assert.equal(h.controller.getSnapshot().rejectedCount, 1);

    // Server marks p1 as archived/submitted out-of-band (status !== 'in_progress').
    sessions.p1.status = 'submitted';
    await h.app.__test.finalize();
    assert.equal(h.controller.getSnapshot().rejectedCount, 0);
    assert.equal(finalized.length, 1);
  });

  test('M2: lookup error hides eyebrow and shows neutral message even when rejected list is non-empty', async () => {
    const q1 = makeQuestions(1, 1);
    const sessions = {
      p1: makeSession('p1', 1, 'in_progress', [], { response_lookup_failed: true }),
    };
    const finalized = [];
    const h = createHarness({
      sessions,
      questionsBySession: { p1: q1 },
      finalizeImpl: async (body) => {
        finalized.push(body);
        return { accepted: true, session_ids: [body.p1_id] };
      },
    });
    h.controller.restore({ ownerId: 'u1', currentSessionId: 'p1' });
    h.controller.replaceChain(['p1']);
    h.app.__test.setChain(['p1'], 1, sessions.p1, q1, 0);

    await h.app.__test.finalize();
    assert.equal(finalized.length, 0);
    const snap = h.lastCompletion();
    assert.equal(snap.eyebrowVisible, false);
    assert.equal(snap.description, 'Chưa kiểm tra được đủ câu trả lời. Hãy thử lại.');
    assert.equal(snap.retryLabel, 'Thử kiểm tra lại');

    // Sending also keeps eyebrow hidden; only accepted shows it.
    h.app.__test.setCompletionPhase('sending');
    assert.equal(h.lastCompletion().eyebrowVisible, false);
    h.app.__test.setCompletionPhase('accepted');
    assert.equal(h.lastCompletion().eyebrowVisible, true);
  });

  test('M3: deactivating player mid-poll aborts completeness check without finalizing or updating UI', async () => {
    let reads = 0;
    const q1 = makeQuestions(1, 2);
    const sessions = {
      p1: makeSession('p1', 1, 'in_progress', ['p1-q1']),
    };
    const finalized = [];
    const h = createHarness({
      sessions: {
        p1: () => {
          reads += 1;
          if (reads === 1) h.app.__test.deactivate();
          return sessions.p1;
        },
      },
      questionsBySession: { p1: q1 },
      finalizeImpl: async (body) => {
        finalized.push(body);
        return { accepted: true, session_ids: [body.p1_id] };
      },
    });
    h.controller.restore({ ownerId: 'u1', currentSessionId: 'p1' });
    h.controller.replaceChain(['p1']);
    h.app.__test.setChain(['p1'], 1, sessions.p1, q1, 0);

    await h.app.__test.finalize();
    assert.equal(finalized.length, 0);
    assert.equal(h.controller.getSnapshot().rejectedCount, 0);
  });

  test('L2+L3: missing target question in re-record throws instead of opening index 0 and restores return state', async () => {
    const q1 = makeQuestions(1, 2);
    const q3 = makeQuestions(3, 1);
    const sessions = {
      p1: makeSession('p1', 1, 'in_progress', ['p1-q1']),
      p3: makeSession('p3', 3, 'in_progress', ['p3-q1']),
    };
    const h = createHarness({
      sessions,
      questionsBySession: { p1: q1, p3: q3 },
    });
    h.controller.restore({ ownerId: 'u1', currentSessionId: 'p3' });
    h.controller.replaceChain(['p1', 'p3']);
    h.controller.replaceRejected([{ sessionId: 'p1', questionId: 'p1-missing-id', part: 1, code: 'missing_response' }]);
    h.app.__test.setChain(['p1', 'p3'], 3, sessions.p3, q3, 0);

    await h.app.reRecordRejectedAnswer();
    const st = h.app.__test.getState();
    assert.equal(st.sessionId, 'p3');
    assert.equal(st.part, 3);
    assert.equal(st.reRecordActive, false);
    assert.equal(h.beacons.length, 0);
  });

  test('C6: no_entitlement retryable error shows controller message', async () => {
    const h = createHarness({
      sessions: { p1: makeSession('p1', 1, 'in_progress', []) },
      questionsBySession: { p1: makeQuestions(1, 1) },
      submitImpl: async () => {
        throw Object.assign(new Error('Tài khoản chưa có quyền dùng bài thi này.'), {
          status: 403,
          code: 'no_entitlement',
        });
      },
    });
    h.controller.restore({ ownerId: 'u1', currentSessionId: 'p1' });
    await assert.rejects(h.controller.submitAnswer({ sessionId: 'p1', questionId: 'p1-q1', blob: {}, part: 1 }));
    h.app.__test.setCompletionPhase('error', new Error('answers_pending'));
    assert.equal(h.lastCompletion().statusText, 'Tài khoản chưa có quyền dùng bài thi này.');
  });

  test('M-1: concurrent reRecordRejectedAnswer double-tap runs only one GET batch', async () => {
    let getCount = 0;
    let releaseFirst;
    const firstGate = new Promise((resolve) => { releaseFirst = resolve; });
    const q1 = makeQuestions(1, 2);
    const sessions = {
      p1: () => {
        getCount += 1;
        if (getCount === 1) {
          return firstGate.then(() => makeSession('p1', 1, 'in_progress', ['p1-q1']));
        }
        return Promise.reject(Object.assign(new Error('network blip'), { status: 500 }));
      },
    };
    const h = createHarness({
      sessions,
      questionsBySession: { p1: q1 },
    });
    h.controller.restore({ ownerId: 'u1', currentSessionId: 'p1' });
    h.controller.replaceChain(['p1']);
    h.controller.replaceRejected([{ sessionId: 'p1', questionId: 'p1-q2', part: 1, code: 'missing_response' }]);
    h.app.__test.setChain(['p1'], 1, makeSession('p1', 1, 'in_progress', ['p1-q1']), q1, 0);

    const pA = h.app.reRecordRejectedAnswer();
    const pB = h.app.reRecordRejectedAnswer();
    releaseFirst();
    await Promise.all([pA, pB]);

    assert.equal(getCount, 1);
    assert.equal(h.app.__test.getState().reRecordActive, true);
    assert.equal(h.app.__test.getState().idx, 1);
  });

  test('L-1: ordinary GET 500 failure in completeness check uses neutral lookup error copy', async () => {
    const q1 = makeQuestions(1, 1);
    const h = createHarness({
      sessions: {
        p1: () => Promise.reject(Object.assign(new Error('Internal Server Error'), { status: 500 })),
      },
      questionsBySession: { p1: q1 },
    });
    h.controller.restore({ ownerId: 'u1', currentSessionId: 'p1' });
    h.controller.replaceChain(['p1']);
    h.app.__test.setChain(['p1'], 1, makeSession('p1', 1, 'in_progress', []), q1, 0);

    await h.app.__test.finalize();
    const snap = h.lastCompletion();
    assert.equal(snap.eyebrowVisible, false);
    assert.equal(snap.description, 'Chưa kiểm tra được đủ câu trả lời. Hãy thử lại.');
    assert.equal(snap.retryLabel, 'Thử kiểm tra lại');
  });

  test('R3-1: real SpeakingSubmissionController access_lost (403) and class_archived (409 cohort_archived) show controller messages instead of retry count', async () => {
    for (const scenario of [
      {
        name: 'access_lost',
        uploadError: Object.assign(new Error('Forbidden'), {
          status: 403,
          detail: { message: 'Bạn đã bị xoá khỏi lớp.' },
        }),
        expectedMsg: 'Bạn đã bị xoá khỏi lớp. Hãy liên hệ giáo viên hoặc kiểm tra mã kích hoạt.',
      },
      {
        name: 'class_archived',
        uploadError: Object.assign(new Error('Conflict'), {
          status: 409,
          detail: { code: 'cohort_archived', message: 'Lớp này đã lưu trữ nên không nhận bài mới.' },
        }),
        expectedMsg: 'Lớp này đã lưu trữ nên không nhận bài mới.',
      },
    ]) {
      const sessions = { p1: makeSession('p1', 1, 'in_progress', []) };
      const submitImpl = makeRealSubmitter({
        sessions,
        upload: async () => { throw scenario.uploadError; },
      });
      const h = createHarness({
        sessions,
        questionsBySession: { p1: makeQuestions(1, 1) },
        submitImpl,
      });
      h.controller.restore({ ownerId: 'u1', currentSessionId: 'p1' });
      await assert.rejects(
        h.controller.submitAnswer({ sessionId: 'p1', questionId: 'p1-q1', blob: { type: 'audio/webm' }, part: 1 }),
        (err) => err.code === scenario.name,
      );
      h.app.__test.setCompletionPhase('error', new Error('answers_pending'));
      const snap = h.lastCompletion();
      assert.equal(snap.statusText, scenario.expectedMsg, scenario.name);
      assert.equal(snap.statusText.includes('bản ghi cần gửi lại'), false, scenario.name);
    }
  });

  test('R3-2: rejected answers in Part 2 and Part 3 open exact questions in place without slicing chain', async () => {
    for (const target of [
      { part: 2, sessionId: 'p2', questionId: 'p2-q1', expectedIdx: 0 },
      { part: 3, sessionId: 'p3', questionId: 'p3-q2', expectedIdx: 1 },
    ]) {
      const q1 = makeQuestions(1, 1);
      const q2 = makeQuestions(2, 1);
      const q3 = makeQuestions(3, 2);
      const sessions = {
        p1: makeSession('p1', 1, 'in_progress', ['p1-q1']),
        p2: makeSession('p2', 2, 'in_progress', target.part === 2 ? [] : ['p2-q1']),
        p3: makeSession('p3', 3, 'in_progress', target.part === 3 ? ['p3-q1'] : ['p3-q1', 'p3-q2']),
      };
      const h = createHarness({
        sessions,
        questionsBySession: { p1: q1, p2: q2, p3: q3 },
      });
      h.controller.restore({ ownerId: 'u1', currentSessionId: 'p3' });
      h.controller.replaceChain(['p1', 'p2', 'p3']);
      h.controller.replaceRejected([{ sessionId: target.sessionId, questionId: target.questionId, part: target.part, code: 'no_answer' }]);
      h.app.__test.setChain(['p1', 'p2', 'p3'], 3, sessions.p3, q3, 1);

      await h.app.reRecordRejectedAnswer();
      const mid = h.app.__test.getState();
      assert.equal(mid.sessionId, target.sessionId);
      assert.equal(mid.part, target.part);
      assert.equal(mid.idx, target.expectedIdx);
      assert.deepEqual(mid.chain, ['p1', 'p2', 'p3']);
      assert.equal(mid.reRecordActive, true);
      assert.equal(h.replacedUrls.length, 0);
    }
  });

  test('R3-3: two rejected answers across Part 1 and Part 3 resolve sequentially then finalize once', async () => {
    const q1 = makeQuestions(1, 2);
    const q2 = makeQuestions(2, 1);
    const q3 = makeQuestions(3, 2);
    const sessions = {
      p1: makeSession('p1', 1, 'in_progress', ['p1-q1']),
      p2: makeSession('p2', 2, 'in_progress', ['p2-q1']),
      p3: makeSession('p3', 3, 'in_progress', ['p3-q2']),
    };
    const finalized = [];
    const h = createHarness({
      sessions,
      questionsBySession: { p1: q1, p2: q2, p3: q3 },
      finalizeImpl: async (body) => {
        finalized.push(body);
        return { accepted: true, session_ids: [body.p1_id, body.p2_id, body.p3_id] };
      },
    });
    h.controller.restore({ ownerId: 'u1', currentSessionId: 'p3' });
    h.controller.replaceChain(['p1', 'p2', 'p3']);
    h.app.__test.setChain(['p1', 'p2', 'p3'], 3, sessions.p3, q3, 1);

    await h.app.__test.finalize();
    assert.equal(finalized.length, 0);
    assert.equal(h.lastCompletion().title, 'Còn 2 câu cần ghi lại');

    await h.app.reRecordRejectedAnswer();
    const first = h.app.__test.getState();
    assert.equal(first.sessionId, 'p1');
    assert.equal(first.idx, 1);
    assert.equal(first.remainingQueue, 1);

    // Resolve Part 1, câu 2 -> advance opens Part 3, câu 1 without finalizing yet.
    sessions.p1.response_receipts.push({ id: 'rec-p1-q2', question_id: 'p1-q2' });
    await h.controller.submitAnswer({ sessionId: 'p1', questionId: 'p1-q2', blob: { ok: 1 }, part: 1 });
    h.app.__test.advance();
    await new Promise((r) => setTimeout(r, 10));

    assert.equal(finalized.length, 0);
    const second = h.app.__test.getState();
    assert.equal(second.sessionId, 'p3');
    assert.equal(second.part, 3);
    assert.equal(second.idx, 0);
    assert.equal(second.reRecordActive, true);

    // Resolve Part 3, câu 1 -> advance restores return slot and finalizes once.
    sessions.p3.response_receipts.push({ id: 'rec-p3-q1', question_id: 'p3-q1' });
    await h.controller.submitAnswer({ sessionId: 'p3', questionId: 'p3-q1', blob: { ok: 2 }, part: 3 });
    h.app.__test.advance();
    await new Promise((r) => setTimeout(r, 10));

    assert.equal(finalized.length, 1);
    assert.deepEqual(finalized[0], { p1_id: 'p1', p2_id: 'p2', p3_id: 'p3' });
    assert.equal(h.app.__test.getState().reRecordActive, false);
  });

  test('R3-4: re-record returning no_answer a second time stays rejected without finalizing', async () => {
    const q1 = makeQuestions(1, 2);
    const q2 = makeQuestions(2, 1);
    const q3 = makeQuestions(3, 1);
    const sessions = {
      p1: makeSession('p1', 1, 'in_progress', ['p1-q1']),
      p2: makeSession('p2', 2, 'in_progress', ['p2-q1']),
      p3: makeSession('p3', 3, 'in_progress', ['p3-q1']),
    };
    const finalized = [];
    const submitImpl = makeRealSubmitter({
      sessions,
      upload: async () => {
        throw Object.assign(new Error('Unprocessable'), {
          status: 422,
          detail: { code: 'no_answer', message: 'Không nhận dạng được giọng nói.' },
        });
      },
    });
    const h = createHarness({
      sessions,
      questionsBySession: { p1: q1, p2: q2, p3: q3 },
      submitImpl,
      finalizeImpl: async (body) => {
        finalized.push(body);
        return { accepted: true, session_ids: [body.p1_id, body.p2_id, body.p3_id] };
      },
    });
    h.controller.restore({ ownerId: 'u1', currentSessionId: 'p3' });
    h.controller.replaceChain(['p1', 'p2', 'p3']);
    h.app.__test.setChain(['p1', 'p2', 'p3'], 3, sessions.p3, q3, 0);

    // First silent attempt on Part 1 câu 2
    await assert.rejects(
      h.controller.submitAnswer({ sessionId: 'p1', questionId: 'p1-q2', blob: { type: 'audio/webm', take: 1 }, part: 1 }),
      (err) => err.code === 'no_answer',
    );
    assert.equal(h.controller.getSnapshot().rejectedCount, 1);

    // Second silent attempt (re-record) on Part 1 câu 2
    await assert.rejects(
      h.controller.submitAnswer({ sessionId: 'p1', questionId: 'p1-q2', blob: { type: 'audio/webm', take: 2 }, part: 1 }),
      (err) => err.code === 'no_answer',
    );
    assert.equal(h.controller.getSnapshot().rejectedCount, 1);

    await h.app.__test.finalize();
    assert.equal(finalized.length, 0);
    const snap = h.lastCompletion();
    assert.equal(snap.title, 'Còn 1 câu cần ghi lại');
    assert.equal(snap.reRecordVisible, true);
    assert.equal(snap.rejectedItems.length, 1);
    assert.equal(snap.rejectedItems[0].questionId, 'p1-q2');
  });

  test('1287: an empty recording asks for a new take instead of resending it, and the test finalizes after the new take', async () => {
    const q1 = makeQuestions(1, 2);
    const q2 = makeQuestions(2, 1);
    const q3 = makeQuestions(3, 1);
    const sessions = {
      p1: makeSession('p1', 1, 'in_progress', ['p1-q1']),
      p2: makeSession('p2', 2, 'in_progress', ['p2-q1']),
      p3: makeSession('p3', 3, 'in_progress', ['p3-q1']),
    };
    const finalized = [];
    const uploaded = [];
    const submitImpl = makeRealSubmitter({
      sessions,
      // The grading route: 0 bytes answer 422 no_answer, any other take is graded.
      upload: async (_url, form) => {
        const blob = form.entries.find(([name]) => name === 'audio_file')[1];
        uploaded.push(blob.size);
        if (blob.size === 0) {
          throw Object.assign(new Error('Unprocessable'), {
            status: 422,
            detail: { code: 'no_answer', message: 'File âm thanh trống. Hãy kiểm tra microphone và ghi âm lại.' },
          });
        }
        sessions.p1 = makeSession('p1', 1, 'in_progress', ['p1-q1', 'p1-q2']);
        return { response_id: 'p1-q2-response' };
      },
    });
    const h = createHarness({
      sessions,
      questionsBySession: { p1: q1, p2: q2, p3: q3 },
      submitImpl,
      finalizeImpl: async (body) => {
        finalized.push(body);
        return { accepted: true, session_ids: [body.p1_id, body.p2_id, body.p3_id] };
      },
    });
    h.controller.restore({ ownerId: 'u1', currentSessionId: 'p3' });
    h.controller.replaceChain(['p1', 'p2', 'p3']);
    h.app.__test.setChain(['p1', 'p2', 'p3'], 3, sessions.p3, q3, 0);

    await assert.rejects(
      h.controller.submitAnswer({ sessionId: 'p1', questionId: 'p1-q2', blob: new Blob([], { type: 'audio/webm' }), part: 1 }),
      (err) => err.code === 'no_answer' && err.message.startsWith('File âm thanh trống'),
    );
    await h.app.__test.finalize();
    assert.equal(finalized.length, 0);
    assert.deepEqual(uploaded, [0], 'the empty take is never sent again');
    const snap = h.lastCompletion();
    assert.equal(snap.reRecordVisible, true);
    assert.equal(snap.retryVisible, false);
    assert.deepEqual(snap.rejectedItems.map((item) => item.questionId), ['p1-q2']);

    await h.controller.submitAnswer({
      sessionId: 'p1', questionId: 'p1-q2', blob: new Blob(['voice'], { type: 'audio/webm' }), part: 1,
    });
    await h.app.__test.finalize();
    assert.equal(finalized.length, 1);
  });

  test('R3-5: mixed rejected (no_answer) and retryable network error (ambiguous_commit) keep both actions visible', async () => {
    const q1 = makeQuestions(1, 2);
    const q2 = makeQuestions(2, 1);
    const q3 = makeQuestions(3, 1);
    const sessions = {
      p1: makeSession('p1', 1, 'in_progress', ['p1-q1']),
      p2: makeSession('p2', 2, 'in_progress', ['p2-q1']),
      p3: makeSession('p3', 3, 'in_progress', []),
    };
    const submitImpl = makeRealSubmitter({
      sessions,
      upload: async (url) => {
        if (url.includes('/p1/')) {
          throw Object.assign(new Error('Unprocessable'), {
            status: 422,
            detail: { code: 'no_answer', message: 'Không nhận dạng được giọng nói.' },
          });
        }
        throw new Error('Failed to fetch');
      },
    });
    const h = createHarness({
      sessions,
      questionsBySession: { p1: q1, p2: q2, p3: q3 },
      submitImpl,
    });
    h.controller.restore({ ownerId: 'u1', currentSessionId: 'p3' });
    h.controller.replaceChain(['p1', 'p2', 'p3']);
    h.app.__test.setChain(['p1', 'p2', 'p3'], 3, sessions.p3, q3, 0);

    await assert.rejects(
      h.controller.submitAnswer({ sessionId: 'p1', questionId: 'p1-q2', blob: { type: 'audio/webm', id: 1 }, part: 1 }),
      (err) => err.code === 'no_answer',
    );
    await assert.rejects(
      h.controller.submitAnswer({ sessionId: 'p3', questionId: 'p3-q1', blob: { type: 'audio/webm', id: 2 }, part: 3 }),
      (err) => err.code === 'ambiguous_commit',
    );
    assert.equal(h.controller.getSnapshot().rejectedCount, 1);
    assert.equal(h.controller.getSnapshot().retryCount, 1);

    h.app.__test.setCompletionPhase('error', new Error('answers_pending'));
    const snap = h.lastCompletion();
    assert.equal(snap.title, 'Còn 1 câu cần ghi lại');
    assert.equal(snap.reRecordVisible, true);
    assert.equal(snap.rejectedItems.length, 1);
    assert.equal(snap.retryVisible, true);
    assert.equal(snap.statusText, '1 bản ghi cần gửi lại.');
    assert.equal(snap.description.includes('gửi lại và ghi lại'), true);
    const legacyStatus = h.elements.get('ft-completion-status') || h.elements.get('practice-completion-submit-status');
    if (legacyStatus && legacyStatus.textContent) {
      assert.equal(legacyStatus.textContent.includes('1 bản ghi cần gửi lại.'), true);
    }
  });

  test('R3-6: destroy cancels managed completeness poll timer (ft-completeness-poll) without finalizing', async () => {
    let pendingCb = null;
    const q1 = makeQuestions(1, 2);
    const sessions = { p1: makeSession('p1', 1, 'in_progress', ['p1-q1']) };
    const finalized = [];
    const h = createHarness({
      sessions,
      questionsBySession: { p1: q1 },
      delays: [5000],
      finalizeImpl: async (body) => {
        finalized.push(body);
        return { accepted: true, session_ids: [body.p1_id] };
      },
    });
    h.setStartTimeout((key, fn) => {
      if (key !== 'ft-completeness-poll') return undefined;
      pendingCb = fn;
      return 42;
    });
    h.controller.restore({ ownerId: 'u1', currentSessionId: 'p1' });
    h.controller.replaceChain(['p1']);
    h.app.__test.setChain(['p1'], 1, sessions.p1, q1, 0);

    const finalizePromise = h.app.__test.finalize();
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(typeof pendingCb, 'function');
    assert.equal(h.startedTimeouts.some((t) => t.key === 'ft-completeness-poll' && t.ms === 5000), true);

    h.app.destroy();
    await finalizePromise;
    assert.equal(h.clearedEffects.includes('ft-completeness-poll'), true);
    assert.equal(finalized.length, 0);
  });

  test('R3-7: hanging GET /sessions/{id} times out, aborts signal, exits sending state, shows retry button, and retry finalizes', async () => {
    let aborted = false;
    let p1Reads = 0;
    const finalized = [];
    const q1 = makeQuestions(1, 1);
    const q2 = makeQuestions(2, 1);
    const q3 = makeQuestions(3, 1);
    const p2Session = makeSession('p2', 2, 'in_progress', ['p2-q1']);
    const p3Session = makeSession('p3', 3, 'in_progress', ['p3-q1']);
    const h = createHarness({
      sessions: {
        p1: (opts) => {
          p1Reads += 1;
          if (p1Reads === 1) {
            return new Promise(() => {
              if (opts && opts.signal) {
                opts.signal.addEventListener('abort', () => { aborted = true; });
              }
            });
          }
          return makeSession('p1', 1, 'in_progress', ['p1-q1']);
        },
        p2: p2Session,
        p3: p3Session,
      },
      questionsBySession: { p1: q1, p2: q2, p3: q3 },
      getTimeoutMs: 25,
      finalizeImpl: async (body) => {
        finalized.push(body);
        return { accepted: true, session_ids: [body.p1_id, body.p2_id, body.p3_id] };
      },
    });
    h.controller.restore({ ownerId: 'u1', currentSessionId: 'p3' });
    h.controller.replaceChain(['p1', 'p2', 'p3']);
    h.app.__test.setChain(['p1', 'p2', 'p3'], 3, p3Session, q3, 0);

    await h.app.__test.finalize();

    assert.equal(aborted, true);
    assert.equal(finalized.length, 0);
    assert.equal(h.startedTimeouts.some((t) => t.key === 'ft-completeness-get' && t.ms === 25), true);
    const snap = h.lastCompletion();
    assert.equal(snap.title, 'Chưa kiểm tra được đủ câu trả lời');
    assert.equal(snap.statusTone, 'error');
    assert.equal(snap.retryVisible, true);
    assert.equal(snap.retryDisabled, false);
    assert.equal(snap.retryLabel, 'Thử kiểm tra lại');

    await h.app.retryFullTestSubmissions();
    assert.equal(p1Reads, 2);
    assert.equal(finalized.length, 1);
    assert.deepEqual(finalized[0], { p1_id: 'p1', p2_id: 'p2', p3_id: 'p3' });
    assert.equal(h.lastCompletion().statusTone, 'success');
  });

  test('R3-8: hanging GET /sessions/{id}/questions times out, aborts signal, exits sending state, and shows retry button', async () => {
    let aborted = false;
    const finalized = [];
    const p1Session = makeSession('p1', 1, 'in_progress', []);
    const p2Session = makeSession('p2', 2, 'in_progress', []);
    const h = createHarness({
      sessions: { p1: p1Session, p2: p2Session },
      questionsBySession: {
        p1: makeQuestions(1, 1),
        p2: (opts) => new Promise(() => {
          if (opts && opts.signal) {
            opts.signal.addEventListener('abort', () => { aborted = true; });
          }
        }),
      },
      getTimeoutMs: 25,
      finalizeImpl: async (body) => {
        finalized.push(body);
        return { accepted: true, session_ids: [body.p1_id, body.p2_id] };
      },
    });
    h.controller.restore({ ownerId: 'u1', currentSessionId: 'p1' });
    h.controller.replaceChain(['p1', 'p2']);
    h.app.__test.setChain(['p1', 'p2'], 1, p1Session, makeQuestions(1, 1), 0);

    await h.app.__test.finalize();

    assert.equal(aborted, true);
    assert.equal(finalized.length, 0);
    const snap = h.lastCompletion();
    assert.equal(snap.title, 'Chưa kiểm tra được đủ câu trả lời');
    assert.equal(snap.statusTone, 'error');
    assert.equal(snap.retryVisible, true);
    assert.equal(snap.retryDisabled, false);
    assert.equal(snap.retryLabel, 'Thử kiểm tra lại');
  });

  test('R3-9: hanging GET in reRecordRejectedAnswer times out, releases guard, keeps rejected list, and retry opens target', async () => {
    let aborted = false;
    let hangNext = false;
    const q1 = makeQuestions(1, 2);
    const q2 = makeQuestions(2, 1);
    const p1Session = makeSession('p1', 1, 'in_progress', ['p1-q1']);
    const p2Session = makeSession('p2', 2, 'in_progress', ['p2-q1']);
    const h = createHarness({
      sessions: {
        p1: (opts) => {
          if (hangNext) {
            hangNext = false;
            return new Promise(() => {
              if (opts && opts.signal) {
                opts.signal.addEventListener('abort', () => { aborted = true; });
              }
            });
          }
          return p1Session;
        },
        p2: p2Session,
      },
      questionsBySession: { p1: q1, p2: q2 },
      getTimeoutMs: 25,
    });
    h.controller.restore({ ownerId: 'u1', currentSessionId: 'p2' });
    h.controller.replaceChain(['p1', 'p2']);
    h.app.__test.setChain(['p1', 'p2'], 2, p2Session, q2, 0);

    await h.app.__test.finalize();
    assert.equal(h.controller.getSnapshot().rejectedCount, 1);

    hangNext = true;
    await h.app.reRecordRejectedAnswer();
    assert.equal(aborted, true);
    assert.equal(h.controller.getSnapshot().rejectedCount, 1);
    assert.equal(h.lastCompletion().statusTone, 'error');
    assert.equal(h.lastCompletion().reRecordVisible, true);

    // Retry works because _ftReRecordChecking was released in finally.
    await h.app.reRecordRejectedAnswer();
    assert.equal(h.app.__test.getState().reRecordActive, true);
    assert.equal(h.app.__test.getState().sessionId, 'p1');
    assert.equal(h.app.__test.getState().currentQuestionId, 'p1-q2');
  });

  test('R3-10: hanging GET in _openNextReRecordTarget times out without dropping target from queue, and retry opens it', async () => {
    let aborted = false;
    let p1Reads = 0;
    const q1 = makeQuestions(1, 2);
    const q2 = makeQuestions(2, 1);
    const p1Session = makeSession('p1', 1, 'in_progress', ['p1-q1']);
    const p2Session = makeSession('p2', 2, 'in_progress', ['p2-q1']);
    const h = createHarness({
      sessions: {
        p1: (opts) => {
          p1Reads += 1;
          // Call 1: reRecordRejectedAnswer() receipt check succeeds.
          // Call 2: _openNextReRecordTarget() GET /sessions/p1 hangs.
          if (p1Reads === 2) {
            return new Promise(() => {
              if (opts && opts.signal) {
                opts.signal.addEventListener('abort', () => { aborted = true; });
              }
            });
          }
          return p1Session;
        },
        p2: p2Session,
      },
      questionsBySession: { p1: q1, p2: q2 },
      getTimeoutMs: 25,
    });
    h.controller.restore({ ownerId: 'u1', currentSessionId: 'p2' });
    h.controller.replaceChain(['p1', 'p2']);
    h.app.__test.setChain(['p1', 'p2'], 2, p2Session, q2, 0);
    // Reject p1-q2 via controller directly so _ftPartCache['p1'] is still empty.
    h.controller.markServerConfirmed('p1', ['p1-q1']);
    h.controller.replaceRejected([
      { sessionId: 'p1', questionId: 'p1-q2', part: 1, code: 'missing_response' },
    ]);

    await h.app.reRecordRejectedAnswer();
    assert.equal(aborted, true);
    assert.equal(h.lastCompletion().statusTone, 'error');
    assert.equal(h.lastCompletion().reRecordVisible, true);
    assert.equal(h.controller.getSnapshot().rejectedCount, 1);

    // Retry reRecordRejectedAnswer() opens the exact target without losing it.
    await h.app.reRecordRejectedAnswer();
    assert.equal(h.app.__test.getState().reRecordActive, true);
    assert.equal(h.app.__test.getState().sessionId, 'p1');
    assert.equal(h.app.__test.getState().currentQuestionId, 'p1-q2');
  });
});
