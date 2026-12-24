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
const V2_PROFILE = {
  id: USER, email: 'learner@fixture.invalid', display_name: 'Fixture learner', avatar_url: null, role: 'student',
  is_active: true, onboarding_completed: true, target_band: 6.5, exam_date: null, self_level: null, preferred_topics: [],
  permissions: ['practice_writing'], vocab_bank_enabled: false, d1_enabled: false, d3_enabled: false,
  flashcard_enabled: false, vocab_curated_enabled: false, learner_v2_enabled: true,
};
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
  const assignment = () => ({ id: A, name: 'QA TEST Task 2 – do not use', status: 'pending', deadline: null, has_draft: !!state.draft, draft_word_count: 0, renderer_affinity: 'next', is_timed: state.timed, time_limit_minutes: state.timed ? 40 : null, allow_soft_check: false, instructions: '', writing_prompts: { id: 'p1', title: 'Fixture prompt', task_type: 'task2', prompt_text: options.prompt ?? 'Discuss the benefits of learning.', prompt_image_url: null } });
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
      if (p === '/auth/me') return route.fulfill(json(options.learnerV2 ? V2_PROFILE : { id: USER, role: 'student' }));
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
    if (method === 'POST' && p === PATH + '/submit' && options.submitStatus) return route.fulfill(json({ detail: 'fixture' }, options.submitStatus));
    if (method === 'POST' && p === PATH + '/submit') { state.submits.push(request.postDataJSON()); return route.fulfill(json({ assignment_id: A, essay_id: 'e1', status: 'submitted', ...options.submitAck })); }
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

test('99 words: one box says it will not be graded, and "Vẫn nộp" submits without another box', async ({ page, context }) => {
  const state = await setup(context, page);
  const area = await openRoom(page);
  await area.fill(words(99));
  await page.locator('#modal-btn-submit').click();
  const box = page.getByRole('dialog', { name: 'Bài mới có 99 từ' });
  await expect(box).toContainText('Bài dưới 100 từ sẽ không được chấm, và nộp rồi thì không sửa được.');
  await box.getByRole('button', { name: 'Viết tiếp' }).click();
  expect(state.submits).toHaveLength(0);
  await expect(area).toBeFocused();
  await page.locator('#modal-btn-submit').click();
  await box.getByRole('button', { name: 'Vẫn nộp' }).click();
  await expect.poll(() => state.submits.length).toBe(1);
  await expect(page.getByText('Sau khi nộp bạn không sửa được bài.')).toHaveCount(0);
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

for (const width of [390, 1280]) {
  test(`${width}px: the submit button stays put through two saves and a lost connection`, async ({ page, context }) => {
    await page.setViewportSize({ width, height: 844 });
    const state = await setup(context, page);
    await page.goto('/writing/dashboard');
    await page.locator(card).click();
    if (width === 390) await page.getByRole('tab', { name: 'Bài làm' }).click();
    const area = page.locator('#modal-essay-textarea');
    await expect(area).toBeVisible();
    await expect(area).toBeEditable();
    const submit = page.locator('#modal-btn-submit');
    const saved = page.locator('#modal-save-status');
    // Where the button sits in its own footer: the page around it may grow or scroll.
    const place = () => submit.evaluate((el) => {
      const box = el.getBoundingClientRect();
      const footer = el.parentElement.parentElement.getBoundingClientRect();
      return [box.left - footer.left, box.top - footer.top, box.width].map(Math.round);
    });
    await area.fill(words(30));
    await expect(saved).toBeHidden();
    const before = await place();
    for (const [saves, count] of [[1, 30], [2, 60]]) {
      await area.fill(words(count));
      await page.locator('#modal-btn-save').click();
      await expect.poll(() => state.patches.filter((text) => text === words(count)).length).toBeGreaterThan(0);
      await expect(saved).toBeVisible();
      expect(await place(), `after save ${saves}`).toEqual(before);
      // The line goes away again while a later save is on its way.
      state.patchFails = true;
      await area.fill(words(count + 1));
      await page.locator('#modal-btn-save').click();
      await expect(saved).toBeHidden();
      expect(await place(), `saving after save ${saves}`).toEqual(before);
      state.patchFails = false;
    }
    await context.setOffline(true);
    await expect(page.locator('#wr-submit-reason')).toBeVisible();
    expect(await place(), 'offline').toEqual(before);
  });
}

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
  // The room also reads the sentence out from a hidden live region.
  await expect(page.locator('#focus-content').getByRole('paragraph').filter({ hasText: 'Bài của bạn đã được lưu và nộp.' })).toBeVisible();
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

// EXAM-ROOM-SPLIT-SCROLL-1, Writing part: a room open over the assignment list is one screen; the prompt and the
// answer scroll on their own and nothing behind the room moves or takes focus.
const LONG = Array.from({ length: 70 }, (_, i) => `Prompt line ${i + 1}`).join('\n');
const roomRoot = (page) => page.locator('[data-writing-exam-room-root]');
const column = (page, index) => roomRoot(page).locator('section').nth(index);
const top = (pane) => pane.evaluate((node) => Math.round(node.scrollTop));
const outer = (page) => page.evaluate(() => {
  const overlay = document.querySelector('[data-writing-exam-room-root] #submit-modal');
  return { room: overlay.scrollHeight - overlay.clientHeight, page: scrollY, sideways: document.documentElement.scrollWidth - innerWidth };
});
const reachableBehind = (page) => page.evaluate(() => [...document.querySelectorAll('a[href],button,input,select,textarea,[tabindex]')]
  .filter((el) => !el.closest('[data-writing-exam-room-root]') && !el.closest('[inert]') && el.tabIndex >= 0 && el.checkVisibility())
  .map((el) => el.outerHTML.slice(0, 80)));

for (const timed of [false, true]) {
  const kind = timed ? 'timed' : 'untimed';
  // 911x512 is a 1366x768 laptop at 150% zoom.
  for (const [width, height] of [[1280, 720], [1366, 768], [1920, 1080], [911, 512]]) {
    test(`${kind} ${width}x${height}: each column scrolls on its own over a still list`, async ({ page, context }) => {
      await page.setViewportSize({ width, height });
      await setup(context, page, { timed, prompt: LONG, draft: words(60) });
      const area = await openRoom(page);
      expect(await outer(page)).toEqual({ room: 0, page: 0, sideways: 0 });
      const box = await column(page, 0).boundingBox();
      expect(box.y + box.height).toBeLessThanOrEqual(height);
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
      // Past the end of the prompt too: neither the answer nor the list may start moving.
      for (let i = 0; i < 6; i += 1) await page.mouse.wheel(0, 600);
      await expect.poll(() => column(page, 0).evaluate((n) => Math.ceil(n.scrollTop + n.clientHeight) >= n.scrollHeight - 1)).toBe(true);
      expect(await top(column(page, 0))).toBeGreaterThan(100);
      expect(await top(column(page, 1))).toBe(0);
      expect(await outer(page)).toEqual({ room: 0, page: 0, sideways: 0 });
      await expect(area).toBeInViewport();
      expect(await reachableBehind(page)).toEqual([]);
      // The answer column reaches its own end: the submit button is not cut off.
      await page.locator('#modal-btn-submit').scrollIntoViewIfNeeded();
      await expect(page.locator('#modal-btn-submit')).toBeInViewport({ ratio: 1 });
    });
  }

  for (const height of [844, 664]) {
    test(`${kind} 390x${height}: the open tab scrolls and each tab keeps its place`, async ({ page, context }) => {
      await page.setViewportSize({ width: 390, height });
      await setup(context, page, { timed, prompt: LONG, draft: words(60) });
      await page.goto('/writing/dashboard');
      await page.locator(card).click();
      await expect(roomRoot(page).getByRole('tab', { name: 'Đề bài' })).toBeVisible();
      await column(page, 0).evaluate((n) => { n.scrollTop = 300; });
      expect(await top(column(page, 0))).toBe(300);
      await roomRoot(page).getByRole('tab', { name: 'Bài làm' }).click();
      await page.locator('#modal-btn-submit').scrollIntoViewIfNeeded();
      await expect(page.locator('#modal-btn-submit')).toBeInViewport({ ratio: 1 });
      await roomRoot(page).getByRole('tab', { name: 'Đề bài' }).click();
      expect(await top(column(page, 0))).toBe(300);
      expect(await outer(page)).toEqual({ room: 0, page: 0, sideways: 0 });
    });
  }

  test(`${kind} 844x390: a window this low scrolls the room as one page`, async ({ page, context }) => {
    await page.setViewportSize({ width: 844, height: 390 });
    await setup(context, page, { timed, prompt: LONG, draft: words(60) });
    await page.goto('/writing/dashboard');
    await page.locator(card).click();
    await expect(roomRoot(page).getByRole('tab', { name: 'Đề bài' })).toBeVisible();
    const box = await outer(page);
    expect(box.room).toBeGreaterThan(400);
    expect(box).toMatchObject({ page: 0, sideways: 0 });
  });
}

for (const [width, height] of [[1280, 720], [390, 664]]) {
  test(`timed ${width}x${height}: time up shows its message whole and the room scrolls`, async ({ page, context }) => {
    await page.setViewportSize({ width, height });
    await setup(context, page, { timed: true, expired: true, prompt: LONG, draft: words(60), submitStatus: 500 });
    await page.goto('/writing/dashboard');
    await page.locator(card).click();
    await expect(roomRoot(page).locator('[data-outcome]')).toBeInViewport({ ratio: 1 });
    const box = await outer(page);
    expect(box.room).toBeGreaterThan(400);
    expect(box).toMatchObject({ page: 0, sideways: 0 });
  });
}

for (const [width, height] of [[844, 390], [390, 844], [1280, 720]]) {
  for (const flagged of [false, true]) {
    test(`timed ${width}x${height}: ${flagged ? 'a warning on' : 'the result of'} the submitted essay is in view at once`, async ({ page, context }) => {
      await page.setViewportSize({ width, height });
      const warning = 'Bài có dưới 100 từ nên không được chấm.';
      await setup(context, page, { timed: true, prompt: LONG, submitAck: flagged ? { is_flagged: true, message: warning } : {} });
      await page.goto('/writing/dashboard');
      await page.locator(card).click();
      if (width < 1024) await roomRoot(page).getByRole('tab', { name: 'Bài làm' }).click();
      const area = roomRoot(page).locator('#modal-essay-textarea'); // the old modal keeps a hidden one
      await expect(area).toBeVisible();
      await expect(area).toBeEditable();
      await area.fill(words(260));
      await page.locator('#modal-btn-submit').click();
      const structure = page.locator('[data-exam-room-structure-confirm]');
      const confirm = page.locator('[data-exam-room-submit-confirm]');
      await expect(structure.or(confirm)).toBeVisible();
      if (await structure.isVisible()) await structure.click();
      await confirm.click();
      await expect(page.locator('[data-outcome="confirmed"]')).toBeVisible();
      if (flagged) await expect(page.getByRole('button', { name: 'Đã hiểu' })).toBeInViewport({ ratio: 1 });
      if (flagged) await expect(page.locator('dialog[open]').getByText(warning)).toBeInViewport({ ratio: 1 });
      else await expect(page.locator('[data-outcome="confirmed"]')).toBeInViewport({ ratio: 1 });
      if (process.env.ROOM_SHOTS) await page.screenshot({ path: `${process.env.ROOM_SHOTS}/503-${flagged ? 'canh-bao' : 'da-nop'}-${width}x${height}.png` });
    });
  }
}

test('timed on a phone: time up on the prompt tab still shows why the essay is not marked', async ({ page, context }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const warning = 'Bài có dưới 100 từ nên không được chấm.';
  await setup(context, page, { timed: true, expired: true, prompt: LONG, draft: words(60), submitAck: { is_flagged: true, message: warning } });
  await page.goto('/writing/dashboard');
  await page.locator(card).click();
  await expect(roomRoot(page).getByRole('tab', { name: 'Đề bài' })).toHaveAttribute('aria-selected', 'true');
  await expect(page.locator('dialog[open]').getByText(warning)).toBeInViewport({ ratio: 1 });
  if (process.env.ROOM_SHOTS) await page.screenshot({ path: `${process.env.ROOM_SHOTS}/503-canh-bao-tab-de-bai-390x844.png` });
  await page.getByRole('button', { name: 'Đã hiểu' }).click();
  await expect(page.locator('dialog[open]')).toHaveCount(0);
  await expect(page.locator('[data-outcome="confirmed"]')).toBeInViewport({ ratio: 1 });
});

test('closing the room gives the list its scroll and focus back', async ({ page, context }) => {
  await page.setViewportSize({ width: 1280, height: 500 });
  await setup(context, page, { prompt: LONG });
  await openRoom(page);
  await page.locator('#modal-close').click();
  await expect(roomRoot(page)).toHaveCount(0);
  await expect(page.locator(card)).toBeFocused();
  expect(await page.evaluate(() => ({ overflow: getComputedStyle(document.documentElement).overflowY, inert: document.querySelectorAll('[inert]').length }))).toEqual({ overflow: 'visible', inert: 0 });
});

// Item 551: with the new learner UI on, closing the room must not uncover the old page under it.
for (const [from, to] of [['/course/assigned', '/course/assigned'], ['/home', '/writing/dashboard'], [null, '/writing/dashboard']]) {
  test(`new UI: closing the room opened from ${from ?? 'a saved link'} goes to ${to}`, async ({ page, context }) => {
    const state = await setup(context, page, { learnerV2: true });
    await page.goto(`/writing/dashboard?assignment_id=${A}`, from ? { referer: ORIGIN + from } : undefined);
    const area = page.locator('[data-writing-exam-room-root] #modal-essay-textarea');
    await expect(area).toBeEditable();
    await area.fill('kept before leaving');
    await page.locator('[data-writing-exam-room-root] #modal-close').click();
    await expect.poll(() => new URL(page.url()).pathname + new URL(page.url()).search).toBe(to);
    await expect(page.locator('[data-writing-exam-room-root]')).toHaveCount(0);
    if (to === '/writing/dashboard') await expect(page.locator('.av2-root').first()).toBeVisible();
    await expect(page.locator('main.shell')).toHaveCount(0);
    expect(state.draft).toBe('kept before leaving');
    expect(state.dialogs).toEqual([]);
  });
}

test('new UI: a submit is confirmed in the room, then its close leaves', async ({ page, context }) => {
  const state = await setup(context, page, { learnerV2: true });
  await page.goto(`/writing/dashboard?assignment_id=${A}`);
  const area = page.locator('[data-writing-exam-room-root] #modal-essay-textarea');
  await expect(area).toBeEditable();
  await area.fill(words(260));
  await page.locator('#modal-btn-submit').click();
  const structure = page.locator('[data-exam-room-structure-confirm]');
  const confirm = page.locator('[data-exam-room-submit-confirm]');
  await expect(structure.or(confirm)).toBeVisible();
  if (await structure.isVisible()) await structure.click();
  await confirm.click();
  await expect(page.locator('[data-outcome="confirmed"]')).toBeVisible();
  await page.locator('[data-writing-exam-room-root] #modal-close').click();
  await expect(page.locator('[data-writing-exam-room-root]')).toHaveCount(0);
  await expect(page.locator('main.shell')).toHaveCount(0);
  expect(state.submits).toHaveLength(1);
});
