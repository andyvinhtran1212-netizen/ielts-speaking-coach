// Fixture-backed browser contract for native `/listening/practice-run`.
import { chromium } from 'playwright';
import { existsSync } from 'node:fs';

import { storageKey } from './supabase-session.mjs';

const BASE = process.argv[2] || 'http://localhost:3011';
const OPERATION_HINTS = process.argv.includes('--operation-hints');
if (OPERATION_HINTS && !['localhost', '127.0.0.1', '[::1]'].includes(new URL(BASE).hostname)) {
  throw new Error('Operation-hint fixtures require a local Next server');
}
const SB = process.env.SUPABASE_URL || 'https://huwsmtubwulikhlmcirx.supabase.co';
const TEST_ID = '11111111-1111-4111-8111-111111111100';
const USER_ID = '00000000-0000-4000-8000-000000000055';
const session = JSON.stringify({
  access_token: 'practice-run-not-a-real-token', refresh_token: 'x', token_type: 'bearer',
  expires_in: 3600, expires_at: Math.floor(Date.now() / 1000) + 3600,
  user: { id: USER_ID, email: 'practice-run@local' },
});
const testBundle = {
  id: TEST_ID, test_id: 'PRACTICE-1', test_type: 'practice',
  title: 'Numbers <script>alert(1)</script>',
  audio_url: 'https://audio.test/practice.mp3', audio_duration_seconds: 30,
  sections: [{ section_num: 1, exercises: [{ id: 'exercise-1', content_id: 'content-1', payload: {
    instruction: 'Complete <b>carefully</b>.',
    questions: [
      { q_num: 1, prompt: 'The number is ____.' },
      { q_num: 2, prompt: 'Choose <img src=x>.', options: [
        { letter: 'A', text: 'Blue' }, { letter: 'B', text: '<svg onload=alert(1)>' },
      ] },
    ],
  } }] }],
};
const windowsPayload = { test_id: TEST_ID, windows: {
  1: { start: 3, end: 8 }, 2: { start: 9, end: 14 },
} };
const results = [];
const check = (name, ok, detail = '') => {
  results.push({ name, ok, detail });
  console.log(`  ${ok ? '✓' : '✗'} ${name}${detail ? ` — ${detail}` : ''}`);
};
const cors = {
  'access-control-allow-origin': BASE,
  'access-control-allow-methods': 'GET,POST,OPTIONS',
  'access-control-allow-headers': 'authorization,content-type,x-request-id,x-core-operation-id',
};
const json = (body, status = 200) => ({ status, contentType: 'application/json', headers: cors, body: JSON.stringify(body) });

async function launch() {
  try { return await chromium.launch(); } catch (error) {
    const chrome = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
    if (process.platform === 'darwin' && existsSync(chrome)) return chromium.launch({ executablePath: chrome });
    throw error;
  }
}

async function authedPage(browser, { viewport = { width: 1280, height: 900 }, windowsFail = false, openAttempt = null } = {}) {
  const context = await browser.newContext({ viewport, serviceWorkers: 'block' });
  await context.addInitScript(([key, value]) => {
    try { localStorage.setItem(key, value); } catch (_) {}
  }, [storageKey(SB), session]);
  const page = await context.newPage();
  const errors = [];
  const egress = [];
  const state = {
    startCommitted: Boolean(openAttempt), startPosts: 0, submitPosts: 0,
    attemptId: openAttempt || 'attempt-1', submitted: false, firstAnswers: new Map(), checks: [], hints: [],
  };
  page.on('pageerror', (error) => errors.push(String(error)));
  page.on('dialog', async (dialog) => dialog.dismiss());
  await page.route('**/*', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (OPERATION_HINTS && url.origin === new URL(BASE).origin && url.pathname === '/js/runtime-config.js') {
      return route.fulfill({ status: 200, contentType: 'application/javascript', body:
        'window.__AVER_RUNTIME_CONFIG__ = Object.freeze({apiBase:"https://api.practice-run.invalid",coreOperationCorrelationEnabled:true});' });
    }
    if (request.url().startsWith(BASE)) return route.continue();
    if (request.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: cors });
    if (/unpkg\.com|jsdelivr\.net|fonts\.(googleapis|gstatic)\.com/.test(request.url())) return route.continue();
    if (url.hostname === 'audio.test') return route.fulfill({ status: 200, contentType: 'audio/mpeg', body: '' });
    if (request.method() === 'POST' && ['/api/analytics/events', '/api/error-logs'].includes(url.pathname)) {
      return route.fulfill({ status: 204, headers: cors });
    }
    if (request.method() === 'GET' && url.pathname === '/auth/me') return route.fulfill(json({ id: USER_ID }));
    if (request.method() === 'GET' && url.pathname === `/api/listening/tests/${TEST_ID}`) {
      return route.fulfill(json(testBundle));
    }
    if (request.method() === 'GET' && url.pathname === `/api/listening/tests/${TEST_ID}/practice-windows`) {
      return route.fulfill(windowsFail ? json({ detail: 'fixture unavailable' }, 503) : json(windowsPayload));
    }
    if (request.method() === 'GET' && url.pathname === `/api/listening/tests/${TEST_ID}/attempts/in-progress`) {
      return route.fulfill(json({ attempt: state.startCommitted && !state.submitted ? {
        attempt_id: state.attemptId, started_at: '2026-08-17T00:00:00Z',
        answers: [...state.firstAnswers].map(([q_num, user_answer]) => ({ q_num, user_answer })),
      } : null }));
    }
    if (request.method() === 'POST' && url.pathname === `/api/listening/tests/${TEST_ID}/attempts`) {
      state.hints.push({ kind: 'start', id: request.headers()['x-core-operation-id'] });
      state.startPosts += 1; state.startCommitted = true;
      return route.abort('failed'); // committed, HTTP ACK lost
    }
    const checkMatch = /^\/api\/listening\/tests\/attempts\/([^/]+)\/check$/.exec(url.pathname);
    if (request.method() === 'POST' && checkMatch) {
      const body = request.postDataJSON();
      state.checks.push(body);
      state.hints.push({ kind: body.reveal ? 'reveal' : 'check', id: request.headers()['x-core-operation-id'] });
      const qNum = Number(body.q_num);
      if (body.reveal) return route.fulfill(json({
        q_num: qNum, correct: false, canonical_correct: false, recorded: false,
        answered_before: true, revealed: true, expected: 'nineteen', alternatives: ['19'],
        solution: { why: 'The speaker corrects the number.' }, audio_window: { start: 3, end: 8 },
      }));
      const answer = String(body.user_answer || '');
      const recorded = !state.firstAnswers.has(qNum);
      if (recorded) state.firstAnswers.set(qNum, answer);
      if (qNum === 1 && state.checks.filter((row) => row.q_num === 1 && !row.reveal).length === 1) {
        return route.abort('failed'); // first answer committed, ACK lost
      }
      const canonical = state.firstAnswers.get(qNum);
      const correct = qNum === 1 ? answer === 'nineteen' : answer === 'A';
      const canonicalCorrect = qNum === 1 ? canonical === 'nineteen' : canonical === 'A';
      return route.fulfill(json({
        q_num: qNum, correct, canonical_correct: canonicalCorrect, recorded,
        answered_before: !recorded, audio_window: qNum === 1 ? { start: 3, end: 8 } : { start: 9, end: 14 },
      }));
    }
    const submitMatch = /^\/api\/listening\/tests\/attempts\/([^/]+)\/submit$/.exec(url.pathname);
    if (request.method() === 'POST' && submitMatch) {
      state.hints.push({ kind: 'submit', id: request.headers()['x-core-operation-id'] });
      state.submitPosts += 1; state.submitted = true;
      return route.abort('failed'); // grading persisted, HTTP ACK lost
    }
    if (request.method() === 'GET' && url.pathname === `/api/listening/tests/attempts/${state.attemptId}`) {
      return route.fulfill(json(state.submitted ? {
        attempt_id: state.attemptId, test_id: TEST_ID, status: 'submitted', score: 1,
        grading_details: [
          { q_num: 1, correct: false, user_answer: state.firstAnswers.get(1) || '', expected: 'nineteen' },
          { q_num: 2, correct: true, user_answer: state.firstAnswers.get(2) || '', expected: 'A' },
        ],
      } : { attempt_id: state.attemptId, test_id: TEST_ID, status: 'in_progress' }));
    }
    if (request.url().startsWith('https://ielts-speaking-coach-production.up.railway.app')) {
      egress.push(`${request.method()} ${url.pathname}`); return route.abort('blockedbyclient');
    }
    return route.fulfill(json({}));
  });
  return { context, page, state, errors, egress };
}

const browser = await launch();

const signedOut = await browser.newContext({ viewport: { width: 375, height: 812 } });
const signedOutPage = await signedOut.newPage();
// Signed-out probe also stays fixture-only for backend/auth requests.
await signedOutPage.route('**/*', route => {
  const url = new URL(route.request().url());
  if (url.origin === new URL(BASE).origin
      || ['unpkg.com', 'cdn.jsdelivr.net', 'fonts.googleapis.com', 'fonts.gstatic.com'].includes(url.hostname)) {
    return route.continue();
  }
  return route.fulfill(json({}));
});
await signedOutPage.goto(`${BASE}/listening/practice-run?id=${TEST_ID}`, { waitUntil: 'domcontentloaded' });
await signedOutPage.waitForURL('**/login');
check('signed-out route fails closed to native login', new URL(signedOutPage.url()).pathname === '/login');
await signedOut.close();

const missingId = await authedPage(browser);
await missingId.page.goto(`${BASE}/listening/practice-run`, { waitUntil: 'domcontentloaded' });
// G02-T11: a link without its test now returns to quick practice, which shows
// one plain line (RedirectNotice) and drops `?notice=` from the address bar.
await missingId.page.waitForURL((url) => url.pathname === '/listening/practice', { timeout: 15_000 }).catch(() => {});
const missingNotice = missingId.page.locator('.av-redirect-notice[role="status"]');
await missingNotice.waitFor({ timeout: 15_000 }).catch(() => {});
check('missing-id link returns to quick practice with a one-line notice',
  new URL(missingId.page.url()).pathname === '/listening/practice'
    && !new URL(missingId.page.url()).searchParams.has('notice')
    && (await missingNotice.count() ? await missingNotice.innerText() : '')
      .includes('Liên kết bạn vừa mở chưa đủ thông tin nên bạn được đưa về trang luyện nghe.'),
  missingId.page.url());
check('missing-id state makes no attempt mutation or production egress',
  missingId.state.startPosts === 0 && missingId.egress.length === 0 && missingId.errors.length === 0,
  missingId.egress[0] || missingId.errors[0] || '');
await missingId.context.close();

const run = await authedPage(browser);
await run.page.goto(`${BASE}/listening/practice-run?id=${TEST_ID}`, { waitUntil: 'domcontentloaded' });
await run.page.getByRole('heading', { name: /Numbers <script>alert\(1\)<\/script>/ }).waitFor();
check('start ACK loss is reconciled by GET without a destructive replay', run.state.startPosts === 1);
check('authored markup renders as text', await run.page.locator('main script, .lpr-next-question img, .lpr-next-question svg').count() === 0);
check('initial Q1 audio is scoped to its segment without loop',
  await run.page.locator('audio-player[segment-start="3"][segment-end="8"]:not([auto-loop])').count() === 1);
await run.page.getByLabel('Câu trả lời câu 1').fill('ninety');
await run.page.getByRole('button', { name: 'Kiểm tra' }).click();
await run.page.getByRole('button', { name: 'Thử chấm lại đúng câu trả lời này' }).waitFor();
await run.page.getByRole('button', { name: 'Thử chấm lại đúng câu trả lời này' }).click();
await run.page.getByText('Chưa đúng.', { exact: true }).waitFor();
check('lost check ACK retries the exact first answer',
  run.state.checks[0]?.user_answer === 'ninety' && run.state.checks[1]?.user_answer === 'ninety');
check('miss arms the server-returned audio loop', await run.page.locator('audio-player[auto-loop="true"][segment-start="3"]').count() === 1);
await run.page.getByLabel('Câu trả lời câu 1').fill('eighteen');
await run.page.getByRole('button', { name: 'Kiểm tra' }).click();
await run.page.getByRole('button', { name: 'Xem đáp án' }).click();
await run.page.getByText('Đáp án: nineteen').waitFor();
check('reveal is available only after two confirmed misses and keeps alternatives/explanation',
  await run.page.getByText('Cũng chấp nhận: 19').isVisible()
    && await run.page.getByText('The speaker corrects the number.').isVisible());
await run.page.getByRole('button', { name: '▶ Nghe cả bài' }).click();
await run.page.locator('audio-player:not([segment-start]):not([segment-end])').waitFor({ timeout: 5000 });
check('whole-clip toggle clears segment bounds on Q1',
  await run.page.locator('audio-player:not([segment-start]):not([segment-end])').count() === 1);
await run.page.evaluate(() => {
  const player = document.querySelector('audio-player');
  if (!player) return;
  const orig = typeof player.reset === 'function' ? player.reset.bind(player) : () => {};
  window.__lprResetCalls = 0;
  player.reset = () => {
    window.__lprResetCalls += 1;
    return orig();
  };
});
await run.page.getByRole('button', { name: 'Câu tiếp theo →' }).click();
await run.page.getByText('Choose <img src=x>.').waitFor();
await run.page.locator('audio-player[segment-start="9"][segment-end="14"]:not([auto-loop])').waitFor({ timeout: 5000 });
await run.page.waitForFunction(() => (window.__lprResetCalls || 0) >= 1, null, { timeout: 5000 });
check('advancing to Q2 restores Q2 segment, rewinds to segment start, and leaves loop off',
  await run.page.locator('audio-player[segment-start="9"][segment-end="14"]:not([auto-loop])').count() === 1
    && await run.page.getByRole('button', { name: '▶ Nghe cả bài' }).isVisible()
    && await run.page.evaluate(() => (window.__lprResetCalls || 0) >= 1));
await run.page.locator('.lpr-next-options label').first().click();
await run.page.getByRole('button', { name: 'Kiểm tra' }).click();
await run.page.getByText('Chính xác.').waitFor();
await run.page.getByRole('button', { name: 'Xem tổng kết →' }).click();
await run.page.getByText('1 / 2', { exact: true }).waitFor();
check('submit ACK loss reconciles owner attempt and never resubmits', run.state.submitPosts === 1);
check('summary preserves canonical first-answer score',
  run.state.firstAnswers.get(1) === 'ninety' && run.state.firstAnswers.get(2) === 'A'
    && await run.page.getByText(/Điểm chỉ dùng câu trả lời đầu tiên/).isVisible());
if (OPERATION_HINTS) {
  const checks = run.state.hints.filter(row => row.kind === 'check');
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
  check('enabled start/check/submit send UUID hints through the real API helper',
    ['start', 'check', 'submit'].every(kind => run.state.hints.some(row => row.kind === kind))
      && run.state.hints.filter(row => row.kind !== 'reveal').every(row => uuid.test(row.id || '')));
  check('lost check ACK reuses its hint; a new answer/question rotates it',
    checks.length === 4 && checks[0].id === checks[1].id
      && new Set([checks[0].id, checks[2].id, checks[3].id]).size === 3);
  check('reveal has no answer-submission hint',
    run.state.hints.some(row => row.kind === 'reveal')
      && run.state.hints.filter(row => row.kind === 'reveal').every(row => !row.id));
  check('canonical start/submit reconciliation and check ACKs clear pending metadata',
    await run.page.evaluate(() => !Object.keys(sessionStorage).some(key => key.startsWith('aver:core-operation:v1:'))));
} else {
  check('default flag-off run adds no operation hint', run.state.hints.every(row => !row.id));
}
check('main flow has no production egress or browser error', run.egress.length === 0 && run.errors.length === 0, run.egress[0] || run.errors[0] || '');
await run.context.close();

const mobile = await authedPage(browser, {
  viewport: { width: 375, height: 812 }, windowsFail: true, openAttempt: 'attempt-mobile',
});
await mobile.page.goto(`${BASE}/listening/practice-run?id=${TEST_ID}`, { waitUntil: 'domcontentloaded' });
await mobile.page.getByText(/vẫn có thể luyện bằng toàn bộ audio/).waitFor();
check('optional practice-window failure degrades to whole audio without starting over', mobile.state.startPosts === 0);
check('mobile workspace stays inside the viewport', await mobile.page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
check('mobile fallback has no production egress or browser error', mobile.egress.length === 0 && mobile.errors.length === 0, mobile.egress[0] || mobile.errors[0] || '');
await mobile.context.close();

if (OPERATION_HINTS) {
  const restored = await authedPage(browser);
  await restored.page.goto(`${BASE}/listening/practice-run?id=${TEST_ID}`, { waitUntil: 'domcontentloaded' });
  await restored.page.getByLabel('Câu trả lời câu 1').fill('ninety');
  await restored.page.getByRole('button', { name: 'Kiểm tra' }).click();
  await restored.page.getByRole('button', { name: 'Thử chấm lại đúng câu trả lời này' }).waitFor();
  const originalHint = restored.state.hints.find(row => row.kind === 'check')?.id;
  await restored.page.reload({ waitUntil: 'domcontentloaded' });
  await restored.page.getByLabel('Câu trả lời câu 1').waitFor();
  const checks = restored.state.hints.filter(row => row.kind === 'check');
  check('reload restores the committed first answer with its pending hint, without another start',
    Boolean(originalHint) && restored.state.startPosts === 1 && checks.length === 2
      && checks[1].id === originalHint && restored.state.firstAnswers.get(1) === 'ninety'
      && restored.state.checks.every(row => row.user_answer === 'ninety'));
  check('restored canonical check clears pending metadata without browser errors or production egress',
    restored.errors.length === 0 && restored.egress.length === 0
      && await restored.page.evaluate(() => !Object.keys(sessionStorage).some(key => key.startsWith('aver:core-operation:v1:'))));
  await restored.context.close();
}

await browser.close();
const failed = results.filter((result) => !result.ok);
console.log(`\n  ${results.length - failed.length}/${results.length} đạt`);
process.exit(failed.length ? 1 : 0);
