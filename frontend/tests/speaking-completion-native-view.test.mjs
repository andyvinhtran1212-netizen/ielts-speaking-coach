import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { PRACTICE_ROOM_OFF } from './practice-room-off.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const JS = readFileSync(join(HERE, '..', 'public', 'js', 'practice.js'), 'utf8');

function slicePracticeBlock(startMarker, endMarker) {
  const start = JS.indexOf(startMarker);
  const end = JS.indexOf(endMarker, start);
  assert.ok(start !== -1 && end > start, `practice.js block not found: ${startMarker}`);
  return JS.slice(start, end);
}

const DEFINITIVE_CODES_SLICE = slicePracticeBlock('  var _DEFINITIVE_SPEAKING_RETRY_CODES = {', '  var FT_COMPLETENESS_DELAYS_MS = ');
const COMPLETENESS_SLICE = slicePracticeBlock('  function _playerInactiveError() {', '  async function _openNextReRecordTarget() {');
const WAIT_SLICE = slicePracticeBlock('  var _ftCompletenessTimer = null;', '  function _completenessDelays() {');

function renderPhase(phase, { retryCount = 0, error = null } = {}, resultUrl = '') {
  const start = JS.indexOf('  function _setFullTestCompletionPhase(');
  const end = JS.indexOf('  function retryFullTestSubmissions()', start);
  assert.ok(start !== -1 && end > start, 'completion phase function not found');
  let model = null;
  const update = (section, patch) => {
    assert.equal(section, 'completion');
    model = patch;
    return true;
  };
  const run = new Function('_getNativeFullTest', '_updateNativeView', '$', `
    function _formatRejectedItem(item) { return item; }
    ${DEFINITIVE_CODES_SLICE}
    ${JS.slice(start, end)}
    return _setFullTestCompletionPhase;
  `)(
    () => ({ getSnapshot: () => ({ retryCount }) }),
    update,
    () => { throw new Error('native completion must not mutate DOM'); },
  );
  run(phase, error, resultUrl);
  return model;
}

function retryHarness({ retryCount = 0, retryFailed, finalizeFullTest } = {}) {
  const phaseStart = JS.indexOf('  function _setFullTestCompletionPhase(');
  const retryStart = JS.indexOf('  function retryFullTestSubmissions()', phaseStart);
  const retryEnd = JS.indexOf('  function _renderSubmitFailureNotice()', retryStart);
  assert.ok(phaseStart !== -1 && retryStart > phaseStart && retryEnd > retryStart,
    'completion retry functions not found');

  const snapshot = { retryCount, sessionIds: ['p1', 'p2', 'p3'] };
  const controller = {
    retryCalls: 0,
    finalizeCalls: 0,
    getSnapshot: () => snapshot,
    retryFailed: () => {
      controller.retryCalls += 1;
      return retryFailed ? retryFailed(snapshot) : Promise.resolve();
    },
    finalizeFullTest: () => {
      controller.finalizeCalls += 1;
      return finalizeFullTest ? finalizeFullTest(snapshot) : Promise.resolve();
    },
  };
  let model = {};
  const updates = [];
  const accepted = [];
  const update = (section, patch) => {
    assert.equal(section, 'completion');
    updates.push(patch);
    model = { ...model, ...patch };
    return true;
  };
  const fakeWindow = {
    __FT_COMPLETENESS_DELAYS_MS: [0],
    api: {
      get: (url) => {
        const sid = decodeURIComponent(String(url).split('/')[2] || '');
        return Promise.resolve({ id: sid, status: 'submitted', part: 1, responses: [], response_receipts: [] });
      },
    },
  };
  const create = new Function(
    '_getNativeFullTest', '_updateNativeView', '$',
    '_onFullTestFinalizeAccepted', 'console', '_ftSubmitFailures', 'window', `
      var _fullTestRetryInFlight = false;
      var _playerGeneration = 1;
      var _playerActive = true;
      var _sittingId = 'sitting-1';
      var _ftPartCache = {};
      var FT_COMPLETENESS_DELAYS_MS = [0];
      var FULL_TEST_Q_COUNT = { 1: 1, 2: 1, 3: 1 };
      function _cacheFtPart() {}
      function _completenessDelays() { return [0]; }
      function _questionIdOf(q) { return q ? String(q.id || q.question_id || '').trim() : ''; }
      function _confirmedIdsFromSession() { return {}; }
      function _startManagedTimeout(_k, fn) { return setTimeout(fn, 0); }
      function _clearManagedEffect(_k, h) { clearTimeout(h); }
      ${PRACTICE_ROOM_OFF}
      ${DEFINITIVE_CODES_SLICE}
      ${WAIT_SLICE}
      ${COMPLETENESS_SLICE}
      ${JS.slice(phaseStart, retryEnd)}
      return {
        retry: retryFullTestSubmissions,
        stale: function () { _playerGeneration += 1; _playerActive = false; },
      };
    `,
  );
  const api = create(
    () => controller,
    update,
    () => { throw new Error('native completion must not mutate DOM'); },
    (...args) => { accepted.push(args); return Promise.resolve(); },
    { warn() {} },
    [],
    fakeWindow,
  );
  return {
    ...api,
    controller,
    snapshot,
    updates,
    accepted,
    getModel: () => model,
  };
}

describe('Full Test completion native view-model', () => {
  test('sending state keeps navigation hidden until canonical acceptance', () => {
    const model = renderPhase('sending');
    assert.equal(model.statusTone, 'pending');
    assert.equal(model.retryVisible, false);
    assert.equal(model.infoVisible, false);
    assert.equal(model.ctasVisible, false);
    assert.match(model.description, /máy chủ xác nhận đủ/);
  });

  test('accepted state exposes navigation and full-test result link only after server confirmation', () => {
    const model = renderPhase('accepted', {}, '/speaking/full-test/result?p1=s1&p2=s2&p3=s3');
    assert.equal(model.statusTone, 'success');
    assert.equal(model.ctasVisible, true);
    assert.equal(model.infoVisible, true);
    assert.equal(model.retryVisible, false);
    assert.equal(model.resultUrl, '/speaking/full-test/result?p1=s1&p2=s2&p3=s3');
    assert.match(model.statusText, /Đã xác nhận toàn bộ bản ghi/);
  });

  test('_onFullTestFinalizeAccepted builds /speaking/full-test/result for AI full test and suppresses it for 4-skill mock sittings', async () => {
    const urlStart = JS.indexOf('  function _fullTestResultUrl(');
    const urlEnd = JS.indexOf('  function _finishTestAndShowResults(', urlStart);
    const acceptStart = JS.indexOf('  function _onFullTestFinalizeAccepted(');
    const retryEnd = JS.indexOf('  function _renderSubmitFailureNotice()', acceptStart);
    assert.ok(urlStart !== -1 && urlEnd > urlStart && acceptStart !== -1 && retryEnd > acceptStart);

    const calls = [];
    let navigated = null;
    const run = new Function(
      '_getNativeView', '_getNativeFullTest', '_updateNativeView', '$',
      '_clearFtChain', '_reportSpeakingToSitting', 'window', '_ftSubmitFailures', `
        ${JS.slice(urlStart, urlEnd)}
        ${JS.slice(acceptStart, retryEnd)}
        return _onFullTestFinalizeAccepted;
      `,
    );
    const accept = run(
      () => true,
      () => null,
      (section, patch) => {
        if (section === 'completion') calls.push(patch);
        return true;
      },
      () => { throw new Error('native completion must not mutate DOM'); },
      () => {},
      () => Promise.resolve(),
      { location: { set href(val) { navigated = val; }, get href() { return navigated; } } },
      [],
    );

    await accept('p1-id', 'p2-id', 'p3-id', null, true, { clear() {} });
    assert.equal(calls[0].resultUrl, '/speaking/full-test/result?p1=p1-id&p2=p2-id&p3=p3-id');
    assert.equal(navigated, null);

    await accept('p1-id', 'p2-id', 'p3-id', 'sit-sealed', true, { clear() {} });
    assert.equal(calls[1].resultUrl, '');
    assert.equal(navigated, '/mock-exam?sitting=sit-sealed');
  });

  test('failed recordings remain retryable with truthful retained-blob copy', () => {
    const model = renderPhase('error', { retryCount: 2 });
    assert.equal(model.statusTone, 'error');
    assert.equal(model.retryVisible, true);
    assert.equal(model.ctasVisible, false);
    assert.equal(model.infoVisible, false);
    assert.equal(model.retryLabel, 'Gửi lại và chốt bài');
    assert.match(model.description, /vẫn còn trên thiết bị/);
    assert.match(model.statusText, /2 bản ghi/);
  });

  test('finalize-only failure does not pretend an answer blob is missing', () => {
    const model = renderPhase('error', {
      retryCount: 0,
      error: new Error('Máy chủ chưa trả xác nhận'),
    });
    assert.equal(model.title, 'Chưa chốt được bài thi');
    assert.equal(model.retryLabel, 'Thử chốt bài lại');
    assert.equal(model.statusText, 'Máy chủ chưa trả xác nhận');
  });
});

describe('leaving the exam room without a question (item 600)', () => {
  test('only the phase confirmed by the server counts as handed in; every other phase takes it back', () => {
    assert.equal(renderPhase('accepted').submitted, true);
    assert.equal(renderPhase('sending').submitted, false);
    assert.equal(renderPhase('error', { retryCount: 2 }).submitted, false);
    assert.equal(renderPhase('error', { error: { rejected: [{ sessionId: 's1', questionId: 'q1', part: 1 }] } }).submitted, false);
  });
});

describe('Full Test completion retry behavior', () => {
  test('double-click starts one retry chain and keeps a visible disabled busy action', async () => {
    let release;
    const pending = new Promise((resolve) => { release = resolve; });
    const harness = retryHarness({ retryFailed: () => pending });

    const first = harness.retry();
    const second = harness.retry();
    assert.equal(second, undefined);
    assert.equal(harness.controller.retryCalls, 1);
    assert.deepEqual(harness.getModel(), {
      submitted: false,
      eyebrowVisible: false,
      title: 'Đang gửi nốt bài thi…',
      description: 'Hãy giữ trang này mở cho tới khi máy chủ xác nhận đủ tất cả bản ghi.',
      statusTone: 'pending',
      statusText: 'Đang kiểm tra và gửi nốt các câu trả lời…',
      rejectedItems: [],
      reRecordVisible: false,
      retryVisible: true,
      retryDisabled: true,
      retryLabel: 'Đang gửi lại…',
      infoVisible: false,
      ctasVisible: false,
      resultUrl: '',
    });

    release();
    await first;
    assert.equal(harness.controller.finalizeCalls, 1);
    assert.equal(harness.accepted.length, 1);
  });

  test('upload failure restores a retryable retained-blob state', async () => {
    const harness = retryHarness({
      retryCount: 2,
      retryFailed: () => Promise.reject(new Error('mạng đứt')),
    });
    await harness.retry();
    assert.equal(harness.controller.finalizeCalls, 0);
    assert.equal(harness.getModel().retryVisible, true);
    assert.equal(harness.getModel().retryDisabled, false);
    assert.match(harness.getModel().statusText, /2 bản ghi/);
    await harness.retry();
    assert.equal(harness.controller.retryCalls, 2, 'failure must release the in-flight guard');
  });

  test('finalize-only failure never claims a retained recording is missing', async () => {
    const harness = retryHarness({
      retryCount: 2,
      retryFailed: (snapshot) => { snapshot.retryCount = 0; return Promise.resolve(); },
      finalizeFullTest: () => Promise.reject(new Error('chưa xác nhận chốt bài')),
    });
    await harness.retry();
    assert.equal(harness.getModel().title, 'Chưa chốt được bài thi');
    assert.equal(harness.getModel().retryLabel, 'Thử chốt bài lại');
    assert.equal(harness.getModel().statusText, 'chưa xác nhận chốt bài');
  });

  test('stale success clears only its captured controller without reviving old UI', async () => {
    let releaseFinalize;
    let finalizeStarted;
    const finalizeEntered = new Promise((resolve) => { finalizeStarted = resolve; });
    const pendingFinalize = new Promise((resolve) => { releaseFinalize = resolve; });
    const harness = retryHarness({
      finalizeFullTest: () => { finalizeStarted(); return pendingFinalize; },
    });
    const request = harness.retry();
    await finalizeEntered;
    const updateCount = harness.updates.length;
    harness.stale();
    releaseFinalize();
    await request;

    assert.equal(harness.updates.length, updateCount, 'stale success must not patch the old view');
    assert.equal(harness.accepted.length, 1, 'accepted cleanup must still run after unmount');
    assert.equal(harness.accepted[0][4], false, 'accepted cleanup must suppress stale UI rendering');
    assert.equal(harness.accepted[0][5], harness.controller,
      'cleanup must target the controller captured by the request');
  });

  test('unmount while retryFailed is pending aborts completeness check without finalizing', async () => {
    let release;
    const pending = new Promise((resolve) => { release = resolve; });
    const harness = retryHarness({ retryFailed: () => pending });
    const request = harness.retry();
    const updateCount = harness.updates.length;
    harness.stale();
    release();
    await request;

    assert.equal(harness.updates.length, updateCount);
    assert.equal(harness.controller.finalizeCalls, 0);
    assert.equal(harness.accepted.length, 0);
  });
});
