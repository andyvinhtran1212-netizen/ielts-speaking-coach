// Mục 1327 (D-1758): numeric horizontal-overflow checks for /admin/mock-tests/new
// and DuplicateExamDialog (both require ADMIN_FRAME_V2=1 on the Next.js server).
//
//   node tooling/verify-mock-exam-setup-1327.mjs [base]
import { existsSync } from 'node:fs';
import { chromium } from 'playwright';
import { storageKey } from './supabase-session.mjs';
import { stubAdminMfaStatus } from './admin-mfa-stub.mjs';

const BASE = process.argv[2] || 'http://localhost:3011';
const SB = process.env.SUPABASE_URL || 'https://huwsmtubwulikhlmcirx.supabase.co';
const adminId = '00000000-0000-0000-0000-000000001327';
const session = JSON.stringify({
  access_token: 'mock-exam-1327-not-real',
  refresh_token: 'x',
  expires_at: Math.floor(Date.now() / 1000) + 3600,
  user: { id: adminId, email: 'admin-1327@local' },
});

const LONG_TITLE = 'Chủ đề Speaking rất dài để kiểm tra tràn ngang ở màn hình điện thoại 390px không được kéo giãn trang vượt khỏi viewport';
const LONG_EXAM = {
  id: 'exam-1327',
  code: 'KT-1327-LONG',
  title: 'Kỳ thi thử với tên rất dài để kiểm tra hộp thoại nhân bản ở điện thoại 390px',
  status: 'draft',
  display_state: 'draft',
  exam_mode: 'sequential',
  exam_mode_v2: 'live',
  skills: ['speaking'],
  speaking_topic_set: {},
  is_open: false,
  active_section: 'not_started',
};

const results = [];
const errors = [];
const check = (name, ok, detail = '') => {
  results.push({ name, ok, detail });
  console.log(`  ${ok ? '✓' : '✗'} ${name}${detail ? ` — ${detail}` : ''}`);
};

async function launch() {
  if (process.env.CHROMIUM_EXECUTABLE) return chromium.launch({ executablePath: process.env.CHROMIUM_EXECUTABLE });
  try { return await chromium.launch(); }
  catch (error) {
    const chrome = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
    if (process.platform === 'darwin' && existsSync(chrome)) return chromium.launch({ executablePath: chrome });
    throw error;
  }
}

const browser = await launch();
const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, bypassCSP: true });
await context.addInitScript(([key, value]) => localStorage.setItem(key, value), [storageKey(SB), session]);
const page = await context.newPage();
page.on('pageerror', (error) => errors.push(String(error)));

await page.route('**/*', async (route) => {
  const url = route.request().url();
  const parsed = new URL(url);
  if (url.startsWith(BASE) || url.startsWith('data:')) return route.continue();
  if (/unpkg\.com|jsdelivr\.net|fonts\.(googleapis|gstatic)\.com/.test(url)) return route.continue();
  const json = (body, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
  if (parsed.pathname === '/auth/me') return json({ id: adminId, email: 'admin-1327@local', role: 'admin' });
  if (parsed.pathname === '/admin/mock-exams') return json({ exams: [LONG_EXAM] });
  if (parsed.pathname === '/admin/mock-exams/exam-1327/audience') return json({ cohorts: [], students: [] });
  if (parsed.pathname === '/admin/mock-exams/picker') {
    const kind = parsed.searchParams.get('kind') || '';
    if (kind === 'speaking-part1') {
      return json({ items: [{ id: 'p1-long', title: LONG_TITLE, part: 1, active_question_count: 3, required_question_count: 3, eligible: true }], total: 1 });
    }
    if (kind === 'speaking-part2') {
      return json({ items: [{ id: 'p2-long', title: LONG_TITLE, part: 2, active_question_count: 1, required_question_count: 1, eligible: true }], total: 1 });
    }
    if (kind === 'speaking-part3') {
      return json({ items: [{ id: 'p3-long', title: LONG_TITLE, part: 3, active_question_count: 5, required_question_count: 5, eligible: true }], total: 1 });
    }
    return json({ items: [], total: 0 });
  }
  return json({ items: [], cohorts: [], students: [] });
});
await stubAdminMfaStatus(page);

// The admin frame clips its <main>, so the document never scrolls sideways even when
// the form runs off the screen: measure <main> and the controls themselves.
const measureOverflow = () => page.evaluate(() => {
  const main = document.querySelector('main');
  const controls = [...document.querySelectorAll('main input, main select, main button')];
  return {
    client: document.documentElement.clientWidth,
    scroll: document.documentElement.scrollWidth,
    mainClient: main?.clientWidth || 0,
    mainScroll: main?.scrollWidth || 0,
    controlsRight: Math.ceil(Math.max(0, ...controls.map((el) => el.getBoundingClientRect().right))),
  };
});

await page.goto(`${BASE}/admin/mock-tests/new`, { waitUntil: 'domcontentloaded' });
await page.getByText(/Chủ đề lấy từ kho luyện chung/).waitFor({ state: 'visible' });
await page.getByRole('option', { name: new RegExp(LONG_TITLE.slice(0, 20)) }).first().waitFor({ state: 'attached' });

for (const width of [390, 768, 1280]) {
  await page.setViewportSize({ width, height: 900 });
  await page.waitForTimeout(100);
  const overflow = await measureOverflow();
  check(`1327: trang tạo kỳ thi không tràn ngang ở ${width} px`,
    overflow.mainClient > 0 && overflow.controlsRight > 0
      && overflow.scroll <= overflow.client
      && overflow.mainScroll <= overflow.mainClient
      && overflow.controlsRight <= overflow.client,
    JSON.stringify(overflow));
}

await page.setViewportSize({ width: 390, height: 844 });
await page.goto(`${BASE}/admin/mock-tests`, { waitUntil: 'domcontentloaded' });
await page.getByRole('button', { name: new RegExp(`Nhân bản ${LONG_EXAM.title.slice(0, 15)}`) }).click();
const dialog = page.getByRole('dialog', { name: 'Nhân bản kỳ thi' });
await dialog.waitFor({ state: 'visible' });
await page.waitForTimeout(100);
// Measure through the role locator: the box is a native <dialog>, with no role attribute to select by.
const dupOverflow = await dialog.evaluate((dlg) => ({
  client: document.documentElement.clientWidth,
  scroll: document.documentElement.scrollWidth,
  dialogClient: dlg.clientWidth,
  dialogScroll: dlg.scrollWidth,
}));
check('1327: hộp nhân bản kỳ thi không tràn ngang ở 390 px',
  dupOverflow.dialogClient > 0
    && dupOverflow.scroll <= dupOverflow.client && dupOverflow.dialogScroll <= dupOverflow.dialogClient,
  JSON.stringify(dupOverflow));

check('1327: không có lỗi JavaScript', errors.length === 0, errors.join(' | '));

await browser.close();
const failed = results.filter((item) => !item.ok);
console.log(`\n1327 mock exam setup overflow checks: ${results.length - failed.length}/${results.length} passed`);
if (failed.length) process.exitCode = 1;
