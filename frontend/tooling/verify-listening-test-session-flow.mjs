// Browser-backed contract for the native Listening core-player dark route.
import { chromium } from 'playwright';
import { existsSync } from 'node:fs';

import { storageKey } from './supabase-session.mjs';

const BASE = process.argv[2] || 'http://localhost:3011';
const SB = process.env.SUPABASE_URL || 'https://huwsmtubwulikhlmcirx.supabase.co';
const PRODUCTION_BACKEND = 'https://ielts-speaking-coach-production.up.railway.app';
const FORCE_PRODUCTION_RUNTIME = process.env.VERIFY_PRODUCTION_RUNTIME === '1';
const TEST_ID = 'listening-native-flow';
const ATTEMPT_ID = '11111111-1111-4111-8111-111111111112';
const FAKE_USER_ID = '00000000-0000-0000-0000-000000000038';
const fakeSession = JSON.stringify({
  access_token: 'listening-player-flow-not-a-real-token', refresh_token: 'x',
  token_type: 'bearer', expires_in: 3600,
  expires_at: Math.floor(Date.now() / 1000) + 3600,
  user: { id: FAKE_USER_ID, email: 'listening-player@local' },
});
const testPayload = {
  id: TEST_ID, test_id: 'LIS-NATIVE-01', title: 'Native Listening fixture',
  test_type: 'full', audio_url: 'data:audio/wav;base64,UklGRg==', audio_duration_seconds: 120,
  cue_points: [], sections: [{
    section_num: 1, title: 'Part 1', exercises: [{
      id: 'ex-1', exercise_type: 'dictation',
      payload: {
        template_kind: 'form_completion', instruction: 'Write ONE WORD for each answer.',
        questions: [{ q_num: 1, prompt: 'Meet at ____' }, { q_num: 2, prompt: 'Wear ____' }],
        template: { heading: 'Booking form', rows: [
          { label: 'Place', q_num: 1, prefix: 'Meet at' },
          { label: 'Colour', q_num: 2, prefix: 'Wear' },
        ] },
      },
    }],
  }],
};
const state = {
  status: 'not_started',
  startedAt: '2026-08-11T15:00:00.000Z',
  answers: new Map(),
  rendererAffinity: null,
  starts: 0, claims: 0, patches: [], coreWrites: [], submits: 0, rejectQ2: true,
  selfCheck: null,
  abandons: 0,
  leaseSeq: 0,
  leaseToken: null,
};
// EXAMLISTENT-0070 T003: the second half runs the same fixture with the exam
// room on (runtime config `examRoomSurfaces: ['listening']`, the production
// path; the `?exam_room=` override is ignored in production).
let examRoomOn = false;
let roomDialogs = 0;
let audioReady = false;
function silentWav() {
  const sampleRate = 8000;
  const samples = 2000;
  const wav = Buffer.alloc(44 + samples, 128);
  wav.write('RIFF', 0); wav.writeUInt32LE(36 + samples, 4); wav.write('WAVE', 8);
  wav.write('fmt ', 12); wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22); wav.writeUInt32LE(sampleRate, 24);
  wav.writeUInt32LE(sampleRate, 28); wav.writeUInt16LE(1, 32); wav.writeUInt16LE(8, 34);
  wav.write('data', 36); wav.writeUInt32LE(samples, 40);
  return wav;
}
const results = [];
const check = (name, ok, detail = '') => {
  results.push({ name, ok, detail });
  console.log(`  ${ok ? '✓' : '✗'} ${name}${detail ? ` — ${detail}` : ''}`);
};
const cors = {
  'access-control-allow-origin': BASE,
  'access-control-allow-methods': 'GET,POST,PATCH,OPTIONS',
  'access-control-allow-headers': 'authorization,content-type',
  'access-control-expose-headers': 'x-fixture-lease-seq, x-fixture-lease-fulfilled-seq, x-fixture-held-q2',
};

async function launchChromium() {
  try { return await chromium.launch(); } catch (error) {
    const localChrome = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
    if (process.platform === 'darwin' && existsSync(localChrome)) return chromium.launch({ executablePath: localChrome });
    throw error;
  }
}

const browser = await launchChromium();
const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
await context.exposeFunction('__averFixtureAudioReady', () => audioReady);
await context.addInitScript(([key, value]) => {
  try { localStorage.setItem(key, value); } catch (_) {}
  try {
    window.__AVER_AUDIO_READY__ = false;
    Object.defineProperty(HTMLMediaElement.prototype, 'play', {
      configurable: true,
      value() {
        const readyPromise = typeof window.__averFixtureAudioReady === 'function'
          ? window.__averFixtureAudioReady()
          : Promise.resolve(Boolean(window.__AVER_AUDIO_READY__));
        return Promise.resolve(readyPromise).then((ready) => (
          ready
            ? Promise.resolve()
            : Promise.reject(new DOMException('Fixture audio is unavailable', 'NotSupportedError'))
        ));
      },
    });
  } catch (_) {}
}, [storageKey(SB), fakeSession]);
const page = await context.newPage();
const pageErrors = [];
const unhandledProductionRequests = [];
const leaseMismatchErrors = [];
let interceptedApiRequests = 0;
let inProgressDelayMs = 0;
let leaseSeqFulfilled = 0;
let onNextWriteLease = null;
let holdQ2Patch422 = null;
page.on('pageerror', (error) => pageErrors.push(String(error)));
page.on('dialog', async (dialog) => { if (examRoomOn) roomDialogs += 1; await dialog.accept(); });

// Override only Listening in both runs. Keep the build's API base for CSP
// and preserve any other enabled exam rooms.
function listeningRoomConfigSuffix(enabled) {
  return `\n(() => {
    const config = window.__AVER_RUNTIME_CONFIG__ || {};
    const surfaces = (Array.isArray(config.examRoomSurfaces) ? config.examRoomSurfaces : [])
      .filter((surface) => surface !== 'listening');
    if (${Boolean(enabled)}) surfaces.push('listening');
    window.__AVER_RUNTIME_CONFIG__ = Object.freeze({ ...config, examRoomSurfaces: surfaces });
  })();\n`;
}

await page.route('**/*', async (route) => {
  const request = route.request();
  const url = new URL(request.url());
  if (url.origin === 'https://audio.fixture') {
    if (!audioReady) return route.abort('failed');
    return route.fulfill({ status: 200, contentType: 'audio/wav', body: silentWav() });
  }
  if (FORCE_PRODUCTION_RUNTIME && request.method() === 'GET' && url.pathname === '/js/runtime-config.js') {
    return route.fulfill({
      status: 200,
      contentType: 'application/javascript',
      body: `window.__AVER_RUNTIME_CONFIG__ = Object.freeze(${JSON.stringify({
        environment: 'production', apiBase: PRODUCTION_BACKEND,
        supabaseUrl: SB, supabaseAnonKey: null, release: null, gitRef: null,
        examRoomSurfaces: examRoomOn ? ['listening'] : [],
      })});`,
    });
  }
  if (request.method() === 'GET' && url.origin === new URL(BASE).origin && url.pathname === '/js/runtime-config.js') {
    const original = await route.fetch();
    const body = `${await original.text()}${listeningRoomConfigSuffix(examRoomOn)}`;
    return route.fulfill({ response: original, contentType: 'application/javascript', body });
  }
  if (state.abandons > 0 && request.isNavigationRequest() && url.origin === new URL(BASE).origin && !url.pathname.startsWith('/listening/test/session')) {
    return route.fulfill({ status: 200, contentType: 'text/html', body: '<!doctype html><html><body>abandoned</body></html>' });
  }
  if (request.url().startsWith(BASE) || request.url().startsWith('data:')) return route.continue();
  if (request.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: cors });
  if (/unpkg\.com|jsdelivr\.net|fonts\.(googleapis|gstatic)\.com/.test(request.url())) return route.continue();
  // Shared chrome emits read-only page telemetry during boot. Stub the exact
  // endpoint so the fixture remains hermetic; every other production-shaped
  // URL still falls through to the fail-closed branch below.
  if (request.method() === 'POST' && url.pathname === '/api/analytics/events') {
    return route.fulfill({ status: 204, headers: cors });
  }
  if (request.method() === 'GET' && url.pathname === '/auth/check-active') {
    return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ is_active: true }), headers: cors });
  }
  if (request.method() === 'GET' && url.pathname === '/auth/me') {
    return route.fulfill({
      status: 200, contentType: 'application/json',
      body: JSON.stringify({ id: FAKE_USER_ID, display_name: 'Listening fixture' }),
      headers: cors,
    });
  }
  if (request.method() === 'GET' && url.pathname === `/api/listening/tests/${TEST_ID}`) {
    interceptedApiRequests += 1;
    return route.fulfill({
      status: 200, contentType: 'application/json',
      body: JSON.stringify({
        ...testPayload,
        audio_url: `https://audio.fixture/${audioReady ? 'ready' : 'broken'}.wav`,
      }),
      headers: cors,
    });
  }
  if (request.method() === 'GET' && url.pathname === `/api/listening/tests/${TEST_ID}/attempts/in-progress`) {
    interceptedApiRequests += 1;
    const leaseSeqAtRequest = state.leaseSeq;
    const leaseFulfilledAtRequest = leaseSeqFulfilled;
    const attempt = state.status === 'in_progress' ? {
      attempt_id: ATTEMPT_ID, started_at: state.startedAt,
      renderer_affinity: state.rendererAffinity,
      answers: [...state.answers].map(([q_num, user_answer]) => ({ q_num, user_answer })),
    } : null;
    if (inProgressDelayMs > 0) await new Promise((resolve) => setTimeout(resolve, inProgressDelayMs));
    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ attempt }),
      headers: {
        ...cors,
        'x-fixture-lease-seq': String(leaseSeqAtRequest),
        'x-fixture-lease-fulfilled-seq': String(leaseFulfilledAtRequest),
      },
    });
  }
  if (request.method() === 'POST' && url.pathname === `/api/listening/tests/${TEST_ID}/attempts`) {
    interceptedApiRequests += 1;
    state.starts += 1; state.status = 'in_progress'; state.answers.clear(); state.rendererAffinity = null; state.leaseToken = null;
    state.coreWrites.push({ method: 'POST', path: url.pathname, q_num: null, user_answer: null });
    return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ attempt_id: ATTEMPT_ID, status: 'in_progress' }), headers: cors });
  }
  if (request.method() === 'POST' && url.pathname === `/api/listening/tests/attempts/${ATTEMPT_ID}/renderer-affinity`) {
    interceptedApiRequests += 1;
    const body = request.postDataJSON();
    state.claims += 1;
    state.coreWrites.push({ method: 'POST', path: url.pathname, q_num: null, user_answer: null });
    if (state.rendererAffinity === null) state.rendererAffinity = String(body.renderer_affinity || '');
    return route.fulfill({
      status: 200, contentType: 'application/json',
      body: JSON.stringify({ attempt_id: ATTEMPT_ID, renderer_affinity: state.rendererAffinity }),
      headers: cors,
    });
  }
  if (request.method() === 'PATCH' && url.pathname === `/api/listening/tests/attempts/${ATTEMPT_ID}/answers`) {
    interceptedApiRequests += 1;
    const body = request.postDataJSON();
    const qNum = Number(body.q_num);
    if (examRoomOn) {
      if (!state.leaseToken || body.lease_token !== state.leaseToken) {
        leaseMismatchErrors.push(`q${qNum}: missing or invalid lease_token (${JSON.stringify(body.lease_token)}, expected ${JSON.stringify(state.leaseToken)})`);
        return route.fulfill({
          status: 409, contentType: 'application/json',
          body: JSON.stringify({ detail: { reason: 'lease_required' } }), headers: cors,
        });
      }
      const stored = state.answers.get(qNum) ?? null;
      const baseValue = body.base_value ?? null;
      if (!('base_value' in body) || baseValue !== stored) {
        leaseMismatchErrors.push(`q${qNum}: base_value ${JSON.stringify(baseValue)} !== stored ${JSON.stringify(stored)}`);
        return route.fulfill({
          status: 409, contentType: 'application/json',
          body: JSON.stringify({ detail: { reason: 'answer_conflict', stored_value: stored } }), headers: cors,
        });
      }
    }
    const userAnswer = String(body.user_answer || '');
    state.patches.push({ q_num: qNum, user_answer: userAnswer });
    state.coreWrites.push({ method: 'PATCH', path: url.pathname, q_num: qNum, user_answer: userAnswer });
    if (qNum === 2 && state.rejectQ2) {
      let heldTag = false;
      if (holdQ2Patch422 && userAnswer === holdQ2Patch422.expectedAnswer) {
        const gate = holdQ2Patch422;
        holdQ2Patch422 = null;
        heldTag = true;
        gate.notifyArrived();
        await gate.waitRelease;
      }
      return route.fulfill({
        status: 422,
        contentType: 'application/json',
        body: '{"detail":"fixture rejects q2"}',
        headers: heldTag ? { ...cors, 'x-fixture-held-q2': '1' } : cors,
      });
    }
    if (body.user_answer) state.answers.set(qNum, String(body.user_answer));
    else state.answers.delete(qNum);
    return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ attempt_id: ATTEMPT_ID, answer_count: state.answers.size }), headers: cors });
  }
  if (request.method() === 'GET' && url.pathname === `/api/listening/tests/attempts/${ATTEMPT_ID}/review-flags`) {
    interceptedApiRequests += 1;
    return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({
      attempt_id: ATTEMPT_ID, protocol: 'question-cas-v1', review_flags: [],
    }), headers: cors });
  }
  if (request.method() === 'POST' && (
    url.pathname === `/api/listening/tests/attempts/${ATTEMPT_ID}/write-lease`
    || url.pathname === `/api/listening/tests/attempts/${ATTEMPT_ID}/write-lease/renew`
  )) {
    interceptedApiRequests += 1;
    let fulfilledTakeSeq = null;
    if (url.pathname === `/api/listening/tests/attempts/${ATTEMPT_ID}/write-lease`) {
      state.leaseSeq += 1;
      state.leaseToken = `fixture-lease-token-${state.leaseSeq}`;
      fulfilledTakeSeq = state.leaseSeq;
      if (typeof onNextWriteLease === 'function') {
        const hook = onNextWriteLease;
        onNextWriteLease = null;
        hook();
      }
    } else {
      const body = request.postDataJSON() || {};
      if (!state.leaseToken || body.lease_token !== state.leaseToken) {
        leaseMismatchErrors.push(`write-lease/renew: missing or invalid lease_token (${JSON.stringify(body.lease_token)}, expected ${JSON.stringify(state.leaseToken)})`);
        return route.fulfill({
          status: 409, contentType: 'application/json',
          body: JSON.stringify({ detail: { reason: 'lease_lost' } }), headers: cors,
        });
      }
    }
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        attempt_id: ATTEMPT_ID, lease_token: state.leaseToken, expires_in_seconds: 60,
      }),
      headers: { ...cors, 'x-fixture-lease-seq': String(state.leaseSeq) },
    });
    if (fulfilledTakeSeq !== null) leaseSeqFulfilled = fulfilledTakeSeq;
    return;
  }
  if (request.method() === 'POST' && url.pathname === `/api/listening/tests/attempts/${ATTEMPT_ID}/abandon`) {
    interceptedApiRequests += 1;
    if (examRoomOn) {
      const body = request.postDataJSON() || {};
      if (!state.leaseToken || body.lease_token !== state.leaseToken) {
        leaseMismatchErrors.push(`abandon: missing or invalid lease_token (${JSON.stringify(body.lease_token)}, expected ${JSON.stringify(state.leaseToken)})`);
        return route.fulfill({
          status: 409, contentType: 'application/json',
          body: JSON.stringify({ detail: { reason: 'lease_required' } }), headers: cors,
        });
      }
    }
    if (state.status !== 'in_progress') {
      return route.fulfill({ status: 409, contentType: 'application/json', body: JSON.stringify({ detail: { reason: 'already_submitted' } }), headers: cors });
    }
    state.abandons += 1; state.status = 'abandoned';
    return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ attempt_id: ATTEMPT_ID, status: 'abandoned' }), headers: cors });
  }
  if (request.method() === 'POST' && url.pathname === `/api/listening/tests/attempts/${ATTEMPT_ID}/submit`) {
    interceptedApiRequests += 1;
    if (examRoomOn) {
      const body = request.postDataJSON() || {};
      if (!state.leaseToken || body.lease_token !== state.leaseToken) {
        leaseMismatchErrors.push(`submit: missing or invalid lease_token (${JSON.stringify(body.lease_token)}, expected ${JSON.stringify(state.leaseToken)})`);
        return route.fulfill({
          status: 409, contentType: 'application/json',
          body: JSON.stringify({ detail: { reason: 'lease_required' } }), headers: cors,
        });
      }
    }
    state.submits += 1; state.status = 'submitted';
    state.coreWrites.push({ method: 'POST', path: url.pathname, q_num: null, user_answer: null });
    const perQuestion = [1, 2].map((q_num) => ({
      q_num, user_answer: state.answers.get(q_num) || '', expected: q_num === 1 ? 'library' : 'blue',
      correct: state.answers.get(q_num) === (q_num === 1 ? 'library' : 'blue'),
      ...(state.selfCheck === 'all' || (state.selfCheck === 'mixed' && q_num === 1)
        ? { self_check: true, correct: null } : {}),
    }));
    const scored = perQuestion.filter(row => !row.self_check);
    const score = scored.filter(row => row.correct).length;
    return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({
      attempt_id: ATTEMPT_ID, score, max_score: scored.length,
      band_estimate: scored.length ? 7 : null, section_breakdown: { s1: { correct: score, total: scored.length } },
      trap_analytics: {}, per_question: perQuestion,
    }), headers: cors });
  }
  // CI deliberately builds runtime-config with the production API origin. A
  // canonical fixture request above is still fulfilled locally and therefore
  // never leaves Playwright. Only an UNHANDLED production-shaped request is
  // real egress risk; fail closed and keep its URL for the assertion below.
  if (request.url().startsWith(PRODUCTION_BACKEND)) {
    unhandledProductionRequests.push(request.url());
    return route.abort('blockedbyclient');
  }
  return route.fulfill({ status: 200, contentType: 'application/json', body: '{}', headers: cors });
});

await page.goto(`${BASE}/listening/test/session?id=${TEST_ID}`, { waitUntil: 'domcontentloaded' });
await page.getByRole('heading', { name: 'Native Listening fixture' }).waitFor();
check('dark route boots canonical test and prestart', await page.getByRole('button', { name: 'Start test' }).isVisible());

await page.getByRole('button', { name: 'Start test' }).click();
await page.getByRole('dialog', { name: 'Check your headphones' }).getByRole('button', { name: /Play$/ }).click();
await page.getByText(/Unable to load audio|Audio could not start/).waitFor();
audioReady = true;
await page.evaluate(() => { window.__AVER_AUDIO_READY__ = true; });
await page.getByRole('button', { name: 'Reload audio' }).click();
await page.waitForFunction(() => document.querySelectorAll('.ft-audio-error').length === 0);
check('audio failure is visible and a refreshed signed URL recovers in-place',
  await page.getByRole('dialog', { name: 'Check your headphones' }).getByRole('button', { name: /Play$/ }).isVisible()
    && interceptedApiRequests >= 4);
await page.getByRole('dialog', { name: 'Check your headphones' }).getByRole('button', { name: /Play$/ }).click();
await page.getByLabel('Answer 1').fill('library');
await page.waitForFunction(() => true, null, { timeout: 600 });
await page.waitForTimeout(700);
check(
  'start claims Next once and autosave reaches canonical state',
  state.starts === 1 && state.claims === 1 && state.rendererAffinity === 'next' && state.answers.get(1) === 'library',
);

await page.reload({ waitUntil: 'domcontentloaded' });
await page.getByRole('button', { name: 'Resume test' }).click();
await page.getByRole('dialog', { name: 'Check your headphones' }).getByRole('button', { name: /Play$/ }).click();
check('reload resumes the same answer', await page.getByLabel('Answer 1').inputValue() === 'library');

await page.getByLabel('Answer 2').fill('blue');
await page.waitForTimeout(700);
await page.getByText('1 answers have not been saved to the server.').waitFor();
await page.getByRole('button', { name: 'Submit answers' }).click();
await page.getByRole('dialog').getByRole('button', { name: 'Submit answers' }).click();
await page.waitForTimeout(100);
check('terminal partial save blocks finalization', state.submits === 0 && await page.getByText('1 answers have not been saved to the server.').isVisible());

state.rejectQ2 = false;
await page.locator('.ft-unsaved-note').getByRole('button', { name: 'Retry', exact: true }).click();
await page.waitForFunction(() => document.querySelectorAll('.ft-unsaved-note').length === 0);
check('manual retry reconciles the missing answer', state.answers.get(2) === 'blue');
await page.getByRole('button', { name: 'Submit answers' }).click();
await page.getByRole('dialog').getByRole('button', { name: 'Submit answers' }).click();
await page.getByRole('heading', { name: 'Test results' }).waitFor();
const scoreText = await page.getByLabel('Results overview').locator('.exam-result-metrics strong').first().textContent();
check('clean submit renders canonical result once', state.submits === 1 && scoreText?.replace(/\s/g, '') === '2/2');
const legacyOutcome = {
  starts: state.starts,
  claims: state.claims,
  rendererAffinity: state.rendererAffinity,
  submits: state.submits,
  answers: Object.fromEntries([...state.answers].sort((a, b) => a[0] - b[0])),
};
for (const mode of ['mixed', 'all']) {
  state.status = 'not_started'; state.selfCheck = mode;
  await page.goto(`${BASE}/listening/test/session?id=${TEST_ID}`, { waitUntil: 'domcontentloaded' });
  await page.getByRole('button', { name: 'Start test' }).click();
  await page.getByRole('dialog', { name: 'Check your headphones' }).getByRole('button', { name: /Play$/ }).click();
  await page.getByLabel('Answer 1').fill('library');
  await page.getByLabel('Answer 2').fill('blue');
  await page.getByRole('button', { name: 'Submit answers' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Submit answers' }).click();
  await page.getByRole('heading', { name: 'Test results' }).waitFor();
  const metrics = await page.getByLabel('Results overview').locator('.exam-result-metrics strong').allTextContents();
  const selfCheckSlots = page.locator('.exam-result-question-map span[aria-label*="Tự đối chiếu"]');
  check(`${mode} self-check submit keeps inputs and excludes unscored items from results`,
    (mode === 'all'
      ? metrics.length === 0
        && await page.getByLabel('Results overview').getByText('Đã hoàn thành · 2 câu tự đối chiếu', { exact: true }).isVisible()
        && await page.locator('.exam-result-band strong').innerText() === 'Không chấm điểm'
        && await page.getByRole('link', { name: 'Đối chiếu đáp án', exact: true }).count() === 1
        && await page.getByRole('link', { name: 'Đối chiếu đáp án', exact: true }).isVisible()
        && (await page.getByRole('link', { name: 'Đối chiếu đáp án', exact: true }).getAttribute('href'))?.includes(`attempt_id=${ATTEMPT_ID}`)
      : metrics[0].replace(/\s/g, '') === '1/1' && metrics[2] === '0' && metrics[3] === '0')
      && await selfCheckSlots.count() === (mode === 'all' ? 2 : 1)
      && await selfCheckSlots.evaluateAll(slots => slots.every(slot => !/is-wrong|is-correct|is-empty/.test(slot.className))));
}

function armPostLeaseReadback(requireAnswerValue = null) {
  const leaseBefore = state.leaseSeq;
  let readbackError = null;
  const leaseSettled = page.waitForResponse(async (response) => {
    if (response.request().method() !== 'POST') return false;
    if (new URL(response.url()).pathname !== `/api/listening/tests/attempts/${ATTEMPT_ID}/write-lease`) return false;
    if (response.status() !== 200) return false;
    const seq = Number(await response.headerValue('x-fixture-lease-seq'));
    return Number.isInteger(seq) && seq > leaseBefore;
  }, { timeout: 10000 });
  leaseSettled.catch(() => {});
  const rawReadbackSettled = page.waitForResponse(async (response) => {
    if (response.request().method() !== 'GET') return false;
    if (new URL(response.url()).pathname !== `/api/listening/tests/${TEST_ID}/attempts/in-progress`) return false;
    if (response.status() !== 200) return false;
    const seq = Number(await response.headerValue('x-fixture-lease-seq'));
    const fulfilledSeq = Number(await response.headerValue('x-fixture-lease-fulfilled-seq'));
    if (!Number.isInteger(seq) || seq <= leaseBefore) return false;
    // Ignore any GET /in-progress emitted before POST /write-lease settled in the browser.
    if (!Number.isInteger(fulfilledSeq) || fulfilledSeq <= leaseBefore) return false;
    const settledLeaseResponse = await leaseSettled;
    const targetLeaseSeq = Number(await settledLeaseResponse.headerValue('x-fixture-lease-seq'));
    if (seq !== targetLeaseSeq || fulfilledSeq !== targetLeaseSeq) {
      readbackError = new Error(`Expected post-lease readback x-fixture-lease-seq=${targetLeaseSeq} (fulfilled=${fulfilledSeq}), got ${seq}`);
      return true;
    }
    let payload;
    try {
      payload = await response.json();
    } catch (error) {
      readbackError = new Error(`Malformed JSON on post-lease readback seq=${seq}: ${error?.message || error}`);
      return true;
    }
    if (payload?.attempt?.attempt_id !== ATTEMPT_ID) {
      readbackError = new Error(`Invalid attempt_id on post-lease readback seq=${seq}: ${JSON.stringify(payload?.attempt?.attempt_id)}`);
      return true;
    }
    if (requireAnswerValue !== null) {
      const matched = Boolean(payload.attempt.answers?.some((row) => row.q_num === 1 && row.user_answer === requireAnswerValue));
      if (!matched) {
        readbackError = new Error(`Post-lease readback seq=${seq} missing expected Answer 1=${JSON.stringify(requireAnswerValue)}`);
        return true;
      }
    }
    return true;
  }, { timeout: 10000 });
  rawReadbackSettled.catch(() => {});
  const readbackSettled = (async () => {
    const response = await rawReadbackSettled;
    if (readbackError) throw readbackError;
    return response;
  })();
  readbackSettled.catch(() => {});
  return { leaseSettled, readbackSettled };
}

async function waitForRoomHydratedAnswer(expectedValue) {
  await page.waitForFunction(() => (
    document.querySelectorAll('[data-exam-room] [aria-busy="true"]').length === 0
    && !document.querySelector('[data-exam-room] input:disabled, [data-exam-room] textarea:disabled')
  ), null, { timeout: 5000 });
  for (let t = 0; t < 100 && await page.getByLabel('Answer 1').inputValue() !== expectedValue; t += 1) {
    await page.waitForTimeout(50);
  }
  if (await page.getByLabel('Answer 1').inputValue() !== expectedValue) {
    throw new Error(`Expected applyLease hydrated Answer 1 === ${JSON.stringify(expectedValue)}, got ${JSON.stringify(await page.getByLabel('Answer 1').inputValue())}`);
  }
}

async function runSharedStartFillSubmit(isRoom) {
  Object.assign(state, {
    status: 'not_started', rendererAffinity: null, starts: 0, claims: 0,
    submits: 0, rejectQ2: false, selfCheck: null, abandons: 0,
  });
  state.answers.clear();
  state.patches.length = 0;
  state.coreWrites.length = 0;
  if (isRoom) {
    inProgressDelayMs = 80;
    onNextWriteLease = () => { state.answers.set(1, 'room-seeded'); };
  }
  const roomPromises = isRoom ? armPostLeaseReadback('room-seeded') : null;
  await page.goto(`${BASE}/listening/test/session?id=${TEST_ID}`, { waitUntil: 'domcontentloaded' });
  await page.getByRole('button', { name: 'Start test' }).click();
  if (isRoom) {
    await page.locator('[data-exam-room-listening]').waitFor();
    await Promise.all([roomPromises.leaseSettled, roomPromises.readbackSettled]);
    inProgressDelayMs = 0;
    await waitForRoomHydratedAnswer('room-seeded');
    await page.getByRole('region', { name: 'Audio controls' }).getByRole('button', { name: /Play/ }).first().click();
  } else {
    await page.getByRole('dialog', { name: 'Check your headphones' }).getByRole('button', { name: /Play$/ }).click();
  }
  await page.getByLabel('Answer 1').fill('library');
  for (let t = 0; t < 100 && state.answers.get(1) !== 'library'; t += 1) await page.waitForTimeout(50);
  await page.getByLabel('Answer 2').fill('blue');
  for (let t = 0; t < 100 && state.answers.get(2) !== 'blue'; t += 1) await page.waitForTimeout(50);
  await page.waitForFunction(() => {
    const buttons = [...document.querySelectorAll('button')].filter((b) => b.textContent?.trim() === 'Submit answers');
    return buttons.length > 0 && !buttons[0].disabled;
  }, null, { timeout: 5000 });
  await page.getByRole('button', { name: 'Submit answers' }).first().click();
  const confirmDialog = isRoom ? page.getByRole('alertdialog', { name: 'Submit test?' }) : page.getByRole('dialog');
  await confirmDialog.waitFor({ timeout: 5000 });
  await confirmDialog.getByRole('button', { name: 'Submit answers' }).click();
  await page.getByRole('heading', { name: 'Test results' }).waitFor();
  return {
    starts: state.starts,
    claims: state.claims,
    rendererAffinity: state.rendererAffinity,
    submits: state.submits,
    answers: Object.fromEntries([...state.answers].sort((a, b) => a[0] - b[0])),
    coreWrites: state.coreWrites.map((entry) => ({ ...entry })),
  };
}

const legacyParity = await runSharedStartFillSubmit(false);
// ---- EXAMLISTENT-0070 T003: the same journey with the exam room on ------
examRoomOn = true;
Object.assign(state, { status: 'not_started', rendererAffinity: null, starts: 0, claims: 0, submits: 0, rejectQ2: false, selfCheck: null, abandons: 0 });
state.answers.clear(); state.patches.length = 0; state.coreWrites.length = 0;
const roomUrl = `${BASE}/listening/test/session?id=${TEST_ID}`;
inProgressDelayMs = 80;
onNextWriteLease = () => { state.answers.set(1, 'start-seeded'); };
const { leaseSettled: startLeaseSettled, readbackSettled: startReadbackSettled } = armPostLeaseReadback('start-seeded');
await page.goto(roomUrl, { waitUntil: 'domcontentloaded' });
await page.locator('[data-exam-room-prestart]').waitFor();
check('exam room: English pre-start screen with the existing rules',
  await page.getByText('Your answers are saved automatically.').isVisible()
    && await page.getByText('The recording plays once. You cannot rewind or restart it.').isVisible());
await page.getByRole('button', { name: 'Start test' }).click();
await page.locator('[data-exam-room-listening]').waitFor();
await Promise.all([startLeaseSettled, startReadbackSettled]);
inProgressDelayMs = 0;
await waitForRoomHydratedAnswer('start-seeded');
const roomText = await page.locator('body').innerText();
check('exam room: "Listening · <title>" and "Part 1 of 1", FocusShell header, no email, no countdown',
  roomText.includes('Listening · Native Listening fixture') && /Part 1 of 1/.test(roomText)
    && await page.locator('header').count() === 1
    && await page.locator('[data-exam-room-bare]').count() === 0
    && !roomText.includes('listening-player@local') && await page.locator('.exam-topbar__candidate').count() === 0
    && await page.getByRole('timer').count() === 0);
check('exam room: no "Check your headphones" modal; the player owns Play',
  await page.getByRole('dialog', { name: 'Check your headphones' }).count() === 0
    && await page.getByRole('region', { name: 'Audio controls' }).getByRole('button', { name: /Play/ }).first().isVisible());
await page.getByRole('region', { name: 'Audio controls' }).getByRole('button', { name: /Play/ }).first().click();
await page.getByRole('region', { name: 'Audio controls' }).getByText('Playing · cannot be paused').waitFor();
check('exam room: Play enters active playback with zero audio error',
  await page.locator('.ft-audio-error').count() === 0
    && await page.getByRole('region', { name: 'Audio controls' }).getByText('Playing · cannot be paused').isVisible());
await page.getByLabel('Answer 1').fill('library');
for (let t = 0; t < 60 && state.answers.get(1) !== 'library'; t += 1) await page.waitForTimeout(50);
await page.getByText(/Saved at \d/).first().waitFor({ timeout: 5000 });
check('exam room: autosave reaches canonical state and shows "Saved at"',
  state.starts === 1 && state.claims === 1 && state.answers.get(1) === 'library'
    && await page.getByText(/Saved at \d/).first().isVisible());

await page.reload({ waitUntil: 'domcontentloaded' });
await page.locator('[data-exam-room-prestart]').waitFor();
await page.getByRole('button', { name: 'Start a new attempt' }).click();
const newAttempt = page.getByRole('alertdialog', { name: 'Start a new attempt?' });
await newAttempt.waitFor();
await newAttempt.getByRole('button', { name: 'Keep current attempt' }).click();
check('exam room: "Start a new attempt" asks in the page and "Keep" keeps the attempt',
  state.starts === 1 && await page.getByRole('button', { name: 'Resume test' }).isVisible());
inProgressDelayMs = 80;
onNextWriteLease = () => { state.answers.set(1, 'archive-resumed'); };
const { leaseSettled: resumeLeaseSettled, readbackSettled: resumeReadbackSettled } = armPostLeaseReadback('archive-resumed');
await page.getByRole('button', { name: 'Resume test' }).click();
await page.locator('[data-exam-room-listening]').waitFor();
await Promise.all([resumeLeaseSettled, resumeReadbackSettled]);
inProgressDelayMs = 0;
await page.waitForFunction(() => (
  document.querySelectorAll('[data-exam-room] [aria-busy="true"]').length === 0
  && !document.querySelector('[data-exam-room] input:disabled, [data-exam-room] textarea:disabled')
), null, { timeout: 5000 });
for (let t = 0; t < 100 && await page.getByLabel('Answer 1').inputValue() !== 'archive-resumed'; t += 1) await page.waitForTimeout(50);
check('exam room: resume settles write-lease + readback and keeps distinct canonical answer',
  await page.getByLabel('Answer 1').inputValue() === 'archive-resumed'
    && await page.getByLabel('Answer 2').isEnabled());
// Edit Answer 1 from non-null stored 'archive-resumed' back to 'library' to prove non-null CAS base_value.
await page.getByLabel('Answer 1').fill('library');
for (let t = 0; t < 100 && state.answers.get(1) !== 'library'; t += 1) await page.waitForTimeout(50);
check('exam room: post-resume edit sends non-null CAS base_value and reaches canonical state', state.answers.get(1) === 'library');

await page.getByLabel('Answer 2').fill('blue');
for (let t = 0; t < 100 && state.answers.get(2) !== 'blue'; t += 1) await page.waitForTimeout(50);
if (state.answers.get(2) !== 'blue') {
  throw new Error(`Answer 2 autosave did not reach canonical state (got ${JSON.stringify(state.answers.get(2))})`);
}
await page.getByText(/Saved at \d/).first().waitFor({ timeout: 5000 });
const submitTrigger = page.getByRole('button', { name: 'Submit answers' }).first();
await page.waitForFunction(() => {
  const buttons = [...document.querySelectorAll('button')].filter((b) => b.textContent?.trim() === 'Submit answers');
  return buttons.length > 0 && !buttons[0].disabled;
}, null, { timeout: 5000 });
await submitTrigger.click();
const submitBox = page.getByRole('alertdialog', { name: 'Submit test?' });
await submitBox.waitFor({ timeout: 5000 });
await submitBox.getByRole('button', { name: 'Submit answers' }).click();
await page.getByRole('heading', { name: 'Test results' }).waitFor();
check('exam room: submit through the frame renders the canonical result once', state.submits === 1);
const roomOutcome = {
  starts: state.starts,
  claims: state.claims,
  rendererAffinity: state.rendererAffinity,
  submits: state.submits,
  answers: Object.fromEntries([...state.answers].sort((a, b) => a[0] - b[0])),
};
const roomParity = await runSharedStartFillSubmit(true);
check('exam room: FR-001 core write parity matches flag-off',
  roomOutcome.starts === legacyOutcome.starts
    && roomOutcome.claims === legacyOutcome.claims
    && roomOutcome.rendererAffinity === legacyOutcome.rendererAffinity
    && roomOutcome.submits === legacyOutcome.submits
    && JSON.stringify(roomOutcome.answers) === JSON.stringify(legacyOutcome.answers)
    && roomParity.starts === legacyParity.starts
    && roomParity.claims === legacyParity.claims
    && roomParity.rendererAffinity === legacyParity.rendererAffinity
    && roomParity.submits === legacyParity.submits
    && JSON.stringify(roomParity.answers) === JSON.stringify(legacyParity.answers)
    && roomParity.coreWrites.length >= 5
    && JSON.stringify(roomParity.coreWrites) === JSON.stringify(legacyParity.coreWrites));

state.status = 'not_started';
inProgressDelayMs = 80;
onNextWriteLease = () => { state.answers.set(1, 'abandon-seeded'); };
const abandonLease = armPostLeaseReadback('abandon-seeded');
await page.goto(roomUrl, { waitUntil: 'domcontentloaded' });
await page.getByRole('button', { name: 'Start test' }).click();
await page.locator('[data-exam-room-listening]').waitFor();
await Promise.all([abandonLease.leaseSettled, abandonLease.readbackSettled]);
inProgressDelayMs = 0;
await waitForRoomHydratedAnswer('abandon-seeded');
await page.getByRole('button', { name: 'Abandon test' }).first().click();
const abandonBox = page.getByRole('alertdialog', { name: 'Abandon this test?' });
await abandonBox.waitFor();
await Promise.all([
  page.waitForURL((target) => !target.pathname.startsWith('/listening/test/session'), { timeout: 10000 }),
  abandonBox.getByRole('button', { name: 'Abandon test' }).click(),
]);
check('exam room: "Abandon test" calls the route once and leaves the test', state.abandons === 1 && state.status === 'abandoned');

Object.assign(state, { status: 'not_started', rendererAffinity: null, starts: 0, claims: 0, submits: 0, rejectQ2: false, selfCheck: null, abandons: 0 });
state.answers.clear(); state.patches.length = 0;
inProgressDelayMs = 80;
onNextWriteLease = () => { state.answers.set(1, 'embed-seeded'); };
const { leaseSettled: embedLeaseSettled, readbackSettled: embedReadbackSettled } = armPostLeaseReadback('embed-seeded');
await page.goto(`${BASE}/listening/test/session?id=${TEST_ID}&mock_embed=1`, { waitUntil: 'domcontentloaded' });
await page.locator('[data-exam-room-listening]').waitFor();
await Promise.all([embedLeaseSettled, embedReadbackSettled]);
inProgressDelayMs = 0;
await waitForRoomHydratedAnswer('embed-seeded');
await page.getByLabel('Answer 1').waitFor();
check('exam room (mock_embed=1): omits FocusShell header, bare bar, topbar, timer, submit, leave, and new-attempt controls',
  await page.locator('header').count() === 0
    && await page.locator('[data-exam-room-bare]').count() === 0
    && await page.locator('.exam-topbar').count() === 0
    && await page.getByRole('timer').count() === 0
    && await page.getByRole('button', { name: /Submit answers|Abandon test|Leave test|Start a new attempt/ }).count() === 0);
await page.getByLabel('Answer 1').fill('archive');
await page.evaluate(() => {
  window.__mockFlushed = [];
  window.addEventListener('message', (event) => {
    if (event.data && event.data.type === 'mock-flushed') window.__mockFlushed.push(event.data);
  });
  window.postMessage({ type: 'mock-flush' }, window.location.origin);
});
await page.waitForFunction(() => Array.isArray(window.__mockFlushed) && window.__mockFlushed.length === 1);
const flushClean = await page.evaluate(() => window.__mockFlushed[0]);
const embedAnswer1Stuck = await page.getByLabel('Answer 1').inputValue() === 'archive';
check('exam room (mock_embed=1): mock-flush saves dirty answer and replies mock-flushed with unsaved=0',
  embedAnswer1Stuck
    && flushClean?.type === 'mock-flushed' && flushClean?.section === 'listening'
    && typeof flushClean?.unsaved === 'number' && Number.isFinite(flushClean.unsaved) && flushClean.unsaved === 0
    && typeof flushClean?.leaseToken === 'string' && flushClean.leaseToken === state.leaseToken
    && state.answers.get(1) === 'archive');

state.status = 'not_started';
state.rejectQ2 = true;
state.answers.clear(); state.patches.length = 0;
inProgressDelayMs = 80;
onNextWriteLease = () => { state.answers.set(1, 'embed-fail-seeded'); };
const { leaseSettled: embedFailLeaseSettled, readbackSettled: embedFailReadbackSettled } = armPostLeaseReadback('embed-fail-seeded');
await page.goto(`${BASE}/listening/test/session?id=${TEST_ID}&mock_embed=1`, { waitUntil: 'domcontentloaded' });
await page.locator('[data-exam-room-listening]').waitFor();
await Promise.all([embedFailLeaseSettled, embedFailReadbackSettled]);
inProgressDelayMs = 0;
await waitForRoomHydratedAnswer('embed-fail-seeded');
let notifyQ2Arrived;
let releaseQ2Patch;
const q2Arrived = new Promise((resolve) => { notifyQ2Arrived = resolve; });
const q2WaitRelease = new Promise((resolve) => { releaseQ2Patch = resolve; });
holdQ2Patch422 = {
  expectedAnswer: 'stuck',
  notifyArrived: notifyQ2Arrived,
  waitRelease: q2WaitRelease,
};
let earlyFlushedCount = -1;
let earlyDispatchedCount = -1;
let flushedReplies = [];
let dispatchedReplies = [];
let embedAnswer2Stuck = false;
let q2ArrivalTimer = null;
try {
  const q2Patch422 = page.waitForResponse((response) => {
    if (response.request().method() !== 'PATCH') return false;
    if (new URL(response.url()).pathname !== `/api/listening/tests/attempts/${ATTEMPT_ID}/answers`) return false;
    if (response.status() !== 422) return false;
    if (response.headers()['x-fixture-held-q2'] !== '1') return false;
    try {
      const body = JSON.parse(response.request().postData() || '{}');
      return body?.q_num === 2 && body?.user_answer === 'stuck';
    } catch {
      return false;
    }
  }, { timeout: 10000 });
  // Prevent Node unhandledRejection if q2Arrived times out before q2Patch422 is awaited.
  q2Patch422.catch(() => {});
  await page.evaluate((targetPath) => {
    const origFetch = window.fetch.bind(window);
    const origPostMessage = window.postMessage.bind(window);
    window.__origFixtureFetch = origFetch;
    window.__origFixturePostMessage = origPostMessage;
    window.__q2Patch422Settled = false;
    window.__mockFlushed = [];
    window.__mockFlushedDispatched = [];
    window.fetch = async (...args) => {
      const rawUrl = typeof args[0] === 'string' ? args[0] : (args[0]?.url || '');
      const method = String(args[1]?.method || (typeof args[0] === 'object' ? args[0]?.method : '') || 'GET').toUpperCase();
      let isTargetQ2 = false;
      if (method === 'PATCH') {
        try {
          const parsedUrl = new URL(rawUrl, window.location.origin);
          if (parsedUrl.pathname === targetPath) {
            const rawBody = args[1]?.body ?? (args[0] instanceof Request ? await args[0].clone().text() : null);
            const parsed = typeof rawBody === 'string' ? JSON.parse(rawBody) : null;
            isTargetQ2 = parsed?.q_num === 2 && parsed?.user_answer === 'stuck';
          }
        } catch {}
      }
      const res = await origFetch(...args);
      if (isTargetQ2 && res.status === 422 && res.headers.get('x-fixture-held-q2') === '1') {
        window.__q2Patch422Settled = true;
      }
      return res;
    };
    window.postMessage = (...pmArgs) => {
      const msg = pmArgs[0];
      if (msg && msg.type === 'mock-flushed') {
        window.__mockFlushedDispatched.push({
          ...msg,
          after422SettledAtDispatch: Boolean(window.__q2Patch422Settled),
        });
      }
      return origPostMessage(...pmArgs);
    };
    const onMockFlushed = (event) => {
      if (event.data && event.data.type === 'mock-flushed') {
        window.__mockFlushed.push({
          ...event.data,
          after422Settled: Boolean(window.__q2Patch422Settled),
        });
      }
    };
    window.__fixtureMockFlushedHandler = onMockFlushed;
    window.addEventListener('message', onMockFlushed);
  }, `/api/listening/tests/attempts/${ATTEMPT_ID}/answers`);
  await page.getByLabel('Answer 2').fill('stuck');
  await page.evaluate(() => {
    window.postMessage({ type: 'mock-flush' }, window.location.origin);
  });
  await Promise.race([
    q2Arrived,
    new Promise((_, reject) => {
      q2ArrivalTimer = setTimeout(() => reject(new Error('Timed out waiting for held Q2 422 PATCH')), 10000);
    }),
  ]);
  // Give the page event loop time to handle mock-flush while the exact Q2 'stuck' PATCH stays held.
  await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 80)));
  ({ earlyFlushedCount, earlyDispatchedCount } = await page.evaluate(() => ({
    earlyFlushedCount: window.__mockFlushed.length,
    earlyDispatchedCount: window.__mockFlushedDispatched.length,
  })));
  releaseQ2Patch();
  const q2Response = await q2Patch422;
  await q2Response.finished();
  await page.waitForFunction(() => Array.isArray(window.__mockFlushed) && window.__mockFlushed.length >= 1, null, { timeout: 10000 });
  // Allow any duplicate reply on the event loop to arrive before asserting single-reply count.
  await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 50)));
  ({ flushedReplies, dispatchedReplies } = await page.evaluate(() => ({
    flushedReplies: window.__mockFlushed,
    dispatchedReplies: window.__mockFlushedDispatched,
  })));
  embedAnswer2Stuck = await page.getByLabel('Answer 2').inputValue() === 'stuck';
} finally {
  if (q2ArrivalTimer !== null) clearTimeout(q2ArrivalTimer);
  holdQ2Patch422 = null;
  releaseQ2Patch?.();
  await page.evaluate(() => {
    if (window.__origFixtureFetch) {
      window.fetch = window.__origFixtureFetch;
      delete window.__origFixtureFetch;
    }
    if (window.__origFixturePostMessage) {
      window.postMessage = window.__origFixturePostMessage;
      delete window.__origFixturePostMessage;
    }
    if (window.__fixtureMockFlushedHandler) {
      window.removeEventListener('message', window.__fixtureMockFlushedHandler);
      delete window.__fixtureMockFlushedHandler;
    }
  }).catch(() => {});
}
const flushUnsaved = flushedReplies[0];
const flushDispatched = dispatchedReplies[0];
check('exam room (mock_embed=1): mock-flush reports unsaved > 0 after failing Q2 PATCH',
  earlyFlushedCount === 0
    && earlyDispatchedCount === 0
    && flushedReplies.length === 1
    && dispatchedReplies.length === 1
    && flushDispatched?.after422SettledAtDispatch === true
    && flushUnsaved?.after422Settled === true
    && embedAnswer2Stuck
    && flushUnsaved?.type === 'mock-flushed' && flushUnsaved?.section === 'listening'
    && typeof flushUnsaved?.unsaved === 'number' && Number.isFinite(flushUnsaved.unsaved) && flushUnsaved.unsaved > 0
    && typeof flushUnsaved?.leaseToken === 'string' && flushUnsaved.leaseToken === state.leaseToken
    && state.patches.some((patch) => patch.q_num === 2 && patch.user_answer === 'stuck')
    && !state.answers.has(2));
state.rejectQ2 = false;

check('exam room: no window.confirm, alert or prompt (dialog events = 0)', roomDialogs === 0, String(roomDialogs));
check('exam room: guarded PATCH requests carried valid lease_token and matching base_value',
  leaseMismatchErrors.length === 0, leaseMismatchErrors.join('; '));

check('no uncaught browser error', pageErrors.length === 0, pageErrors[0] || '');
check(
  'fixture handles APIs with zero production-backend egress',
  interceptedApiRequests > 0 && unhandledProductionRequests.length === 0,
  unhandledProductionRequests[0] || '',
);

await browser.close();
const failed = results.filter((result) => !result.ok);
console.log(`\n  ${results.length - failed.length}/${results.length} đạt`);
process.exit(failed.length ? 1 : 0);
