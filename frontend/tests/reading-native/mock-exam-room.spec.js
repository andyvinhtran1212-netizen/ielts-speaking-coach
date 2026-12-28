// EXAMMOCK-0071 (ROOM-MOCK): the mock test room with the real embedded Reading player inside. The section fills
// what the bars leave, only one thing scrolls at a time, and the room has the new look although its route group
// loads none of it. Both flags are turned on for the page itself (runtime-config), so this runs in the default suite.
const { test, expect } = require('@playwright/test');
const { cors, installReadingHarness } = require('./reading-native-harness');
const bundle = require('../fixtures/reading-b13t2-staging-player.json');

const MOCK_API = 'https://mock-room.fixture.invalid';
const OWNER = '00000000-0000-4000-8000-0000000000bb';
const SITTING = '22222222-2222-4222-8222-222222222222';
const ATTEMPT = '27a00000-0000-4000-8000-000000000002';
const SIZES = [[1280, 720], [390, 844], [390, 664], [844, 390]];

function mockState(section, overrides = {}) {
  return {
    sitting: {
      id: SITTING, mock_exam_id: 'exam-1', user_id: OWNER, status: 'lrw_in_progress', sealed: true,
      listening_attempt_id: 'la-1', reading_attempt_id: ATTEMPT,
      listening_submitted_at: '2026-12-22T01:00:00Z', reading_submitted_at: null, writing_submitted_at: null,
      writing_submission: { task1: { text: 'Saved draft', submitted_at: '2026-12-22T01:30:00Z' }, task2: { text: '', submitted_at: null } },
    },
    exam: {
      listening_test_id: 'listen-1', reading_test_code: bundle.test_id, reading_title: 'December Mock',
      writing_task1: { id: 'w1', task_type: 'task1_academic', title: 'Internet access', prompt_text: 'Summarise the information and make comparisons where relevant.\n\n'.repeat(30), prompt_image_url: null },
      writing_task2: { id: 'w2', task_type: 'task2', title: 'Working from home', prompt_text: 'Discuss both views.', prompt_image_url: null },
      speaking_topic_set: {}, total_minutes: 150, reading_minutes: 60, writing_minutes: 60, review_sla_days: 3,
    },
    exam_mode: 'sequential', assigned_skills: null, active_section: section, collected_section: null,
    section_time_left_seconds: section === 'not_started' ? null : 3000, section_duration_seconds: 3600,
    ...overrides,
  };
}

async function openMock(page, state, [width, height], examRoomSurfaces = ['mock', 'reading'], paperApi = null, route = `/mock-exam?sitting=${SITTING}`) {
  await page.setViewportSize({ width, height });
  await page.route('http://localhost:3211/js/runtime-config.js', (route) => route.fulfill({
    contentType: 'application/javascript',
    body: `window.__AVER_RUNTIME_CONFIG__=Object.freeze(${JSON.stringify({ environment: 'test', apiBase: MOCK_API, examRoomSurfaces })});`,
  }));
  return installReadingHarness(page, {
    apiBase: MOCK_API,
    bundle,
    route,
    handleApi: async ({ route, url, request }) => {
      if (paperApi && await paperApi({ route, url, request })) return true;
      if (url.pathname === `/api/mock-exams/sittings/${SITTING}`) {
        await route.fulfill({ headers: cors, json: state });
        return true;
      }
      if (url.pathname.startsWith(`/api/mock-exams/sittings/${SITTING}/`)) {
        await route.fulfill({ headers: cors, json: { ok: true } });
        return true;
      }
      if (url.pathname === `/api/reading/test/${bundle.test_id}/boot`) {
        await route.fulfill({ headers: cors, json: { test: bundle, in_progress: { attempt_id: ATTEMPT, started_at: new Date().toISOString(), time_limit_minutes: 60, renderer_affinity: 'next', answers: [] } } });
        return true;
      }
      return false;
    },
  });
}

/** The learner opens another test while `SITTING` is still running (item 869). */
function blockedByOther(sittings) {
  const calls = { create: 0 };
  return { calls, api: async ({ route, url, request }) => {
    if (url.pathname === '/api/mock-exams/NEW-1/sittings' && request.method() === 'POST') {
      calls.create += 1;
      await route.fulfill({ status: 409, headers: cors, json: { detail: 'Bạn đang có một bài thi chưa hoàn thành. Hãy hoàn thành bài đó trước khi bắt đầu kỳ thi khác.' } });
      return true;
    }
    if (url.pathname === '/api/mock-exams/my-sittings') {
      await route.fulfill({ headers: cors, json: { sittings } });
      return true;
    }
    return false;
  } };
}

const pageBox = (page) => page.evaluate(() => ({
  scrolls: document.documentElement.scrollHeight - innerHeight, sideways: document.documentElement.scrollWidth - innerWidth,
}));

for (const size of SIZES) {
  test(`${size.join('x')}: the embedded Reading paper reaches the bottom of the window`, async ({ page }) => {
    await openMock(page, mockState('reading'), size);
    const paper = page.locator('[data-exam-room][data-surface="mock"] iframe');
    await expect(paper).toBeVisible();
    await expect(paper.contentFrame().locator('[data-exam-room]').first()).toBeVisible();
    const box = await paper.boundingBox();
    expect(box.x).toBe(0);
    expect(box.width).toBe(size[0]);
    expect(Math.round(box.y + box.height)).toBeGreaterThanOrEqual(size[1]);
    expect(box.height).toBeGreaterThanOrEqual(320);
    expect((await pageBox(page)).sideways).toBe(0);
    // Above the low-window limit the page itself never scrolls: only the paper does.
    if (size[1] > 480) expect((await pageBox(page)).scrolls).toBe(0);
  });
}

test('1280x720: the passage scrolls inside the paper while the questions and the mock bar stay', async ({ page }) => {
  await openMock(page, mockState('reading'), [1280, 720]);
  const child = page.locator('[data-exam-room][data-surface="mock"] iframe').contentFrame();
  const passage = child.locator('[data-exam-room] section').first();
  await expect(passage).toBeVisible();
  const box = await passage.boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.wheel(0, 400);
  await expect.poll(() => passage.evaluate((node) => Math.round(node.scrollTop))).toBeGreaterThan(100);
  expect(await child.locator('[data-exam-room] section').nth(1).evaluate((node) => node.scrollTop)).toBe(0);
  await expect(page.getByRole('button', { name: 'Leave test' })).toBeInViewport();
  await expect(page.getByRole('list', { name: 'Test sections' })).toBeInViewport();
});

test('1280x720: Writing keeps the answer in place while a long question scrolls; Task 2 opens by keyboard', async ({ page }) => {
  await openMock(page, mockState('writing'), [1280, 720]);
  const answer = page.getByLabel('Answer for Task 1');
  await expect(answer).toBeVisible();
  const before = await answer.boundingBox();
  const question = page.getByRole('region', { name: 'Question' });
  await question.focus();
  await page.keyboard.press('PageDown');
  await expect.poll(() => question.evaluate((node) => Math.round(node.scrollTop))).toBeGreaterThan(100);
  expect(await answer.boundingBox()).toEqual(before);
  expect(before.y + before.height).toBeLessThanOrEqual(720);
  expect(await pageBox(page)).toEqual({ scrolls: 0, sideways: 0 });
  await page.getByRole('tab', { name: /Task 1/ }).focus();
  await page.keyboard.press('ArrowRight');
  await expect(page.getByRole('tab', { name: /Task 2/ })).toBeFocused();
  await expect(page.getByLabel('Answer for Task 2')).toBeVisible();
});

for (const size of [[390, 844], [390, 664], [844, 390]]) {
  test(`${size.join('x')}: the whole Writing answer can be reached`, async ({ page }) => {
    await openMock(page, mockState('writing'), size);
    await page.getByLabel('Answer for Task 1').click();
    await page.locator('#mock-writing-count-task1').scrollIntoViewIfNeeded();
    await expect(page.locator('#mock-writing-count-task1')).toBeInViewport({ ratio: 1 });
    await expect(page.getByRole('button', { name: 'Leave test' })).toBeInViewport();
    expect((await pageBox(page)).sideways).toBe(0);
  });
}

test('the room and the waiting screen use the new design tokens and fonts', async ({ page }) => {
  await openMock(page, mockState('not_started'), [1280, 720]);
  const title = page.getByRole('heading', { level: 1 });
  await expect(title).toHaveText('Mock test · December Mock');
  const look = await title.evaluate((node) => ({
    ink: getComputedStyle(node).getPropertyValue('--av2-ink').trim(), font: getComputedStyle(node).fontFamily,
  }));
  expect(look.ink).not.toBe('');
  expect(look.font).toMatch(/Source Serif 4/);
});

test('flag off: the old waiting room opens and none of the new look is loaded', async ({ page }) => {
  await openMock(page, mockState('not_started'), [1280, 720], []);
  const title = page.getByRole('heading', { level: 1 });
  await expect(title).toHaveText('Mock test: December Mock');
  expect(await title.evaluate((node) => getComputedStyle(node).getPropertyValue('--av2-ink').trim())).toBe('');
});

// The real embedded papers: "Leave test" saves what is typed, and closing the box gives the paper back.
const listeningPaper = {
  id: 'listen-1', test_id: 'listen-1', title: 'December Mock', test_type: 'full', audio_url: 'https://audio.fixture/recording.wav',
  sections: [{ section_num: 1, exercises: [{ id: 'ex-1', exercise_type: 'dictation', payload: {
    template_kind: 'form_completion', instruction: 'Write ONE WORD for each answer.',
    questions: [1, 2].map((q_num) => ({ q_num, prompt: 'Collection ____' })),
    template: { heading: 'Collection information', rows: [1, 2].map((q_num) => ({ label: `Detail ${q_num}`, q_num })) },
  } }] }],
};
async function openPaper(page, section, { state = mockState(section), save } = {}) {
  await page.route('https://audio.fixture/**', (route) => route.abort());
  if (section === 'listening') state.sitting = { ...state.sitting, reading_attempt_id: null, listening_submitted_at: null };
  await openMock(page, state, [1280, 720], ['mock', 'reading', 'listening'], async ({ route, url, request }) => {
    const reply = (json) => route.fulfill({ headers: cors, json }).then(() => true);
    if (request.method() === 'PATCH' && url.pathname.endsWith('/answers')) {
      const body = request.postDataJSON();
      if (await save(body) === 'swallow') return true;
      return reply({ attempt_id: section === 'listening' ? 'la-1' : ATTEMPT, q_num: body.q_num, user_answer: body.user_answer, answer_count: 1 });
    }
    if (url.pathname === '/api/listening/tests/listen-1') return reply(listeningPaper);
    if (url.pathname === '/api/listening/tests/listen-1/attempts/in-progress') {
      return reply({ attempt: { attempt_id: 'la-1', started_at: new Date().toISOString(), renderer_affinity: 'next', attempt_purpose: 'mock_delivery', mock_sitting_id: SITTING, answers: [] } });
    }
    if (url.pathname.endsWith('/write-lease')) return reply({ attempt_id: 'la-1', lease_token: 'lease-1', expires_in_seconds: 60 });
    if (url.pathname.endsWith('/write-lease/renew')) return reply({ expires_in_seconds: 60 });
    if (url.pathname === '/api/listening/tests/attempts/la-1/review-flags') return reply({ attempt_id: 'la-1', protocol: 'question-cas-v1', review_flags: [] });
    return false;
  });
  return page.locator('[data-exam-room][data-surface="mock"] iframe').contentFrame()
    .locator('[data-exam-room] input:not([type]), [data-exam-room] input[type="text"]').first();
}
for (const section of ['reading', 'listening']) {
  test(`${section}: after "Leave test" and Escape the learner goes on answering, and it is saved`, async ({ page }) => {
    const saved = [];
    const answer = await openPaper(page, section, { save: (body) => { saved.push(body.user_answer); } });
    await answer.fill('before');
    await page.getByRole('button', { name: 'Leave test' }).click();
    const box = page.getByRole('alertdialog').or(page.getByRole('dialog'));
    await expect(box).toBeVisible();
    await expect.poll(() => saved).toContain('before');
    await page.keyboard.press('Escape');
    await expect(box).toBeHidden();
    await answer.click({ timeout: 3_000 });
    await page.keyboard.press('Control+A');
    await page.keyboard.type('after');
    await expect(answer).toHaveValue('after');
    await expect.poll(() => saved, { timeout: 10_000 }).toContain('after');
    // The same with the box's own button.
    await page.getByRole('button', { name: 'Leave test' }).click();
    await box.getByRole('button', { name: 'Stay in test' }).click();
    await answer.click({ timeout: 3_000 });
    await page.keyboard.press('Control+A');
    await page.keyboard.type('again');
    await expect.poll(() => saved, { timeout: 10_000 }).toContain('again');
  });

  test(`${section}: collected while an answer save is swallowed by the network, the answer goes out again and the section is handed over`, async ({ page }) => {
    const saved = [];
    const state = mockState(section);
    const answer = await openPaper(page, section, { state, save: (body) => {
      saved.push(body.user_answer);
      return saved.length === 1 ? 'swallow' : 'ok';
    } });
    const acknowledged = page.waitForRequest((request) => request.url().endsWith(`/sections/${section}/flush-ack`), { timeout: 20_000 });
    await answer.fill('kept');
    await expect.poll(() => saved).toEqual(['kept']);
    const collectedAt = Date.now();
    Object.assign(state, { collected_section: section, section_time_left_seconds: null });
    await acknowledged;
    expect(saved).toEqual(['kept', 'kept']);
    // Up to 8 seconds until a poll learns of it, then the 15 the invigilator waits.
    expect(Date.now() - collectedAt).toBeLessThan(15_000);
  });
}

// Item 887: the Listening room lets go of its write lock in the tick the Reading room asks for it.
test('self-paced: Listening handed in, Reading opens in the same tab with no "open in another tab" and takes answers', async ({ page }) => {
  const saved = [];
  const state = mockState('listening');
  const selfPaced = (section) => ({
    state: 'in_progress', started_at: '2026-12-22T01:00:00Z', expected_end_at: '2026-12-22T03:30:00Z', current_section: section,
    gap_seconds: 0, open_until: null, total_seconds: 9000, sections: [{ section, status: 'in_progress', started_at: null, ends_at: null }],
  });
  Object.assign(state, { exam_mode: 'retake', assigned_skills: ['listening', 'reading'], self_paced: selfPaced('listening') });
  // Every notice the tab ever shows is kept, not only the one on screen at the end.
  await page.addInitScript((text) => {
    window.__otherTabSeen = false;
    new MutationObserver(() => { if (document.body?.innerText.includes(text)) window.__otherTabSeen = true; })
      .observe(document, { subtree: true, childList: true, characterData: true });
  }, 'open in another tab');
  await openPaper(page, 'listening', { state, save: (body) => { saved.push(body.user_answer); } });
  await page.route('**/api/listening/tests/attempts/la-1/submit', (route) => (route.request().method() === 'OPTIONS'
    ? route.fallback() : route.fulfill({ headers: cors, json: { attempt_id: 'la-1', received: true, sealed: true } })));
  await page.route(`**/api/mock-exams/sittings/${SITTING}/sections/listening/submit`, async (route) => {
    if (route.request().method() === 'OPTIONS') return route.fallback();
    state.sitting = { ...state.sitting, listening_submitted_at: new Date().toISOString(), reading_attempt_id: ATTEMPT };
    Object.assign(state, { active_section: 'reading', section_time_left_seconds: 3600, self_paced: selfPaced('reading') });
    return route.fulfill({ headers: cors, json: { ok: true } });
  });
  const room = page.locator('[data-exam-room][data-surface="mock"]');
  await page.getByRole('button', { name: 'Submit section' }).click();
  await page.getByRole('alertdialog').getByRole('button', { name: 'Submit section' }).click();
  await expect(room.getByRole('heading', { level: 1 })).toBeVisible();
  const answer = room.locator('iframe[src*="reading"]').contentFrame().locator('[data-exam-room] input:not([type]), [data-exam-room] input[type="text"]').first();
  await expect(answer).toBeVisible({ timeout: 20_000 });
  await answer.click({ timeout: 5_000 });
  await page.keyboard.type('typed');
  await expect(answer).toHaveValue('typed');
  await expect.poll(() => saved, { timeout: 10_000 }).toContain('typed');
  await expect(page.getByText('This test is open in another tab.')).toHaveCount(0);
  expect(await page.evaluate(() => window.__otherTabSeen)).toBe(false);
});

for (const [name, surfaces] of [['old frame', []], ['new frame', ['mock', 'reading']]]) {
  test(`${name}: another test in progress is named and opens from the page that was refused`, async ({ page }) => {
    const other = blockedByOther([{ sitting_id: SITTING, mock_exam_id: 'exam-1', code: 'OLD-1', title: 'December Mock', status: 'lrw_in_progress', released: false }]);
    await openMock(page, mockState('not_started'), [1280, 720], surfaces, other.api, '/mock-exam?code=NEW-1');
    await expect(page.getByRole('heading', { name: 'You have another test in progress' })).toBeVisible();
    expect(other.calls.create).toBe(1);
    await page.getByRole('link', { name: 'Continue that test' }).click();
    await expect(page.getByText(/Waiting for the invigilator/)).toBeVisible();
    await expect(page).toHaveURL(new RegExp(`sitting=${SITTING}$`));
    expect(other.calls.create).toBe(1);
  });
}
