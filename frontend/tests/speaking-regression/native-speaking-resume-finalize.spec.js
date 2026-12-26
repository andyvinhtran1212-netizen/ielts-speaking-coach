// Mutation/recovery regression in a real hydrated browser. These
// tests use the production native controllers and multipart transport; only
// network responses are deterministic fixtures.
const { test, expect } = require('@playwright/test');
const {
  OWNER,
  SID,
  cors,
  installHarness,
} = require('./native-speaking-harness');

const P1 = '22222222-2222-4222-8222-222222222201';
const P2 = '22222222-2222-4222-8222-222222222202';
const P3 = SID;
const CHAIN = [P1, P2, P3];
const LEGACY_CHAIN_KEY = 'ielts_ft_session_ids';
const STATE_KEY = 'ielts_ft_state_v2';

function questions(part, count) {
  return Array.from({ length: count }, (_, index) => ({
    id: `q${index + 1}`,
    part,
    order_num: index + 1,
    question_text: `Part ${part} question ${index + 1}?`,
    ...(part === 1 ? { subtopic: index < 3 ? 'Home' : index < 6 ? 'Work' : 'Hobbies' } : {}),
  }));
}

function receipts(count) {
  return Array.from({ length: count }, (_, index) => ({
    id: `sealed-r${index + 1}`,
    question_id: `q${index + 1}`,
  }));
}

function fullSession(part, overrides = {}) {
  return {
    id: P3,
    session_id: P3,
    mode: 'test_full',
    part,
    topic: part === 1 ? 'Home|||Work|||Hobbies' : 'A useful skill',
    status: 'in_progress',
    results_sealed: true,
    sitting_id: '33333333-3333-4333-8333-333333333333',
    full_test_attempt_id: '44444444-4444-4444-8444-444444444444',
    responses: [],
    response_receipts: [],
    ...overrides,
  };
}

function chainStorage(confirmed = {}) {
  return {
    [LEGACY_CHAIN_KEY]: JSON.stringify(CHAIN),
    [STATE_KEY]: JSON.stringify({
      version: 2,
      owner_id: OWNER,
      session_ids: CHAIN,
      confirmed,
    }),
  };
}

// Before finalizing, the player reads every part back and checks that each
// question has an answer (item 452). Parts 1 and 2 are answered on the server.
async function answerEarlierPart(route, request, path, status = 'in_progress') {
  const match = /^\/sessions\/([^/]+)(\/questions)?$/.exec(path);
  const part = match ? { [P1]: 1, [P2]: 2 }[match[1]] : undefined;
  if (request.method() !== 'GET' || !part) return false;
  const count = part === 1 ? 9 : 1;
  await route.fulfill({
    json: match[2]
      ? questions(part, count)
      : fullSession(part, { id: match[1], session_id: match[1], status, response_receipts: receipts(count) }),
    headers: cors,
  });
  return true;
}

function countCalls(calls, method, path) {
  return calls.filter((call) => call === `${method} ${path}`).length;
}

async function captureOutgoingAudioPayloads(page) {
  await page.addInitScript(() => {
    const nativeFetch = window.fetch.bind(window);
    window.__gateEUploadPayloads = [];
    window.fetch = async (...args) => {
      const init = args[1];
      const body = init?.body;
      if (body instanceof FormData) {
        const audio = body.get('audio_file');
        if (audio && typeof audio.arrayBuffer === 'function') {
          const bytes = await audio.arrayBuffer();
          window.__gateEUploadPayloads.push(new TextDecoder().decode(bytes));
        }
      }
      return nativeFetch(...args);
    };
  });
}

async function outgoingAudioPayloads(page) {
  return page.evaluate(() => window.__gateEUploadPayloads || []);
}

test('sealed upload committed before a network failure reconciles and survives reload', async ({ page }) => {
  let committed = false;
  const uploads = [];
  const session = () => fullSession(1, {
    response_receipts: committed ? [{ id: 'sealed-r1', question_id: 'q1', submission_id: uploads[0].body.match(/name="submission_id"\r\n\r\n([^\r]+)/)[1] }] : [],
  });

  await captureOutgoingAudioPayloads(page);

  const { calls, pageErrors } = await installHarness(page, {
    session,
    questions: questions(1, 9),
    handleApi: async ({ route, request, path }) => {
      if (request.method() !== 'POST' || path !== `/sessions/${P3}/responses`) return false;
      uploads.push({
        authorization: request.headers().authorization || '',
        body: request.postDataBuffer()?.toString('utf8') || '',
      });
      // The server committed the row, but the connection died before the
      // browser received the response. Production must reconcile, not resend.
      committed = true;
      await route.abort('connectionreset');
      return true;
    },
  });

  await expect(page.locator('#prep-q-counter')).toHaveText('Câu 1 / 9');
  const result = await page.evaluate(async ({ sessionId }) => {
    const blob = new Blob(['speaking-regression-original-audio'], { type: 'audio/webm' });
    return window.PracticeFullTest.submitAnswer({
      sessionId,
      questionId: 'q1',
      blob,
    });
  }, { sessionId: P3 });

  expect(result._reconciled).toBe(true);
  expect(result.response_id).toBe('sealed-r1');
  expect(uploads).toHaveLength(1);
  expect(uploads[0].authorization).toBe('Bearer speaking-regression-fake-token');
  expect(uploads[0].body).toContain('name="question_id"');
  expect(uploads[0].body).toContain('q1');
  expect(await outgoingAudioPayloads(page)).toEqual(['speaking-regression-original-audio']);
  await expect.poll(() => page.evaluate(({ key, sessionId }) => {
    const state = JSON.parse(window.sessionStorage.getItem(key) || 'null');
    return state?.confirmed?.[sessionId] || [];
  }, { key: STATE_KEY, sessionId: P3 })).toEqual(['q1']);

  await page.reload();
  await expect(page.locator('#state-loading')).not.toHaveClass(/\bactive\b/);
  await expect(page.locator('#state-prep')).toHaveClass(/\bactive\b/);
  await expect(page.locator('#prep-q-counter')).toHaveText('Câu 2 / 9');
  await expect(page.locator('body')).not.toContainText('sealed-r1');
  expect(countCalls(calls, 'POST', `/sessions/${P3}/responses`)).toBe(1);
  expect(countCalls(calls, 'GET', `/sessions/${P3}`)).toBe(4);
  expect(countCalls(calls, 'GET', `/sessions/${P3}/questions`)).toBe(2);
  expect(pageErrors).toEqual([]);
});

test('partial core-row persistence is confirmed and resumes from canonical truth', async ({ page }) => {
  let committed = false;
  const session = () => fullSession(1, {
    responses: committed ? [{
      id: 'partial-r1',
      question_id: 'q1',
      grading_status: 'completed',
      overall_band: 6,
    }] : [],
  });

  const { calls, pageErrors } = await installHarness(page, {
    session,
    questions: questions(1, 9),
    handleApi: async ({ route, request, path }) => {
      if (request.method() !== 'POST' || path !== `/sessions/${P3}/responses`) return false;
      committed = true;
      await route.fulfill({
        json: { response_id: 'partial-r1', partial: true, overall_band: 6 },
        headers: cors,
      });
      return true;
    },
  });

  const result = await page.evaluate(async ({ sessionId }) => (
    window.PracticeFullTest.submitAnswer({
      sessionId,
      questionId: 'q1',
      blob: new Blob(['partial-core-row-audio'], { type: 'audio/webm' }),
    })
  ), { sessionId: P3 });
  expect(result).toMatchObject({ response_id: 'partial-r1', partial: true });
  expect(await page.evaluate(() => (
    window.PracticeFullTest.getSnapshot().confirmed
  ))).toMatchObject({ [P3]: ['q1'] });

  await page.reload();
  await expect(page.locator('#state-prep')).toHaveClass(/\bactive\b/);
  await expect(page.locator('#prep-q-counter')).toHaveText('Câu 2 / 9');
  expect(countCalls(calls, 'POST', `/sessions/${P3}/responses`)).toBe(1);
  expect(pageErrors).toEqual([]);
});

test('canonical empty readback revokes stale local confirmation on reload', async ({ page }) => {
  const { pageErrors } = await installHarness(page, {
    session: fullSession(1),
    questions: questions(1, 9),
    initStorage: chainStorage({ [P3]: ['q1'] }),
  });

  await expect(page.locator('#state-prep')).toHaveClass(/\bactive\b/);
  await expect(page.locator('#prep-q-counter')).toHaveText('Câu 1 / 9');
  expect(await page.evaluate(({ key, sessionId }) => {
    const state = JSON.parse(window.sessionStorage.getItem(key) || 'null');
    return state?.confirmed?.[sessionId] || [];
  }, { key: STATE_KEY, sessionId: P3 })).toEqual([]);
  expect(pageErrors).toEqual([]);
});

test('legacy lookup failure preserves confirmations and fails closed before questions', async ({ page }) => {
  const { calls, pageErrors } = await installHarness(page, {
    session: fullSession(1, { response_lookup_failed: true }),
    questions: questions(1, 9),
    initStorage: chainStorage({ [P3]: ['q1'] }),
    expectQuestionLookup: false,
    routePath: '/pages/practice.html',
  });

  await expect(page.locator('#state-error')).toHaveClass(/\bactive\b/);
  await expect(page.locator('#error-msg')).toContainText(
    'Không thể đọc tiến độ bài thi. Hãy tải lại trang trước khi ghi âm tiếp.',
  );
  expect(await page.evaluate(({ key, sessionId }) => {
    const state = JSON.parse(window.sessionStorage.getItem(key) || 'null');
    return state?.confirmed?.[sessionId] || [];
  }, { key: STATE_KEY, sessionId: P3 })).toEqual(['q1']);
  expect(countCalls(calls, 'GET', `/sessions/${P3}/questions`)).toBe(0);
  expect(pageErrors).toEqual([]);
});

test('retry keeps the original failed blob, then finalizes the exact chain', async ({ page }) => {
  let uploadAttempt = 0;
  const uploadBodies = [];
  const finalizeBodies = [];
  const session = fullSession(3, {
    results_sealed: false,
    sitting_id: null,
    response_receipts: receipts(4),
  });

  await captureOutgoingAudioPayloads(page);

  const { pageErrors } = await installHarness(page, {
    session,
    questions: questions(3, 5),
    initStorage: chainStorage({ [P3]: ['q1', 'q2', 'q3', 'q4'] }),
    expectBootstrapOnce: false,
    handleApi: async ({ route, request, path }) => {
      if (request.method() === 'POST' && path === `/sessions/${P3}/responses`) {
        uploadAttempt += 1;
        uploadBodies.push(request.postDataBuffer()?.toString('utf8') || '');
        if (uploadAttempt === 1) {
          await route.abort('connectionreset');
          return true;
        }
        await route.fulfill({ json: { response_id: 'sealed-r5' }, headers: cors });
        return true;
      }
      if (await answerEarlierPart(route, request, path)) return true;
      if (request.method() === 'POST' && path === '/sessions/finalize-full-test') {
        finalizeBodies.push(request.postDataJSON());
        await route.fulfill({
          json: { accepted: true, session_ids: CHAIN },
          headers: cors,
        });
        return true;
      }
      return false;
    },
  });

  await expect(page.locator('#prep-q-counter')).toHaveText('Câu 5 / 5');
  const failureCode = await page.evaluate(async ({ sessionId }) => {
    try {
      const blob = new Blob(['only-copy-audio-q5'], { type: 'audio/webm' });
      await window.PracticeFullTest.submitAnswer({
        sessionId,
        questionId: 'q5',
        blob,
      });
      return null;
    } catch (error) {
      return error?.code || 'unknown';
    }
  }, { sessionId: P3 });
  expect(failureCode).toBe('ambiguous_commit');
  expect(await page.evaluate(() => window.PracticeFullTest.getSnapshot().retryCount)).toBe(1);

  // Public production action: the completion retry first resends every local
  // blob, then crosses the finalize barrier. showState only moves the real
  // React player into the state where that action belongs.
  await page.evaluate(() => {
    window.PracticePlayer.showState('completion');
    window.PracticeApp.retryFullTestSubmissions();
  });
  await expect(page.locator('#state-completion')).toHaveClass(/\bactive\b/);
  await expect(page.locator('#completion-submit-status')).toHaveText(
    'Đã xác nhận toàn bộ bản ghi trên máy chủ.',
  );
  await expect(page.locator('#completion-ctas')).toBeVisible();

  expect(uploadBodies).toHaveLength(2);
  expect(await outgoingAudioPayloads(page)).toEqual([
    'only-copy-audio-q5',
    'only-copy-audio-q5',
  ]);
  expect(finalizeBodies).toEqual([{ p1_id: P1, p2_id: P2, p3_id: P3 }]);
  expect(await page.evaluate((key) => window.sessionStorage.getItem(key), STATE_KEY)).toBeNull();
  expect(pageErrors).toEqual([]);
});

test('failed finalize stays retryable and clears state only after acceptance', async ({ page }) => {
  const finalizeBodies = [];
  const session = fullSession(3, {
    results_sealed: false,
    sitting_id: null,
    response_receipts: receipts(5),
  });

  const { calls, pageErrors } = await installHarness(page, {
    session,
    questions: questions(3, 5),
    initStorage: chainStorage({ [P3]: ['q1', 'q2', 'q3', 'q4', 'q5'] }),
    expectBootstrapOnce: false,
    handleApi: async ({ route, request, path }) => {
      if (await answerEarlierPart(route, request, path)) return true;
      if (request.method() === 'POST' && path === '/sessions/finalize-full-test') {
        finalizeBodies.push(request.postDataJSON());
        if (finalizeBodies.length === 1) {
          await route.fulfill({ status: 503, json: { detail: 'temporary gateway loss' }, headers: cors });
        } else {
          await route.fulfill({ json: { accepted: true, session_ids: CHAIN }, headers: cors });
        }
        return true;
      }
      return false;
    },
  });

  await expect(page.locator('#state-completion')).toHaveClass(/\bactive\b/);
  await expect(page.locator('#completion-title')).toHaveText('Chưa chốt được bài thi');
  await expect(page.locator('#completion-retry-btn')).toBeVisible();
  await expect(page.locator('#completion-ctas')).toBeHidden();
  expect(await page.evaluate((key) => window.sessionStorage.getItem(key), STATE_KEY)).not.toBeNull();
  expect(finalizeBodies).toEqual([{ p1_id: P1, p2_id: P2, p3_id: P3 }]);

  await page.locator('#completion-retry-btn').click();
  await expect(page.locator('#completion-submit-status')).toHaveText(
    'Đã xác nhận toàn bộ bản ghi trên máy chủ.',
  );
  await expect(page.locator('#completion-retry-btn')).toBeHidden();
  await expect(page.locator('#completion-ctas')).toBeVisible();
  expect(finalizeBodies).toEqual([
    { p1_id: P1, p2_id: P2, p3_id: P3 },
    { p1_id: P1, p2_id: P2, p3_id: P3 },
  ]);
  // One read-back per finalize attempt (item 452), plus one reconciliation.
  expect(countCalls(calls, 'GET', `/sessions/${P1}`)).toBe(3);
  expect(countCalls(calls, 'GET', `/sessions/${P2}`)).toBe(3);
  expect(await page.evaluate((key) => window.sessionStorage.getItem(key), STATE_KEY)).toBeNull();
  expect(pageErrors).toEqual([]);
});

test('network-after-finalize-commit reconciles without a duplicate POST', async ({ page }) => {
  let committed = false;
  let finalizePosts = 0;
  const session = () => fullSession(3, {
    results_sealed: false,
    sitting_id: null,
    status: committed ? 'submitted' : 'in_progress',
    response_receipts: receipts(5),
  });

  const { calls, pageErrors } = await installHarness(page, {
    session,
    questions: questions(3, 5),
    initStorage: chainStorage({ [P3]: ['q1', 'q2', 'q3', 'q4', 'q5'] }),
    expectBootstrapOnce: false,
    handleApi: async ({ route, request, path }) => {
      if (await answerEarlierPart(route, request, path, committed ? 'submitted' : 'in_progress')) return true;
      if (request.method() === 'POST' && path === '/sessions/finalize-full-test') {
        finalizePosts += 1;
        committed = true;
        await route.abort('connectionreset');
        return true;
      }
      return false;
    },
  });

  await expect(page.locator('#state-completion')).toHaveClass(/\bactive\b/);
  await expect(page.locator('#completion-submit-status')).toHaveText(
    'Đã xác nhận toàn bộ bản ghi trên máy chủ.',
  );
  await expect(page.locator('#completion-retry-btn')).toBeHidden();
  await expect(page.locator('#completion-ctas')).toBeVisible();
  expect(finalizePosts).toBe(1);
  expect(countCalls(calls, 'POST', '/sessions/finalize-full-test')).toBe(1);
  // One read-back per finalize attempt (item 452), plus one reconciliation.
  expect(countCalls(calls, 'GET', `/sessions/${P1}`)).toBe(2);
  expect(countCalls(calls, 'GET', `/sessions/${P2}`)).toBe(2);
  expect(countCalls(calls, 'GET', `/sessions/${P3}`)).toBe(3);
  expect(await page.evaluate((key) => window.sessionStorage.getItem(key), STATE_KEY)).toBeNull();
  expect(pageErrors).toEqual([]);
});
