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

async function openMock(page, state, [width, height], examRoomSurfaces = ['mock', 'reading']) {
  await page.setViewportSize({ width, height });
  await page.route('http://localhost:3211/js/runtime-config.js', (route) => route.fulfill({
    contentType: 'application/javascript',
    body: `window.__AVER_RUNTIME_CONFIG__=Object.freeze(${JSON.stringify({ environment: 'test', apiBase: MOCK_API, examRoomSurfaces })});`,
  }));
  return installReadingHarness(page, {
    apiBase: MOCK_API,
    bundle,
    route: `/mock-exam?sitting=${SITTING}`,
    handleApi: async ({ route, url }) => {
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
