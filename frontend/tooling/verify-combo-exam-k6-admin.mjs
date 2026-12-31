#!/usr/bin/env node
// Mục 1259 · D-1645 (CI Đợt 2) — ONE kept CI Playwright journey for admin:
// K6 (two Task 1s: Task 1A + Task 1B) in /admin/mock-reviews from roster →
// claim → detail → save final bands → release results.
// Fixture-backed: zero real backend/AI/DB, runs clean on 3d5e2e235.
import { chromium } from 'playwright';
import { existsSync } from 'node:fs';

import { storageKey } from './supabase-session.mjs';
import { stubAdminMfaStatus } from './admin-mfa-stub.mjs';

const BASE = process.argv[2] || 'http://127.0.0.1:3127';
const SB = process.env.SUPABASE_URL || 'https://huwsmtubwulikhlmcirx.supabase.co';
const ADMIN_ID = '00000000-0000-0000-0000-000000001259';
const STUDENT_NAME = 'Học viên K6';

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
  access_token: 'combo-k6-admin-token', refresh_token: 'x',
  expires_at: Math.floor(Date.now() / 1000) + 3600,
  user: { id: ADMIN_ID, email: 'k6-admin@example.invalid' },
});

const assert = (cond, msg) => { if (!cond) throw new Error(`K6 ADMIN CI FAIL: ${msg}`); };

async function main() {
  const startedAt = Date.now();
  const browser = await launchBrowser();
  const errors = [];
  const calls = [];
  let review = {
    id: 'rev-k6', sitting_id: 'sit-k6', status: 'queued', claimed_by: null,
    ai_draft: { writing: { band: 6.5 } },
    final_bands: {}, per_skill_notes: {}, retest_flags: {}, examiner_comment_vi: '',
  };

  const context = await browser.newContext({ viewport: { width: 1280, height: 960 }, bypassCSP: true });
  await context.addInitScript(([k, v]) => localStorage.setItem(k, v), [storageKey(SB), session]);
  const page = await context.newPage();
  page.on('pageerror', (e) => errors.push(String(e)));
  page.on('dialog', (d) => void d.accept());

  await page.route('**/*', async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    if (req.url().startsWith(BASE)) return route.continue();
    const method = req.method();
    const p = url.pathname;
    let body = null;
    try { body = req.postDataJSON(); } catch { /* ignore */ }
    calls.push(`${method} ${p}`);
    const j = (val, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(val) });
    if (p === '/auth/me') return j({ id: ADMIN_ID, email: 'k6-admin@example.invalid', role: 'admin' });
    if (p === '/admin/mock-exams') {
      return j({ exams: [{ id: 'exam-k6', code: 'K6-COMBO', title: 'K6 Hai bài Task 1', status: 'published', exam_mode: 'sequential', is_open: false, active_section: 'done' }] });
    }
    if (p === '/admin/mock-exams/exam-k6/roster') {
      return j({
        writing_labels: { task1: 'Task 1A', task2: 'Task 1B' },
        roster: [{
          sitting_id: 'sit-k6', review_id: 'rev-k6', student_name: STUDENT_NAME, sitting_status: 'all_submitted',
          listening: { score: null, max: null, band: null },
          reading: { score: null, max: null, band: null },
          writing: {
            task1_wc: 170, task2_wc: 185, task1_essay_id: 'es-k6-1', task2_essay_id: 'es-k6-2',
            band: review.final_bands.writing ?? review.ai_draft.writing?.band ?? null,
            band_is_final: review.final_bands.writing != null,
          },
          speaking: { count: 0, band: null, band_is_final: false },
          review_status: review.status, claimed: Boolean(review.claimed_by), needs_retest: false, retest_flags: {},
        }],
      });
    }
    if (p === '/admin/mock-exams/exam-k6/retest-summary') {
      return j({ total_sittings: 1, reviewed_sittings: ['reviewed', 'released'].includes(review.status) ? 1 : 0, needs_retest_count: 0, per_skill: { listening: 0, reading: 0, writing: 0, speaking: 0 }, students: [] });
    }
    if (p === '/admin/mock-reviews/rev-k6' && method === 'GET') {
      return j({
        review,
        sitting: {
          id: 'sit-k6', student_name: STUDENT_NAME, status: 'all_submitted',
          listening_attempt_id: null, reading_attempt_id: null,
          essay_task1_id: 'es-k6-1', essay_task2_id: 'es-k6-2',
          speaking_session_ids: [], writing_submission: {},
        },
        required_skills: ['writing'],
        blankable_skills: ['writing'],
      });
    }
    if (p === '/admin/mock-reviews/rev-k6/claim' && method === 'POST') {
      review = { ...review, status: 'claimed', claimed_by: ADMIN_ID };
      return j(review);
    }
    if (p === '/admin/mock-reviews/rev-k6/final-bands' && method === 'POST') {
      review = { ...review, status: 'reviewed', final_bands: { ...body.final_bands }, examiner_comment_vi: body.examiner_comment_vi || '' };
      return j(review);
    }
    if (p === '/admin/mock-reviews/rev-k6/release' && method === 'POST') {
      review = { ...review, status: 'released' };
      return j(review);
    }
    if (/^\/admin\/writing\/essays\/es-k6-[12]\/status$/.test(p)) return j({ status: 'delivered' });
    return j({});
  });
  await stubAdminMfaStatus(page);

  // 1. Roster loads K6 student.
  await page.goto(`${BASE}/admin/mock-reviews?mock_exam_id=exam-k6`, { waitUntil: 'domcontentloaded' });
  await page.getByRole('button', { name: STUDENT_NAME }).waitFor({ timeout: 20000 }).catch(async (e) => {
    const body = await page.evaluate(() => (document.body?.innerText || '').slice(0, 500)).catch(() => '');
    throw new Error(`${e.message}\nURL=${page.url()}\nCALLS=${calls.join(', ')}\nERRORS=${errors.join(' | ')}\nBODY=${body}`);
  });
  assert(await page.getByText('K6-COMBO — K6 Hai bài Task 1').count() === 1, 'K6 header missing');

  // Two Task 1 prompts: the class table names the real task, never the storage slot.
  const rosterText = await page.getByRole('row').filter({ hasText: STUDENT_NAME }).innerText();
  assert(/T1A 170/.test(rosterText) && /T1B 185/.test(rosterText), `K6 roster must label T1A/T1B: ${rosterText}`);
  assert(!/\bT2\b/.test(rosterText), `K6 roster must not mention T2: ${rosterText}`);

  // 2. Open detail + claim.
  await page.getByRole('button', { name: STUDENT_NAME }).click();
  await page.getByRole('button', { name: 'Nhận bài để chấm' }).waitFor({ timeout: 15000 });
  await page.getByRole('button', { name: 'Nhận bài để chấm' }).click();
  await page.getByText('Đã nhận hồ sơ.').waitFor({ timeout: 15000 });
  assert(review.claimed_by === ADMIN_ID, 'claim did not persist');

  // 3. Save final Writing band (no fake Overall) + release results.
  const commentBox = page.getByLabel('Nhận xét tổng cho học viên');
  await commentBox.fill('Hai bài Task 1 rõ ý.');
  await page.getByRole('button', { name: 'Lưu & chốt band' }).click();
  await page.getByText('Đã lưu band cuối và đọc lại hồ sơ canonical.').waitFor({ timeout: 15000 });
  assert(calls.some((c) => c === 'POST /admin/mock-reviews/rev-k6/final-bands'), 'final-bands POST missing');

  // 4. Open release dialog and confirm release.
  await page.getByRole('button', { name: 'Trả kết quả' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Xác nhận công bố' }).click();
  await page.getByText('Đã công bố kết quả cho học viên.').waitFor({ timeout: 15000 });
  assert(calls.some((c) => c === 'POST /admin/mock-reviews/rev-k6/release'), 'release POST missing');
  assert(errors.length === 0, `unexpected pageerror: ${errors.join(' | ')}`);

  await browser.close();
  const elapsedSec = ((Date.now() - startedAt) / 1000).toFixed(2);
  console.log(`✓ K6 admin CI journey PASS in ${elapsedSec}s`);
}

main().catch((e) => { console.error(e); process.exit(1); });
