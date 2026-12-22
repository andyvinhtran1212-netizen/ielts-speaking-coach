// EXAMWRITE-0068 T003: journeys of the Writing exam room (flag `writing` on) against a
// fixture API. Every learner-visible rule of FR-004..FR-011 that a browser can show:
// no native dialog at all, the short-essay box before the submit box, offline then
// back, reload after offline, close with and without a readable copy, 410 on save
// and 401 on save. The fixture answers every API call; nothing reaches a backend.
const { test, expect } = require('@playwright/test');

const API = 'https://api.writing-room.invalid';
const ORIGIN = 'http://127.0.0.1:3213';
const USER = '11111111-1111-4111-8111-111111111111';
const A = '22222222-2222-4222-8222-222222222222';
const TOKEN = 'local-writing-room-fixture-token';
const PATH = `/api/writing/my-assignments/${A}`;
const session = { access_token: TOKEN, user: { id: USER, email: 'learner@fixture.invalid' } };
const cors = {
  'access-control-allow-origin': ORIGIN,
  'access-control-allow-methods': 'GET,POST,PATCH,OPTIONS',
  'access-control-allow-headers': 'authorization,content-type,x-request-id,x-core-operation-id',
};
const json = (value, status = 200) => ({ status, headers: cors, contentType: 'application/json', body: JSON.stringify(value) });
const words = (n) => Array.from({ length: n }, (_, i) => `word${i}`).join(' ');

async function setup(context, page, options = {}) {
  const state = {
    draft: options.draft ?? '', patches: [], pastes: [], submits: [], dialogs: [], timed: Boolean(options.timed),
    patchStatus: 200, patchFails: false, startedAt: new Date().toISOString(),
  };
  await context.addInitScript({ content: `window.__AVER_SUPABASE_CLIENT__={auth:{getSession:async()=>({data:{session:${JSON.stringify(session)}}}),onAuthStateChange:()=>({data:{subscription:{unsubscribe(){}}}})}};` });
  page.on('dialog', async (d) => { state.dialogs.push(d.message()); await d.dismiss(); });
  const timer = () => ({ is_timed: state.timed, time_limit_minutes: state.timed ? 40 : null, time_remaining_seconds: state.timed ? (options.expired ? 0 : 2100) : null, is_expired: Boolean(state.timed && options.expired), status: 'in_progress', started_at: state.startedAt });
  const assignment = () => ({ id: A, name: 'QA TEST Task 2 – do not use', status: 'pending', deadline: null, has_draft: !!state.draft, draft_word_count: 0, renderer_affinity: 'next', is_timed: state.timed, time_limit_minutes: state.timed ? 40 : null, allow_soft_check: false, instructions: '', writing_prompts: { id: 'p1', title: 'Fixture prompt', task_type: 'task2', prompt_text: 'Discuss the benefits of learning.', prompt_image_url: null } });
  await context.route('**/*', async (route) => {
    const request = route.request(); const url = new URL(request.url()); const method = request.method();
    if (url.origin === ORIGIN) {
      if (url.pathname === '/js/runtime-config.js') {
        return route.fulfill({ contentType: 'application/javascript', body: 'window.__AVER_RUNTIME_CONFIG__=Object.freeze(' + JSON.stringify({ environment: 'test', apiBase: API, supabaseUrl: 'https://writingfixture.supabase.co', supabaseAnonKey: 'fixture-only', writingAdmissionEnabled: false, coreOperationCorrelationEnabled: false, examRoomSurfaces: ['writing'] }) + ');' });
      }
      return route.continue();
    }
    if (url.origin === 'https://fonts.googleapis.com') return route.fulfill({ contentType: 'text/css', body: '' });
    if (url.origin !== API) return route.abort('blockedbyclient');
    if (method === 'OPTIONS') return route.fulfill({ status: 204, headers: cors });
    const p = url.pathname;
    if (method === 'POST' && ['/api/analytics/events', '/api/error-logs'].includes(p)) return route.fulfill({ status: 204, headers: cors });
    if (method === 'GET') {
      if (p === '/auth/me') return route.fulfill(json({ id: USER, role: 'student' }));
      if (p === '/auth/check-active') return route.fulfill(json({ is_active: true }));
      if (p === '/api/student/permissions') return route.fulfill(json({ writing: true }));
      if (p === '/api/writing/my-assignments') return route.fulfill(json({ student: { display_name: 'Fixture learner', student_code: 'LOCAL', target_band: 6.5 }, assignments: [assignment()] }));
      if (p === '/api/writing/my-essays') return route.fulfill(json({ essays: [] }));
      if (p === '/api/writing/prompt-bank') return route.fulfill(json({ enabled: false, prompts: [] }));
      if (p === '/api/writing/tips') return route.fulfill(json({ tips: [] }));
      if (p === PATH + '/submission') return route.fulfill(json({ detail: 'No receipt' }, 404));
      if (p === PATH + '/timer') return route.fulfill(json(timer()));
      if (p === PATH) return route.fulfill(json({ assignment: assignment(), draft: { draft_text: state.draft, updated_at: '2026-11-30T08:00:00Z' }, timer: timer() }));
    }
    if (method === 'POST' && p === PATH + '/renderer-affinity') return route.fulfill(json({ assignment_id: A, renderer_affinity: 'next' }));
    if (method === 'POST' && p === PATH + '/start') return route.fulfill(json({ started: true, timer: timer() }));
    if (method === 'POST' && p === PATH + '/paste-log') { state.pastes.push(request.postDataJSON()); return route.fulfill(json({ ok: true })); }
    if (method === 'PATCH' && p === PATH + '/draft') {
      state.patches.push(request.postDataJSON().draft_text);
      if (state.patchStatus !== 200) return route.fulfill(json({ detail: 'fixture' }, state.patchStatus));
      if (state.patchFails) return route.abort('failed');
      state.draft = request.postDataJSON().draft_text;
      return route.fulfill(json({ assignment_id: A }));
    }
    if (method === 'POST' && p === PATH + '/submit') { state.submits.push(request.postDataJSON()); return route.fulfill(json({ assignment_id: A, essay_id: 'e1', status: 'submitted' })); }
    return route.abort('blockedbyclient');
  });
  return state;
}

const card = `.assignment-card[data-assignment-id="${A}"] .btn-start-assignment`;
async function openRoom(page) {
  await page.goto('/writing/dashboard');
  await page.locator(card).click();
  const area = page.locator('#modal-essay-textarea');
  await expect(area).toBeVisible();
  await expect(area).toBeEditable();
  return area;
}

test('counter, short-essay box, submit box: one submit and no native dialog', async ({ page, context }) => {
  const state = await setup(context, page);
  const area = await openRoom(page);
  await expect(page.getByText('0 từ · cần ít nhất 250')).toBeVisible();
  await area.fill(words(182));
  await expect(page.getByText('182 từ · cần ít nhất 250')).toBeVisible();
  await expect(page.getByText('Cảnh báo').first()).toBeVisible();
  await page.locator('#modal-btn-submit').click();
  await expect(page.getByRole('dialog', { name: 'Nộp chấm khi bài mới có 182 từ?' })).toBeVisible();
  await page.getByRole('button', { name: 'Viết tiếp' }).click();
  expect(state.submits).toHaveLength(0);
  await expect(area).toBeFocused();
  await page.locator('#modal-btn-submit').click();
  await page.locator('[data-exam-room-short-confirm]').click();
  await expect(page.getByText('Sau khi nộp bạn không sửa được bài.')).toBeVisible();
  await page.locator('[data-exam-room-submit-confirm]').click();
  await expect.poll(() => state.submits.length).toBe(1);
  expect(state.submits[0].essay_text).toBe(words(182));
  expect(state.dialogs).toEqual([]);
});

test('offline: strip, locked submit, work kept; back online saves the rest', async ({ page, context }) => {
  const state = await setup(context, page);
  const area = await openRoom(page);
  await context.setOffline(true);
  await expect(page.getByText(/Mất kết nối mạng/)).toBeVisible();
  await area.fill(words(30));
  await expect(page.locator('#modal-btn-submit')).toBeDisabled();
  await context.setOffline(false);
  await expect(page.getByText(/Đã kết nối lại/)).toBeVisible();
  await expect.poll(() => state.draft, { timeout: 30_000 }).toBe(words(30));
  expect(state.dialogs).toEqual([]);
});

test('reload while the save is failing: the copy on this machine comes back and is uploaded', async ({ page, context }) => {
  const state = await setup(context, page, { draft: 'server text' });
  state.patchFails = true;
  const area = await openRoom(page);
  await area.fill('server text and more typed while the network is down');
  await expect.poll(() => page.evaluate(() => Object.keys(localStorage).filter((k) => k.startsWith('exam-room:local-copy:writing:')).length), { timeout: 10_000 }).toBe(1);
  state.patchFails = false;
  await page.reload();
  await expect(page.locator('#modal-essay-textarea')).toHaveValue('server text and more typed while the network is down');
  await expect.poll(() => state.draft, { timeout: 15_000 }).toBe('server text and more typed while the network is down');
  await expect.poll(() => page.evaluate(() => Object.keys(localStorage).filter((k) => k.startsWith('exam-room:local-copy:writing:')).length)).toBe(0);
  expect(state.dialogs).toEqual([]);
});

test('a draft left by the old editor in this tab opens in the room and is uploaded', async ({ page, context }) => {
  const state = await setup(context, page, { draft: 'server text' });
  await page.goto('/writing/dashboard');
  await expect(page.locator(card)).toBeVisible();
  const key = `aver:writing-local-draft:v1:${USER}:${A}`;
  await page.evaluate(([k, value]) => sessionStorage.setItem(k, value), [key, JSON.stringify({ text: 'typed in the old editor', base: '2026-11-30T08:00:00Z', savedAt: Date.now() })]);
  await page.locator(card).click();
  await expect(page.locator('#modal-essay-textarea')).toHaveValue('typed in the old editor');
  await expect.poll(() => state.draft, { timeout: 15_000 }).toBe('typed in the old editor');
  expect(await page.evaluate((k) => sessionStorage.getItem(k), key)).toBeNull();
  expect(state.dialogs).toEqual([]);
});

test('close with an unsaved essay: keeps the copy only when it was read back; URL loses the assignment', async ({ page, context }) => {
  const state = await setup(context, page);
  state.patchFails = true;
  const area = await openRoom(page);
  await area.fill(words(40));
  await page.locator('#modal-close').click();
  await expect(page.getByRole('dialog', { name: 'Bài còn phần chưa lưu' })).toBeVisible({ timeout: 40_000 });
  await expect(page.getByText('Bản trên máy này chỉ mở lại được trên trình duyệt này.')).toBeVisible();
  await page.getByRole('button', { name: 'Ở lại' }).click();
  await expect(area).toHaveValue(words(40));
  await page.locator('#modal-close').click();
  await page.getByRole('button', { name: 'Đóng, giữ bản trên máy này' }).click({ timeout: 40_000 });
  await expect(page.locator('[data-writing-exam-room-root]')).toHaveCount(0);
  await expect(page.locator('#submit-modal')).toBeHidden();
  expect(new URL(page.url()).searchParams.has('assignment_id')).toBe(false);
});

test('close with no way to keep the copy: only "Ở lại" and what is lost', async ({ page, context }) => {
  const state = await setup(context, page);
  await page.addInitScript(() => {
    const set = Storage.prototype.setItem;
    Storage.prototype.setItem = function (key, value) {
      if (this === localStorage && String(key).startsWith('exam-room:local-copy:')) throw new DOMException('quota', 'QuotaExceededError');
      return set.call(this, key, value);
    };
  });
  state.patchFails = true;
  const area = await openRoom(page);
  await area.fill(words(40));
  await page.locator('#modal-close').click();
  await expect(page.getByRole('dialog', { name: 'Bài còn phần chưa lưu' })).toBeVisible({ timeout: 40_000 });
  await expect(page.getByRole('button', { name: 'Đóng, giữ bản trên máy này' })).toHaveCount(0);
  await expect(page.getByText(/chưa được lưu ở đâu cả/)).toBeVisible();
});

test('timed: 410 on save submits the last text once, by status, with no question', async ({ page, context }) => {
  const state = await setup(context, page, { timed: true });
  state.patchStatus = 410;
  const area = await openRoom(page);
  // The room covers the assignment list instead of being drawn under it.
  const top = await page.locator('#submit-modal').boundingBox();
  expect(top?.y).toBe(0);
  await expect(page.locator('main.shell')).toHaveAttribute('inert', '');
  await area.fill(words(60));
  await page.locator('#modal-btn-save').click();
  await expect.poll(() => state.submits.length, { timeout: 15_000 }).toBe(1);
  expect(state.submits[0].essay_text).toBe(words(60));
  await expect(page.locator('#focus-content').getByText('Bài của bạn đã được lưu và nộp.')).toBeVisible();
  expect(state.dialogs).toEqual([]);
});

test('401 on save: the sign-in-again box, text still in the box', async ({ page, context }) => {
  const state = await setup(context, page);
  state.patchStatus = 401;
  const area = await openRoom(page);
  await area.fill(words(25));
  await page.locator('#modal-btn-save').click();
  await expect(page.getByRole('alertdialog', { name: 'Phiên đăng nhập đã hết hạn' })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Đăng nhập lại' })).toBeVisible();
  expect(state.dialogs).toEqual([]);
});
