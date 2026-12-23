// Fixture-backed browser contract for /admin/reports (mục 670 · D-799).
// Every API call is intercepted; production data is never read or mutated.
//
//   node tooling/verify-admin-reports-flow.mjs [base]
import { existsSync } from 'node:fs';
import { chromium } from 'playwright';
import { storageKey } from './supabase-session.mjs';
import { stubAdminMfaStatus } from './admin-mfa-stub.mjs';

const BASE = process.argv[2] || 'http://localhost:3011';
const SB = process.env.SUPABASE_URL || 'https://huwsmtubwulikhlmcirx.supabase.co';
const adminId = '00000000-0000-4000-0000-000000000170';
const fakeSession = JSON.stringify({ access_token: 'admin-reports-not-a-real-token', refresh_token: 'x', token_type: 'bearer', expires_in: 3600, expires_at: Math.floor(Date.now() / 1000) + 3600, user: { id: adminId, email: 'admin-reports@local' } });
const results = [];
const check = (name, ok, detail = '') => { results.push({ name, ok, detail }); console.log(`  ${ok ? '✓' : '✗'} ${name}${detail ? ` — ${detail}` : ''}`); };
async function launchChromium() { try { return await chromium.launch(); } catch (error) { const localChrome = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'; if (process.platform === 'darwin' && existsSync(localChrome)) return chromium.launch({ executablePath: localChrome }); throw error; } }

const overviewBody = {
  students: { total: 40, active_7d: 12, active_30d: 25, by_cohort: [] },
  skills: {
    speaking: { sessions_total: 300, sessions_7d: 18, avg_band_7d: 6.25 },
    writing: { essays_total: 120, essays_7d: 9, feedback_pending: 3 },
    listening: { attempts_total: 80, attempts_7d: 0, avg_score_7d: null, dictation_total: 5, dictation_7d: 1 },
    reading: { attempts_total: 60, attempts_7d: 4, avg_score_7d: 0.734 },
  },
  errors: {},
  access_codes: {},
  recent_activity: [
    { timestamp: '2026-11-23T02:05:00Z', user_id: 'aaaaaaaa-1111', user_email: 'hoa@x.test', skill: 'reading', action: 'Hoạt động', score: '8/10', link: '/admin/dashboard/reading-attempts' },
    { timestamp: '2026-11-22T20:30:00Z', user_id: 'bbbbbbbb-2222', user_email: 'nam@x.test', skill: 'speaking', action: 'Hoàn thành buổi Speaking', score: 6.5, link: '/admin/speaking/sessions' },
  ],
  generated_at: '2026-11-23T03:00:00Z',
  partial_failures: [],
};

const browser = await launchChromium();
const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
await context.addInitScript(([key, value]) => { try { localStorage.setItem(key, value); } catch (_) {} }, [storageKey(SB), fakeSession]);
const page = await context.newPage();
const pageErrors = [];
page.on('pageerror', (error) => pageErrors.push(String(error)));

await page.route('**/*', async (route) => {
  const url = route.request().url();
  if (url.startsWith(BASE) || url.startsWith('data:')) return route.continue();
  if (/unpkg\.com|jsdelivr\.net|fonts\.(googleapis|gstatic)\.com/.test(url)) return route.continue();
  const { pathname } = new URL(url);
  const json = (body) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
  if (pathname === '/auth/me') return json({ id: adminId, email: 'admin-reports@local', role: 'admin' });
  if (pathname === '/admin/overview') return json(overviewBody);
  return json({});
});
await stubAdminMfaStatus(page);

await page.goto(`${BASE}/admin/reports?tab=hoat-dong&range=30`, { waitUntil: 'domcontentloaded' });
await page.getByRole('heading', { name: 'Bảng 4 · Hoạt động gần đây', exact: true }).waitFor({ state: 'visible' });
await page.locator('.activity-row').nth(1).waitFor({ state: 'visible' });

const desktop = await page.evaluate(() => {
  const rows = [...document.querySelectorAll('.activity-row')];
  const gaps = rows.map((row) => {
    const chip = row.querySelector('.skill-chip');
    const text = chip?.nextElementSibling;
    if (!chip || !text) return -1;
    return text.getBoundingClientRect().left - chip.getBoundingClientRect().right;
  });
  const lefts = rows.map((row) => row.children[1]?.getBoundingClientRect().left ?? -1);
  return { count: rows.length, gaps, lefts, overflow: document.documentElement.scrollWidth > window.innerWidth };
});
check('desktop có ít nhất 2 dòng hoạt động', desktop.count >= 2, `count=${desktop.count}`);
check('nhãn kỹ năng cách chữ sau nó > 0px', desktop.gaps.every((gap) => gap > 0), JSON.stringify(desktop.gaps));
check('cột chữ hai dòng cùng vị trí trái ở 1280px', desktop.lefts.length >= 2 && Math.abs(desktop.lefts[0] - desktop.lefts[1]) <= 1, JSON.stringify(desktop.lefts));
check('desktop không tràn ngang', !desktop.overflow);

await page.setViewportSize({ width: 390, height: 844 });
const mobile = await page.evaluate(() => {
  const rows = [...document.querySelectorAll('.activity-row')];
  const gaps = rows.map((row) => {
    const chip = row.querySelector('.skill-chip');
    const text = chip?.nextElementSibling;
    if (!chip || !text) return -1;
    return text.getBoundingClientRect().left - chip.getBoundingClientRect().right;
  });
  return { count: rows.length, gaps, overflow: document.documentElement.scrollWidth > window.innerWidth };
});
check('mobile giữ khoảng cách nhãn kỹ năng > 0px và không tràn ngang', mobile.count >= 2 && mobile.gaps.every((gap) => gap > 0) && !mobile.overflow, JSON.stringify(mobile));
check('không có lỗi JS', pageErrors.length === 0, pageErrors.join(' | '));

await browser.close();
const failed = results.filter((item) => !item.ok);
console.log(`\nAdmin Reports native flow: ${results.length - failed.length}/${results.length} checks passed`);
if (failed.length) process.exitCode = 1;
