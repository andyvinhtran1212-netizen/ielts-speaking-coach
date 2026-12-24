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
  leaseRenewals: [],
};
// EXAMLISTENT-0070 T003: the second half runs the same fixture with the exam
// room on (runtime config `examRoomSurfaces: ['listening']`, the production
// path; the `?exam_room=` override is ignored in production).
let examRoomOn = false;
let roomDialogs = 0;
// ROOM-LISTENING C7: every API call fails like a dropped connection.
let networkDown = false;
// The mock sitting of the "mock off, listening on" run; null outside it.
let mock = null;
const SITTING_ID = '22222222-2222-4222-8222-222222222222';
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
  'access-control-expose-headers': 'x-fixture-lease-seq, x-fixture-lease-fulfilled-seq, x-fixture-held-q1, x-fixture-held-q2',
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
let holdCleanQ1Patch = null;
let holdQ2Patch422 = null;
page.on('pageerror', (error) => pageErrors.push(String(error)));
// FR-018 is about window.confirm/alert/prompt; the browser's own "leave this
// page?" warning while an answer is unsaved is wanted.
page.on('dialog', async (dialog) => { if (examRoomOn && dialog.type() !== 'beforeunload') roomDialogs += 1; await dialog.accept(); });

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

const fixtureRoute = async (route) => {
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
  if (request.method() === 'GET' && url.origin === new URL(BASE).origin && url.pathname === '/__fixture_embed_host') {
    const src = url.searchParams.get('src') || `/listening/test/session?id=${TEST_ID}&mock_embed=1`;
    const escapedSrc = src.replace(/&/g, '&amp;').replace(/"/g, '&quot;');
    return route.fulfill({
      status: 200,
      contentType: 'text/html',
      body: `<!doctype html><html><body>
        <iframe id="embed-frame" src="${escapedSrc}" style="width:1280px;height:900px;border:0"></iframe>
        <script>
          window.__parentMockFlushed = [];
          window.__parentFlushPatchSettled = [];
          window.addEventListener('message', (event) => {
            if (event.origin !== window.location.origin || !event.data || event.data.type !== 'mock-flushed') return;
            const frame = document.getElementById('embed-frame');
            const cw = frame && frame.contentWindow;
            window.__parentMockFlushed.push({
              ...event.data,
              fromFrame: Boolean(cw && event.source === cw),
              patch200Settled: Boolean(cw && cw.__q1Patch200Settled),
              patch422Settled: Boolean(cw && cw.__q2Patch422Settled),
            });
          });
        </script>
      </body></html>`,
    });
  }
  if (state.abandons > 0 && request.isNavigationRequest() && url.origin === new URL(BASE).origin && !url.pathname.startsWith('/listening/test/session')) {
    return route.fulfill({ status: 200, contentType: 'text/html', body: '<!doctype html><html><body>abandoned</body></html>' });
  }
  if (request.url().startsWith(BASE) || request.url().startsWith('data:')) return route.continue();
  if (networkDown) return route.abort('internetdisconnected');
  if (request.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: cors });
  if (mock && url.pathname.startsWith(`/api/mock-exams/sittings/${SITTING_ID}`)) {
    interceptedApiRequests += 1;
    const action = url.pathname.slice(`/api/mock-exams/sittings/${SITTING_ID}`.length);
    if (request.method() === 'POST' && action.startsWith('/sections/')) mock.calls.push(action);
    if (request.method() === 'POST' && action === '/sections/listening/submit') {
      mock.current.sitting.listening_submitted_at = '2026-08-17T02:00:00Z';
      mock.current.collected_section = 'listening';
      mock.current.section_time_left_seconds = 0;
    }
    return route.fulfill({
      status: 200, contentType: 'application/json', headers: cors,
      body: JSON.stringify(request.method() === 'GET' && action === '' ? mock.current : { ok: true }),
    });
  }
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
    state.starts += 1; state.status = 'in_progress'; if (mock) mock.current.sitting.listening_attempt_id = ATTEMPT_ID; state.answers.clear(); state.rendererAffinity = null; state.leaseToken = null; state.leaseRenewals.length = 0;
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
    let heldQ1Tag = false;
    if (qNum === 1 && holdCleanQ1Patch && userAnswer === holdCleanQ1Patch.expectedAnswer) {
      const gate = holdCleanQ1Patch;
      holdCleanQ1Patch = null;
      heldQ1Tag = true;
      gate.notifyArrived();
      await gate.waitRelease;
    }
    if (userAnswer) state.answers.set(qNum, userAnswer);
    else state.answers.delete(qNum);
    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ attempt_id: ATTEMPT_ID, answer_count: state.answers.size }),
      headers: heldQ1Tag ? { ...cors, 'x-fixture-held-q1': '1' } : cors,
    });
  }
  if (mock && url.pathname === `/api/listening/tests/attempts/${ATTEMPT_ID}/review-flags`) {
    interceptedApiRequests += 1;
    const row = (q) => mock.flags.get(q) || { q_num: q, question_id: `question-${q}`, flagged: false, revision: 0, updated_at: null };
    if (request.method() === 'GET') {
      return route.fulfill({ status: 200, contentType: 'application/json', headers: cors, body: JSON.stringify({
        attempt_id: ATTEMPT_ID, protocol: 'question-cas-v1', review_flags: [1, 2, 3, 4, 5].map(row),
      }) });
    }
    const body = request.postDataJSON();
    const next = { ...row(body.q_num), flagged: !!body.flagged, revision: row(body.q_num).revision + 1, updated_at: new Date().toISOString() };
    mock.flags.set(body.q_num, next);
    return route.fulfill({ status: 200, contentType: 'application/json', headers: cors, body: JSON.stringify({
      protocol: 'question-cas-v1', attempt_id: ATTEMPT_ID, accepted: true, operation_id: body.operation_id, ...next, review_flag: next,
    }) });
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
    const isRenew = url.pathname === `/api/listening/tests/attempts/${ATTEMPT_ID}/write-lease/renew`;
    if (!isRenew) {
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
      state.leaseRenewals.push(state.leaseToken);
    }
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(
        isRenew
          ? { expires_in_seconds: 60 }
          : { attempt_id: ATTEMPT_ID, lease_token: state.leaseToken, expires_in_seconds: 60 },
      ),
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
      // In a mock test the runner submits with the token its frame just reported.
      if (!mock && !state.leaseRenewals.includes(state.leaseToken)) {
        leaseMismatchErrors.push(`submit: no valid /write-lease/renew recorded for active lease_token ${JSON.stringify(state.leaseToken)}`);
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
};
await page.route('**/*', fixtureRoute);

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
await page.getByRole('heading', { name: 'Kết quả', exact: true }).waitFor();
const scoreText = await page.getByLabel('Tổng quan kết quả').locator('.exam-result-metrics strong').first().textContent();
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
  await page.getByRole('heading', { name: 'Kết quả', exact: true }).waitFor();
  const metrics = await page.getByLabel('Tổng quan kết quả').locator('.exam-result-metrics strong').allTextContents();
  const selfCheckSlots = page.locator('.exam-result-question-map span[aria-label*="Tự đối chiếu"]');
  check(`${mode} self-check submit keeps inputs and excludes unscored items from results`,
    (mode === 'all'
      ? metrics.length === 0
        && await page.getByLabel('Tổng quan kết quả').getByText('Đã hoàn thành · 2 câu tự đối chiếu', { exact: true }).isVisible()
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

async function waitForRoomHydratedAnswer(expectedValue, target = page) {
  await target.waitForFunction(() => (
    document.querySelectorAll('[data-exam-room] [aria-busy="true"]').length === 0
    && !document.querySelector('[data-exam-room] input:disabled, [data-exam-room] textarea:disabled')
  ), null, { timeout: 5000 });
  for (let t = 0; t < 100 && await target.getByLabel('Answer 1').inputValue() !== expectedValue; t += 1) {
    await page.waitForTimeout(50);
  }
  if (await target.getByLabel('Answer 1').inputValue() !== expectedValue) {
    throw new Error(`Expected applyLease hydrated Answer 1 === ${JSON.stringify(expectedValue)}, got ${JSON.stringify(await target.getByLabel('Answer 1').inputValue())}`);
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
  await page.getByRole('heading', { name: 'Kết quả', exact: true }).waitFor();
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
await page.getByRole('region', { name: 'Audio controls' }).getByRole('button', { name: 'Playing · cannot be paused' }).waitFor();
check('exam room: Play enters active playback with zero audio error',
  await page.locator('.ft-audio-error').count() === 0
    && await page.getByRole('region', { name: 'Audio controls' }).getByRole('button', { name: 'Playing · cannot be paused' }).isVisible());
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
await page.getByRole('heading', { name: 'Kết quả', exact: true }).waitFor();
check(
  'exam room: submit through the frame renews lease and renders the canonical result once',
  state.submits === 1 && Boolean(state.leaseToken && state.leaseRenewals.includes(state.leaseToken)),
);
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
await page.goto(`${BASE}/__fixture_embed_host?src=${encodeURIComponent(`/listening/test/session?id=${TEST_ID}&mock_embed=1`)}`, { waitUntil: 'domcontentloaded' });
const embedIframeHandle = await page.locator('#embed-frame').elementHandle();
const embedFrame = await embedIframeHandle?.contentFrame();
if (!embedFrame) throw new Error('Expected same-origin #embed-frame contentFrame for clean mock_embed=1');
await embedFrame.locator('[data-exam-room-listening]').waitFor();
await Promise.all([embedLeaseSettled, embedReadbackSettled]);
inProgressDelayMs = 0;
await waitForRoomHydratedAnswer('embed-seeded', embedFrame);
await embedFrame.getByLabel('Answer 1').waitFor();
check('exam room (mock_embed=1): omits FocusShell header, bare bar, topbar, timer, submit, leave, and new-attempt controls',
  await embedFrame.locator('header').count() === 0
    && await embedFrame.locator('[data-exam-room-bare]').count() === 0
    && await embedFrame.locator('.exam-topbar').count() === 0
    && await embedFrame.getByRole('timer').count() === 0
    && await embedFrame.getByRole('button', { name: /Submit answers|Abandon test|Leave test|Start a new attempt/ }).count() === 0);
let notifyQ1Arrived;
let releaseQ1Patch;
const q1Arrived = new Promise((resolve) => { notifyQ1Arrived = resolve; });
const q1WaitRelease = new Promise((resolve) => { releaseQ1Patch = resolve; });
holdCleanQ1Patch = {
  expectedAnswer: 'archive',
  notifyArrived: notifyQ1Arrived,
  waitRelease: q1WaitRelease,
};
let earlyCleanParentCount = -1;
let earlyCleanChildCount = -1;
let stateAfterHoldCheck = null;
let parentCleanReplies = [];
let childCleanSelfReplies = [];
let embedAnswer1Stuck = false;
let q1ArrivalTimer = null;
try {
  const q1Patch200 = page.waitForResponse((response) => {
    if (response.request().method() !== 'PATCH') return false;
    if (new URL(response.url()).pathname !== `/api/listening/tests/attempts/${ATTEMPT_ID}/answers`) return false;
    if (response.status() !== 200) return false;
    if (response.headers()['x-fixture-held-q1'] !== '1') return false;
    try {
      const body = JSON.parse(response.request().postData() || '{}');
      return body?.q_num === 1 && body?.user_answer === 'archive';
    } catch {
      return false;
    }
  }, { timeout: 10000 });
  q1Patch200.catch(() => {});
  await embedFrame.evaluate((targetPath) => {
    const origFetch = window.fetch.bind(window);
    window.__origFixtureFetch = origFetch;
    window.__q1Patch200Settled = false;
    window.__childSelfMockFlushed = [];
    window.fetch = async (...args) => {
      const rawUrl = typeof args[0] === 'string' ? args[0] : (args[0]?.url || '');
      const method = String(args[1]?.method || (typeof args[0] === 'object' ? args[0]?.method : '') || 'GET').toUpperCase();
      let isTargetQ1 = false;
      if (method === 'PATCH') {
        try {
          const parsedUrl = new URL(rawUrl, window.location.origin);
          if (parsedUrl.pathname === targetPath) {
            const rawBody = args[1]?.body ?? (args[0] instanceof Request ? await args[0].clone().text() : null);
            const parsed = typeof rawBody === 'string' ? JSON.parse(rawBody) : null;
            isTargetQ1 = parsed?.q_num === 1 && parsed?.user_answer === 'archive';
          }
        } catch {}
      }
      const res = await origFetch(...args);
      if (isTargetQ1 && res.status === 200 && res.headers.get('x-fixture-held-q1') === '1') {
        window.__q1Patch200Settled = true;
      }
      return res;
    };
    const onSelfFlushed = (event) => {
      if (event.data && event.data.type === 'mock-flushed') window.__childSelfMockFlushed.push(event.data);
    };
    window.__fixtureChildMockFlushedHandler = onSelfFlushed;
    window.addEventListener('message', onSelfFlushed);
  }, `/api/listening/tests/attempts/${ATTEMPT_ID}/answers`);
  await embedFrame.getByLabel('Answer 1').fill('archive');
  await page.evaluate(() => {
    window.__parentMockFlushed = [];
    document.getElementById('embed-frame').contentWindow.postMessage({ type: 'mock-flush' }, window.location.origin);
  });
  await Promise.race([
    q1Arrived,
    new Promise((_, reject) => {
      q1ArrivalTimer = setTimeout(() => reject(new Error('Timed out waiting for held clean Q1 200 PATCH')), 10000);
    }),
  ]);
  await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 80)));
  earlyCleanParentCount = await page.evaluate(() => window.__parentMockFlushed.length);
  earlyCleanChildCount = await embedFrame.evaluate(() => window.__childSelfMockFlushed.length);
  stateAfterHoldCheck = state.answers.get(1);
  releaseQ1Patch();
  const q1Response = await q1Patch200;
  await q1Response.finished();
  await page.waitForFunction(() => Array.isArray(window.__parentMockFlushed) && window.__parentMockFlushed.length >= 1, null, { timeout: 10000 });
  await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 50)));
  parentCleanReplies = await page.evaluate(() => window.__parentMockFlushed);
  childCleanSelfReplies = await embedFrame.evaluate(() => window.__childSelfMockFlushed);
  embedAnswer1Stuck = await embedFrame.getByLabel('Answer 1').inputValue() === 'archive';
} finally {
  if (q1ArrivalTimer !== null) clearTimeout(q1ArrivalTimer);
  holdCleanQ1Patch = null;
  releaseQ1Patch?.();
  await embedFrame.evaluate(() => {
    if (window.__origFixtureFetch) {
      window.fetch = window.__origFixtureFetch;
      delete window.__origFixtureFetch;
    }
    if (window.__fixtureChildMockFlushedHandler) {
      window.removeEventListener('message', window.__fixtureChildMockFlushedHandler);
      delete window.__fixtureChildMockFlushedHandler;
    }
  }).catch(() => {});
}
const flushClean = parentCleanReplies[0];
check('exam room (mock_embed=1): mock-flush saves dirty answer and replies mock-flushed to parent after PATCH settlement with unsaved=0',
  earlyCleanParentCount === 0
    && earlyCleanChildCount === 0
    && stateAfterHoldCheck === 'embed-seeded'
    && parentCleanReplies.length === 1
    && childCleanSelfReplies.length === 0
    && flushClean?.fromFrame === true
    && flushClean?.patch200Settled === true
    && embedAnswer1Stuck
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
await page.goto(`${BASE}/__fixture_embed_host?src=${encodeURIComponent(`/listening/test/session?id=${TEST_ID}&mock_embed=1`)}`, { waitUntil: 'domcontentloaded' });
const embedFailIframeHandle = await page.locator('#embed-frame').elementHandle();
const embedFailFrame = await embedFailIframeHandle?.contentFrame();
if (!embedFailFrame) throw new Error('Expected same-origin #embed-frame contentFrame for Q2 422 mock_embed=1');
await embedFailFrame.locator('[data-exam-room-listening]').waitFor();
await Promise.all([embedFailLeaseSettled, embedFailReadbackSettled]);
inProgressDelayMs = 0;
await waitForRoomHydratedAnswer('embed-fail-seeded', embedFailFrame);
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
let earlyChildFailCount = -1;
let flushedReplies = [];
let childFailSelfReplies = [];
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
  await embedFailFrame.evaluate((targetPath) => {
    const origFetch = window.fetch.bind(window);
    window.__origFixtureFetch = origFetch;
    window.__q2Patch422Settled = false;
    window.__childSelfMockFlushed = [];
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
    const onSelfFlushed = (event) => {
      if (event.data && event.data.type === 'mock-flushed') window.__childSelfMockFlushed.push(event.data);
    };
    window.__fixtureChildMockFlushedHandler = onSelfFlushed;
    window.addEventListener('message', onSelfFlushed);
  }, `/api/listening/tests/attempts/${ATTEMPT_ID}/answers`);
  await embedFailFrame.getByLabel('Answer 2').fill('stuck');
  await page.evaluate(() => {
    window.__parentMockFlushed = [];
    document.getElementById('embed-frame').contentWindow.postMessage({ type: 'mock-flush' }, window.location.origin);
  });
  await Promise.race([
    q2Arrived,
    new Promise((_, reject) => {
      q2ArrivalTimer = setTimeout(() => reject(new Error('Timed out waiting for held Q2 422 PATCH')), 10000);
    }),
  ]);
  // Give the iframe event loop time to handle mock-flush while the exact Q2 'stuck' PATCH stays held.
  await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 80)));
  earlyFlushedCount = await page.evaluate(() => window.__parentMockFlushed.length);
  earlyChildFailCount = await embedFailFrame.evaluate(() => window.__childSelfMockFlushed.length);
  releaseQ2Patch();
  const q2Response = await q2Patch422;
  await q2Response.finished();
  await page.waitForFunction(() => Array.isArray(window.__parentMockFlushed) && window.__parentMockFlushed.length >= 1, null, { timeout: 10000 });
  // Allow any duplicate reply on the event loop to arrive before asserting single-reply count.
  await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 50)));
  flushedReplies = await page.evaluate(() => window.__parentMockFlushed);
  childFailSelfReplies = await embedFailFrame.evaluate(() => window.__childSelfMockFlushed);
  embedAnswer2Stuck = await embedFailFrame.getByLabel('Answer 2').inputValue() === 'stuck';
} finally {
  if (q2ArrivalTimer !== null) clearTimeout(q2ArrivalTimer);
  holdQ2Patch422 = null;
  releaseQ2Patch?.();
  await embedFailFrame.evaluate(() => {
    if (window.__origFixtureFetch) {
      window.fetch = window.__origFixtureFetch;
      delete window.__origFixtureFetch;
    }
    if (window.__fixtureChildMockFlushedHandler) {
      window.removeEventListener('message', window.__fixtureChildMockFlushedHandler);
      delete window.__fixtureChildMockFlushedHandler;
    }
  }).catch(() => {});
}
const flushUnsaved = flushedReplies[0];
check('exam room (mock_embed=1): mock-flush reports unsaved > 0 to parent after failing Q2 PATCH',
  earlyFlushedCount === 0
    && earlyChildFailCount === 0
    && flushedReplies.length === 1
    && childFailSelfReplies.length === 0
    && flushUnsaved?.fromFrame === true
    && flushUnsaved?.patch422Settled === true
    && embedAnswer2Stuck
    && flushUnsaved?.type === 'mock-flushed' && flushUnsaved?.section === 'listening'
    && typeof flushUnsaved?.unsaved === 'number' && Number.isFinite(flushUnsaved.unsaved) && flushUnsaved.unsaved > 0
    && typeof flushUnsaved?.leaseToken === 'string' && flushUnsaved.leaseToken === state.leaseToken
    && state.patches.some((patch) => patch.q_num === 2 && patch.user_answer === 'stuck')
    && !state.answers.has(2));
state.rejectQ2 = false;

// ---- ROOM-LISTENING C7: lost connection, reload, second tab --------------
const until = async (test, label, ms = 10000) => {
  const deadline = Date.now() + ms;
  while (!(await test())) {
    if (Date.now() > deadline) throw new Error(`Timed out: ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
};
const resetAttempt = () => {
  Object.assign(state, { status: 'not_started', rendererAffinity: null, starts: 0, claims: 0, submits: 0, rejectQ2: false, selfCheck: null, abandons: 0 });
  state.answers.clear(); state.patches.length = 0; state.coreWrites.length = 0;
  // A device copy expires with its attempt, so this attempt starts now.
  state.startedAt = new Date().toISOString();
};
const roomReady = (target) => until(async () => (
  await target.locator('[data-exam-room-listening]').count() === 1
  && await target.locator('[data-exam-room] [aria-busy="true"]').count() === 0
  && await target.locator('#listening-paper input').first().isEnabled()
), 'exam room ready to type');
const goOffline = async () => { networkDown = true; await context.setOffline(true); };
const goOnline = async () => { networkDown = false; await context.setOffline(false); };

resetAttempt();
await page.goto(roomUrl, { waitUntil: 'domcontentloaded' });
await page.getByRole('button', { name: 'Start test' }).click();
await roomReady(page);
await page.getByLabel('Answer 1').fill('library');
await until(() => state.answers.get(1) === 'library', 'answer saved before the connection drops');
check('exam room: the frame and its buttons use the new UI font, not the system one',
  await page.locator('[data-exam-room]').evaluate((room) => Boolean(room.closest('.av2-root'))
    && [room, room.querySelector('button')].every((el) => /Source Sans 3/.test(getComputedStyle(el).fontFamily))));
await goOffline();
await page.getByLabel('Answer 2').fill('blue');
await page.getByText(/Connection lost\./).first().waitFor();
check('exam room offline: the learner is told, keeps typing, and nothing is sent',
  await page.getByLabel('Answer 2').inputValue() === 'blue' && !state.answers.has(2));
await goOnline();
await until(() => state.answers.get(2) === 'blue', 'offline answer saved after reconnect', 20000);
await page.getByText('Back online. Your work has been saved.').first().waitFor();
check('exam room offline: the offline answer is saved without a click once the connection returns',
  state.answers.get(1) === 'library' && state.answers.get(2) === 'blue' && state.starts === 1);

// The connection drops, the learner types, then reloads: only this device has the answer.
await goOffline();
await page.getByLabel('Answer 2').fill('dark blue');
await context.setOffline(false); // the page itself must load; the API is still down
page.once('load', () => { networkDown = false; });
await page.reload({ waitUntil: 'load' });
networkDown = false;
await page.getByRole('button', { name: 'Resume test' }).click();
await roomReady(page);
await until(() => state.answers.get(2) === 'dark blue', 'unsent answer replayed after reload', 20000);
check('exam room reload: an answer that never reached the server comes back and is saved',
  await page.getByLabel('Answer 1').inputValue() === 'library'
    && await page.getByLabel('Answer 2').inputValue() === 'dark blue' && state.starts === 1);

const secondTab = await context.newPage();
secondTab.on('pageerror', (error) => pageErrors.push(String(error)));
secondTab.on('dialog', async (dialog) => { if (dialog.type() !== 'beforeunload') roomDialogs += 1; await dialog.accept(); });
await secondTab.route('**/*', fixtureRoute);
await secondTab.goto(roomUrl, { waitUntil: 'domcontentloaded' });
await secondTab.getByRole('button', { name: 'Resume test' }).click();
await secondTab.getByText('This test is open in another tab.').first().waitFor();
const patchesBeforeTakeover = state.patches.length;
check('exam room second tab: read-only while the first tab is writing',
  await secondTab.getByLabel('Answer 1').isDisabled() && await page.getByLabel('Answer 1').isEnabled());
// Typed in the first tab right before the switch, inside the save delay.
await page.getByLabel('Answer 1').fill('main library');
await secondTab.getByRole('button', { name: 'Use this tab' }).first().click();
await roomReady(secondTab);
await until(async () => await secondTab.getByLabel('Answer 1').inputValue() === 'main library', 'second tab shows the last answer');
await page.getByText('This test is open in another tab.').first().waitFor();
check('exam room second tab: taking over keeps the last answer typed in the first tab',
  state.answers.get(1) === 'main library' && state.patches.length > patchesBeforeTakeover
    && await secondTab.getByLabel('Answer 2').inputValue() === 'dark blue'
    && await page.getByLabel('Answer 1').isDisabled());
await secondTab.getByLabel('Answer 2').fill('navy');
await until(() => state.answers.get(2) === 'navy', 'second tab saves');
check('exam room second tab: the new writer saves and the attempt stays the same', state.starts === 1 && state.submits === 0);
await secondTab.close();

// ---- ROOM-LISTENING C7: mock room off, Listening room on -----------------
// The real runner and the real embedded player: turning on Listening alone
// also changes what a mock test shows inside its frame.
// A real full test has four Parts and may carry no `section_start` cue point.
for (const n of [2, 3, 4]) {
  testPayload.sections.push({
    section_num: n, title: `Part ${n}`, exercises: [{
      id: `ex-${n}`, exercise_type: 'dictation',
      payload: {
        template_kind: 'form_completion', instruction: 'Write ONE WORD for each answer.',
        questions: [{ q_num: n + 1, prompt: 'Room ____' }],
        template: { heading: `Form ${n}`, rows: [{ label: 'Room', q_num: n + 1, prefix: 'Room' }] },
      },
    }],
  });
}
const mockSitting = () => ({ calls: [], flags: new Map(), current: {
  sitting: {
    id: SITTING_ID, mock_exam_id: 'exam-1', user_id: FAKE_USER_ID, status: 'registered', sealed: true,
    listening_attempt_id: null, reading_attempt_id: null,
    listening_submitted_at: null, reading_submitted_at: null, writing_submitted_at: null, writing_submission: {},
  },
  exam: {
    listening_test_id: TEST_ID, reading_test_code: 'READ-1', reading_title: 'Mock fixture',
    writing_task1: null, writing_task2: null, speaking_topic_set: { part1: ['Work'] },
    total_minutes: 150, reading_minutes: 60, writing_minutes: 60, review_sla_days: 3,
  },
  exam_mode: 'sequential', assigned_skills: null, active_section: 'listening', collected_section: null,
  section_time_left_seconds: 600, section_duration_seconds: 600,
} });
const paper = page.frameLocator('iframe');
const wide = page.viewportSize();
const inFrame = (read, arg) => page.frames().find((frame) => frame !== page.mainFrame() && frame.url().includes('mock_embed')).evaluate(read, arg);
/** The paper scrolled to its end: nothing sideways, the page itself does not scroll, and the last answer box is above the question strip. */
const layoutFits = async (width) => {
  await page.setViewportSize({ width, height: 844 });
  await page.waitForTimeout(250);
  return inFrame(async () => {
    const root = document.documentElement;
    const paperScroll = document.querySelector('#listening-paper').closest('[tabindex="0"]');
    paperScroll.scrollTop = paperScroll.scrollHeight;
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    const last = [...document.querySelectorAll('#listening-paper input')].at(-1).getBoundingClientRect();
    const strip = document.querySelector('[data-embedded-navigator]').getBoundingClientRect();
    return root.scrollWidth <= root.clientWidth && root.scrollHeight <= window.innerHeight && last.bottom <= strip.top && strip.bottom <= window.innerHeight + 1;
  });
};
const audioAt = () => inFrame(() => { const audio = document.querySelector('audio'); return `${audio.currentTime}|${audio.paused}|${audio.src}`; });

// Imported tests mark a Part with a `section` cue, which opens nothing by itself.
resetAttempt();
testPayload.cue_points = [1, 2, 3, 4].map((n) => ({ type: 'section', section_num: n, timestamp_seconds: 0 }));
mock = mockSitting();
await page.goto(`${BASE}/mock-exam?sitting=${SITTING_ID}`, { waitUntil: 'domcontentloaded' });
await roomReady(paper);
check('mock off, listening on: the old runner shows the new Listening room without its own bars or submit',
  await page.locator('[data-exam-room][data-surface="mock"]').count() === 0
    && await paper.locator('[data-exam-room-listening]').count() === 1
    && await paper.locator('header, [data-exam-room-bare]').count() === 0
    && await paper.getByRole('button', { name: /^(Submit answers|Leave test|Abandon test)$/ }).count() === 0);
await paper.getByLabel('Answer 1').fill('library');
await until(() => state.answers.get(1) === 'library', 'mock answer saved');
await goOffline();
await paper.getByLabel('Answer 2').fill('blue');
await page.waitForTimeout(700);
const heldBack = !state.answers.has(2);
await goOnline();
await until(() => state.answers.get(2) === 'blue', 'mock offline answer saved after reconnect', 20000);
check('mock off, listening on: an answer typed offline is saved after the connection returns',
  heldBack && await paper.getByLabel('Answer 2').inputValue() === 'blue' && state.starts === 1);
const audioBefore = await audioAt();
await paper.getByRole('button', { name: 'Flag for review' }).click();
await until(() => mock.flags.get(2)?.flagged === true, 'flag saved');
await paper.getByRole('button', { name: /^Part 4/ }).click();
await paper.getByLabel('Answer 5').fill('north');
await until(() => state.answers.get(5) === 'north', 'Part 4 answer saved');
await paper.getByRole('button', { name: /^Part 1/ }).click();
await paper.getByLabel('Answer 2').waitFor();
check('mock off, listening on (`section` cues): Part 4 and back to Part 1 keeps the answers, the flag and the audio position',
  await paper.getByLabel('Answer 1').inputValue() === 'library' && await paper.getByLabel('Answer 2').inputValue() === 'blue'
    && await paper.locator('[data-q="2"][data-flagged]').count() === 1 && await audioAt() === audioBefore);
for (const width of [1280, 1024, 390]) {
  check(`mock off, listening on (${width}px): nothing scrolls sideways and the strip never covers the last answer`, await layoutFits(width));
}
await paper.getByRole('button', { name: 'Review', exact: true }).click();
await paper.getByRole('dialog').locator('[data-q="5"]').click();
await paper.getByLabel('Answer 5').waitFor();
check('mock off, listening on (390px): the Review sheet opens another Part', await paper.getByLabel('Answer 5').inputValue() === 'north');
// Time runs out with an edit still inside the save delay and the Review sheet open.
mock.current.section_time_left_seconds = 3;
await page.evaluate(() => window.dispatchEvent(new Event('online')));
await page.waitForTimeout(800);
await paper.getByLabel('Answer 5').fill('south');
await paper.getByRole('button', { name: 'Review', exact: true }).click();
await page.getByText(/Section submitted/).waitFor({ timeout: 15000 });
check('mock off, listening on (390px): time up with the Review sheet open saves the last answer, submits once, then stamps the section',
  state.answers.get(5) === 'south' && state.submits === 1
    && mock.calls.filter((call) => call === '/sections/listening/submit').length === 1
    && await page.locator('iframe').count() === 0 && await page.getByText(/Section submitted/).isVisible());
await page.setViewportSize(wide);
Object.assign(mock.current, { active_section: 'reading', collected_section: null, section_time_left_seconds: 600, section_duration_seconds: 600 });
await page.evaluate(() => window.dispatchEvent(new Event('online')));
await page.locator('iframe').waitFor();
check('mock off, listening on: the next section opens in a new frame',
  ((await page.locator('iframe').getAttribute('src')) || '').includes('reading_exam'));

// Tests joined in admin carry `section_start`: here the recording is already past Part 2.
resetAttempt();
testPayload.cue_points = [[2, 0], [3, 90], [4, 110]].map(([n, at]) => ({ type: 'section_start', section_num: n, timestamp_seconds: at }));
mock = mockSitting();
await page.setViewportSize({ width: 1024, height: 844 });
await page.goto(`${BASE}/mock-exam?sitting=${SITTING_ID}`, { waitUntil: 'domcontentloaded' });
await roomReady(paper);
await paper.getByLabel('Answer 3').waitFor();
/** Below 1024px of frame width the strip is the compact bar, with every question in the Review sheet. */
const openQuestion = async (q, part) => {
  const review = paper.getByRole('button', { name: 'Review', exact: true });
  if (await review.count()) {
    await review.click();
    await paper.getByRole('dialog').locator(`[data-q="${q}"]`).click();
  } else await paper.getByRole('button', { name: new RegExp(`^Part ${part}`) }).click();
  await paper.getByLabel(`Answer ${q}`, { exact: true }).waitFor();
};
await openQuestion(5, 4);
await paper.getByLabel('Answer 5').fill('north');
await openQuestion(1, 1);
await paper.getByLabel('Answer 1').fill('library');
await until(() => state.answers.get(1) === 'library' && state.answers.get(5) === 'north', 'answers of two Parts saved');
check('mock off, listening on (1024px, `section_start` cues): a learner goes to Part 4, back to Part 1, and stays there',
  await paper.getByLabel('Answer 1').isVisible() && await paper.getByLabel('Answer 3').count() === 0);
mock.current.section_time_left_seconds = 3;
await page.evaluate(() => window.dispatchEvent(new Event('online')));
await page.waitForTimeout(800);
await paper.getByLabel('Answer 2').fill('navy');
if (await paper.getByRole('button', { name: 'Review', exact: true }).count()) await paper.getByRole('button', { name: 'Review', exact: true }).click();
await page.getByText(/Section submitted/).waitFor({ timeout: 15000 });
check('mock off, listening on (1024px): time up saves the last answer and submits once',
  state.answers.get(2) === 'navy' && state.submits === 1 && await page.locator('iframe').count() === 0);
await page.setViewportSize(wide);
mock = null;
testPayload.cue_points = [];
testPayload.sections.length = 1;

check('exam room: no window.confirm, alert or prompt (dialog events = 0)', roomDialogs === 0, String(roomDialogs));
check('exam room: guarded PATCH requests carried valid lease_token and matching base_value',
  leaseMismatchErrors.length === 0, leaseMismatchErrors.join('; '));

check('no uncaught browser error', pageErrors.length === 0, pageErrors[0] || '');
check(
  'fixture handles APIs with zero production-backend egress',
  interceptedApiRequests > 0 && unhandledProductionRequests.length === 0,
  unhandledProductionRequests[0] || '',
);

await page.unrouteAll({ behavior: 'ignoreErrors' }).catch(() => {});
await browser.close();
const failed = results.filter((result) => !result.ok);
console.log(`\n  ${results.length - failed.length}/${results.length} đạt`);
process.exit(failed.length ? 1 : 0);
