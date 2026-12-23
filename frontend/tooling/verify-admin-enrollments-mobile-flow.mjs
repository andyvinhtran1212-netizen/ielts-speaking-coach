// Fixture-backed phone contract for /admin/enrollments (ADMIN-SALES-MOBILE-390-1, D-301).
// Every API call and every Supabase Auth call is intercepted; no real order, account or database is touched.
//
//   node tooling/verify-admin-enrollments-mobile-flow.mjs [base]
//
// 390x844, light and dark: no sideways page scroll, one card per order, chips scroll inside their strip,
// the action bar is fixed to the bottom (>= 44 px buttons) and never covers the end of the detail or any dialog,
// the received-total box keeps its number through the 2-step code prompt, below/above tuition needs a note,
// every action re-reads the server. At 1280 the list is still the table.
// ORDER-DETAIL-NOT-IN-VIEW-1 (D-734): picking a card brings the detail into view and "Quay lại danh sách" returns to
// that card; a deep link does it once, after the counts, unless the admin acted first; the bar names its order.
import { existsSync } from 'node:fs';
import { chromium } from 'playwright';

import { stubAdminMfaStatus } from './admin-mfa-stub.mjs';
import { storageKey } from './supabase-session.mjs';

const BASE = process.argv[2] || 'http://localhost:3011';
const SB = process.env.SUPABASE_URL || 'https://example.supabase.co';
const adminId = '00000000-0000-0000-0000-000000000274';
const email = 'admin-sales-mobile@local';
const TUITION = 2500000;
const results = [];
const check = (name, ok, detail = '') => { results.push({ name, ok, detail }); console.log(`  ${ok ? '✓' : '✗'} ${name}${detail ? ` — ${detail}` : ''}`); };

async function launch() {
  try { return await chromium.launch(); } catch (error) {
    const chrome = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
    if (process.platform === 'darwin' && existsSync(chrome)) return chromium.launch({ executablePath: chrome });
    throw error;
  }
}

const order = (n, over = {}) => ({
  id: `00000000-0000-4000-8000-00000000000${n}`, order_code: `AVER-AB12C${n}`, status: 'transfer_reported',
  product: { slug: 'ielts-65-online', title: 'IELTS 6.5 Online', short_title: 'IELTS 6.5' },
  tuition_vnd: TUITION, access_days: 90, ai_credits: 30, credit_valid_days: 90,
  pay_by: '2026-12-20T10:00:00Z', created_at: '2026-12-15T03:00:00Z', transfer_reported_at: '2026-12-15T04:00:00Z',
  late_transfer_reported_at: null, confirmed_at: null, reopened_at: null, info_kind: null, received_vnd: null, overpaid_vnd: null,
  admin_message: null, supplement_by: null, cancel_reason: null, cancel_note: null, cancelled_at: null,
  entitlement_expires_at: null, credits_granted: null, learner_note: 'Em da CK qua VCB luc 9h sang',
  user: { id: `user-${n}`, email: `hoc.vien.co.email.kha.dai.${n}@example.test`, display_name: `Học viên số ${n}` },
  other_open_order_code: null,
  events: Array.from({ length: 6 }, (_, i) => ({ at: `2026-12-15T0${i}:00:00Z`, action: i ? 'report_transfer' : 'create', from_status: null, to_status: 'transfer_reported', actor_kind: 'learner', actor_id: `user-${n}`, note: `Ghi chú lịch sử số ${i}` })),
  ...over,
});

const WINDOW_SUMMARY = {
  days: 7, start_day: '2026-12-15', end_day: '2026-12-21', by_course: [{ product_title: 'IELTS 6.5 Online', count: 3 }], by_course_error: false,
  funnel: { created: 5, reported: 3, late_reported: 1, confirmed: 2, confirmed_after_expire: 1, expired: 1, cancelled: 1, tuition_vnd_sum: 5000000, received_vnd_sum: 2000000, received_missing: 1, confirmed_from_prior: 2, confirmed_from_prior_error: false },
};

const browser = await launch();

async function scenario(name, { width = 390, height = 844, theme = 'light', token = 'aal2-token', stepUp = false, reducedMotion = 'reduce', countsDelay = 0, countsFail = false }, run) {
  console.log(`\n${name} (${width}x${height} ${theme})`);
  const state = { orders: [order(1), order(2), order(3)], requests: [], writes: [], stepUpPending: stepUp, pageErrors: [] };
  const context = await browser.newContext({ viewport: { width, height }, reducedMotion });
  const session = JSON.stringify({ access_token: token, refresh_token: 'x', token_type: 'bearer', expires_in: 3600, expires_at: Math.floor(Date.now() / 1000) + 3600, user: { id: adminId, email } });
  await context.addInitScript(([key, value, chosen]) => {
    try { if (!localStorage.getItem(key)) localStorage.setItem(key, value); localStorage.setItem('av-theme', chosen); } catch (_) { /* storage blocked */ }
  }, [storageKey(SB), session, theme]);
  const page = await context.newPage();
  page.on('pageerror', (error) => state.pageErrors.push(String(error)));
  const factor = { id: 'factor-main', factor_type: 'totp', status: 'verified', friendly_name: 'Ứng dụng xác thực', created_at: '2026-10-20T03:00:00Z', updated_at: '2026-10-20T03:00:00Z' };

  await page.route('**/*', async (route) => {
    const request = route.request(); const url = request.url();
    if (url.startsWith(BASE) || url.startsWith('data:')) return route.continue();
    if (/unpkg\.com|jsdelivr\.net|fonts\.(googleapis|gstatic)\.com/.test(url)) return route.continue();
    const parsed = new URL(url); const method = request.method(); const path = parsed.pathname;
    const json = (body, status = 200) => route.fulfill({ status, contentType: 'application/json', headers: { 'access-control-allow-origin': request.headers().origin || '*' }, body: JSON.stringify(body) });
    state.requests.push(`${method} ${path}${parsed.search}`);
    if (path === '/auth/v1/user') return json({ id: adminId, aud: 'authenticated', role: 'authenticated', email, app_metadata: {}, user_metadata: {}, created_at: '2026-01-01T00:00:00Z', factors: [factor] });
    if (path === '/auth/v1/factors/factor-main/challenge') return json({ id: 'challenge-1', type: 'totp', expires_at: Math.floor(Date.now() / 1000) + 300 });
    if (path === '/auth/v1/factors/factor-main/verify') return json({ access_token: 'aal2-token', token_type: 'bearer', expires_in: 3600, refresh_token: 'r2', user: { id: adminId, email, factors: [factor] } });
    if (path.startsWith('/auth/v1/')) return json({});
    if (path === '/auth/me') return json({ id: adminId, email, role: 'admin', is_active: true });
    if (path === '/auth/check-active') return json({ is_active: true, suspended: false });
    if (path === '/admin/enrollment-orders/counts') {
      if (countsDelay) await new Promise((resolve) => { setTimeout(resolve, countsDelay); });
      if (countsFail) return json({ detail: 'fixture' }, 500);
      const n = (s) => state.orders.filter((o) => o.status === s).length;
      return json({ transfer_reported: n('transfer_reported'), needs_info: n('needs_info'), expired_late_reported: 0, awaiting_transfer: n('awaiting_transfer'), window_summary: WINDOW_SUMMARY });
    }
    const action = path.match(/^\/admin\/enrollment-orders\/([^/]+)\/(confirm|request-info|cancel)$/);
    if (action && method === 'POST') {
      const body = request.postDataJSON() || {};
      if (state.stepUpPending) { state.stepUpPending = false; return json({ detail: { code: 'step_up_required', next_step: 'challenge', max_age_seconds: 900, message: 'Thao tác này cần nhập lại mã xác thực 2 bước.' } }, 403); }
      state.writes.push({ id: action[1], action: action[2], body });
      const target = state.orders.find((o) => o.id === action[1]);
      if (target) Object.assign(target, action[2] === 'confirm' ? { status: 'confirmed', received_vnd: body.received_vnd } : action[2] === 'cancel' ? { status: 'cancelled' } : { status: 'needs_info' });
      return json({ status: target?.status || 'ok' });
    }
    const one = path.match(/^\/admin\/enrollment-orders\/([^/]+)$/);
    if (one && method === 'GET') { const found = state.orders.find((o) => o.id === one[1]); return found ? json(found) : json({ detail: 'not found' }, 404); }
    if (path === '/admin/enrollment-orders' && method === 'GET') {
      const status = parsed.searchParams.get('status'); const q = parsed.searchParams.get('q');
      return json({ items: state.orders.filter((o) => (!status || o.status === status) && (!q || o.order_code === q)), next_cursor: null });
    }
    return json({});
  });
  await stubAdminMfaStatus(page, { aal: 'aal2', enforce: false, verified_factor_count: 1, next_step: 'none' });

  const label = `${name} ${width}x${height} ${theme}`;
  try { await run(page, state, label); } catch (error) { check(`${label}: kịch bản chạy hết`, false, String(error).split('\n')[0]); }
  check(`${label}: không có lỗi JS`, state.pageErrors.length === 0, state.pageErrors.join(' | '));
  await context.close();
}

const noSideways = (page) => page.evaluate(() => ({ scroll: document.documentElement.scrollWidth, inner: window.innerWidth }));
const open = async (page) => {
  await page.goto(`${BASE}/admin/enrollments`, { waitUntil: 'domcontentloaded' });
  await page.getByRole('heading', { name: 'Đơn đăng ký', level: 1 }).waitFor();
  await page.waitForSelector('.eo-table tbody tr');
};
const reads = (state, pattern) => state.requests.filter((r) => pattern.test(r)).length;

for (const theme of ['light', 'dark']) {
  await scenario('Danh sách và chi tiết trên điện thoại', { theme }, async (page, state, label) => {
    await open(page);
    let m = await noSideways(page);
    check(`${label}: trang không cuộn ngang (danh sách)`, m.scroll <= m.inner, JSON.stringify(m));
    const cards = await page.evaluate(() => {
      const row = document.querySelector('.eo-table tbody tr'); const head = document.querySelector('.eo-table thead');
      const rect = row.getBoundingClientRect(); const headRect = head.getBoundingClientRect();
      const tabs = document.querySelector('.eo-tabs');
      return { rowDisplay: getComputedStyle(row).display, rows: document.querySelectorAll('.eo-table tbody tr').length, rowWidth: rect.width, rowHeight: rect.height,
        headVisible: headRect.width > 2 && headRect.height > 2, tabsOverflowX: getComputedStyle(tabs).overflowX, tabsScrolls: tabs.scrollWidth > tabs.clientWidth,
        tabsInside: tabs.getBoundingClientRect().right <= window.innerWidth + 0.5 };
    });
    check(`${label}: mỗi đơn một thẻ (grid), tiêu đề cột ẩn`, cards.rowDisplay === 'grid' && cards.rows === 3 && !cards.headVisible, JSON.stringify(cards));
    check(`${label}: chip lọc cuộn ngang trong vùng chip, không tràn trang`, cards.tabsOverflowX === 'auto' && cards.tabsScrolls && cards.tabsInside, JSON.stringify(cards));

    const card = page.locator('.eo-table tbody tr').first();
    const box = await card.boundingBox();
    await card.click({ position: { x: box.width - 12, y: box.height - 8 } });
    await page.getByRole('heading', { name: 'AVER-AB12C1', level: 3 }).waitFor();
    check(`${label}: bấm vào thẻ (không phải chữ mã) mở chi tiết`, true);
    const note = await page.evaluate(() => {
      const labels = [...document.querySelectorAll('.eo-facts dt')].map((dt) => dt.textContent);
      return { before: labels[labels.indexOf('Ghi chú của học viên') - 1], text: document.querySelector('.eo-facts__wide dd')?.textContent };
    });
    check(`${label}: ghi chú học viên ngay dưới số tiền`, note.before === 'Đã nhận' && /VCB/.test(note.text || ''), JSON.stringify(note));

    const bar = await page.evaluate(() => {
      const el = document.querySelector('.eo-actions--bar'); const style = getComputedStyle(el); const rect = el.getBoundingClientRect();
      const buttons = [...el.querySelectorAll('button')].map((b) => ({ text: b.textContent.trim(), h: Math.round(b.getBoundingClientRect().height) }));
      return { position: style.position, bottom: Math.round(rect.bottom), inner: window.innerHeight, buttons, barHeight: rect.height };
    });
    check(`${label}: thanh Xác nhận / Hỏi thêm / Huỷ dính đáy, nút >= 44 px`, bar.position === 'fixed' && bar.bottom === bar.inner && bar.buttons.length === 3 && bar.buttons.every((b) => b.h >= 44), JSON.stringify(bar));
    // The 7-day card (above the detail) and the v2 fonts arrive late and move the page, and with reduced motion
    // every style change still runs as a 0.01 ms transition (the room kept for the bar): measure once all are done.
    await page.locator('.eo-seven-day').waitFor();
    await page.evaluate(async () => { await document.fonts.ready; await Promise.all(document.getAnimations().map((a) => a.finished.catch(() => {}))); window.scrollTo(0, document.documentElement.scrollHeight); });
    const end = await page.evaluate(() => {
      const last = [...document.querySelectorAll('.eo-events li')].pop().getBoundingClientRect(); const barTop = document.querySelector('.eo-actions--bar').getBoundingClientRect().top;
      return { lastBottom: Math.round(last.bottom), barTop: Math.round(barTop) };
    });
    check(`${label}: cuối chi tiết không bị thanh che`, end.lastBottom <= end.barTop, JSON.stringify(end));
    m = await noSideways(page);
    check(`${label}: trang không cuộn ngang (chi tiết)`, m.scroll <= m.inner, JSON.stringify(m));
  });
}

await scenario('Xác nhận, hỏi thêm, huỷ chạy trọn + refetch', {}, async (page, state, label) => {
  await open(page);
  const pick = async (code) => { await page.locator('.eo-table tbody tr', { hasText: code }).first().locator('.eo-order-btn').click(); await page.getByRole('heading', { name: code, level: 3 }).waitFor(); };
  await pick('AVER-AB12C1');
  await page.getByRole('button', { name: 'Xác nhận', exact: true }).click();
  const dialog = page.getByRole('dialog');
  const input = dialog.locator('#eo-confirm-received');
  await input.waitFor();
  const facts = await input.evaluate((el) => ({ value: el.value, mode: el.getAttribute('inputmode'), required: el.required }));
  check(`${label}: ô tiền để TRỐNG, bắt buộc, inputmode=numeric`, facts.value === '' && facts.mode === 'numeric' && facts.required, JSON.stringify(facts));
  const covered = await dialog.getByRole('button', { name: 'Xác nhận kích hoạt' }).evaluate((b) => { const r = b.getBoundingClientRect(); const top = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2); return !b.contains(top); });
  check(`${label}: thanh dính đáy không che hộp xác nhận`, covered === false);
  const m = await noSideways(page);
  check(`${label}: hộp xác nhận không làm trang cuộn ngang`, m.scroll <= m.inner, JSON.stringify(m));

  // Below tuition needs a note; no request goes out until there is one.
  await input.fill('2000000');
  await dialog.getByRole('button', { name: 'Xác nhận kích hoạt' }).click();
  check(`${label}: thiếu tiền mà không ghi chú → không gửi`, state.writes.length === 0 && await dialog.getByText(/ghi chú/i).count() > 0);
  await dialog.locator('#eo-confirm-note').fill('Khớp sao kê, còn thiếu 500k');
  const before = { detail: reads(state, /^GET \/admin\/enrollment-orders\/[^/?]+$/), list: reads(state, /^GET \/admin\/enrollment-orders\?/), counts: reads(state, /counts$/) };
  await dialog.getByRole('button', { name: 'Xác nhận kích hoạt' }).click();
  await dialog.waitFor({ state: 'detached' });
  check(`${label}: xác nhận gửi đúng một POST kèm received_vnd`, state.writes.length === 1 && state.writes[0].action === 'confirm' && state.writes[0].body.received_vnd === 2000000, JSON.stringify(state.writes));
  await page.waitForTimeout(300);
  const after = { detail: reads(state, /^GET \/admin\/enrollment-orders\/[^/?]+$/), list: reads(state, /^GET \/admin\/enrollment-orders\?/), counts: reads(state, /counts$/) };
  check(`${label}: sau thao tác đọc lại đơn, danh sách và số đếm`, after.detail > before.detail && after.list > before.list && after.counts > before.counts, JSON.stringify({ before, after }));

  // Above tuition needs a note too.
  await pick('AVER-AB12C2');
  await page.getByRole('button', { name: 'Xác nhận', exact: true }).click();
  await input.fill('2600000');
  await dialog.getByRole('button', { name: 'Xác nhận kích hoạt' }).click();
  check(`${label}: dư tiền mà không ghi chú → không gửi`, state.writes.length === 1);
  await dialog.getByRole('button', { name: 'Đóng', exact: true }).last().click();
  await dialog.waitFor({ state: 'detached' });

  await page.getByRole('button', { name: 'Hỏi thêm', exact: true }).click();
  await dialog.locator('#eo-info-message').fill('Bạn chuyển thiếu, vui lòng bổ sung.');
  await dialog.locator('#eo-info-received').fill('2000000');
  await dialog.getByRole('button', { name: 'Gửi yêu cầu bổ sung' }).click();
  await dialog.waitFor({ state: 'detached' });
  check(`${label}: Hỏi thêm chạy trọn`, state.writes.at(-1)?.action === 'request-info');

  await pick('AVER-AB12C3');
  await page.getByRole('button', { name: 'Huỷ đơn', exact: true }).click();
  await dialog.locator('textarea').first().fill('Đơn trùng, đã tạo lại.');
  await dialog.locator('#eo-cancel-code').fill('AVER-AB12C3');
  await dialog.getByRole('button', { name: 'Xác nhận huỷ đơn' }).click();
  await dialog.waitFor({ state: 'detached' });
  check(`${label}: Huỷ chạy trọn`, state.writes.at(-1)?.action === 'cancel');
});

await scenario('Step-up (403 step_up_required): hộp mã hiện, ô tiền giữ số', { stepUp: true }, async (page, state, label) => {
  await open(page);
  await page.locator('.eo-table tbody tr').first().locator('.eo-order-btn').click();
  await page.getByRole('heading', { name: 'AVER-AB12C1', level: 3 }).waitFor();
  await page.getByRole('button', { name: 'Xác nhận', exact: true }).click();
  const confirm = page.getByRole('dialog', { name: /Xác nhận đơn/ });
  await confirm.locator('#eo-confirm-received').fill('2500000');
  await confirm.getByRole('button', { name: 'Xác nhận kích hoạt' }).click();
  const totp = page.getByRole('dialog', { name: 'Xác thực 2 bước' });
  await totp.waitFor({ state: 'visible' });
  const code = totp.getByLabel('Mã 6 số', { exact: true });
  await code.waitFor({ state: 'visible' });
  const kept = await page.evaluate(() => document.querySelector('#eo-confirm-received')?.value);
  check(`${label}: ô tiền giữ số khi hộp mã hiện`, kept === '2500000', String(kept));
  const geometry = await totp.evaluate((panel) => {
    const r = panel.getBoundingClientRect(); const submit = panel.querySelector('button[type="submit"], .amfa-code__actions button'); const s = submit.getBoundingClientRect();
    const hit = document.elementFromPoint(s.left + s.width / 2, s.top + s.height / 2);
    const bar = document.querySelector('.eo-actions--bar'); const input = panel.querySelector('input');
    // Native modals sit in the top layer, above any z-index: look at what is on top of the bar.
    const barRect = bar?.getBoundingClientRect();
    return { inside: r.left >= 0 && r.right <= window.innerWidth + 0.5 && r.bottom <= window.innerHeight + 0.5, submitReachable: panel.contains(hit), barBehind: !bar || !bar.contains(document.elementFromPoint(barRect.left + barRect.width / 2, barRect.top + barRect.height / 2)),
      inputMode: input.getAttribute('inputmode'), autocomplete: input.getAttribute('autocomplete'), scroll: document.documentElement.scrollWidth <= window.innerWidth };
  });
  check(`${label}: hộp mã nằm gọn trong 390, nút bấm được, không bị thanh che`, geometry.inside && geometry.submitReachable && geometry.barBehind && geometry.scroll, JSON.stringify(geometry));
  check(`${label}: ô mã dùng bàn phím số`, geometry.inputMode === 'numeric', String(geometry.inputMode));
  await code.fill('123456');
  await totp.getByRole('button', { name: 'Xác thực' }).click();
  await confirm.waitFor({ state: 'detached' });
  check(`${label}: sau mã đúng, thao tác được gửi lại một lần với đúng số đã nhập`, state.writes.length === 1 && state.writes[0].body.received_vnd === 2500000, JSON.stringify(state.writes));
});

await scenario('1280 vẫn là bảng, thanh hành động không dính đáy', { width: 1280, height: 800 }, async (page, state, label) => {
  await open(page);
  await page.locator('.eo-table tbody tr').first().locator('.eo-order-btn').click();
  await page.getByRole('heading', { name: 'AVER-AB12C1', level: 3 }).waitFor();
  const wide = await page.evaluate(() => ({
    table: getComputedStyle(document.querySelector('.eo-table')).display, row: getComputedStyle(document.querySelector('.eo-table tbody tr')).display,
    head: document.querySelector('.eo-table thead').getBoundingClientRect().height > 2, bar: getComputedStyle(document.querySelector('.eo-actions--bar')).position,
    scroll: document.documentElement.scrollWidth <= window.innerWidth,
  }));
  check(`${label}: bảng như cũ, thanh hành động nằm trong dòng`, wide.table === 'table' && wide.row === 'table-row' && wide.head && wide.bar === 'static' && wide.scroll, JSON.stringify(wide));
});

// ORDER-DETAIL-NOT-IN-VIEW-1 (D-734)
const detailView = (page) => page.evaluate(() => {
  const heading = [...document.querySelectorAll('h2')].find((h) => h.textContent.trim() === 'Chi tiết đơn'); const r = heading.getBoundingClientRect();
  const bar = document.querySelector('.eo-actions--bar'); const fixed = Boolean(bar) && getComputedStyle(bar).position === 'fixed';
  const hit = document.elementFromPoint(r.left + 4, r.top + r.height / 2);
  return { top: Math.round(r.top), seen: r.top >= 0 && r.bottom <= (fixed ? bar.getBoundingClientRect().top : window.innerHeight) && heading.contains(hit),
    focused: document.activeElement === heading, y: Math.round(window.scrollY), line: fixed ? bar.querySelector('.eo-actions__order').textContent : null,
    lineShown: fixed && bar.querySelector('.eo-actions__order').getBoundingClientRect().height > 0, stacked: getComputedStyle(document.querySelector('.eo-workspace')).gridTemplateColumns.split(' ').length === 1 };
});
const settled = (page) => page.evaluate(async () => { for (let y = -1, same = 0; same < 6;) { await new Promise((resolve) => { setTimeout(resolve, 60); }); same = window.scrollY === y ? same + 1 : 0; y = window.scrollY; } });
const openLink = async (page, code) => { await page.goto(`${BASE}/admin/enrollments/${code}`, { waitUntil: 'domcontentloaded' }); await page.getByRole('heading', { name: code, level: 3 }).waitFor(); };

for (const [width, height, theme] of [[320, 640, 'light'], [390, 844, 'light'], [390, 844, 'dark'], [1024, 768, 'light']]) {
  await scenario('Bấm thẻ đơn rồi quay lại danh sách', { width, height, theme, reducedMotion: 'no-preference' }, async (page, state, label) => {
    await open(page);
    await page.locator('.eo-seven-day').waitFor();
    await page.locator('.eo-order-btn', { hasText: 'AVER-AB12C2' }).click();
    await page.getByRole('heading', { name: 'AVER-AB12C2', level: 3 }).waitFor(); await settled(page);
    let view = await detailView(page);
    check(`${label}: chi tiết vào khung nhìn và có tiêu điểm`, view.stacked && view.seen && view.focused && view.top < height / 3, JSON.stringify(view));
    if (width < 640) check(`${label}: thanh ghi mã đơn đang mở`, view.line === 'Đơn AVER-AB12C2' && view.lineShown, JSON.stringify(view));
    const m = await noSideways(page);
    check(`${label}: không trượt ngang`, m.scroll <= m.inner, JSON.stringify(m));
    await page.getByRole('button', { name: 'Quay lại danh sách' }).click(); await settled(page);
    const back = await page.evaluate(() => { const r = document.activeElement.getBoundingClientRect(); return { id: document.activeElement.dataset.orderId, seen: r.top >= 0 && r.bottom <= window.innerHeight }; });
    check(`${label}: quay lại đúng thẻ vừa mở`, back.id === state.orders[1].id && back.seen, JSON.stringify(back));
    await page.locator('.eo-order-btn', { hasText: 'AVER-AB12C3' }).click();
    await page.getByRole('heading', { name: 'AVER-AB12C3', level: 3 }).waitFor(); await settled(page);
    view = await detailView(page);
    check(`${label}: đổi đơn thì lại tới chi tiết`, view.seen && (width >= 640 || view.line === 'Đơn AVER-AB12C3'), JSON.stringify(view));
  });
}

for (const [width, height, over, why] of [[320, 640, {}, ''], [390, 844, { countsDelay: 1200 }, ', số đếm về chậm'], [390, 844, { countsFail: true }, ', số đếm lỗi'], [1024, 768, {}, ''], [1280, 800, {}, '']]) {
  await scenario(`Mở thẳng link đơn${why}`, { width, height, ...over }, async (page, state, label) => {
    await openLink(page, 'AVER-AB12C2');
    await (over.countsFail ? page.getByRole('alert').first() : page.locator('.eo-seven-day')).waitFor(); await settled(page);
    const view = await detailView(page);
    check(`${label}: chi tiết nằm trong khung nhìn`, view.seen && (width >= 640 || view.line === 'Đơn AVER-AB12C2'), JSON.stringify(view));
    await page.evaluate(() => window.scrollTo(0, 0));
    await page.getByRole('button', { name: 'Hỏi thêm', exact: true }).evaluate((b) => b.focus({ preventScroll: true })); await page.waitForTimeout(300);
    check(`${label}: chỉ cuộn một lần`, (await detailView(page)).y === 0);
  });
}

await scenario('Tự cuộn trước khi trang tải xong', { countsDelay: 1500 }, async (page, state, label) => {
  await openLink(page, 'AVER-AB12C2');
  await page.mouse.move(200, 400); await page.mouse.wheel(0, 150);
  await page.waitForFunction(() => window.scrollY > 0); await settled(page);
  const before = (await detailView(page)).y;
  await page.locator('.eo-seven-day').waitFor(); await page.waitForTimeout(500);
  const after = await detailView(page);
  check(`${label}: không bị kéo xuống chi tiết`, !after.seen && Math.abs(after.y - before) <= 5, JSON.stringify({ before, after }));
});

for (const [width, height, most] of [[320, 640, 300], [390, 844, 250], [1024, 768, 170], [1280, 800, 130]]) {
  await scenario('Thẻ Hôm nay', { width, height }, async (page, state, label) => {
    await open(page);
    const card = await page.locator('.eo-reconcile').evaluate((el) => ({ h: Math.round(el.getBoundingClientRect().height), scroll: document.documentElement.scrollWidth, inner: window.innerWidth }));
    check(`${label}: không còn khoảng trống`, card.h <= most && card.scroll <= card.inner, JSON.stringify(card));
  });
}

await browser.close();
const failed = results.filter((item) => !item.ok);
console.log(`\nAdmin enrollments mobile: ${results.length - failed.length}/${results.length} checks passed`);
if (failed.length) process.exitCode = 1;
