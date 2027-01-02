#!/usr/bin/env node
// Mục 1259 · D-1645 (Đợt 2) — COMBO-EXAM-SCREENS-MATRIX-1 (staff/admin screens, 1280px).
// Fixture-backed Chromium sweep across K1–K13 × (sequential, retake) on:
//   - /admin/mock-exams
//   - /admin/mock-tests
//   - /admin/mock-live
//   - /admin/mock-pacing
//   - /admin/mock-reviews (roster + detail)
//   - /admin/mock-reviews/report (print slip)
// Shapes match frontend/types/api.d.ts and existing verify-admin-mock-*.mjs harnesses.
// Zero product edits, zero real backend/AI/DB, zero commits of red tests.
import { chromium } from 'playwright';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { storageKey } from './supabase-session.mjs';
import { stubAdminMfaStatus } from './admin-mfa-stub.mjs';

const BASE = process.argv[2] || 'http://127.0.0.1:3127';
const OUT_DIR = process.env.COMBO_1259_OUT_DIR || '/Volumes/Kingston SSD/Code/_xuong-tmp/1259-screenshots-admin';
const RESULTS_JSON = process.env.COMBO_1259_JSON || '/Volumes/Kingston SSD/Code/_xuong-tmp/1259-admin-results.json';
const SB = process.env.SUPABASE_URL || 'https://huwsmtubwulikhlmcirx.supabase.co';
const ADMIN_ID = '00000000-0000-0000-0000-000000001259';
const STUDENT_NAME = 'Học viên Giả 1259';

const LOCAL_CHROME_CANDIDATES = [
  '/Volumes/Kingston SSD/Code/_canh-gac/pw-browsers/chromium_headless_shell-1223/chrome-headless-shell-mac-arm64/chrome-headless-shell',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
];

async function launchBrowser() {
  try { return await chromium.launch({ headless: true }); } catch (err) {
    for (const exe of LOCAL_CHROME_CANDIDATES) {
      if (existsSync(exe)) return chromium.launch({ headless: true, executablePath: exe });
    }
    throw err;
  }
}

const session = JSON.stringify({
  access_token: 'combo-1259-admin-token', refresh_token: 'x',
  expires_at: Math.floor(Date.now() / 1000) + 3600,
  user: { id: ADMIN_ID, email: 'admin1259@example.invalid' },
});

const EXAMS = [
  { id: 'K1', title: 'K1 Full LRW', l: 40, r: 40, wSlots: ['task1', 'task2'], wKinds: ['task1', 'task2'], sp: false },
  { id: 'K2', title: 'K2 Nghe 10', l: 10, r: 0, wSlots: [], wKinds: [], sp: false },
  { id: 'K3', title: 'K3 Đọc 13', l: 0, r: 13, wSlots: [], wKinds: [], sp: false },
  { id: 'K4', title: 'K4 W ô 1 T2', l: 0, r: 0, wSlots: ['task1'], wKinds: ['task2'], sp: false },
  { id: 'K5', title: 'K5 W ô 2 T2', l: 0, r: 0, wSlots: ['task2'], wKinds: ['task2'], sp: false },
  { id: 'K6', title: 'K6 Hai T1', l: 0, r: 0, wSlots: ['task1', 'task2'], wKinds: ['task1', 'task1'], sp: false },
  { id: 'K7', title: 'K7 Đảo chỗ', l: 0, r: 0, wSlots: ['task1', 'task2'], wKinds: ['task2', 'task1'], sp: false },
  { id: 'K8', title: 'K8 L10 R13 T2', l: 10, r: 13, wSlots: ['task2'], wKinds: ['task2'], sp: false },
  { id: 'K9', title: 'K9 R13 T1', l: 0, r: 13, wSlots: ['task1'], wKinds: ['task1'], sp: false },
  { id: 'K10', title: 'K10 L40 R40', l: 40, r: 40, wSlots: [], wKinds: [], sp: false },
  { id: 'K11', title: 'K11 W đủ', l: 0, r: 0, wSlots: ['task1', 'task2'], wKinds: ['task1', 'task2'], sp: false },
  { id: 'K12', title: 'K12 W T1 GT', l: 0, r: 0, wSlots: ['task1'], wKinds: ['task1'], sp: false },
  { id: 'K13', title: 'K13 Full LRWS', l: 40, r: 40, wSlots: ['task1', 'task2'], wKinds: ['task1', 'task2'], sp: true },
];

function cfgSections(ex) {
  const s = [];
  if (ex.l > 0) s.push('listening');
  if (ex.r > 0) s.push('reading');
  if (ex.wSlots.length > 0) s.push('writing');
  return s;
}

function examRow(ex, mode) {
  const sec = cfgSections(ex);
  return {
    id: `exam-${ex.id.toLowerCase()}`,
    code: ex.id,
    title: ex.title,
    status: 'published',
    exam_mode: mode,
    is_open: true,
    active_section: mode === 'sequential' ? (sec[0] || 'not_started') : 'not_started',
    review_eligible: true,
    configured_sections: sec,
    cohort_id: 'cohort-1',
    listening_test_id: ex.l > 0 ? `lt-${ex.id.toLowerCase()}` : null,
    reading_test_id: ex.r > 0 ? `rt-${ex.id.toLowerCase()}` : null,
    writing_task1_prompt_id: ex.wSlots.includes('task1') ? `wp-${ex.id.toLowerCase()}-1` : null,
    writing_task2_prompt_id: ex.wSlots.includes('task2') ? `wp-${ex.id.toLowerCase()}-2` : null,
  };
}

function sectionProgressSnap(ex, mode) {
  const sec = cfgSections(ex);
  const sections = {};
  for (const s of ['listening', 'reading', 'writing']) {
    sections[s] = sec.includes(s) ? { submitted: 0, total: 1 } : { submitted: 0, total: 0 };
  }
  return {
    active_section: mode === 'sequential' ? (sec[0] || 'not_started') : 'not_started',
    sections,
  };
}

function liveSnap(ex, mode) {
  const sec = cfgSections(ex);
  const sections = {};
  const studentSections = {};
  for (const s of ['listening', 'reading', 'writing']) {
    const present = sec.includes(s);
    const total = s === 'listening' ? (ex.l || null) : s === 'reading' ? (ex.r || null) : null;
    if (present) {
      sections[s] = { submitted: 0, working: 1, absent: 0, missed: 0, expected: 1 };
      studentSections[s] = {
        state: 'working', answered: total ? Math.min(3, total) : null, total,
        submitted_at: null, last_activity_at: '2026-12-28T03:00:00Z', live: true, stalled: false,
      };
    }
    // The server only returns the sections the exam has (admin_live_monitor).
  }
  return {
    exam: {
      ...examRow(ex, mode),
      collected_section: null,
      collection_sweep_completed_section: null,
      section_started_at: '2026-12-28T02:30:00Z',
      section_duration_seconds: 1800,
      section_time_left_seconds: 900,
    },
    roster: { expected: 1, started: 1, not_started: [], off_roster: [] },
    sections,
    students: [{
      user_id: 'stu-1', student_name: STUDENT_NAME, sitting_id: `sit-${ex.id.toLowerCase()}`,
      status: 'lrw_in_progress', started: true, in_roster: true, needs_retest: false,
      sections: studentSections,
      speaking: { required: ex.sp, count: ex.sp ? 1 : 0, completed_at: null },
      integrity: { blur_count: 0, blur_seconds: 0, offline_events: 0, resumes: 0 },
    }],
    server_time: '2026-12-28T03:00:00Z',
  };
}

function pacingSnap(ex) {
  const sections = {};
  if (ex.l > 0) sections.listening = { started_at: '2026-12-28T02:00:00Z', ended_at: '2026-12-28T02:20:00Z', answered: Math.min(8, ex.l), total: ex.l, timeline: [{ q_num: 1, at: '2026-12-28T02:00:20Z', gap_seconds: 20, is_answered: true }], answers_in_final_minutes: 0, idle_tail_seconds: 60, worked_in_paper_order: true };
  if (ex.r > 0) sections.reading = { started_at: '2026-12-28T02:25:00Z', ended_at: '2026-12-28T02:45:00Z', answered: Math.min(9, ex.r), total: ex.r, timeline: [{ q_num: 1, at: '2026-12-28T02:25:30Z', gap_seconds: 30, is_answered: true }], answers_in_final_minutes: 0, idle_tail_seconds: 60, worked_in_paper_order: true };
  if (ex.wSlots.length > 0) {
    sections.writing = {
      started_at: '2026-12-28T02:50:00Z', ended_at: '2026-12-28T03:20:00Z',
      tasks: ex.wSlots.map((slot) => ({ task: slot, word_count: 180, last_saved_at: '2026-12-28T03:18:00Z' })),
    };
  }
  return {
    sitting_id: `sit-${ex.id.toLowerCase()}`, exam_id: `exam-${ex.id.toLowerCase()}`,
    student_name: STUDENT_NAME, exam_code: ex.id, status: 'all_submitted',
    caveats: { answered_at_is_last_touch: true, gap_is_time_since_previous_answer: true },
    sections,
  };
}

function writingLabelsFor(ex) {
  if (ex.wSlots.length === 0) return {};
  if (ex.id === 'K6') return { task1: 'Task 1A', task2: 'Task 1B' };
  const out = {};
  ex.wSlots.forEach((slot, idx) => {
    out[slot] = ex.wKinds[idx] === 'task2' ? 'Task 2' : 'Task 1';
  });
  return out;
}

function reviewPayload(ex) {
  const sec = cfgSections(ex);
  const req = [...sec, ...(ex.sp ? ['speaking'] : [])];
  const writing_labels = writingLabelsFor(ex);
  const final_bands = {};
  if (ex.l === 40) final_bands.listening = 7.0;
  if (ex.r === 40) final_bands.reading = 6.5;
  if (ex.wSlots.length === 2) final_bands.writing = 6.5;
  if (ex.sp) final_bands.speaking = 6.0;
  const writing = {
    task1_wc: ex.wSlots.includes('task1') ? 175 : null,
    task2_wc: ex.wSlots.includes('task2') ? 260 : null,
    task1_essay_id: ex.wSlots.includes('task1') ? `es-${ex.id}-1` : null,
    task2_essay_id: ex.wSlots.includes('task2') ? `es-${ex.id}-2` : null,
    band: final_bands.writing ?? null,
    band_is_final: final_bands.writing != null,
  };
  return {
    writing_labels,
    roster: [{
      sitting_id: `sit-${ex.id.toLowerCase()}`, review_id: `rev-${ex.id.toLowerCase()}`,
      student_name: STUDENT_NAME, sitting_status: 'all_submitted',
      listening: ex.l > 0 ? { score: ex.l === 40 ? 30 : 8, max: ex.l, band: ex.l === 40 ? 7.0 : null } : { score: null, max: null, band: null },
      reading: ex.r > 0 ? { score: ex.r === 40 ? 28 : 9, max: ex.r, band: ex.r === 40 ? 6.5 : null } : { score: null, max: null, band: null },
      writing: ex.wSlots.length > 0 ? writing : { task1_wc: null, task2_wc: null, task1_essay_id: null, task2_essay_id: null, band: null, band_is_final: false },
      speaking: ex.sp ? { count: 1, band: 6.0, band_is_final: true } : { count: 0, band: null, band_is_final: false },
      review_status: 'queued', claimed: false, needs_retest: false, retest_flags: {},
    }],
    detail: {
      review: {
        id: `rev-${ex.id.toLowerCase()}`, sitting_id: `sit-${ex.id.toLowerCase()}`,
        status: 'queued', claimed_by: null,
        ai_draft: {}, final_bands: {}, per_skill_notes: {}, retest_flags: {}, examiner_comment_vi: '',
      },
      sitting: {
        id: `sit-${ex.id.toLowerCase()}`, student_name: STUDENT_NAME, status: 'all_submitted',
        listening_attempt_id: ex.l > 0 ? `la-${ex.id}` : null,
        reading_attempt_id: ex.r > 0 ? `ra-${ex.id}` : null,
        essay_task1_id: writing.task1_essay_id,
        essay_task2_id: writing.task2_essay_id,
        speaking_session_ids: ex.sp ? ['sp-1'] : [],
        writing_submission: {},
      },
      required_skills: req,
      blankable_skills: req.filter((s) => (s === 'listening' && ex.l < 40) || (s === 'reading' && ex.r < 40) || (s === 'writing' && ex.wSlots.length < 2)),
      blankable_reasons: {
        ...(ex.l > 0 && ex.l < 40 ? { listening: 'short_paper' } : {}),
        ...(ex.r > 0 && ex.r < 40 ? { reading: 'short_paper' } : {}),
        ...(ex.wSlots.length === 1 ? { writing: 'custom_writing' } : {}),
      },
      writing_labels,
    },
    finalBands: final_bands,
    summary: {
      total_sittings: 1, reviewed_sittings: 0, needs_retest_count: 0,
      per_skill: { listening: 0, reading: 0, writing: 0, speaking: 0 }, students: [],
    },
  };
}

// A cell only counts as measured when the screen under test really rendered:
// a redirect or an "incomplete" notice must never read as "Đạt".
const SCREEN_MARKER = {
  'mock-exams': /Đề Mock Test/i,
  'mock-tests': /Quản lý & giao đề/i,
  live: /Phòng thi live/i,
  pacing: /Bản nháp tự lưu|Dòng thời gian làm bài/i,
  'reviews-roster': /Nhận bài, chấm nháp/i,
  'reviews-detail': /Chốt band & trả kết quả/i,
  report: /Phiếu báo điểm/i,
};

function checkAdminRules({ text, ex, screen }) {
  const issues = [];
  const needsStudent = !['mock-exams', 'mock-tests'].includes(screen);
  if (!SCREEN_MARKER[screen].test(text) || (needsStudent ? !text.includes(STUDENT_NAME) : !text.includes(ex.title))) {
    issues.push(`CHƯA ĐO: ${screen} did not render`);
  }
  if (screen === 'mock-exams' && /Không có dữ liệu tiến độ đã tải|sai contract/i.test(text)) {
    issues.push(`CHƯA ĐO: mock-exams missing progress or contract warning`);
  }
  if (screen === 'mock-tests' && /sai contract/i.test(text)) {
    issues.push(`CHƯA ĐO: mock-tests contract warning`);
  }
  const cleaned = text.replace(ex.title, '');
  if (((ex.l > 0 && ex.l < 40) || (ex.r > 0 && ex.r < 40)) && /\/\s*40\b/.test(cleaned)) {
    issues.push('Shows "/40" on short exam');
  }
  if (screen === 'pacing') {
    if (ex.id === 'K4' || ex.id === 'K5' || ex.id === 'K8') {
      if (/\bTask 1\b/i.test(cleaned)) issues.push('Pacing labels Task-2-only exam as Task 1 (slot-based bug)');
    }
    if (ex.id === 'K6' || ex.id === 'K9' || ex.id === 'K12') {
      if (/\bTask 2\b/i.test(cleaned)) issues.push('Pacing labels Task-1-only exam as Task 2 (slot-based bug)');
    }
  }
  if (screen === 'pacing' && ex.id === 'K7' && /Task 1[\s\S]*Task 2/i.test(cleaned)) {
    issues.push('Pacing swaps Task 2 (slot 1) and Task 1 (slot 2) (slot-based bug)');
  }
  if (screen === 'report' && /—/.test(cleaned) && !/\/\s*(10|13)|không quy đổi|chưa có band/i.test(cleaned)) {
    issues.push('Print slip shows a blank band without a reason');
  }
  if (screen === 'reviews-roster' || screen === 'reviews-detail') {
    if (ex.wSlots.length === 1 && /Chưa chấm đủ 2 bài/.test(cleaned)) {
      issues.push('chờ mục 1241: says "Chưa chấm đủ 2 bài" on single-task Writing exam');
    }
    if ((ex.id === 'K4' || ex.id === 'K5' || ex.id === 'K8') && /\bT1\b/.test(cleaned)) {
      issues.push('chờ mục 1241: shows slot label "T1" on Task-2-only exam');
    }
    if (ex.id === 'K6' && /\bT2\b/.test(cleaned)) {
      issues.push('chờ mục 1241: shows slot label "T2" on two-Task-1 exam');
    }
  }
  return issues;
}

async function runCell(browser, { ex, mode, screen, urlPath, clickStudent = false }) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 960 }, bypassCSP: true });
  await context.addInitScript(([k, v]) => localStorage.setItem(k, v), [storageKey(SB), session]);
  const page = await context.newPage();
  const errs = [];
  page.on('pageerror', (e) => errs.push(String(e)));
  const examId = `exam-${ex.id.toLowerCase()}`;
  const sittingId = `sit-${ex.id.toLowerCase()}`;
  const revId = `rev-${ex.id.toLowerCase()}`;
  const rv = reviewPayload(ex);

  await page.route('**/*', async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    if (req.url().startsWith(BASE)) return route.continue();
    const j = (body, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
    if (url.pathname === '/auth/me') return j({ id: ADMIN_ID, email: 'admin1259@example.invalid', role: 'admin' });
    if (url.pathname === '/admin/cohorts') return j({ cohorts: [] });
    if (url.pathname === '/admin/exam-content/page') return j({ items: [], total: 0, total_complete: true, levels: [], levels_complete: true, failed_level_kinds: [], failed_kinds: [] });
    if (url.pathname === '/admin/mock-exams') return j({ exams: [examRow(ex, mode)] });
    if (url.pathname === `/admin/mock-exams/${examId}/section-progress`) return j(sectionProgressSnap(ex, mode));
    if (url.pathname === `/admin/mock-exams/${examId}/live`) return j(liveSnap(ex, mode));
    if (url.pathname === `/admin/mock-exams/sittings/${sittingId}/pacing`) return j(pacingSnap(ex));
    if (url.pathname === `/admin/mock-exams/${examId}/roster`) return j({ roster: rv.roster, writing_labels: rv.writing_labels });
    if (url.pathname === `/admin/mock-exams/${examId}/retest-summary`) return j(rv.summary);
    if (url.pathname === `/admin/mock-reviews/${revId}`) {
      // The print slip only renders once final bands are saved.
      if (screen !== 'report') return j(rv.detail);
      return j({ ...rv.detail, review: { ...rv.detail.review, status: 'reviewed', claimed_by: ADMIN_ID, final_bands: rv.finalBands } });
    }
    if (url.pathname === `/admin/mock-reviews/${revId}/report`) return j(rv.detail);
    if (/^\/admin\/writing\/essays\/es-.*\/status$/.test(url.pathname)) return j({ status: 'pending' });
    if (url.pathname.includes('/listening/tests/attempts/')) return j({ score: ex.l === 40 ? 30 : 8, max_score: ex.l, band_estimate: ex.l === 40 ? 7 : null, trap_analytics: {}, review: [] });
    if (url.pathname.includes('/reading/test/attempts/')) return j({ score: ex.r === 40 ? 28 : 9, max_score: ex.r, band_estimate: ex.r === 40 ? 6.5 : null, skill_breakdown: {}, review: [] });
    return j({});
  });
  await stubAdminMfaStatus(page);

  try {
    await page.goto(`${BASE}${urlPath}`, { waitUntil: 'domcontentloaded', timeout: 30000 });
    await page.waitForTimeout(1000);
    for (let i = 0; i < 16; i += 1) {
      const busy = await page.evaluate(() => /Đang kiểm tra quyền truy cập|Đang tải/i.test(document.body?.innerText || '')).catch(() => false);
      if (!busy) break;
      await page.waitForTimeout(350);
    }
    if (clickStudent) {
      await page.getByRole('button', { name: STUDENT_NAME }).click({ timeout: 8000 }).catch(() => {});
      await page.waitForTimeout(900);
    }
    const text = await page.evaluate(() => (document.querySelector('main') || document.body)?.innerText || '');
    const issues = [...checkAdminRules({ text, ex, screen })];
    if (errs.length) issues.push(`pageerror: ${errs[0].slice(0, 120)}`);
    let shot = '';
    if (issues.length) {
      mkdirSync(OUT_DIR, { recursive: true });
      shot = `${ex.id}-${mode}-${screen}.png`;
      await page.screenshot({ path: path.join(OUT_DIR, shot), fullPage: true }).catch(() => {});
    }
    return {
      exam: ex.id, mode, screen,
      status: issues.length ? (issues.every((i) => i.startsWith('CHƯA ĐO:')) ? 'CHƯA ĐO' : 'LỖI') : 'Đạt',
      issues, shot,
      excerpt: issues.length ? text.replace(/\s+/g, ' ').slice(0, 220) : '',
    };
  } catch (e) {
    return { exam: ex.id, mode, screen, status: 'LỖI', issues: [String(e).slice(0, 140)], shot: '', excerpt: '' };
  } finally {
    await context.close();
  }
}

async function main() {
  const browser = await launchBrowser();
  const rows = [];
  const only = process.env.COMBO_1259_SCREENS ? new Set(process.env.COMBO_1259_SCREENS.split(',')) : null;
  for (const ex of EXAMS) {
    const examId = `exam-${ex.id.toLowerCase()}`;
    const sittingId = `sit-${ex.id.toLowerCase()}`;
    for (const mode of ['sequential', 'retake']) {
      if (!only || only.has('mock-exams')) rows.push(await runCell(browser, { ex, mode, screen: 'mock-exams', urlPath: `/admin/mock-exams` }));
      if (!only || only.has('mock-tests')) rows.push(await runCell(browser, { ex, mode, screen: 'mock-tests', urlPath: `/admin/mock-tests?tab=manage&exam_id=${examId}` }));
      if (!only || only.has('live')) rows.push(await runCell(browser, { ex, mode, screen: 'live', urlPath: `/admin/mock-live?exam_id=${examId}` }));
      if (!only || only.has('pacing')) rows.push(await runCell(browser, { ex, mode, screen: 'pacing', urlPath: `/admin/mock-pacing?sitting=${sittingId}` }));
      if (!only || only.has('reviews-roster')) rows.push(await runCell(browser, { ex, mode, screen: 'reviews-roster', urlPath: `/admin/mock-reviews?mock_exam_id=${examId}` }));
      if (!only || only.has('reviews-detail')) rows.push(await runCell(browser, { ex, mode, screen: 'reviews-detail', urlPath: `/admin/mock-reviews?mock_exam_id=${examId}`, clickStudent: true }));
      if (!only || only.has('report')) rows.push(await runCell(browser, { ex, mode, screen: 'report', urlPath: `/admin/mock-reviews/report?review_id=rev-${ex.id.toLowerCase()}&mock_exam_id=${examId}` }));
    }
  }
  await browser.close();
  writeFileSync(RESULTS_JSON, JSON.stringify({ base: BASE, count: rows.length, rows }, null, 2));
  const passed = rows.filter((r) => r.status === 'Đạt').length;
  const unmeasured = rows.filter((r) => r.status === 'CHƯA ĐO').length;
  const fails = rows.filter((r) => r.status === 'LỖI').length;
  console.log(`COMBO_1259_ADMIN DONE: ${rows.length} cells, ${passed} Đạt, ${fails} LỖI, ${unmeasured} CHƯA ĐO -> ${RESULTS_JSON}`);
}

main().catch((e) => { console.error(e); process.exit(1); });
