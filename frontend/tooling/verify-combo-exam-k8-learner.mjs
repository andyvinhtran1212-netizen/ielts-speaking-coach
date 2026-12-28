#!/usr/bin/env node
// Mục 1259 · D-1645 (CI Đợt 1) — ONE kept CI Playwright journey:
// K8 learner (short Listening 10Q + short Reading 13Q + Task 2 only) from
// /tests → /mock-exam (waiting → Task 2 writing → submitted) → /tests/mock/result.
// Fixture-backed: zero real backend/AI/DB, asserts PASS-only contracts.
import { chromium } from 'playwright';
import { existsSync } from 'node:fs';

import { storageKey } from './supabase-session.mjs';

const BASE = process.argv[2] || 'http://127.0.0.1:3125';
const SB = process.env.SUPABASE_URL || 'https://huwsmtubwulikhlmcirx.supabase.co';
const USER_ID = '00000000-0000-4000-8000-000000001259';
const SITTING_ID = 'sit-k8-sequential-ci';
const CODE = 'K8-COMBO';
const RELEASED_AT = '2026-12-28T03:00:00Z';

const LOCAL_CHROME_CANDIDATES = [
  '/Volumes/Kingston SSD/Code/_canh-gac/pw-browsers/chromium_headless_shell-1223/chrome-headless-shell-mac-arm64/chrome-headless-shell',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
];

async function launchBrowser() {
  try {
    return await chromium.launch({ headless: true });
  } catch (err) {
    for (const exe of LOCAL_CHROME_CANDIDATES) {
      if (existsSync(exe)) return chromium.launch({ headless: true, executablePath: exe });
    }
    throw err;
  }
}

const session = JSON.stringify({
  access_token: 'combo-k8-ci-token',
  refresh_token: 'combo-k8-ci-refresh',
  token_type: 'bearer',
  expires_in: 3600,
  expires_at: Math.floor(Date.now() / 1000) + 3600,
  user: { id: USER_ID, email: 'k8-learner@example.invalid', user_metadata: { full_name: 'Học viên K8' } },
});

const cors = {
  'access-control-allow-origin': BASE,
  'access-control-allow-methods': 'GET,POST,PATCH,OPTIONS',
  'access-control-allow-headers': 'authorization,content-type,x-request-id,apikey',
};
const jsonResp = (body, status = 200) => ({
  status, contentType: 'application/json', headers: cors, body: JSON.stringify(body),
});

function k8State(phase = 'waiting') {
  return {
    sitting: {
      id: SITTING_ID, mock_exam_id: 'exam-k8', user_id: USER_ID,
      status: phase === 'submitted' ? 'under_review' : phase === 'writing' ? 'lrw_in_progress' : 'registered',
      sealed: phase !== 'released',
      listening_attempt_id: null, reading_attempt_id: null,
      listening_submitted_at: phase === 'waiting' ? null : RELEASED_AT,
      reading_submitted_at: phase === 'waiting' ? null : RELEASED_AT,
      writing_submitted_at: phase === 'submitted' ? RELEASED_AT : null,
      writing_submission: {
        task1: { text: '', submitted_at: null },
        task2: { text: phase === 'submitted' ? 'Sample K8 Task 2 essay.' : '', submitted_at: phase === 'submitted' ? RELEASED_AT : null },
      },
    },
    exam: {
      listening_test_id: 'lt-k8', reading_test_code: 'RT-K8', reading_title: 'K8 Short Combo',
      writing_task1: null,
      writing_task2: {
        id: 'w-k8-t2', task_type: 'task2', title: 'Invented Essay',
        prompt_text: 'Discuss both views on invented transit.', prompt_image_url: null, prompt_image_lookup_failed: false,
      },
      writing_tasks_set: ['task2'],
      speaking_topic_set: {},
      total_minutes: 75, reading_minutes: 20, writing_minutes: 40, review_sla_days: 3,
    },
    exam_mode: 'sequential',
    assigned_skills: null,
    active_section: phase === 'writing' ? 'writing' : phase === 'submitted' ? 'done' : 'not_started',
    collected_section: null,
    section_time_left_seconds: phase === 'writing' ? 1800 : null,
    section_duration_seconds: phase === 'writing' ? 2400 : null,
    self_paced: null,
  };
}

const K8_RESULT = {
  sitting_id: SITTING_ID,
  final_bands: { writing: 6.5 },
  overall_min_skills: 4,
  banded_skill_count: 1,
  overall_ready: false,
  sitting_skills: ['listening', 'reading', 'writing'],
  is_assigned: true,
  assigned_skills: ['listening', 'reading', 'writing'],
  examiner_comment_vi: 'Nhận xét giả K8.',
  per_skill_notes: {},
  released_at: RELEASED_AT,
  listening_attempt_id: 'la-k8',
  reading_attempt_id: 'ra-k8',
  essay_task1_id: null,
  essay_task2_id: 'es-k8-2',
  writing_tasks: [
    { task: 'task2', label: 'Task 2', state: 'delivered', essay_id: 'es-k8-2', word_count: 260, min_words: 250 },
  ],
  lr_skills: [
    { skill: 'listening', state: 'no_band', score: 8, max: 10, self_check_count: 0 },
    { skill: 'reading', state: 'no_band', score: 9, max: 13, self_check_count: 0 },
  ],
  retest_flags: {},
};

const assert = (cond, msg) => { if (!cond) throw new Error(`K8 CI FAIL: ${msg}`); };

async function main() {
  const startedAt = Date.now();
  const browser = await launchBrowser();
  const errors = [];
  let phase = 'waiting';
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  await context.addInitScript(([key, value]) => {
    try { localStorage.setItem(key, value); localStorage.setItem('av-theme', 'light'); } catch (_) {}
    window.__AVER_SUPABASE_CLIENT__ = {
      auth: {
        getSession: async () => ({ data: { session: JSON.parse(value) }, error: null }),
        onAuthStateChange: () => ({ data: { subscription: { unsubscribe() {} } } }),
      },
    };
  }, [storageKey(SB), session]);
  const page = await context.newPage();
  const notFound = [];
  page.on('response', (r) => { if (r.status() >= 400) notFound.push(`${r.status()} ${r.url()}`); });
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  page.on('pageerror', (e) => errors.push(String(e)));
  await page.route('**/*', async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    if (req.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: cors });
    if (url.pathname === '/js/runtime-config.js') {
      return route.fulfill({
        status: 200,
        contentType: 'application/javascript',
        body: `window.__AVER_RUNTIME_CONFIG__ = ${JSON.stringify({
          environment: 'local', apiBase: BASE, supabaseUrl: SB, supabaseAnonKey: 'fake',
          examRoomSurfaces: ['mock'], fullTestMinViewportPx: 768,
        })};\n`,
      });
    }
    if (url.pathname === '/auth/check-active') return route.fulfill(jsonResp({ is_active: true, active: true, learner_v2_enabled: true }));
    if (url.pathname === '/auth/me') {
      return route.fulfill(jsonResp({
        id: USER_ID, email: 'k8-learner@example.invalid', full_name: 'Học viên K8', role: 'student',
        is_active: true, learner_v2_enabled: true,
        permissions: [],
        vocab_bank_enabled: false, d1_enabled: false, d3_enabled: false,
        flashcard_enabled: false, vocab_curated_enabled: false,
        timezone: 'Asia/Ho_Chi_Minh', weekly_goal: 3, notification_email: false,
        joined_at: '2026-01-01T00:00:00Z',
        stats: { total_sessions: 1, avg_band: 6.5, joined_at: '2026-01-01T00:00:00Z' },
      }));
    }
    if (url.pathname === '/api/student/tests') {
      return route.fulfill(jsonResp({
        assigned_exams: [{
          exam_id: 'exam-k8', title: 'K8 Short Combo', mode: 'live', state: 'open',
          opens_at: null, closes_at: null, skills: ['listening', 'reading', 'writing'],
          total_minutes: 75, has_sitting_in_progress: true, href: `/mock-exam?sitting=${SITTING_ID}`,
        }],
        results: [{
          id: SITTING_ID, kind: 'mock', title: 'K8 Short Combo', submitted_at: RELEASED_AT,
          state: 'released', band: null, correct: null, total: null, pending_skills: [],
          overall: null, href: `/mock/result?sitting=${SITTING_ID}`,
        }],
        results_next_cursor: null, degraded: [], credits: null,
      }));
    }
    if (url.pathname === '/api/mock-exams/my-sittings') {
      return route.fulfill(jsonResp({
        sittings: [{
          sitting_id: SITTING_ID, mock_exam_id: 'exam-k8', code: CODE, title: 'K8 Short Combo',
          status: 'released', released: true, overall: null, released_at: RELEASED_AT,
          overall_min_skills: 4, banded_skill_count: 1, overall_ready: false,
        }],
      }));
    }
    if (url.pathname === `/api/mock-exams/sittings/${SITTING_ID}`) return route.fulfill(jsonResp(k8State(phase)));
    if (url.pathname === `/api/mock-exams/sittings/${SITTING_ID}/result`) return route.fulfill(jsonResp(K8_RESULT));
    // /tests (v2) reads the credit notice; unmetered is the shape used while metering is off.
    if (url.pathname === '/sessions/full-test-credits') return route.fulfill(jsonResp({ metered: false }));
    if (url.pathname === '/api/me/credits/summary') return route.fulfill(jsonResp({ status: 'not_metered' }));
    if (url.pathname === '/api/analytics/events') return route.fulfill(jsonResp({ ok: true }));
    if (url.origin === new URL(BASE).origin) return route.continue();
    if (url.pathname.startsWith('/api/')) return route.fulfill(jsonResp({}));
    return route.abort();
  });

  // 1. /tests lists K8 exam and result link (scope assertions to K8 card, not standalone "Đề tự chọn").
  await page.goto(`${BASE}/tests`, { waitUntil: 'domcontentloaded' });
  await page.getByText('K8 Short Combo').first().waitFor({ timeout: 20000 });
  const k8CardText = await page.locator('article, li, section').filter({ hasText: 'K8 Short Combo' }).first().innerText();
  assert(!new URL(page.url()).pathname.startsWith('/login'), 'redirected to login on /tests');
  assert(!/\bSpeaking\b/i.test(k8CardText), `K8 card on /tests must not mention Speaking: ${k8CardText.slice(0, 260)}`);

  // 2. /mock-exam waiting room (no Speaking).
  await page.goto(`${BASE}/mock-exam?sitting=${SITTING_ID}`, { waitUntil: 'domcontentloaded' });
  await page.getByText('Waiting for the invigilator').waitFor({ timeout: 20000 });
  const waitText = await page.locator('main').innerText();
  assert(!/\bSpeaking\b/.test(waitText), `K8 waiting room must not mention Speaking: ${waitText.slice(0, 260)}`);

  // 3. /mock-exam active Writing section (Section 3 of 3, Task 2 only — no Task 1).
  phase = 'writing';
  await page.goto(`${BASE}/mock-exam?sitting=${SITTING_ID}`, { waitUntil: 'domcontentloaded' });
  await page.getByText('Section 3 of 3: Writing').waitFor({ timeout: 20000 });
  const writeText = await page.locator('main').innerText();
  assert(/\bTask 2\b/.test(writeText), 'K8 writing room must show Task 2');
  assert(!/\bTask 1\b/.test(writeText), `K8 writing room must not show Task 1: ${writeText.slice(0, 260)}`);

  // 4. /mock-exam submitted screen.
  phase = 'submitted';
  await page.goto(`${BASE}/mock-exam?sitting=${SITTING_ID}`, { waitUntil: 'domcontentloaded' });
  await page.getByText('Test collected').waitFor({ timeout: 20000 });

  // 5. /tests/mock/result slip: exact short counts (8/10, 9/13), no "/40", no Task 1, no Overall.
  await page.goto(`${BASE}/tests/mock/result?sitting=${SITTING_ID}`, { waitUntil: 'domcontentloaded' });
  await page.getByText('Kết quả từng kỹ năng').waitFor({ timeout: 20000 }).catch(async (e) => {
    const snap = await page.evaluate(() => (document.body?.innerText || '').slice(0, 600)).catch(() => '');
    throw new Error(`${e.message}\nURL=${page.url()}\nERRORS=${errors.join(' | ')}\nBODY=${snap}`);
  });
  const resText = await page.locator('main').innerText();
  assert(resText.includes('8/10'), `K8 result must show Listening 8/10: ${resText.slice(0, 300)}`);
  assert(resText.includes('9/13'), `K8 result must show Reading 9/13: ${resText.slice(0, 300)}`);
  assert(!/\/\s*40\b/.test(resText), `K8 result must not show /40: ${resText.slice(0, 300)}`);
  assert(!/\bTask 1\b/.test(resText), `K8 result must not mention Task 1: ${resText.slice(0, 300)}`);
  assert(await page.locator('[data-testid="overall"]').count() === 0, 'K8 result must not show Overall');
  assert(errors.length === 0, `unexpected console/page errors: ${errors.join(' | ')} :: 404s=${notFound.join(' | ')}`);

  await browser.close();
  const elapsedSec = ((Date.now() - startedAt) / 1000).toFixed(2);
  console.log(`✓ K8 learner CI journey PASS in ${elapsedSec}s`);
}

main().catch((e) => { console.error(e); process.exit(1); });
