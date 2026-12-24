// Item 765 (D-950): printing from the new admin frame puts only the page on paper.
// The server must run with ADMIN_FRAME_V2=1:
//   ADMIN_FRAME_V2=1 npx next start -p 3000
//   node tooling/verify-admin-frame-print-flow.mjs http://localhost:3000 [old-frame base URL]
// With the second URL (same build, flag off) the report is also compared with the old frame.
import { chromium } from 'playwright';
import { storageKey } from './supabase-session.mjs';
import { stubAdminMfaStatus } from './admin-mfa-stub.mjs';

const BASE = process.argv[2] || 'http://localhost:3000';
const OLD = process.argv[3] || '';
const SB = process.env.SUPABASE_URL || 'https://huwsmtubwulikhlmcirx.supabase.co';
const adminId = '00000000-0000-0000-0000-000000000765';
const A4 = { width: 794, height: 1123 };
const session = JSON.stringify({ access_token: 'admin-print-not-real', refresh_token: 'x', expires_at: Math.floor(Date.now() / 1000) + 3600, user: { id: adminId, email: 'admin-print@local' } });
const results = [];
const check = (name, ok, detail = '') => { results.push(ok); console.log(`  ${ok ? '✓' : '✗'} ${name}${detail ? ` — ${detail}` : ''}`); };

// Invented learner and scores.
const detail = {
  review: { id: 'review-1', sitting_id: 'sitting-1', status: 'reviewed', claimed_by: adminId, ai_draft: {}, final_bands: { listening: 7, reading: 6.5, writing: 6, speaking: 6.5, overall: 6.5 }, per_skill_notes: {}, retest_flags: { reading: true }, examiner_comment_vi: 'Nhận xét thử nghiệm.' },
  sitting: { id: 'sitting-1', student_name: 'Học viên thử', status: 'all_submitted', listening_attempt_id: null, reading_attempt_id: null, essay_task1_id: null, essay_task2_id: null, speaking_session_ids: [], writing_submission: {} },
  required_skills: ['listening', 'reading', 'writing', 'speaking'], blankable_skills: [],
};

const browser = await chromium.launch();

async function openReport(base, { theme, collapsed = false }) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, bypassCSP: true });
  await context.addInitScript(([key, value, mode, closed]) => {
    localStorage.setItem(key, value);
    localStorage.setItem('av-theme', mode);
    if (closed) localStorage.setItem('av-admin-sidebar-collapsed', '1');
  }, [storageKey(SB), session, theme, collapsed]);
  const page = await context.newPage();
  await page.route('**/*', async (route) => {
    const url = route.request().url();
    if (url.startsWith(base) || /unpkg\.com|jsdelivr\.net|fonts\.(googleapis|gstatic)\.com/.test(url)) return route.continue();
    const { pathname } = new URL(url);
    const json = (value) => route.fulfill({ contentType: 'application/json', body: JSON.stringify(value) });
    if (pathname === '/auth/me') return json({ id: adminId, email: 'admin-print@local', role: 'admin' });
    if (pathname === '/admin/mock-reviews/review-1') return json(detail);
    return json({});
  });
  await stubAdminMfaStatus(page);
  await page.goto(`${base}/admin/mock-reviews/report?review_id=review-1&mock_exam_id=exam-1`, { waitUntil: 'domcontentloaded' });
  await page.getByRole('heading', { name: 'Phiếu báo điểm' }).waitFor();
  return { context, page };
}

async function printed(page) {
  await page.setViewportSize(A4);
  await page.emulateMedia({ media: 'print' });
  const layout = await page.evaluate(() => {
    const card = document.querySelector('.mrr-report-card').getBoundingClientRect();
    return {
      left: Math.round(card.left), top: Math.round(card.top), right: Math.round(innerWidth - card.right),
      rows: new Set([...document.querySelectorAll('.mrr-report-score')].map((node) => Math.round(node.getBoundingClientRect().top))).size,
      wide: document.documentElement.scrollWidth > innerWidth,
    };
  });
  const pdf = (await page.pdf({ format: 'A4' })).toString('latin1');
  return { ...layout, pages: (pdf.match(/\/Type\s*\/Page\b(?!s)/g) || []).length };
}

const chrome = (page) => ({
  'liên kết bỏ qua': page.locator('a[href="#main-content"]').first(),
  'thanh trên': page.locator('header[data-env]'),
  'cột trái': page.locator('nav[aria-label="Điều hướng quản trị"]').first(),
});

for (const [name, options] of [
  ['nền sáng', { theme: 'light' }],
  ['nền tối', { theme: 'dark' }],
  ['cột trái thu gọn', { theme: 'light', collapsed: true }],
]) {
  const { context, page } = await openReport(BASE, options);
  const parts = chrome(page);
  await parts['thanh trên'].waitFor();
  for (const [part, locator] of Object.entries(parts)) check(`${name}: trên màn hình có ${part}`, await locator.count() === 1 && await locator.isVisible());
  if (options.collapsed) check(`${name}: cột trái đang thu gọn`, await parts['cột trái'].getAttribute('data-collapsed') === 'true');
  const paper = await printed(page);
  for (const [part, locator] of Object.entries(parts)) check(`${name}: bản in không có ${part}`, !await locator.isVisible());
  check(`${name}: phiếu sát lề trang, không tràn ngang`, paper.left <= 1 && paper.top <= 1 && paper.right <= 1 && !paper.wide, JSON.stringify(paper));
  check(`${name}: vừa một trang A4`, paper.pages === 1, `${paper.pages} trang`);
  if (OLD) {
    const old = await openReport(OLD, options);
    const before = await printed(old.page);
    check(`${name}: xếp như khung cũ`, before.rows === paper.rows && before.pages === paper.pages && Math.abs(before.left - paper.left) <= 1, `cũ ${JSON.stringify(before)} / mới ${JSON.stringify(paper)}`);
    await old.context.close();
  }
  await context.close();
}

// Phone drawer: open it, then print.
{
  const { context, page } = await openReport(BASE, { theme: 'light' });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.locator('header[data-env] button[aria-haspopup], header[data-env] button').first().click();
  const drawer = page.locator('[role="dialog"][aria-modal="true"]');
  await drawer.waitFor();
  await page.emulateMedia({ media: 'print' });
  check('ngăn kéo điện thoại đang mở: bản in không có ngăn kéo', !await drawer.isVisible());
  await context.close();
}

await browser.close();
console.log(`\nAdmin frame print: ${results.filter(Boolean).length}/${results.length} checks passed`);
if (results.includes(false)) process.exitCode = 1;
