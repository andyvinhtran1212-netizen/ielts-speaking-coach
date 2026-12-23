// Fixture-backed Playwright check for Mục 754 (CLASS-SPEAKING-LONG-CODE-1, D-930).
// Verifies a 30-character unbroken student_code wraps cleanly inside
// `.acx-spk-name-cell` on both Speaking boards at 390px and 1280px with zero
// horizontal page overflow.
//
//   node tooling/verify-class-speaking-long-code.mjs [base]
import { existsSync } from 'node:fs';
import { chromium } from 'playwright';

import { storageKey } from './supabase-session.mjs';
import { stubAdminMfaStatus } from './admin-mfa-stub.mjs';

const BASE = process.argv[2] || 'http://localhost:3011';
const SB = process.env.SUPABASE_URL || 'https://huwsmtubwulikhlmcirx.supabase.co';
const adminId = '00000000-0000-0000-0000-000000000098';
const cohortId = 'cohort-754';
const LONG_CODE = 'ABCDEFGHIJ1234567890KLMNOPQRST'; // 30 chars, no spaces
const fakeSession = JSON.stringify({
  access_token: 'admin-class-754-not-a-real-token',
  refresh_token: 'x',
  token_type: 'bearer',
  expires_in: 3600,
  expires_at: Math.floor(Date.now() / 1000) + 3600,
  user: { id: adminId, email: 'admin-754@local' },
});

const results = [];
const check = (name, ok, detail = '') => {
  results.push({ name, ok, detail });
  console.log(`  ${ok ? '✓' : '✗'} ${name}${detail ? ` — ${detail}` : ''}`);
};

async function launchChromium() {
  try { return await chromium.launch(); }
  catch (error) {
    const localChrome = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
    if (process.platform === 'darwin' && existsSync(localChrome)) {
      return chromium.launch({ executablePath: localChrome });
    }
    throw error;
  }
}

const cohort = {
  id: cohortId, name: 'C1 Speaking 754', code_prefix: 'S754',
  description: 'Fixture class for long student code check', course_id: null, is_active: true,
};
const members = [
  { student_id: 'st-long', student_code: LONG_CODE, name: 'Nguyễn Minh An', user_id: 'u-1', sessions: 2, last_active: '2026-12-10T10:00:00Z', ai_cost_usd: 0.5 },
  { student_id: 'st-short', student_code: 'HV01', name: 'Trần Bình', user_id: 'u-2', sessions: 1, last_active: '2026-12-10T10:00:00Z', ai_cost_usd: 0.2 },
];
const daily = {
  tasks: [{ id: 't1', title: 'Part 1 - Hometown', day: '2026-12-08', due_at: '2026-12-08T16:59:00Z' }],
  students: [
    {
      student_id: 'st-long', name: 'Nguyễn Minh An', student_code: LONG_CODE, activated: true,
      cells: [{ state: 'done', score: 6.5, session_id: 'sess-1' }], done: 1, missing: 0, streak: 1, avg_band: 6.5,
    },
    {
      student_id: 'st-short', name: 'Trần Bình', student_code: 'HV01', activated: true,
      cells: [{ state: 'missing', score: null, session_id: null }], done: 0, missing: 1, streak: 0, avg_band: null,
    },
  ],
  assignment_count: 1,
  stale: false,
};
const perf = {
  items: [
    {
      student_id: 'st-long', name: 'Nguyễn Minh An', student_code: LONG_CODE, activated: true,
      assigned: 2, submitted: 1, late: 0, missing: 1, bands: [6.5], latest_band: 6.5, avg_band: 6.5,
      student_flags: [], work_flags: [], flag_level: null,
    },
    {
      student_id: 'st-short', name: 'Trần Bình', student_code: 'HV01', activated: true,
      assigned: 2, submitted: 0, late: 0, missing: 2, bands: [], latest_band: null, avg_band: null,
      student_flags: [], work_flags: [], flag_level: null,
    },
  ],
  assignment_count: 2,
  stale: false,
};

const browser = await launchChromium();
try {
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  await context.addInitScript(
    ([key, value]) => { try { localStorage.setItem(key, value); } catch (_) {} },
    [storageKey(SB), fakeSession],
  );
  const page = await context.newPage();
  await page.route('**/*', async (route) => {
    const url = route.request().url();
    if (url.startsWith(BASE) || url.startsWith('data:')) return route.continue();
    if (/unpkg\.com|jsdelivr\.net|fonts\.(googleapis|gstatic)\.com/.test(url)) return route.continue();
    const { pathname } = new URL(url);
    const json = (body, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
    if (pathname === '/auth/me') return json({ id: adminId, email: 'admin-754@local', role: 'admin' });
    if (pathname === '/admin/courses') return json({ courses: [] });
    if (pathname === `/admin/cohorts/${cohortId}/members`) return json({ cohort, member_count: members.length, members });
    if (pathname === `/admin/cohorts/${cohortId}/progress`) return json({ students: [], degraded: [] });
    if (pathname === `/admin/cohorts/${cohortId}/speaking-daily`) return json(daily);
    if (pathname === `/admin/cohorts/${cohortId}/speaking-performance`) return json(perf);
    return json({});
  });
  await stubAdminMfaStatus(page);

  await page.goto(`${BASE}/admin/classes/${cohortId}?tab=progress`, { waitUntil: 'domcontentloaded' });
  await page.getByRole('heading', { name: cohort.name, exact: true }).waitFor({ state: 'visible' });
  await page.getByRole('button', { name: /Bài Speaking hằng ngày/ }).click();
  await page.getByRole('button', { name: /Hiệu suất Speaking/ }).click();
  await page.waitForFunction((longCode) => {
    const cells = [...document.querySelectorAll('.acx-spk-name-cell small')];
    return cells.filter((el) => el.textContent?.trim() === longCode).length >= 2;
  }, LONG_CODE);

  for (const vp of [{ width: 1280, height: 800 }, { width: 390, height: 844 }]) {
    await page.setViewportSize(vp);
    await page.waitForTimeout(100);
    const probe = await page.evaluate((longCode) => {
      const pageOverflow = document.documentElement.scrollWidth > window.innerWidth + 1;
      const cells = [...document.querySelectorAll('.acx-spk-name-cell')];
      const matches = [];
      for (const cell of cells) {
        const small = [...cell.querySelectorAll('small')].find((el) => el.textContent?.trim() === longCode);
        if (!small) continue;
        const cRect = cell.getBoundingClientRect();
        const sRect = small.getBoundingClientRect();
        matches.push({
          textOk: small.textContent?.trim() === longCode,
          scrollOk: small.scrollWidth <= cell.clientWidth + 1,
          rectOk: sRect.right <= cRect.right + 1,
          detail: `small.scroll=${small.scrollWidth}, cell.client=${cell.clientWidth}, s.right=${sRect.right.toFixed(1)}, c.right=${cRect.right.toFixed(1)}`,
        });
      }
      return {
        pageOverflow,
        docScroll: document.documentElement.scrollWidth,
        winInner: window.innerWidth,
        matches,
      };
    }, LONG_CODE);
    check(
      `${vp.width}px: tìm thấy mã 30 ký tự trên cả 2 bảng Speaking`,
      probe.matches.length >= 2,
      `found=${probe.matches.length}`,
    );
    check(
      `${vp.width}px: mã 30 ký tự nằm trọn trong ô (.acx-spk-name-cell)`,
      probe.matches.every((m) => m.textOk && m.scrollOk && m.rectOk),
      probe.matches.map((m) => m.detail).join(' | '),
    );
    check(
      `${vp.width}px: trang không cuộn ngang`,
      !probe.pageOverflow,
      `scrollWidth=${probe.docScroll}, innerWidth=${probe.winInner}`,
    );
  }
} finally {
  await browser.close();
}

const failed = results.filter((item) => !item.ok);
console.log(`\nClass Speaking long-code check (754): ${results.length - failed.length}/${results.length} passed`);
if (failed.length) process.exitCode = 1;
