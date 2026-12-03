// Fixture-backed browser contract for /admin/writing/instructor-queue -> /admin/writing/queue redirect & inline claim/release.
import { existsSync } from 'node:fs';
import { chromium } from 'playwright';
import { storageKey } from './supabase-session.mjs';
import { stubAdminMfaStatus } from './admin-mfa-stub.mjs';

const BASE = process.argv[2] || 'http://localhost:3011';
const SB = process.env.SUPABASE_URL || 'https://huwsmtubwulikhlmcirx.supabase.co';
const adminId = '00000000-0000-0000-0000-000000000124';
const session = JSON.stringify({ access_token: 'admin-writing-instructor-not-real', refresh_token: 'x', expires_at: Math.floor(Date.now() / 1000) + 3600, user: { id: adminId, email: 'admin-writing-instructor@local' } });
const results = []; const errors = [];
const check = (name, ok, detail = '') => { results.push({ name, ok, detail }); console.log(`  ${ok ? '✓' : '✗'} ${name}${detail ? ` — ${detail}` : ''}`); };
async function launch() { try { return await chromium.launch(); } catch (error) { const chrome = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'; if (process.platform === 'darwin' && existsSync(chrome)) return chromium.launch({ executablePath: chrome }); throw error; } }

const now = '2026-12-03T06:00:00Z';
let claimState = 'queued';
let claimedBy = null;
let claimedByName = null;
const requests = [];

const browser = await launch();
const context = await browser.newContext({ viewport: { width: 1440, height: 920 }, bypassCSP: true });
await context.addInitScript(([key, value]) => localStorage.setItem(key, value), [storageKey(SB), session]);
const page = await context.newPage();
page.on('pageerror', (error) => errors.push(String(error)));
await page.route('**/*', async (route) => {
  const request = route.request(); const url = request.url();
  if (url.startsWith(BASE) || url.startsWith('data:') || url.startsWith('blob:') || url.startsWith('about:')) return route.continue();
  if (/unpkg\.com|jsdelivr\.net|fonts\.(googleapis|gstatic)\.com/.test(url)) return route.continue();
  const parsed = new URL(url); const path = parsed.pathname; const method = request.method();
  requests.push({ path, method });
  const json = (body, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
  if (path === '/auth/me') return json({ id: adminId, email: 'admin-writing-instructor@local', role: 'admin' });
  if (path === '/admin/cohorts') return json({ cohorts: [{ id: 'c1', name: 'Lớp T3-T5' }] });
  if (path === '/admin/writing/essay-queue') {
    return json({
      items: [{
        id: 'e1', student_id: 's1', student_full_name: 'Nguyễn Lan', student_code: 'AV-01',
        task_type: 'task2', status: 'graded', analysis_level: 3, selected_model: 'gpt-5',
        word_count: 260, created_at: now, waited_from: now, next_lesson_date: '2026-12-03',
        overdue: false, band: 6.5, cohort: { id: 'c1', name: 'Lớp T3-T5' },
        review: { id: 'r1', status: claimState, claimed_by: claimedBy, claimed_by_name: claimedByName },
      }],
      total: 1, total_complete: true, limit: 25, offset: 0, remaining: 1, remaining_today_classes: 1, overdue_hours: 24,
    });
  }
  if (method === 'GET' && path === '/admin/instructor/queue') {
    return json([{
      review: {
        id: 'r1',
        essay_id: 'e1',
        status: claimState,
        claimed_by: claimedBy,
        claimed_at: claimedBy ? now : null,
        delivered_at: null,
        instructor_note: null,
        created_at: now,
        updated_at: now,
      },
      essay_id: 'e1',
      student_email: 'lan@local',
      student_level: 3,
      task_type: 'task2',
      submitted_at: now,
      age_hours: 1,
      is_overdue: false,
    }]);
  }
  if (method === 'POST' && path === '/admin/instructor/reviews/r1/claim') {
    claimState = 'claimed'; claimedBy = adminId; claimedByName = 'admin-writing-instructor@local';
    return json({ id: 'r1', essay_id: 'e1', status: 'claimed', claimed_by: adminId });
  }
  if (method === 'POST' && path === '/admin/instructor/reviews/r1/release') {
    claimState = 'queued'; claimedBy = null; claimedByName = null;
    return json({ id: 'r1', essay_id: 'e1', status: 'queued', claimed_by: null });
  }
  return json({});
});
await stubAdminMfaStatus(page);

await page.goto(`${BASE}/admin/writing/instructor-queue?embed=1&mocklane=1&cohort_id=c1&q=Lan`, { waitUntil: 'domcontentloaded' });
await page.waitForURL((url) => url.pathname === '/admin/writing/queue');
const redirected = new URL(page.url());
check('bookmark instructor-queue chuyển hướng về /admin/writing/queue và giữ filter', redirected.searchParams.get('embed') === '1' && redirected.searchParams.get('mocklane') === '1' && redirected.searchParams.get('cohort_id') === 'c1' && redirected.searchParams.get('q') === 'Lan');

await page.goto(`${BASE}/admin/writing/queue`, { waitUntil: 'domcontentloaded' });
await page.getByRole('heading', { name: 'Bài chờ duyệt', exact: true }).waitFor();
await page.getByRole('button', { name: 'Nhận chấm' }).click();
await page.getByText('Đã nhận chấm bài này.', { exact: true }).waitFor();
await page.getByRole('button', { name: 'Thả bài' }).click();
await page.getByText('Đã trả bài về hàng chờ.', { exact: true }).waitFor();
check('nhận chấm / thả bài hoạt động trực tiếp trên hàng chờ hợp nhất', requests.some((r) => r.method === 'POST' && r.path.endsWith('/r1/claim')) && requests.some((r) => r.method === 'POST' && r.path.endsWith('/r1/release')));
check('không còn chữ Claim atomic hay Hàng đợi Instructor', (await page.locator('body').innerText()).match(/Claim atomic|Hàng đợi Instructor|Release claim/) === null);
check('không có lỗi JS', errors.length === 0, errors.join(' | '));

await browser.close();
const failed = results.filter((item) => !item.ok);
console.log(`\nAdmin Writing Instructor Queue redirect+inline flow: ${results.length - failed.length}/${results.length} checks passed`);
if (failed.length) process.exitCode = 1;
