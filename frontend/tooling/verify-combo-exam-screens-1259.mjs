#!/usr/bin/env node
// Mục 1259 · D-1645 (Đợt 1) — COMBO-EXAM-SCREENS-MATRIX-1 (learner screens).
// Fixture-backed Chromium sweep across K1–K13 × (sequential, retake) × (legacy, v2).
// Shapes match frontend/types/api.d.ts and backend routers/mock_exams.py +
// services/mock_exam_service.py + services/student_tests.py verbatim.
// Zero product edits, zero real backend/AI/DB, zero commits of red tests.
import { chromium } from 'playwright';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { storageKey } from './supabase-session.mjs';

const BASE = process.argv[2] || 'http://127.0.0.1:3125';
const OUT_DIR = process.env.COMBO_1259_OUT_DIR || '/Volumes/Kingston SSD/Code/_xuong-tmp/1259-screenshots';
const RESULTS_JSON = process.env.COMBO_1259_JSON || '/Volumes/Kingston SSD/Code/_xuong-tmp/1259-results.json';
const SB = process.env.SUPABASE_URL || 'https://huwsmtubwulikhlmcirx.supabase.co';
const USER_ID = '00000000-0000-4000-8000-000000001259';
const FAKE_NAME = 'Học viên Giả 1259';
const FAKE_EMAIL = 'hv1259@example.invalid';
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
  access_token: 'combo-1259-fake-token',
  refresh_token: 'combo-1259-fake-refresh',
  token_type: 'bearer',
  expires_in: 3600,
  expires_at: Math.floor(Date.now() / 1000) + 3600,
  user: { id: USER_ID, email: FAKE_EMAIL, user_metadata: { full_name: FAKE_NAME } },
});

const cors = {
  'access-control-allow-origin': BASE,
  'access-control-allow-methods': 'GET,POST,PATCH,DELETE,OPTIONS',
  'access-control-allow-headers': 'authorization,content-type,x-request-id,apikey',
};
const jsonResp = (body, status = 200) => ({
  status,
  contentType: 'application/json',
  headers: cors,
  body: JSON.stringify(body),
});

const TASK1_AC = {
  id: 'w-t1-ac', task_type: 'task1_academic', title: 'Invented Chart',
  prompt_text: 'Summarise the invented chart data.', prompt_image_url: null, prompt_image_lookup_failed: false,
};
const TASK1_AC_B = {
  id: 'w-t1-ac-b', task_type: 'task1_academic', title: 'Invented Process',
  prompt_text: 'Describe the invented diagram.', prompt_image_url: null, prompt_image_lookup_failed: false,
};
const TASK1_GT = {
  id: 'w-t1-gt', task_type: 'task1_general', title: 'Invented Letter',
  prompt_text: 'Write a letter to your invented landlord.', prompt_image_url: null, prompt_image_lookup_failed: false,
};
const TASK2 = {
  id: 'w-t2', task_type: 'task2', title: 'Invented Essay',
  prompt_text: 'Discuss both views on invented transit.', prompt_image_url: null, prompt_image_lookup_failed: false,
};

// K1–K13 exactly per Mục 1258 / 1259.
const EXAMS = [
  { id: 'K1', title: 'K1 Full LRW', l: 40, r: 40, wSet: ['task1', 'task2'], t1: TASK1_AC, t2: TASK2, sp: false, min: 150 },
  { id: 'K2', title: 'K2 Short Listening', l: 10, r: 0, wSet: [], t1: null, t2: null, sp: false, min: 15 },
  { id: 'K3', title: 'K3 Short Reading', l: 0, r: 13, wSet: [], t1: null, t2: null, sp: false, min: 20 },
  { id: 'K4', title: 'K4 Task2 in slot1', l: 0, r: 0, wSet: ['task1'], t1: TASK2, t2: null, sp: false, min: 40 },
  { id: 'K5', title: 'K5 Task2 in slot2', l: 0, r: 0, wSet: ['task2'], t1: null, t2: TASK2, sp: false, min: 40 },
  { id: 'K6', title: 'K6 Two Task1', l: 0, r: 0, wSet: ['task1', 'task2'], t1: TASK1_AC, t2: TASK1_AC_B, sp: false, min: 40 },
  { id: 'K7', title: 'K7 Task2+Task1 swapped', l: 0, r: 0, wSet: ['task1', 'task2'], t1: TASK2, t2: TASK1_AC, sp: false, min: 60 },
  { id: 'K8', title: 'K8 L10 R13 Task2', l: 10, r: 13, wSet: ['task2'], t1: null, t2: TASK2, sp: false, min: 75 },
  { id: 'K9', title: 'K9 R13 Task1', l: 0, r: 13, wSet: ['task1'], t1: TASK1_AC, t2: null, sp: false, min: 40 },
  { id: 'K10', title: 'K10 L40 R40 no Writing', l: 40, r: 40, wSet: [], t1: null, t2: null, sp: false, min: 90 },
  { id: 'K11', title: 'K11 Writing T1+T2', l: 0, r: 0, wSet: ['task1', 'task2'], t1: TASK1_AC, t2: TASK2, sp: false, min: 60 },
  { id: 'K12', title: 'K12 Writing T1 General', l: 0, r: 0, wSet: ['task1'], t1: TASK1_GT, t2: null, sp: false, min: 20 },
  { id: 'K13', title: 'K13 Full LRWS', l: 40, r: 40, wSet: ['task1', 'task2'], t1: TASK1_AC, t2: TASK2, sp: true, min: 165 },
];

function examSkills(ex) {
  const s = [];
  if (ex.l > 0) s.push('listening');
  if (ex.r > 0) s.push('reading');
  if (ex.wSet.length > 0) s.push('writing');
  if (ex.sp) s.push('speaking');
  return s;
}

function examLrwSkills(ex) {
  return examSkills(ex).filter((s) => s !== 'speaking');
}

function buildStatePayload(ex, mode, { phase = 'waiting', activeSection = 'not_started' } = {}) {
  const sittingId = `sit-${ex.id.toLowerCase()}-${mode}`;
  const lrw = examLrwSkills(ex);
  const all = examSkills(ex);
  const status = phase === 'submitted'
    ? (ex.sp ? 'speaking_pending' : 'under_review')
    : phase === 'active'
      ? 'lrw_in_progress'
      : 'registered';
  const sub = {
    task1: { text: '', submitted_at: null },
    task2: { text: '', submitted_at: null },
  };
  return {
    sitting: {
      id: sittingId,
      mock_exam_id: `exam-${ex.id.toLowerCase()}`,
      user_id: USER_ID,
      status,
      sealed: true,
      listening_attempt_id: phase === 'active' && activeSection === 'listening' ? `la-${ex.id}` : null,
      reading_attempt_id: phase === 'active' && activeSection === 'reading' ? `ra-${ex.id}` : null,
      listening_submitted_at: phase === 'submitted' && ex.l > 0 ? RELEASED_AT : null,
      reading_submitted_at: phase === 'submitted' && ex.r > 0 ? RELEASED_AT : null,
      writing_submitted_at: phase === 'submitted' && ex.wSet.length > 0 ? RELEASED_AT : null,
      writing_submission: sub,
    },
    exam: {
      listening_test_id: ex.l > 0 ? `lt-${ex.id}` : null,
      reading_test_code: ex.r > 0 ? `RT-${ex.id}` : null,
      reading_title: ex.title,
      writing_task1: ex.t1,
      writing_task2: ex.t2,
      writing_tasks_set: ex.wSet,
      speaking_topic_set: ex.sp ? { part1: ['Work'] } : {},
      total_minutes: ex.min,
      reading_minutes: ex.r === 13 ? 20 : 60,
      writing_minutes: ex.wSet.length === 1 ? 40 : 60,
      review_sla_days: 3,
    },
    exam_mode: mode,
    assigned_skills: mode === 'retake' ? all : null,
    active_section: phase === 'submitted' ? 'done' : activeSection,
    collected_section: null,
    section_time_left_seconds: phase === 'active' ? 1800 : null,
    section_duration_seconds: phase === 'active' ? 2400 : null,
    self_paced: null,
  };
}

function buildResultPayload(ex, mode) {
  const skills = examSkills(ex);
  const final_bands = {};
  const lr_skills = [];
  if (ex.l > 0) {
    if (ex.l === 40) {
      final_bands.listening = 7.0;
      lr_skills.push({ skill: 'listening', state: 'scored', score: 30, max: 40, self_check_count: 0 });
    } else {
      lr_skills.push({ skill: 'listening', state: 'no_band', score: 8, max: ex.l, self_check_count: 0 });
    }
  }
  if (ex.r > 0) {
    if (ex.r === 40) {
      final_bands.reading = 6.5;
      lr_skills.push({ skill: 'reading', state: 'scored', score: 27, max: 40, self_check_count: 0 });
    } else {
      lr_skills.push({ skill: 'reading', state: 'no_band', score: 9, max: ex.r, self_check_count: 0 });
    }
  }
  const writing_tasks = [];
  if (ex.wSet.length > 0) {
    final_bands.writing = ex.wSet.length === 2 ? 6.5 : null;
    if (ex.wSet.includes('task1')) {
      const kind = ex.t1?.task_type?.startsWith('task1') ? 'Task 1' : 'Task 2';
      const label = ex.wSet.length === 2 && ex.t2 && ex.t1.task_type.startsWith('task1') && ex.t2.task_type.startsWith('task1')
        ? 'Task 1A'
        : kind;
      writing_tasks.push({
        task: 'task1', label, state: 'delivered', essay_id: `es-${ex.id}-1`,
        word_count: 180, min_words: kind === 'Task 1' ? 150 : 250,
      });
    }
    if (ex.wSet.includes('task2')) {
      const kind = ex.t2?.task_type?.startsWith('task1') ? 'Task 1' : 'Task 2';
      const label = ex.wSet.length === 2 && ex.t1 && ex.t1.task_type.startsWith('task1') && ex.t2.task_type.startsWith('task1')
        ? 'Task 1B'
        : kind;
      writing_tasks.push({
        task: 'task2', label, state: 'delivered', essay_id: `es-${ex.id}-2`,
        word_count: 260, min_words: kind === 'Task 1' ? 150 : 250,
      });
    }
  }
  if (ex.sp) final_bands.speaking = 6.0;
  const bandedCount = Object.values(final_bands).filter((v) => typeof v === 'number').length;
  const overallReady = ex.id === 'K13' && bandedCount === 4;
  if (overallReady) final_bands.overall = 6.5;
  return {
    sitting_id: `sit-${ex.id.toLowerCase()}-${mode}`,
    final_bands,
    overall_min_skills: 4,
    banded_skill_count: bandedCount,
    overall_ready: overallReady,
    sitting_skills: skills,
    is_assigned: true,
    assigned_skills: skills,
    examiner_comment_vi: `Nhận xét giả cho ${ex.id}.`,
    per_skill_notes: ex.sp ? { speaking: { overall: 6.0 } } : {},
    released_at: RELEASED_AT,
    listening_attempt_id: ex.l > 0 ? `la-${ex.id}` : null,
    reading_attempt_id: ex.r > 0 ? `ra-${ex.id}` : null,
    essay_task1_id: writing_tasks.find((t) => t.task === 'task1')?.essay_id || null,
    essay_task2_id: writing_tasks.find((t) => t.task === 'task2')?.essay_id || null,
    writing_tasks,
    lr_skills,
    retest_flags: {},
  };
}

function buildSittingSummary(ex, mode) {
  const res = buildResultPayload(ex, mode);
  return {
    sitting_id: res.sitting_id,
    mock_exam_id: `exam-${ex.id.toLowerCase()}`,
    code: ex.id,
    title: ex.title,
    status: 'released',
    released: true,
    overall: res.final_bands.overall ?? null,
    released_at: RELEASED_AT,
    overall_min_skills: res.overall_min_skills,
    banded_skill_count: res.banded_skill_count,
    overall_ready: res.overall_ready,
  };
}

function buildTestsPayload(ex, mode) {
  const skills = examSkills(ex);
  return {
    assigned_exams: [{
      exam_id: `exam-${ex.id.toLowerCase()}`,
      title: ex.title,
      mode: mode === 'retake' ? 'self_paced' : 'live',
      state: 'open',
      opens_at: null,
      closes_at: null,
      skills,
      total_minutes: ex.min,
      has_sitting_in_progress: false,
      href: `/mock-exam?code=${ex.id}`,
    }],
    results: [{
      id: `sit-${ex.id.toLowerCase()}-${mode}`,
      kind: 'mock',
      title: ex.title,
      submitted_at: RELEASED_AT,
      state: 'released',
      band: null,
      correct: null,
      total: null,
      pending_skills: [],
      overall: ex.id === 'K13' ? 6.5 : null,
      href: `/mock/result?sitting=sit-${ex.id.toLowerCase()}-${mode}`,
    }],
    results_next_cursor: null,
    degraded: [],
    credits: null,
  };
}

function buildTodayPayload(ex) {
  return {
    student: { name: FAKE_NAME },
    state: 'learning',
    has_class: true,
    banner: null,
    next_lesson: null,
    completed_course: null,
    assigned: [],
    assigned_due_soon: 0,
    assigned_due_later: 0,
    assigned_overdue_old: 0,
    resume: [],
    access: [],
    credits: { total: 2, by_kind: { online: 2, class: 0 } },
    orders_open: [],
    goal: { target_band: 7.0, weeks_left: 4 },
    new_results: [],
    new_results_cursor: null,
    repeat_error: null,
    returning: null,
    trial_today_left: null,
    mock_exams: [{ title: ex.title, href: `/mock-exam?code=${ex.id}`, state: 'open', closes_at: null }],
    degraded: [],
  };
}

function buildSkillHubPayload(skill, ex) {
  const count = skill === 'listening' ? ex.l : ex.r;
  const done = count > 0 ? 1 : 0;
  return {
    skill,
    credits: null,
    resume: [],
    starter: null,
    suggestions: [],
    catalog: [{ group: skill, label: skill === 'listening' ? 'Nghe' : 'Đọc', count: 1, done, href: `/${skill}` }],
    catalog_href: `/${skill}`,
    history: count > 0 ? [{
      submitted_at: RELEASED_AT,
      title: ex.title,
      kind: 'full_test',
      source: 'auto',
      result: {
        band: count === 40 ? 6.5 : null,
        correct: count === 40 ? 28 : Math.min(8, count),
        total: count,
        pending: false,
        state: null,
      },
      href: `/${skill}`,
    }] : [],
    history_href: `/${skill}`,
    access: { blocked: false },
    degraded: [],
  };
}

// A cell only counts as measured when the screen under test really rendered:
// a redirect, an empty page or a load-error card must never read as "Đạt".
const SCREEN_MARKER = {
  'phone-block': /Full tests cannot be taken on a phone/,
  'mock-waiting-sequential': /Waiting for the invigilator to start the test|Đang chờ giám thị bắt đầu bài thi/i,
  'mock-waiting-retake': /Select a section to start|Chọn một phần để bắt đầu/i,
  'mock-writing': /minimum \d+/,
  'mock-submitted': /Test collected|Complete the three-part Speaking/,
  // The page heading is static; only a loaded result carries its release time.
  result: /Kết quả bài thi thử của bạn[\s\S]*Công bố lúc/,
  progress: /Bạn đã làm được gì/,
};

function checkTextRules({ text, ex, screen, mode, viewport }) {
  const issues = [];
  const markerKey = screen === 'mock-waiting' ? `mock-waiting-${mode}` : screen;
  const marker = SCREEN_MARKER[markerKey] || null;
  if (marker ? !marker.test(text) : !text.includes(ex.title)) issues.push(`CHƯA ĐO: ${screen} did not render`);
  if (screen === 'progress' && ex.id === 'K13' && !text.includes(ex.title)) issues.push(`CHƯA ĐO: progress missing mock overall for ${ex.title}`);
  if (/Chưa tải được/.test(text)) issues.push(`CHƯA ĐO: ${screen} shows a load error (fixture missing)`);
  const skills = examSkills(ex);
  // Check forbidden "/40" when exam has short Listening or Reading.
  if (((ex.l > 0 && ex.l < 40) || (ex.r > 0 && ex.r < 40)) && /\/\s*40\b/.test(text)) {
    issues.push('Shows "/40" on short exam');
  }
  // Check "4 kỹ năng" on non-4-skill exams (ignore the accurate IELTS rule explanation sentence).
  if (skills.length < 4 && !/Overall cần đủ bốn kỹ năng/i.test(text) && /\b(4|bốn)\s+kỹ năng\b/i.test(text)) {
    issues.push(`Says "4/bốn kỹ năng" on ${skills.length}-skill exam`);
  }
  // Check unowned Writing Task mentions on writing/result screens.
  if (screen.startsWith('mock-writing') || screen.startsWith('result')) {
    if (ex.wSet.length === 0 && /\bTask\s*[12]/i.test(text)) {
      issues.push('Mentions Task 1/2 when exam has no Writing');
    }
    if (ex.id === 'K4' || ex.id === 'K5' || ex.id === 'K8') {
      if (/\bTask\s*1\b/i.test(text)) issues.push('Mentions Task 1 on Task-2-only exam');
    }
    if (ex.id === 'K6' || ex.id === 'K9' || ex.id === 'K12') {
      if (/\bTask\s*2\b/i.test(text)) issues.push('Mentions Task 2 on Task-1-only exam');
    }
  }
  // Check unowned skill mentions in mock-exam phone block or waiting/writing room.
  if (screen === 'phone-block') {
    for (const [k, re] of [['listening', /\blistening|nghe\b/i], ['reading', /\breading|đọc\b/i], ['writing', /\bwriting|viết\b/i], ['speaking', /\bspeaking|nói\b/i]]) {
      if (!skills.includes(k) && re.test(text)) issues.push(`Phone block mentions unowned skill: ${k}`);
    }
  }
  if (screen === 'mock-waiting' || screen === 'mock-writing' || screen === 'mock-submitted') {
    const cleaned = text.replace(ex.title, '');
    for (const [k, re] of [['listening', /\bListening\b/], ['reading', /\bReading\b/], ['writing', /\bWriting\b/], ['speaking', /\bSpeaking\b/]]) {
      if (!skills.includes(k) && re.test(cleaned)) issues.push(`Mock room mentions unowned skill: ${k}`);
    }
  }
  // Check "Section X of Y" matches exam LRW count.
  if (screen === 'mock-writing') {
    const m = text.match(/Section\s+(\d+)\s+of\s+(\d+)/i);
    const lrw = examLrwSkills(ex);
    if (m && Number(m[2]) !== lrw.length) {
      issues.push(`Wrong section denominator: "${m[0]}" expected ${lrw.length}`);
    }
  }
  return issues;
}

async function setupPage(browser, { v2, viewport, routes }) {
  const context = await browser.newContext({ viewport });
  await context.addInitScript(([key, value, isV2]) => {
    try {
      localStorage.setItem(key, value);
      localStorage.setItem('av-theme', 'light');
    } catch (_) {}
    window.__AVER_SUPABASE_CLIENT__ = {
      auth: {
        getSession: async () => ({ data: { session: JSON.parse(value) }, error: null }),
        onAuthStateChange: () => ({ data: { subscription: { unsubscribe() {} } } }),
      },
    };
    window.__COMBO_1259_V2__ = isV2;
  }, [storageKey(SB), session, v2]);
  const page = await context.newPage();
  const consoleErrors = [];
  const httpErrors = [];
  page.on('response', (r) => { if (r.status() >= 400) httpErrors.push(`${r.status()} ${new URL(r.url()).pathname}`); });
  page.on('console', (m) => { if (m.type() === 'error') consoleErrors.push(m.text()); });
  page.on('pageerror', (e) => consoleErrors.push(String(e)));

  await page.route('**/*', async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    if (req.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: cors });
    if (url.pathname === '/js/runtime-config.js') {
      const surfaces = v2 ? ['mock'] : [];
      const body = `window.__AVER_RUNTIME_CONFIG__ = ${JSON.stringify({
        environment: 'local', apiBase: BASE, supabaseUrl: SB, supabaseAnonKey: 'fake',
        examRoomSurfaces: surfaces, fullTestMinViewportPx: 768,
      })};\n`;
      return route.fulfill({ status: 200, contentType: 'application/javascript', body });
    }
    if (url.pathname === '/auth/check-active') {
      return route.fulfill(jsonResp({ is_active: true, active: true, learner_v2_enabled: v2 }));
    }
    if (url.pathname === '/auth/me') {
      return route.fulfill(jsonResp({
        id: USER_ID, email: FAKE_EMAIL, full_name: FAKE_NAME, display_name: FAKE_NAME, avatar_url: null,
        role: 'student', is_active: true, onboarding_completed: true, learner_v2_enabled: v2,
        target_band: 7.0, exam_date: null, self_level: null, preferred_topics: [],
        permissions: [],
        vocab_bank_enabled: false, d1_enabled: false, d3_enabled: false,
        flashcard_enabled: false, vocab_curated_enabled: false,
        timezone: 'Asia/Ho_Chi_Minh', weekly_goal: 3, notification_email: false,
        joined_at: '2026-01-01T00:00:00Z',
        stats: { total_sessions: 1, avg_band: 6.5, joined_at: '2026-01-01T00:00:00Z' },
      }));
    }
    if (url.pathname === '/api/student/permissions') {
      return route.fulfill(jsonResp({ permissions: [], learner_v2_enabled: v2 }));
    }
    if (url.pathname === '/api/student/home-summary') {
      return route.fulfill(jsonResp({ recent: [], stats: {}, learner_v2_enabled: v2 }));
    }
    if (url.pathname === '/api/me/courses') return route.fulfill(jsonResp({ courses: [] }));
    if (url.pathname === '/api/class/me') return route.fulfill(jsonResp({ enrolled: false, classes: [] }));
    if (url.pathname === '/api/me/credits/summary') return route.fulfill(jsonResp({ status: 'not_metered' }));
    if (url.pathname === '/sessions/full-test-credits') return route.fulfill(jsonResp({ metered: false }));
    if (url.pathname === '/api/analytics/events') return route.fulfill(jsonResp({ ok: true }));
    const custom = routes(url, req);
    if (custom) return route.fulfill(custom);
    if (url.origin === new URL(BASE).origin) return route.continue();
    if (url.pathname.startsWith('/api/')) return route.fulfill(jsonResp({}));
    return route.abort();
  });

  return { context, page, consoleErrors, httpErrors };
}

async function waitSettle(page) {
  await page.waitForLoadState('domcontentloaded');
  await page.waitForTimeout(800);
  for (let i = 0; i < 25; i += 1) {
    const busy = await page.evaluate(() => {
      const txt = (document.body?.innerText || '').trim();
      if (!txt) return true;
      return /Đang tải\.\.\.|Đang tải bài thi|Đang tải tiến độ|Đang tải mục tiêu|Đang mở Hôm nay|Đang mở Thi thử|Loading the test/i.test(txt);
    }).catch(() => false);
    if (!busy) break;
    await page.waitForTimeout(350);
  }
}

async function measureCell(browser, { ex, mode, v2, screen, urlPath, viewport, routes }) {
  const { context, page, consoleErrors, httpErrors } = await setupPage(browser, { v2, viewport, routes });
  try {
    await page.goto(`${BASE}${urlPath}`, { waitUntil: 'domcontentloaded', timeout: 30000 });
    await waitSettle(page);
    const finalUrl = page.url();
    const readMetrics = () => page.evaluate(({ examTitle, screenName }) => {
      const scopeEl = screenName === 'tests'
        ? Array.from(document.querySelectorAll('article, li, section')).find((el) => (el.textContent || '').includes(examTitle))
        : screenName === 'home'
          ? document.querySelector('.mock-result-tile') || document.querySelector('#mock-hub-grid') || document.querySelector('main')
          : document.querySelector('main');
      return {
        text: (scopeEl || document.querySelector('main') || document.body)?.innerText || '',
        scrollWidth: document.documentElement.scrollWidth,
        innerWidth: window.innerWidth,
      };
    }, { examTitle: ex.title, screenName: screen });
    let metrics = await readMetrics();
    let textIssues = checkTextRules({ text: metrics.text, ex, screen, mode, viewport });
    // A slow machine paints late: give the screen up to 10 more seconds before "CHƯA ĐO".
    for (let i = 0; i < 20 && textIssues.some((issue) => issue.startsWith('CHƯA ĐO:')); i += 1) {
      await page.waitForTimeout(500);
      metrics = await readMetrics();
      textIssues = checkTextRules({ text: metrics.text, ex, screen, mode, viewport });
    }
    const issues = [];
    if (new URL(finalUrl).pathname === '/login') issues.push('Redirected to /login');
    if (viewport.width === 390 && metrics.scrollWidth > metrics.innerWidth + 1) {
      issues.push(`Horizontal overflow: ${metrics.scrollWidth} > ${metrics.innerWidth}`);
    }
    if (consoleErrors.length) {
      issues.push(`Console/page errors (${consoleErrors.length}): ${consoleErrors[0].slice(0, 120)}${httpErrors.length ? ` [${httpErrors.join(', ')}]` : ''}`);
    }
    issues.push(...textIssues);

    let shot = '';
    if (issues.length) {
      mkdirSync(OUT_DIR, { recursive: true });
      shot = `${ex.id}-${mode}-${v2 ? 'v2' : 'legacy'}-${screen}-${viewport.width}.png`;
      await page.screenshot({ path: path.join(OUT_DIR, shot), fullPage: true }).catch(() => {});
    }
    return {
      exam: ex.id, mode, tree: v2 ? 'v2' : 'legacy', screen, width: viewport.width,
      status: issues.length ? (issues.every((i) => i.startsWith('CHƯA ĐO:')) ? 'CHƯA ĐO' : 'LỖI') : 'Đạt',
      issues, shot,
      excerpt: issues.length ? metrics.text.replace(/\s+/g, ' ').slice(0, 220) : '',
    };
  } catch (err) {
    return {
      exam: ex.id, mode, tree: v2 ? 'v2' : 'legacy', screen, width: viewport.width,
      status: 'LỖI', issues: [String(err).slice(0, 180)], shot: '',
    };
  } finally {
    await context.close();
  }
}

async function main() {
  const browser = await launchBrowser();
  const rows = [];
  const onlyIdsArg = process.argv.find((a) => a.startsWith('--ids='))?.slice(6);
  const onlyScreensArg = process.argv.find((a) => a.startsWith('--screens='))?.slice(10);
  const outArg = process.argv.find((a) => a.startsWith('--out='))?.slice(6);
  const onlyIds = (onlyIdsArg || process.env.COMBO_1259_IDS) ? new Set((onlyIdsArg || process.env.COMBO_1259_IDS).split(',')) : null;
  const onlyScreens = (onlyScreensArg || process.env.COMBO_1259_SCREENS) ? new Set((onlyScreensArg || process.env.COMBO_1259_SCREENS).split(',')) : null;
  const outJsonPath = outArg || RESULTS_JSON;
  const want = (s) => !onlyScreens || onlyScreens.has(s);
  const targets = onlyIds ? EXAMS.filter((e) => onlyIds.has(e.id)) : EXAMS;

  for (const ex of targets) {
    for (const mode of ['sequential', 'retake']) {
      const sittingId = `sit-${ex.id.toLowerCase()}-${mode}`;
      const makeRoutes = ({ phase = 'waiting', activeSection = 'not_started' } = {}) => (url) => {
        if (url.pathname === '/api/student/tests') return jsonResp(buildTestsPayload(ex, mode));
        if (url.pathname === '/api/student/today') return jsonResp(buildTodayPayload(ex));
        if (url.pathname === '/sessions/stats') {
          return jsonResp({ summary: { attempts_count: ex.sp ? 1 : 0, latest_band: ex.sp ? 6.0 : null } });
        }
        if (url.pathname === '/api/writing/my-essays') {
          return jsonResp({
            essays: ex.wSet.length ? [{
              id: `es-${ex.id.toLowerCase()}`,
              task_type: ex.wSet.includes('task2') ? 'task2' : 'task1_academic',
              status: 'delivered',
              overall_band_score: 6.5,
              created_at: RELEASED_AT,
            }] : [],
          });
        }
        if (url.pathname === '/api/student/skill-hub') {
          const skill = url.searchParams.get('skill') === 'reading' ? 'reading' : 'listening';
          return jsonResp(buildSkillHubPayload(skill, ex));
        }
        if (url.pathname === '/api/quiz/progress') {
          return jsonResp({ totals: { sessions: 0 }, recent_sessions: [] });
        }
        if (url.pathname === '/api/mock-exams') return jsonResp({ exams: [] });
        if (url.pathname === '/api/mock-exams/my-sittings') {
          return jsonResp({ sittings: [buildSittingSummary(ex, mode)] });
        }
        if (url.pathname === `/api/mock-exams/${ex.id}/sittings`) {
          return jsonResp(buildStatePayload(ex, mode, { phase, activeSection }));
        }
        if (url.pathname === `/api/mock-exams/sittings/${sittingId}`) {
          return jsonResp(buildStatePayload(ex, mode, { phase, activeSection }));
        }
        if (url.pathname === `/api/mock-exams/sittings/${sittingId}/result`) {
          return jsonResp(buildResultPayload(ex, mode));
        }
        return null;
      };

      // /tests (legacy + v2, 390 + 1280)
      if (want('tests')) {
        for (const v2 of [false, true]) {
          for (const w of [390, 1280]) {
            rows.push(await measureCell(browser, {
              ex, mode, v2, screen: 'tests', urlPath: '/tests', viewport: { width: w, height: 844 }, routes: makeRoutes(),
            }));
          }
        }
      }
      // /mock-exam phone block (390, v2 once per exam/mode)
      if (want('phone-block')) {
        rows.push(await measureCell(browser, {
          ex, mode, v2: true, screen: 'phone-block', urlPath: `/mock-exam?code=${ex.id}`, viewport: { width: 390, height: 844 }, routes: makeRoutes(),
        }));
      }
      // /mock-exam waiting & submitted (768 & 1280, v2)
      for (const w of [768, 1280]) {
        if (want('mock-waiting')) {
          rows.push(await measureCell(browser, {
            ex, mode, v2: true, screen: 'mock-waiting', urlPath: `/mock-exam?sitting=${sittingId}`, viewport: { width: w, height: 900 },
            routes: makeRoutes({ phase: 'waiting', activeSection: 'not_started' }),
          }));
        }
        if (want('mock-submitted')) {
          rows.push(await measureCell(browser, {
            ex, mode, v2: true, screen: 'mock-submitted', urlPath: `/mock-exam?sitting=${sittingId}`, viewport: { width: w, height: 900 },
            routes: makeRoutes({ phase: 'submitted', activeSection: 'done' }),
          }));
        }
        if (want('mock-writing') && ex.wSet.length > 0) {
          rows.push(await measureCell(browser, {
            ex, mode, v2: true, screen: 'mock-writing', urlPath: `/mock-exam?sitting=${sittingId}`, viewport: { width: w, height: 900 },
            routes: makeRoutes({ phase: 'active', activeSection: 'writing' }),
          }));
        }
      }
      // /tests/mock/result (legacy + v2, 390 + 1280)
      if (want('result')) {
        for (const v2 of [false, true]) {
          for (const w of [390, 1280]) {
            rows.push(await measureCell(browser, {
              ex, mode, v2, screen: 'result', urlPath: `/tests/mock/result?sitting=${sittingId}`, viewport: { width: w, height: 900 }, routes: makeRoutes(),
            }));
          }
        }
      }
      // /home (legacy + v2, 390 + 1280) and /progress (v2, 390 + 1280)
      if (want('home')) {
        for (const v2 of [false, true]) {
          for (const w of [390, 1280]) {
            rows.push(await measureCell(browser, {
              ex, mode, v2, screen: 'home', urlPath: '/home', viewport: { width: w, height: 900 }, routes: makeRoutes(),
            }));
          }
        }
      }
      if (want('progress')) {
        for (const w of [390, 1280]) {
          rows.push(await measureCell(browser, {
            ex, mode, v2: true, screen: 'progress', urlPath: '/progress', viewport: { width: w, height: 900 }, routes: makeRoutes(),
          }));
        }
      }
    }
  }

  await browser.close();
  writeFileSync(outJsonPath, JSON.stringify({ base: BASE, count: rows.length, rows }, null, 2));
  const passed = rows.filter((r) => r.status === 'Đạt').length;
  const unmeasured = rows.filter((r) => r.status === 'CHƯA ĐO').length;
  const fails = rows.filter((r) => r.status === 'LỖI').length;
  console.log(`COMBO_1259 DONE: ${rows.length} cells, ${passed} Đạt, ${fails} LỖI, ${unmeasured} CHƯA ĐO -> ${outJsonPath}`);
}

main().catch((e) => { console.error(e); process.exit(1); });
