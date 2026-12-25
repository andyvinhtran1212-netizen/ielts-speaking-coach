// PAGE-BOOT-FILE-FAIL-1 (D-1337): a start file of the embedded paper fails inside the mock test. The notice is in the
// paper's frame, and its button reloads that frame only: the mock test page stays, asks nothing, and its clock runs on.
const { test, expect } = require('@playwright/test');
const { cors, installReadingHarness } = require('./reading-native-harness');
const bundle = require('../fixtures/reading-b13t2-staging-player.json');

const API = 'https://mock-boot.fixture.invalid';
const SITTING = '22222222-2222-4222-8222-222222222222';
const ATTEMPT = '27a00000-0000-4000-8000-000000000002';
const PAGE = `/mock-exam?sitting=${SITTING}`;
const task = (id, title) => ({ id, task_type: 'task2', title, prompt_text: 'Discuss both views.', prompt_image_url: null });
const STATE = {
  sitting: { id: SITTING, mock_exam_id: 'exam-1', status: 'lrw_in_progress', sealed: true, listening_attempt_id: 'la-1', reading_attempt_id: ATTEMPT, listening_submitted_at: '2026-12-22T01:00:00Z', reading_submitted_at: null, writing_submitted_at: null, writing_submission: {} },
  exam: { listening_test_id: 'listen-1', reading_test_code: bundle.test_id, reading_title: 'Mock', writing_task1: task('w1', 'One'), writing_task2: task('w2', 'Two'), speaking_topic_set: {}, total_minutes: 150, reading_minutes: 60, writing_minutes: 60, review_sla_days: 3 },
  exam_mode: 'sequential', assigned_skills: null, active_section: 'reading', collected_section: null, section_time_left_seconds: 3000, section_duration_seconds: 3600,
};
const startFiles = (html) => [...html.matchAll(/<script[^>]*src="([^"]*\/_next\/static\/[^"]*\.js)[^"]*"/g)].map((match) => match[1]);

test('a start file of the embedded paper fails: the button reloads the paper, not the mock test', async ({ page, request }) => {
  const parentFiles = startFiles(await (await request.get(PAGE)).text());
  const file = startFiles(await (await request.get(`/reading/exam/session?test_id=${bundle.test_id}&mock_embed=1`)).text())
    .filter((name) => !parentFiles.includes(name)).pop();
  expect(file).toBeTruthy();
  const own = (url) => url.pathname === file;
  const fail = (route) => route.abort('connectionreset');
  await page.route(own, fail);
  await page.route('http://localhost:3211/js/runtime-config.js', (route) => route.fulfill({
    contentType: 'application/javascript',
    body: `window.__AVER_RUNTIME_CONFIG__=Object.freeze(${JSON.stringify({ environment: 'test', apiBase: API, examRoomSurfaces: ['mock', 'reading'] })});`,
  }));
  const dialogs = [];
  page.on('dialog', (dialog) => { dialogs.push(dialog.type()); void dialog.accept(); });
  await installReadingHarness(page, {
    apiBase: API, bundle, route: PAGE,
    handleApi: async ({ route, url }) => {
      if (url.pathname.startsWith(`/api/mock-exams/sittings/${SITTING}`)) {
        await route.fulfill({ headers: cors, json: url.pathname.endsWith(SITTING) ? STATE : { ok: true } });
        return true;
      }
      if (url.pathname !== `/api/reading/test/${bundle.test_id}/boot`) return false;
      await route.fulfill({ headers: cors, json: { test: bundle, in_progress: { attempt_id: ATTEMPT, started_at: new Date().toISOString(), time_limit_minutes: 60, renderer_affinity: 'next', answers: [] } } });
      return true;
    },
  });

  const paper = page.locator('[data-exam-room][data-surface="mock"] iframe').contentFrame();
  const reload = paper.getByRole('alert').getByRole('button', { name: 'Tải lại trang' });
  await expect(reload).toBeVisible();
  await expect(page.locator('#aver-boot-failed')).toHaveCount(0);
  const clock = page.getByRole('timer', { name: 'Time remaining' });
  const before = await clock.innerText();
  await page.evaluate(() => { window.__sameDocument = true; });

  await page.unroute(own, fail);
  await reload.click();
  await expect(paper.locator('[data-exam-room]').first()).toBeVisible();
  await expect(paper.locator('#aver-boot-failed')).toHaveCount(0);
  expect(await page.evaluate(() => window.__sameDocument)).toBe(true);
  expect(dialogs).toEqual([]);
  await expect(clock).not.toHaveText(before);
});
