// Fixture-backed browser contract for native `/mock-exam`.
import { chromium } from 'playwright';
import { existsSync, mkdirSync } from 'node:fs';

import { storageKey } from './supabase-session.mjs';

const BASE = process.argv[2] || 'http://localhost:3011';
const SB = process.env.SUPABASE_URL || 'https://huwsmtubwulikhlmcirx.supabase.co';
const USER_ID = '00000000-0000-4000-8000-000000000088';
const SITTING_ID = '22222222-2222-4222-8222-222222222222';
const CODE = 'MOCK-NATIVE-1';
const SCREENSHOT_DIR = process.env.MOCK_UI_SCREENSHOT_DIR || '';
const session = JSON.stringify({
  access_token: 'mock-exam-not-a-real-token', refresh_token: 'x', token_type: 'bearer',
  expires_in: 3600, expires_at: Math.floor(Date.now() / 1000) + 3600,
  user: { id: USER_ID, email: 'mock-exam@local' },
});
const results = [];
const check = (name, ok, detail = '') => {
  results.push({ name, ok, detail });
  console.log(`  ${ok ? '✓' : '✗'} ${name}${detail ? ` — ${detail}` : ''}`);
};
const cors = {
  'access-control-allow-origin': BASE,
  'access-control-allow-methods': 'GET,POST,OPTIONS',
  'access-control-allow-headers': 'authorization,content-type,x-request-id',
};
const json = (body, status = 200) => ({
  status, contentType: 'application/json', headers: cors, body: JSON.stringify(body),
});

function mockState(overrides = {}) {
  const state = {
    sitting: {
      id: SITTING_ID, mock_exam_id: 'exam-1', user_id: USER_ID, status: 'registered', sealed: true,
      listening_attempt_id: null, reading_attempt_id: null,
      listening_submitted_at: null, reading_submitted_at: null, writing_submitted_at: null,
      writing_submission: {
        task1: { text: 'Server draft', submitted_at: '2026-08-16T00:00:00Z' },
        task2: { text: '', submitted_at: null },
      },
    },
    exam: {
      listening_test_id: 'listen-1', reading_test_code: 'READ-1', reading_title: 'Mock <script>alert(1)</script>',
      writing_task1: { id: 'w1', task_type: 'task1_academic', title: 'Chart', prompt_text: 'Describe <b>the chart</b>.', prompt_image_url: null },
      writing_task2: { id: 'w2', task_type: 'task2', title: 'Essay', prompt_text: 'Discuss both views.', prompt_image_url: null },
      speaking_topic_set: { part1: ['Work'] }, total_minutes: 150,
      reading_minutes: 60, writing_minutes: 60, review_sla_days: 3,
    },
    exam_mode: 'sequential', assigned_skills: null,
    active_section: 'not_started', collected_section: null,
    section_time_left_seconds: null, section_duration_seconds: null,
  };
  return Object.assign(state, overrides);
}

async function launch() {
  try { return await chromium.launch(); } catch (error) {
    const chrome = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
    if (process.platform === 'darwin' && existsSync(chrome)) return chromium.launch({ executablePath: chrome });
    throw error;
  }
}

async function fixturePage(browser, initialState, {
  drafts = {}, createLostAck = false, finalWritingLostAck = false,
  finalWritingAlwaysFails = false, writingDraftAlwaysFails = false, fakeClock = false,
  finalWritingCollectPause = false, deferStateGet = null, deferEmbedSave = false,
  observeSubmitRetries = false,
  deferFlushAck = false, readingFlushFailsOnce = false, localDraftWritesFail = false,
  viewport = { width: 1280, height: 900 },
  theme = null,
  examRoom = false,
} = {}) {
  const context = await browser.newContext({ viewport });
  await context.addInitScript(([key, value, sittingId, seededDrafts, failDraftWrites, selectedTheme]) => {
    try {
      localStorage.setItem(key, value);
      if (selectedTheme) localStorage.setItem('av-theme', selectedTheme);
      for (const [task, draft] of Object.entries(seededDrafts)) {
        localStorage.setItem(`mock-writing:${sittingId}:${task}`, JSON.stringify(draft));
      }
    } catch (_) {}
    if (failDraftWrites) {
      const originalSetItem = Storage.prototype.setItem;
      Storage.prototype.setItem = function setItem(nextKey, nextValue) {
        if (String(nextKey).startsWith(`mock-writing:${sittingId}:`)) {
          throw new DOMException('Fixture storage quota exceeded', 'QuotaExceededError');
        }
        return originalSetItem.call(this, nextKey, nextValue);
      };
    }
  }, [storageKey(SB), session, SITTING_ID, drafts, localDraftWritesFail, theme]);
  const page = await context.newPage();
  if (fakeClock) await page.clock.install({ time: new Date() });
  if (observeSubmitRetries) {
    // Observe when the app actually arms its backoff, not just when the
    // fixture receives a POST: the 503 response/catch runs asynchronously.
    await page.addInitScript(() => {
      window.__mockSubmitRetryDelays = [];
      const originalSetTimeout = window.setTimeout;
      window.setTimeout = function setTimeout(callback, delay, ...args) {
        const handle = originalSetTimeout.call(this, callback, delay, ...args);
        if ([2_000, 5_000, 10_000, 20_000].includes(delay)) {
          window.__mockSubmitRetryDelays.push(delay);
        }
        return handle;
      };
    });
  }
  const errors = [];
  const egress = [];
  const calls = [];
  const state = {
    current: structuredClone(initialState), creates: 0, stateGets: 0, dialogs: 0,
    writingDrafts: [], writingFinals: [], flushAcks: [], collectionOrder: [],
  };
  let markDeferredReady;
  let markDeferredDelivered;
  let markEmbedSaveReady;
  let markEmbedSavePersisted;
  let markEmbedSaveFailed;
  let markFlushAckReady;
  state.deferredReady = new Promise((resolve) => { markDeferredReady = resolve; });
  state.deferredDelivered = new Promise((resolve) => { markDeferredDelivered = resolve; });
  state.embedSaveReady = new Promise((resolve) => { markEmbedSaveReady = resolve; });
  state.embedSavePersisted = new Promise((resolve) => { markEmbedSavePersisted = resolve; });
  state.embedSaveFailed = new Promise((resolve) => { markEmbedSaveFailed = resolve; });
  state.flushAckReady = new Promise((resolve) => { markFlushAckReady = resolve; });
  state.embedAnswerBodies = [];
  page.on('pageerror', (error) => errors.push(String(error)));
  page.on('dialog', async (dialog) => { state.dialogs += 1; await dialog.dismiss(); });
  await page.route('**/*', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin === BASE && url.pathname === '/core-player/launch') {
      return route.fulfill({
        status: 200,
        contentType: 'text/html',
        body: readingFlushFailsOnce
          ? `<script>window.embedReady=true;let flushes=0;addEventListener('message',async e=>{if(e.origin===location.origin&&e.data&&e.data.type==='mock-flush'){flushes+=1;let response;try{response=await fetch('/__mock-answer',{method:'PATCH',body:'latest-reading-answer'})}catch(_){}const message={type:'mock-flushed',section:'reading'};if(flushes>1)message.unsaved=response&&response.ok?0:1;parent.postMessage(message,location.origin)}})<\/script>`
          : deferEmbedSave
          ? `<script>window.embedReady=true;addEventListener('message',async e=>{if(e.origin===location.origin&&e.data&&e.data.type==='mock-flush'){await fetch('/__mock-answer',{method:'PATCH',body:'latest-answer'});parent.postMessage({type:'mock-flushed',section:'listening',unsaved:0},location.origin)}})<\/script>`
          : `<script>window.embedReady=true;addEventListener('message',e=>{if(e.origin===location.origin&&e.data&&e.data.type==='mock-flush')parent.postMessage({type:'mock-flushed',section:'listening',unsaved:0},location.origin)})<\/script>`,
      });
    }
    if (readingFlushFailsOnce && url.origin === BASE && url.pathname === '/__mock-answer'
        && request.method() === 'PATCH') {
      state.embedAnswerBodies.push(request.postData());
      if (state.embedAnswerBodies.length === 1) {
        state.collectionOrder.push('embed-save-failed');
        markEmbedSaveFailed();
        return route.fulfill(json({ detail: 'temporary save failure' }, 503));
      }
      state.collectionOrder.push('embed-save');
      markEmbedSavePersisted();
      return route.fulfill(json({ ok: true }));
    }
    if (deferEmbedSave && url.origin === BASE && url.pathname === '/__mock-answer'
        && request.method() === 'PATCH') {
      state.embedAnswerBodies.push(request.postData());
      await new Promise((resolve) => {
        state.releaseEmbedSave = resolve;
        markEmbedSaveReady();
      });
      await route.fulfill(json({ ok: true }));
      state.collectionOrder.push('embed-save');
      markEmbedSavePersisted();
      return;
    }
    // EXAMMOCK-0071 T003: the flag-on branch, through the same runtime config the
    // build writes (FR-022 option A), without touching the environment.
    if (examRoom && url.origin === BASE && url.pathname === '/js/runtime-config.js') {
      const real = await route.fetch();
      const body = `${await real.text()}\nwindow.__AVER_RUNTIME_CONFIG__ = Object.freeze({ ...(window.__AVER_RUNTIME_CONFIG__ || {}), examRoomSurfaces: ['mock'] });\n`;
      return route.fulfill({ response: real, body, headers: { ...real.headers(), 'content-type': 'application/javascript' } });
    }
    if (request.url().startsWith(BASE)) return route.continue();
    if (request.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: cors });
    if (/unpkg\.com|jsdelivr\.net|fonts\.(googleapis|gstatic)\.com/.test(request.url())) return route.continue();
    if (request.method() === 'POST' && ['/api/analytics/events', '/api/error-logs'].includes(url.pathname)) {
      return route.fulfill({ status: 204, headers: cors });
    }
    if (request.method() === 'GET' && url.pathname === '/auth/me') return route.fulfill(json({ id: USER_ID }));
    if (request.method() === 'POST' && url.pathname === `/api/mock-exams/${CODE}/sittings`) {
      state.creates += 1;
      if (createLostAck && state.creates === 1) return route.abort('failed');
      return route.fulfill(json({ id: SITTING_ID, created: false }));
    }
    if (request.method() === 'GET' && url.pathname === `/api/mock-exams/sittings/${SITTING_ID}`) {
      state.stateGets += 1;
      if (state.stateGets === deferStateGet) {
        const snapshot = structuredClone(state.current);
        await new Promise((resolve) => {
          state.releaseDeferredState = resolve;
          markDeferredReady();
        });
        await route.fulfill(json(snapshot));
        markDeferredDelivered();
        return;
      }
      return route.fulfill(json(state.current));
    }
    if (request.method() === 'POST' && url.pathname === `/api/mock-exams/sittings/${SITTING_ID}/integrity`) {
      return route.fulfill(json({ ok: true }));
    }
    if (request.method() === 'POST'
        && url.pathname.startsWith(`/api/mock-exams/sittings/${SITTING_ID}/sections/`)
        && url.pathname.endsWith('/flush-ack')) {
      const section = url.pathname.split('/').at(-2);
      state.flushAcks.push(section);
      state.collectionOrder.push(`flush-ack:${section}`);
      if (deferFlushAck) {
        await new Promise((resolve) => {
          state.releaseFlushAck = resolve;
          markFlushAckReady();
        });
      }
      return route.fulfill(json({ section, acknowledged: true, settled: false }));
    }
    if (request.method() === 'POST' && url.pathname.endsWith('/sections/writing/start')) {
      calls.push('start-writing');
      state.current.active_section = 'writing';
      state.current.section_time_left_seconds = 3600;
      state.current.section_duration_seconds = 3600;
      return route.fulfill(json({ ok: true }));
    }
    if (request.method() === 'POST' && url.pathname === `/api/mock-exams/sittings/${SITTING_ID}/writing`) {
      state.writingDrafts.push(request.postDataJSON());
      // Same rule as the server: no draft once Writing is submitted or being collected.
      if (writingDraftAlwaysFails || state.current.sitting.writing_submitted_at
          || state.current.collected_section === 'writing') {
        return route.fulfill(json({ detail: 'writing already collected' }, 409));
      }
      state.collectionOrder.push('writing-save');
      return route.fulfill(json({ ok: true }));
    }
    if (request.method() === 'POST' && url.pathname.endsWith('/sections/writing/submit')) {
      const body = request.postDataJSON();
      state.writingFinals.push(body);
      if (finalWritingCollectPause && state.writingFinals.length === 1) {
        state.current.collected_section = 'writing';
        state.current.section_time_left_seconds = 0;
        return route.fulfill(json({ detail: 'temporary failure during collection' }, 503));
      }
      if (finalWritingCollectPause) {
        state.current.sitting.writing_submission = {
          task1: { text: body.task1_text, submitted_at: '2026-08-17T02:00:00Z' },
          task2: { text: body.task2_text, submitted_at: '2026-08-17T02:00:00Z' },
        };
        state.current.sitting.writing_submitted_at = '2026-08-17T02:00:00Z';
        state.current.sitting.status = 'lrw_submitted';
        state.current.active_section = 'done';
        return route.fulfill(json({ ok: true }));
      }
      if (finalWritingAlwaysFails) return route.fulfill(json({ detail: 'temporary failure' }, 503));
      if (finalWritingLostAck && state.writingFinals.length === 1) {
        state.current.sitting.writing_submitted_at = '2026-08-17T02:00:00Z';
        state.current.sitting.writing_submission = {
          task1: { text: body.task1_text, submitted_at: '2026-08-17T02:00:00Z' },
          task2: { text: body.task2_text, submitted_at: '2026-08-17T02:00:00Z' },
        };
        state.current.sitting.status = 'lrw_submitted';
        state.current.active_section = 'done';
        state.current.section_time_left_seconds = 0;
        return route.abort('failed');
      }
      if (finalWritingLostAck) return route.fulfill(json({ detail: 'already submitted' }, 409));
      if (state.current.collected_section === 'writing') {
        state.collectionOrder.push('writing-submit');
        state.current.sitting.writing_submission = {
          task1: { text: body.task1_text, submitted_at: '2026-08-17T02:00:00Z' },
          task2: { text: body.task2_text, submitted_at: '2026-08-17T02:00:00Z' },
        };
        return route.fulfill(json(state.current.sitting));
      }
      return route.fulfill(json({ ok: true }));
    }
    if (request.method() === 'POST' && url.pathname === '/api/listening/tests/attempts/listening-attempt-1/submit') {
      calls.push('domain-listening');
      return route.fulfill(json({ received: true }));
    }
    if (request.method() === 'POST' && url.pathname.endsWith('/sections/listening/submit')) {
      calls.push('stamp-listening');
      state.current.sitting.listening_submitted_at = '2026-08-17T02:00:00Z';
      state.current.active_section = 'listening';
      state.current.collected_section = 'listening';
      state.current.section_time_left_seconds = 0;
      return route.fulfill(json({ ok: true }));
    }
    if (request.url().startsWith('https://ielts-speaking-coach-production.up.railway.app')) {
      egress.push(`${request.method()} ${url.pathname}`);
      return route.abort('blockedbyclient');
    }
    return route.fulfill(json({}));
  });
  return { context, page, state, calls, errors, egress };
}

const browser = await launch();
if (SCREENSHOT_DIR) mkdirSync(SCREENSHOT_DIR, { recursive: true });

const signedOut = await browser.newContext({ viewport: { width: 375, height: 812 } });
const signedOutPage = await signedOut.newPage();
await signedOutPage.goto(`${BASE}/mock-exam?sitting=${SITTING_ID}`, { waitUntil: 'domcontentloaded' });
await signedOutPage.waitForURL('**/login');
check('signed-out runner fails closed to native login', new URL(signedOutPage.url()).pathname === '/login');
await signedOut.close();

const waiting = await fixturePage(browser, mockState(), { createLostAck: true });
await waiting.page.goto(`${BASE}/mock-exam?code=${CODE}`, { waitUntil: 'domcontentloaded' });
try {
  await waiting.page.getByRole('heading', { name: /Mock test: Mock <script>alert\(1\)<\/script>/ }).waitFor();
} catch (error) {
  const state = await waiting.page.evaluate(() => ({
    url: location.href,
    body: document.body.innerText.slice(0, 500),
  }));
  throw new Error(`Mock waiting room did not open: ${JSON.stringify(state)}; js=${waiting.errors.join('|')}; egress=${waiting.egress.join('|')}`, { cause: error });
}
check('lost create ACK retries the idempotent open-sitting endpoint', waiting.state.creates === 2 && waiting.state.stateGets >= 1);
check('sequential sitting stays in the invigilator-controlled waiting room',
  await waiting.page.getByText(/Waiting for the invigilator to start/).isVisible()
    && await waiting.page.getByRole('button', { name: /Start/ }).count() === 0);
check('authored mock title renders as text', await waiting.page.locator('main script').count() === 0);
await waiting.context.close();

const retakeState = mockState({
  exam_mode: 'retake', assigned_skills: ['writing'], active_section: 'not_started',
});
const retake = await fixturePage(browser, retakeState);
await retake.page.goto(`${BASE}/mock-exam?sitting=${SITTING_ID}`, { waitUntil: 'domcontentloaded' });
await retake.page.getByRole('button', { name: /Start.*Writing/ }).click();
await retake.page.getByLabel('Answer for Task 1').waitFor();
check('retake starts only an explicitly assigned section',
  retake.calls.join(',') === 'start-writing'
    && await retake.page.getByRole('button', { name: /Listening|Reading/ }).count() === 0);
check('Writing renders task-specific time, word minimum and honest progress cues',
  await retake.page.getByText('At least 150 words').isVisible()
    && await retake.page.getByText('Suggested time: 20 minutes').isVisible()
    && await retake.page.getByText('Academic', { exact: true }).isVisible()
    && await retake.page.getByText(/Summarise and compare the main features/).isVisible()
    && await retake.page.getByText(/Not started/).isVisible()
    && await retake.page.getByRole('progressbar', { name: /Word count progress for Task 1/ }).isVisible());
check('Writing desktop workspace stays within the viewport', await retake.page.evaluate(() => (
  document.documentElement.scrollWidth <= document.documentElement.clientWidth
)));
if (SCREENSHOT_DIR) await retake.page.screenshot({ path: `${SCREENSHOT_DIR}/mock-writing-desktop.png`, fullPage: true });
await retake.page.setViewportSize({ width: 900, height: 900 });
check('Writing mid-width toolbar stays within the viewport', await retake.page.evaluate(() => (
  document.documentElement.scrollWidth <= document.documentElement.clientWidth
)));
await retake.context.close();

const narrowWriting = await fixturePage(browser, mockState({
  active_section: 'writing', section_time_left_seconds: 540, section_duration_seconds: 3600,
}), { viewport: { width: 390, height: 844 }, fakeClock: true });
await narrowWriting.page.goto(`${BASE}/mock-exam?sitting=${SITTING_ID}`, { waitUntil: 'domcontentloaded' });
await narrowWriting.page.getByLabel('Answer for Task 1').waitFor();
check('Writing narrow fallback keeps both tasks, deadline guidance and editor visible',
  await narrowWriting.page.getByRole('tab', { name: /Task 1/ }).isVisible()
    && await narrowWriting.page.getByRole('tab', { name: /Task 2/ }).isVisible()
    && await narrowWriting.page.getByText(/09:00 remaining/).isVisible()
    && await narrowWriting.page.getByLabel('Answer for Task 1').isVisible());
check('Writing narrow workspace has no page-level horizontal overflow', await narrowWriting.page.evaluate(() => (
  document.documentElement.scrollWidth <= document.documentElement.clientWidth
)));
if (SCREENSHOT_DIR) await narrowWriting.page.screenshot({ path: `${SCREENSHOT_DIR}/mock-writing-narrow.png`, fullPage: true });
await narrowWriting.context.close();

const darkWriting = await fixturePage(browser, mockState({
  active_section: 'writing', section_time_left_seconds: 540, section_duration_seconds: 3600,
}), { theme: 'dark', fakeClock: true });
await darkWriting.page.goto(`${BASE}/mock-exam?sitting=${SITTING_ID}`, { waitUntil: 'domcontentloaded' });
await darkWriting.page.getByLabel('Answer for Task 1').waitFor();
check('Writing dark theme keeps the exam hierarchy and readable editor surface',
  await darkWriting.page.locator('html').getAttribute('data-theme') === 'dark'
    && await darkWriting.page.getByText('WRITING TASK 1').isVisible()
    && await darkWriting.page.getByLabel('Answer for Task 1').isVisible()
    && await darkWriting.page.locator('.mw-time-guidance').isVisible()
    && await darkWriting.page.locator('.mw-time-guidance').evaluate((element) => {
      const background = getComputedStyle(element).backgroundColor;
      return background !== 'transparent' && background !== 'rgba(0, 0, 0, 0)';
    }));
if (SCREENSHOT_DIR) await darkWriting.page.screenshot({ path: `${SCREENSHOT_DIR}/mock-writing-dark.png`, fullPage: true });
await darkWriting.context.close();

const staleReadState = mockState({
  exam_mode: 'retake', assigned_skills: ['writing'], active_section: 'not_started',
});
const staleRead = await fixturePage(browser, staleReadState, { deferStateGet: 2, fakeClock: true });
await staleRead.page.goto(`${BASE}/mock-exam?sitting=${SITTING_ID}`, { waitUntil: 'domcontentloaded' });
await staleRead.page.getByRole('button', { name: /Start.*Writing/ }).waitFor();
await staleRead.page.clock.runFor(8_001);
await staleRead.state.deferredReady;
await staleRead.page.getByRole('button', { name: /Start.*Writing/ }).click();
await staleRead.page.getByLabel('Answer for Task 1').waitFor();
staleRead.state.releaseDeferredState();
await staleRead.state.deferredDelivered;
await new Promise((resolve) => setTimeout(resolve, 50));
check('a stale poll response cannot overwrite newer post-action sitting state',
  await staleRead.page.getByLabel('Answer for Task 1').isVisible()
    && await staleRead.page.getByRole('button', { name: /Start.*Writing/ }).count() === 0);
await staleRead.context.close();

const listeningState = mockState({
  active_section: 'listening', section_time_left_seconds: 1, section_duration_seconds: 60,
});
listeningState.sitting.listening_attempt_id = 'listening-attempt-1';
const listening = await fixturePage(browser, listeningState);
await listening.page.goto(`${BASE}/mock-exam?sitting=${SITTING_ID}`, { waitUntil: 'domcontentloaded' });
const frame = listening.page.locator('iframe');
await frame.waitFor();
const listeningFrameSrc = await frame.getAttribute('src');
await listening.page.getByText(/Section submitted/).waitFor({ timeout: 8_000 });
check('embedded Listening uses stable core admission and flushes before finalization',
  listeningFrameSrc?.startsWith('/core-player/launch?')
    && listening.calls.join(',') === 'domain-listening,stamp-listening', listening.calls.join(','));
await listening.context.close();

const collectedListeningState = mockState({
  active_section: 'listening', section_time_left_seconds: 600, section_duration_seconds: 600,
});
collectedListeningState.sitting.listening_attempt_id = 'listening-attempt-1';
const collectedListening = await fixturePage(browser, collectedListeningState, {
  deferEmbedSave: true, deferFlushAck: true,
});
await collectedListening.page.goto(`${BASE}/mock-exam?sitting=${SITTING_ID}`, { waitUntil: 'domcontentloaded' });
const collectedFrame = collectedListening.page.locator('iframe');
await collectedFrame.waitFor();
await collectedFrame.contentFrame().locator('body').waitFor();
collectedListening.state.current.collected_section = 'listening';
await collectedListening.page.evaluate(() => window.dispatchEvent(new Event('online')));
await collectedListening.state.embedSaveReady;
check('collection keeps the embedded paper mounted while its final answer PATCH is pending',
  await collectedFrame.count() === 1
    && await collectedListening.page.getByText(/Saving your final answers/).isVisible());
collectedListening.state.releaseEmbedSave();
await collectedListening.state.embedSavePersisted;
await collectedListening.state.flushAckReady;
check('collection freezes the embedded paper before its server ACK returns',
  await collectedFrame.evaluate((element) => element.inert === true));
collectedListening.state.releaseFlushAck();
await collectedListening.page.getByText(/Section submitted/).waitFor();
check('collection unmounts the paper only after the flush ACK persisted the latest answer',
  collectedListening.state.embedAnswerBodies.join(',') === 'latest-answer'
    && collectedListening.state.flushAcks.join(',') === 'listening'
    && collectedListening.state.collectionOrder.join(',') === 'embed-save,flush-ack:listening'
    && await collectedFrame.count() === 0);
await collectedListening.context.close();

const collectedReadingState = mockState({
  active_section: 'reading', section_time_left_seconds: 600, section_duration_seconds: 600,
});
collectedReadingState.sitting.reading_attempt_id = 'reading-attempt-1';
const collectedReading = await fixturePage(browser, collectedReadingState, {
  readingFlushFailsOnce: true, deferFlushAck: true,
});
await collectedReading.page.goto(`${BASE}/mock-exam?sitting=${SITTING_ID}`, { waitUntil: 'domcontentloaded' });
const collectedReadingFrame = collectedReading.page.locator('iframe');
await collectedReadingFrame.waitFor();
await collectedReadingFrame.contentFrame().locator('body').waitFor();
collectedReading.state.current.collected_section = 'reading';
await collectedReading.page.evaluate(() => window.dispatchEvent(new Event('online')));
await collectedReading.state.embedSaveFailed;
check('Reading flush thiếu unsaved sau PATCH lỗi không thể phát canonical ACK',
  collectedReading.state.flushAcks.length === 0
    && await collectedReadingFrame.count() === 1
    && await collectedReading.page.getByText(/Saving your final answers/).isVisible());
await collectedReading.state.embedSavePersisted;
await collectedReading.state.flushAckReady;
check('Reading chỉ ACK sau retry PATCH thành công và explicit unsaved:0',
  collectedReading.state.embedAnswerBodies.join(',') === 'latest-reading-answer,latest-reading-answer'
    && collectedReading.state.collectionOrder.join(',') === 'embed-save-failed,embed-save,flush-ack:reading');
collectedReading.state.releaseFlushAck();
await collectedReading.page.getByText(/Section submitted/).waitFor();
check('Reading unmount sau canonical flush ACK', await collectedReadingFrame.count() === 0);
await collectedReading.context.close();

const collectedWritingState = mockState({
  active_section: 'writing', section_time_left_seconds: 600, section_duration_seconds: 600,
});
const collectedWriting = await fixturePage(browser, collectedWritingState, { deferFlushAck: true });
await collectedWriting.page.goto(`${BASE}/mock-exam?sitting=${SITTING_ID}`, { waitUntil: 'domcontentloaded' });
await collectedWriting.page.getByLabel('Answer for Task 1').fill('Latest Writing text before collection.');
collectedWriting.state.current.collected_section = 'writing';
await collectedWriting.page.evaluate(() => window.dispatchEvent(new Event('online')));
await collectedWriting.state.flushAckReady;
check('Writing becomes read-only before its server ACK returns',
  !(await collectedWriting.page.getByLabel('Answer for Task 1').isEditable()));
collectedWriting.state.releaseFlushAck();
await collectedWriting.page.getByText(/Section submitted/).waitFor();
check('Writing collection submits the latest text once before its server ACK',
  collectedWriting.state.writingFinals.length === 1
    && collectedWriting.state.writingFinals[0]?.task1_text === 'Latest Writing text before collection.'
    && collectedWriting.state.flushAcks.join(',') === 'writing'
    && collectedWriting.state.collectionOrder.slice(-2).join(',') === 'writing-submit,flush-ack:writing');
await collectedWriting.context.close();

const noLocalBackup = await fixturePage(browser, mockState({
  active_section: 'writing', section_time_left_seconds: 600, section_duration_seconds: 600,
}), { localDraftWritesFail: true });
await noLocalBackup.page.goto(`${BASE}/mock-exam?sitting=${SITTING_ID}`, { waitUntil: 'domcontentloaded' });
await noLocalBackup.page.getByLabel('Answer for Task 1').fill('X'.repeat(500));
check('Writing warns truthfully when browser storage cannot hold a local backup',
  await noLocalBackup.page.getByText(/A local backup could not be created/).isVisible());
await noLocalBackup.page.getByText(/Saved to the server at .* but a local backup could not be created/).waitFor();
check('successful server autosave does not hide a persistent local-backup failure',
  noLocalBackup.state.writingDrafts.length >= 1
    && await noLocalBackup.page.getByText(/Saved to the server at .* but a local backup could not be created/).isVisible());
await noLocalBackup.page.getByLabel('Answer for Task 1').fill(`${'X'.repeat(500)}Y`);
check('a new unsaved edit immediately clears the stale server-saved reassurance',
  await noLocalBackup.page.getByText(/A local backup could not be created. Keep this tab open/).isVisible()
    && !await noLocalBackup.page.getByText(/Saved to the server at/).isVisible());
await noLocalBackup.page.evaluate(() => window.dispatchEvent(new Event('online')));
await noLocalBackup.page.getByText(/Saved to the server at .* but a local backup could not be created/).waitFor();
check('the server-saved cue returns only after the newer draft is acknowledged',
  noLocalBackup.state.writingDrafts.length >= 2);
await noLocalBackup.context.close();

const serverOnlyFailure = await fixturePage(browser, mockState({
  active_section: 'writing', section_time_left_seconds: 600, section_duration_seconds: 600,
}), { writingDraftAlwaysFails: true });
await serverOnlyFailure.page.goto(`${BASE}/mock-exam?sitting=${SITTING_ID}`, { waitUntil: 'domcontentloaded' });
await serverOnlyFailure.page.getByLabel('Answer for Task 1').fill('X'.repeat(500));
await serverOnlyFailure.page.getByText(/Not saved to the server. Your local backup is available/).waitFor();
await serverOnlyFailure.page.getByLabel('Answer for Task 1').fill(`${'X'.repeat(500)}Y`);
check('a later edit preserves the server-failure cue when device backup still works',
  await serverOnlyFailure.page.getByText(/Not saved to the server. Your local backup is available/).isVisible());
await serverOnlyFailure.context.close();

const noBackupOrServer = await fixturePage(browser, mockState({
  active_section: 'writing', section_time_left_seconds: 600, section_duration_seconds: 600,
}), { localDraftWritesFail: true, writingDraftAlwaysFails: true });
await noBackupOrServer.page.goto(`${BASE}/mock-exam?sitting=${SITTING_ID}`, { waitUntil: 'domcontentloaded' });
await noBackupOrServer.page.getByLabel('Answer for Task 1').fill('X'.repeat(500));
await noBackupOrServer.page.getByText(/Server save and local backup failed/).waitFor();
check('Writing reports simultaneous server and local-backup failure without false reassurance',
  await noBackupOrServer.page.getByText(/Server save and local backup failed/).isVisible());
await noBackupOrServer.page.getByLabel('Answer for Task 1').fill(`${'X'.repeat(500)}Y`);
check('a later edit preserves the combined server-and-device failure cue',
  await noBackupOrServer.page.getByText(/Server save and local backup failed/).isVisible());
await noBackupOrServer.context.close();

const writingState = mockState({
  active_section: 'writing', section_time_left_seconds: 1, section_duration_seconds: 60,
});
const localTask1 = 'Local unsynced Task 1 survives reload.';
const localTask2 = 'Local unsynced Task 2 survives reload.';
const writing = await fixturePage(browser, writingState, {
  finalWritingLostAck: true,
  drafts: {
    task1: { text: localTask1, ts: Date.now() + 10_000, synced: false },
    task2: { text: localTask2, ts: Date.now() + 10_000, synced: false },
  },
});
await writing.page.goto(`${BASE}/mock-exam?sitting=${SITTING_ID}`, { waitUntil: 'domcontentloaded' });
await writing.page.getByRole('heading', { name: 'Test collected' }).waitFor({ timeout: 10_000 });
const localDrafts = await writing.page.evaluate((id) => [
  localStorage.getItem(`mock-writing:${id}:task1`),
  localStorage.getItem(`mock-writing:${id}:task2`),
], SITTING_ID);
check('unsynced local Writing drafts win restore and autosave before collection',
  writing.state.writingDrafts.some((body) => body.task1_text === localTask1 && body.task2_text === localTask2));
check('lost final ACK reuses one immutable Writing payload and reconciles canonical state',
  writing.state.writingFinals.length === 2
    && JSON.stringify(writing.state.writingFinals[0]) === JSON.stringify(writing.state.writingFinals[1])
    && writing.state.writingFinals[0].task1_text === localTask1
    && localDrafts.every((value) => value === null));

const forceCollectedState = mockState({
  active_section: 'writing', section_time_left_seconds: 600, section_duration_seconds: 600,
});
const forceCollectedDraft = 'Newer local text inside the debounce window.';
const forceCollected = await fixturePage(browser, forceCollectedState, {
  fakeClock: true,
  writingDraftAlwaysFails: true,
  drafts: {
    task1: { text: forceCollectedDraft, ts: Date.now() + 10_000, synced: false },
  },
});
await forceCollected.page.goto(`${BASE}/mock-exam?sitting=${SITTING_ID}`, { waitUntil: 'domcontentloaded' });
await forceCollected.page.getByLabel('Answer for Task 1').waitFor();
forceCollected.state.current.sitting.writing_submitted_at = '2026-08-17T02:00:00Z';
forceCollected.state.current.sitting.status = 'lrw_submitted';
forceCollected.state.current.active_section = 'done';
forceCollected.state.current.section_time_left_seconds = 0;
await forceCollected.page.clock.runFor(8_001);
await forceCollected.page.getByRole('heading', { name: 'Test collected' }).waitFor();
// Leave the runner (unmount) for a public same-origin page; /next-probe is a
// 404 in production builds since U-03.
await forceCollected.page.goto(`${BASE}/login`, { waitUntil: 'domcontentloaded' });
const forceCollectedLocal = await forceCollected.page.evaluate((id) => (
  localStorage.getItem(`mock-writing:${id}:task1`)
), SITTING_ID);
check('admin collection preserves a newer unsynced Writing draft through poll and unmount',
  JSON.parse(forceCollectedLocal || '{}').text === forceCollectedDraft
    && JSON.parse(forceCollectedLocal || '{}').synced === false);
await forceCollected.context.close();

const pausedRetryTask1 = 'Task 1 must survive collection retry.';
const pausedRetryTask2 = 'Task 2 must also survive collection retry.';
const pausedRetry = await fixturePage(browser, mockState({
  active_section: 'writing', section_time_left_seconds: 0, section_duration_seconds: 60,
}), {
  fakeClock: true,
  finalWritingCollectPause: true,
  drafts: {
    task1: { text: pausedRetryTask1, ts: Date.now() + 10_000, synced: false },
    task2: { text: pausedRetryTask2, ts: Date.now() + 10_000, synced: false },
  },
});
await pausedRetry.page.goto(`${BASE}/mock-exam?sitting=${SITTING_ID}`, { waitUntil: 'domcontentloaded' });
const pausedRetryDeadline = Date.now() + 3_000;
while (pausedRetry.state.writingFinals.length < 1 && Date.now() < pausedRetryDeadline) {
  await new Promise((resolve) => setTimeout(resolve, 20));
}
await pausedRetry.page.evaluate(() => window.dispatchEvent(new Event('online')));
// The collection itself sends the retry, so the closed test shows without waiting
// for the backoff; running past the backoff proves it is not sent a second time.
const pausedCollected = pausedRetry.page.getByRole('heading', { name: 'Test collected' });
for (let step = 0; step < 100 && !await pausedCollected.isVisible(); step += 1) {
  await pausedRetry.page.clock.runFor(100);
  await new Promise((resolve) => setTimeout(resolve, 20));
}
await pausedCollected.waitFor();
await pausedRetry.page.clock.runFor(2_001);
check('Writing retry retains the immutable final payload after collect closes the workspace',
  pausedRetry.state.writingFinals.length === 2
    && JSON.stringify(pausedRetry.state.writingFinals[0]) === JSON.stringify(pausedRetry.state.writingFinals[1])
    && pausedRetry.state.writingFinals[1].task1_text === pausedRetryTask1
    && pausedRetry.state.writingFinals[1].task2_text === pausedRetryTask2);
await pausedRetry.context.close();

const waitForWritingAttempts = async (run, count) => {
  const deadline = Date.now() + 3_000;
  while (run.state.writingFinals.length < count && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  if (run.state.writingFinals.length < count) throw new Error(`Writing attempt ${count} did not arrive`);
};
const waitForRetryArmed = async (run, index, delay) => {
  const deadline = Date.now() + 3_000;
  while (Date.now() < deadline) {
    const armed = await run.page.evaluate(([index, delay]) => (
      window.__mockSubmitRetryDelays?.[index] === delay
    ), [index, delay]);
    if (armed) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`Writing retry ${index + 1} (${delay} ms) was not armed`);
};
const exhaustWritingRetries = async (run) => {
  await run.page.goto(`${BASE}/mock-exam?sitting=${SITTING_ID}`, { waitUntil: 'domcontentloaded' });
  await waitForWritingAttempts(run, 1);
  await waitForRetryArmed(run, 0, 2_000);
  // Let Auth/React bootstrap first, then freeze wall-time flow. Advancing the
  // clock manually and holding the poll response isolates recovery signals.
  await run.page.clock.pauseAt(await run.page.evaluate(() => Date.now() + 1_000));
  for (const [index, delay] of [2_000, 5_000, 10_000, 20_000].entries()) {
    await waitForRetryArmed(run, index, delay);
    await run.page.clock.runFor(delay + 1);
    await waitForWritingAttempts(run, index + 2);
  }
  await run.page.getByText(/Answers have not been submitted/).waitFor();
  // The first canonical poll (8 s) is held in flight. It cannot recover the
  // exhausted submit during the countdown-only or explicit-online checks.
  await run.state.deferredReady;
};
const boundedFailure = await fixturePage(browser, mockState({
  active_section: 'writing', section_time_left_seconds: 0, section_duration_seconds: 60,
}), { finalWritingAlwaysFails: true, fakeClock: true, deferStateGet: 2, observeSubmitRetries: true });
await exhaustWritingRetries(boundedFailure);
await boundedFailure.page.clock.runFor(1_500);
await new Promise((resolve) => setTimeout(resolve, 50));
const attemptsAfterExhaustion = boundedFailure.state.writingFinals.length;
check('permanent submit failure stops after one bounded retry ladder', attemptsAfterExhaustion === 5,
  String(attemptsAfterExhaustion));
const beforeOnline = await boundedFailure.page.evaluate(() => Date.now());
await boundedFailure.page.evaluate(() => window.dispatchEvent(new Event('online')));
await waitForWritingAttempts(boundedFailure, 6);
check('explicit online recovery may start one new submit attempt',
  boundedFailure.state.writingFinals.length === 6
    && boundedFailure.state.stateGets === 3
    && await boundedFailure.page.evaluate(() => Date.now()) === beforeOnline,
  String(boundedFailure.state.writingFinals.length));

const pollRecovery = await fixturePage(browser, mockState({
  active_section: 'writing', section_time_left_seconds: 0, section_duration_seconds: 60,
}), { finalWritingAlwaysFails: true, fakeClock: true, deferStateGet: 2, observeSubmitRetries: true });
await exhaustWritingRetries(pollRecovery);
const attemptsBeforePoll = pollRecovery.state.writingFinals.length;
const beforePoll = await pollRecovery.page.evaluate(() => Date.now());
pollRecovery.state.releaseDeferredState();
await pollRecovery.state.deferredDelivered;
await waitForWritingAttempts(pollRecovery, 6);
check('successful canonical poll recovery may start one new submit attempt',
  attemptsBeforePoll === 5 && pollRecovery.state.writingFinals.length === 6
    && pollRecovery.state.stateGets === 2
    && await pollRecovery.page.evaluate(() => Date.now()) === beforePoll,
  String(pollRecovery.state.writingFinals.length));
// ---- EXAMMOCK-0071 T003: the exam-room branch (flag on) -----------------
// FR-001: same requests and order as the flag-off runs above; FR-004: no
// manual submit; FR-017: no browser dialog; FR-003/005/009/016: the frame.
const flagOnRuns = [];
const onWaiting = await fixturePage(browser, mockState(), { examRoom: true });
flagOnRuns.push(onWaiting);
await onWaiting.page.goto(`${BASE}/mock-exam?sitting=${SITTING_ID}`, { waitUntil: 'domcontentloaded' });
await onWaiting.page.getByText(/Waiting for the invigilator to start the test/).waitFor();
check('flag on: waiting room keeps the invigilator flow, with the section strip and a Vietnamese line',
  await onWaiting.page.getByRole('list', { name: 'Test sections' }).isVisible()
    && await onWaiting.page.getByText('Đang chờ giám thị bắt đầu bài thi…').isVisible()
    && await onWaiting.page.getByRole('button', { name: /Start/ }).count() === 0
    && await onWaiting.page.locator('main script').count() === 0);
await onWaiting.context.close();

const onListeningState = mockState({
  active_section: 'listening', section_time_left_seconds: 3, section_duration_seconds: 60,
});
onListeningState.sitting.listening_attempt_id = 'listening-attempt-1';
const onListening = await fixturePage(browser, onListeningState, { examRoom: true });
flagOnRuns.push(onListening);
await onListening.page.goto(`${BASE}/mock-exam?sitting=${SITTING_ID}`, { waitUntil: 'domcontentloaded' });
await onListening.page.locator('[data-exam-room][data-surface="mock"] iframe').waitFor();
check('flag on: the section runs in the exam room with the runner clock and no manual submit',
  await onListening.page.getByText(/Mock test · /).first().isVisible()
    && await onListening.page.getByText(/Section 1 of 3: Listening/).isVisible()
    && await onListening.page.getByRole('button', { name: /^Submit/ }).count() === 0
    && await onListening.page.getByRole('button', { name: /Abandon/ }).count() === 0
    && (await onListening.page.locator('iframe').getAttribute('src'))?.startsWith('/core-player/launch?') === true);
await onListening.page.getByText(/Section submitted/).waitFor({ timeout: 10_000 });
check('flag on: timed Listening submit makes the same calls in the same order as flag off',
  onListening.calls.join(',') === listening.calls.join(',') && onListening.calls.join(',') === 'domain-listening,stamp-listening',
  onListening.calls.join(','));
await onListening.context.close();

const onCollectedState = mockState({
  active_section: 'listening', section_time_left_seconds: 600, section_duration_seconds: 600,
});
onCollectedState.sitting.listening_attempt_id = 'listening-attempt-1';
const onCollected = await fixturePage(browser, onCollectedState, { examRoom: true, deferEmbedSave: true, deferFlushAck: true });
flagOnRuns.push(onCollected);
await onCollected.page.goto(`${BASE}/mock-exam?sitting=${SITTING_ID}`, { waitUntil: 'domcontentloaded' });
const onCollectedFrame = onCollected.page.locator('iframe');
await onCollectedFrame.waitFor();
await onCollectedFrame.contentFrame().locator('body').waitFor();
onCollected.state.current.collected_section = 'listening';
await onCollected.page.evaluate(() => window.dispatchEvent(new Event('online')));
await onCollected.state.embedSaveReady;
check('flag on: collection shows "Saving your final answers…" and keeps the paper mounted',
  await onCollectedFrame.count() === 1 && await onCollected.page.getByText(/Saving your final answers/).isVisible());
onCollected.state.releaseEmbedSave();
await onCollected.state.embedSavePersisted;
await onCollected.state.flushAckReady;
check('flag on: collection freezes the paper before the ACK returns', await onCollectedFrame.evaluate((element) => element.inert === true));
onCollected.state.releaseFlushAck();
await onCollected.page.getByText(/Section submitted/).waitFor();
check('flag on: mock-flush → flush-ack order and writes equal the flag-off collection',
  onCollected.state.collectionOrder.join(',') === 'embed-save,flush-ack:listening'
    && onCollected.state.embedAnswerBodies.join(',') === 'latest-answer'
    && onCollected.state.flushAcks.join(',') === 'listening'
    && await onCollectedFrame.count() === 0,
  onCollected.state.collectionOrder.join(','));
await onCollected.context.close();

const onRetake = await fixturePage(browser, mockState({ exam_mode: 'retake', assigned_skills: ['writing'], active_section: 'not_started' }), { examRoom: true });
flagOnRuns.push(onRetake);
await onRetake.page.goto(`${BASE}/mock-exam?sitting=${SITTING_ID}`, { waitUntil: 'domcontentloaded' });
await onRetake.page.getByRole('button', { name: 'Start Writing' }).click();
await onRetake.page.getByLabel('Answer for Task 1').waitFor();
await onRetake.page.getByLabel('Answer for Task 1').fill('Server draft and two more words.');
check('flag on: retake starts only the assigned section; Writing shows "Words: n · minimum m" and no draft-save button',
  onRetake.calls.join(',') === 'start-writing'
    && await onRetake.page.getByRole('tab', { name: /Task 1.*Words: 6 · minimum 150/ }).isVisible()
    && await onRetake.page.getByRole('tab', { name: /Task 2.*Words: 0 · minimum 250/ }).isVisible()
    && await onRetake.page.getByRole('button', { name: /save/i }).count() === 0);
check('flag on: the Writing copy is bound to the account and sitting, with the acked text as base',
  await onRetake.page.evaluate(([owner, sitting]) => {
    const raw = localStorage.getItem(`exam-room:local-copy:mock:${owner}:${sitting}`);
    const copy = raw ? JSON.parse(raw) : null;
    return copy?.answers?.task1?.value === 'Server draft and two more words.' && copy.answers.task1.baseValue === 'Server draft'
      && !Object.keys(localStorage).some((key) => key.startsWith(`mock-writing:${sitting}:`));
  }, [USER_ID, SITTING_ID]));
await onRetake.page.getByRole('button', { name: 'Leave test' }).click();
await onRetake.page.getByRole('alertdialog').waitFor();
check('flag on: "Leave test" opens the frame box, with no Abandon and no browser dialog',
  await onRetake.page.getByRole('alertdialog').getByRole('button', { name: /Abandon/ }).count() === 0);
await onRetake.context.close();

// D-709: a phone held sideways scrolls the whole page, so the notice above the paper leaves the screen; the bar stays.
const onOffline = await fixturePage(browser, mockState({
  active_section: 'writing', section_time_left_seconds: 290, section_duration_seconds: 3600,
}), { examRoom: true, viewport: { width: 667, height: 375 } });
flagOnRuns.push(onOffline);
await onOffline.page.goto(`${BASE}/mock-exam?sitting=${SITTING_ID}`, { waitUntil: 'domcontentloaded' });
await onOffline.page.getByLabel('Answer for Task 1').waitFor();
const offlineBar = onOffline.page.locator('header').filter({ has: onOffline.page.getByRole('timer') });
const barFits = [];
for (const [width, height] of [[320, 640], [360, 740], [390, 844], [844, 390], [1280, 720], [667, 375]]) {
  await onOffline.page.setViewportSize({ width, height });
  await onOffline.page.getByLabel('Answer for Task 1').scrollIntoViewIfNeeded();
  for (const offline of [false, true]) {
    await onOffline.context.setOffline(offline);
    await offlineBar.getByText('Offline').waitFor({ state: offline ? 'visible' : 'detached' });
    barFits.push(await offlineBar.evaluate((bar, size) => {
      const clock = bar.querySelector('[role="timer"]').getBoundingClientRect();
      const label = [...bar.querySelectorAll('span')].find((node) => node.textContent === 'Offline')?.getBoundingClientRect();
      const inside = (box) => box.left >= 0 && box.right <= innerWidth && box.top >= 0 && box.bottom <= innerHeight;
      return { size, ok: document.documentElement.scrollWidth <= innerWidth && inside(clock) && (!label || inside(label)) };
    }, `${width}x${height}${offline ? ' offline' : ''}`));
  }
  await onOffline.context.setOffline(false);
}
check('flag on: "Offline" stays on the bar next to the clock while the page is scrolled to the answer, at every size',
  barFits.length === 12 && barFits.every((item) => item.ok), barFits.filter((item) => !item.ok).map((item) => item.size).join(', '));
await onOffline.context.close();

check('flag on: no window.confirm, alert or prompt (dialog events = 0)',
  flagOnRuns.every((run) => run.state.dialogs === 0), flagOnRuns.map((run) => run.state.dialogs).join(','));
check('flag on: no production egress or browser error',
  flagOnRuns.every((run) => run.egress.length === 0 && run.errors.length === 0),
  flagOnRuns.flatMap((run) => [...run.egress, ...run.errors])[0] || '');

check('fixture flows have no production egress or browser error',
  [waiting, retake, narrowWriting, darkWriting, staleRead, listening, collectedListening, collectedWriting, noLocalBackup, writing, forceCollected, pausedRetry, boundedFailure, pollRecovery]
    .every((run) => run.egress.length === 0 && run.errors.length === 0),
  [...waiting.egress, ...retake.egress, ...narrowWriting.egress, ...darkWriting.egress, ...staleRead.egress, ...listening.egress, ...collectedListening.egress, ...writing.egress,
    ...collectedWriting.egress, ...noLocalBackup.egress, ...forceCollected.egress, ...pausedRetry.egress, ...boundedFailure.egress, ...waiting.errors, ...retake.errors,
    ...staleRead.errors, ...listening.errors, ...collectedListening.errors, ...collectedWriting.errors, ...writing.errors, ...forceCollected.errors,
    ...noLocalBackup.errors, ...pausedRetry.errors, ...boundedFailure.errors, ...pollRecovery.egress, ...pollRecovery.errors][0] || '');
await boundedFailure.context.close();
await pollRecovery.context.close();
await writing.context.close();

await browser.close();
const failed = results.filter((result) => !result.ok);
console.log(`\n  ${results.length - failed.length}/${results.length} đạt`);
process.exit(failed.length ? 1 : 0);
