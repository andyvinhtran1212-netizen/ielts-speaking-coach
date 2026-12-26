// EXAMREAD-0067 T002 (G08-T07): journeys of the Reading exam room (`?exam_room=on`, an
// override that only a non-production environment honours) against a fixture API. Runs
// in the reading-native suite on the production build made with AVER_ENVIRONMENT=test:
//   npx playwright test -c playwright.reading-native.config.js tests/reading-native/exam-room.spec.js
// Every API call is answered by the fixture; nothing reaches a backend or staging.
const { test, expect } = require('@playwright/test');
const { ATTEMPT, cors, installReadingHarness, testBundle } = require('./reading-native-harness');

const ROOM = '/reading/exam/session?test_id=RD-NATIVE-1&exam_room=on';
const ANSWERS = `/api/reading/test/attempts/${ATTEMPT}/answers`;
const SUBMIT = `/api/reading/test/attempts/${ATTEMPT}/submit`;
const FLAGS = `/api/reading/test/attempts/${ATTEMPT}/review-flags`;
const STARTED = '/api/reading/test/RD-NATIVE-1/attempts';
const EMAIL = 'reading-native@test.local';

const RESULT = {
  attempt_id: ATTEMPT, score: 3, max_score: 3, band_estimate: 7,
  per_question: [
    { q_num: 1, user_answer: 'first idea', correct: true },
    { q_num: 2, user_answer: 'TRUE', correct: true },
    { q_num: 3, user_answer: 'A', correct: true },
  ],
};

/**
 * One fixture backend for the room: start, answer saves, review flags and submit, each
 * with a switch a case can flip. `fixture.answers` is what the server holds.
 */
function fixture(options = {}) {
  const state = {
    answers: new Map(), saves: [], submits: [], dialogs: [], flags: new Map(),
    saveStatus: 200, saveFails: false, submitStatus: 200, submitReply: RESULT, attempts: 0,
    ...options,
  };
  const handleApi = async ({ route, request, url }) => {
    const method = request.method();
    if (method === 'POST' && url.pathname === STARTED) {
      state.attempts += 1;
      await route.fulfill({ json: { attempt_id: ATTEMPT, started_at: new Date().toISOString(), time_limit_minutes: 60 }, headers: cors });
      return true;
    }
    if (method === 'PATCH' && url.pathname === ANSWERS) {
      const body = request.postDataJSON();
      state.saves.push(body);
      if (state.saveFails) { await route.abort('failed'); return true; }
      if (state.saveStatus !== 200) {
        await route.fulfill({ status: state.saveStatus, json: { detail: 'fixture' }, headers: cors });
        return true;
      }
      for (const row of body.answers || [body]) if (row.q_num != null) state.answers.set(row.q_num, row.user_answer);
      await route.fulfill({ json: { attempt_id: ATTEMPT, answered: state.answers.size }, headers: cors });
      return true;
    }
    if (url.pathname === FLAGS && method === 'PATCH') {
      const body = request.postDataJSON();
      const row = { q_num: body.q_num, question_id: `question-${body.q_num}`, flagged: !!body.flagged, revision: (state.flags.get(body.q_num)?.revision ?? 0) + 1, updated_at: new Date().toISOString() };
      state.flags.set(body.q_num, row);
      await route.fulfill({ json: { protocol: 'question-cas-v1', attempt_id: ATTEMPT, accepted: true, operation_id: body.operation_id, ...row, review_flag: row }, headers: cors });
      return true;
    }
    if (method === 'POST' && url.pathname === SUBMIT) {
      const body = request.postDataJSON();
      state.submits.push(body);
      if (state.submitStatus !== 200) {
        await route.fulfill({ status: state.submitStatus, json: { detail: 'fixture' }, headers: cors });
        return true;
      }
      for (const row of body?.answers || []) {
        if (row.q_num != null) state.answers.set(row.q_num, row.user_answer);
      }
      await route.fulfill({ json: state.submitReply, headers: cors });
      return true;
    }
    return false;
  };
  return { state, handleApi };
}

async function open(page, options = {}) {
  const seededAnswers = new Map();
  for (const row of options.inProgress?.answers || []) {
    if (row.q_num != null) seededAnswers.set(row.q_num, row.user_answer);
  }
  const { state, handleApi } = fixture({ answers: seededAnswers, ...options.fixture });
  page.on('dialog', async (dialog) => { 
    // The browser's own "leave this page?" while an answer is unsaved is wanted (FR-019 is about ours).
    if (dialog.type() === 'beforeunload') { await dialog.accept(); return; }
    state.dialogs.push(dialog.message());
    await dialog.dismiss();
  });
  const harness = await installReadingHarness(page, { route: ROOM, handleApi, inProgress: options.inProgress ?? null });
  return { ...harness, state };
}

async function enter(page, options) {
  const room = await open(page, options);
  await page.getByRole('button', { name: 'Start test' }).click();
  await expect(page.getByLabel('Answer 1')).toBeVisible();
  return room;
}

/** The question strip: one button per question (the answer articles carry data-q too). */
const strip = (page) => page.locator('button[data-q]');
const cell = (page, n) => page.locator(`button[data-q="${n}"]`);

test.describe('prestart', () => {
  test('a first visit shows the room frame: Start test, no email, no native dialog', async ({ page }) => {
    const { calls, state } = await open(page);
    await expect(page.getByRole('heading', { name: 'Native Reading fixture' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Start test' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Start a new attempt' })).toHaveCount(0);
    await expect(page.locator('[data-exam-room-surface="reading"]')).toBeVisible();
    await expect(page.locator('body')).not.toContainText(EMAIL);
    expect(calls.some((call) => call.path.endsWith('/attempts'))).toBe(false);
    expect(state.dialogs).toEqual([]);
  });

  test('an attempt in progress: Continue resumes it; the new-attempt box is in the page, not window.confirm', async ({ page }) => {
    const started = new Date(Date.now() - 20_000).toISOString();
    const { state } = await open(page, {
      inProgress: { attempt_id: ATTEMPT, started_at: started, time_limit_minutes: 60, answers: [{ q_num: 1, user_answer: 'kept' }], submit_deadline_passed: false },
    });
    await expect(page.getByRole('button', { name: 'Continue', exact: true })).toBeVisible();
    await page.getByRole('button', { name: 'Start a new attempt' }).click();
    const box = page.getByRole('alertdialog', { name: 'Start a new attempt?' });
    await expect(box).toBeVisible();
    await expect(box).toContainText('Your current attempt will be discarded and replaced.');
    await box.getByRole('button', { name: 'Continue current attempt' }).click();
    await expect(box).toHaveCount(0);
    await page.getByRole('button', { name: 'Continue', exact: true }).click();
    await expect(page.getByLabel('Answer 1')).toHaveValue('kept');
    expect(state.attempts).toBe(0);
    expect(state.dialogs).toEqual([]);
  });

  // H81: the whole page is offline, so the start fails and the read-back fails too. Routes that a Playwright
  // fixture answers are not stopped by setOffline, so the fixture drops them the way a lost connection does.
  test('offline: "Start a new attempt" keeps the box open with a neutral message and the unverified attempt opens only after the server has been read', async ({ page }) => {
    const started = new Date(Date.now() - 20_000).toISOString();
    const { state } = await open(page, {
      inProgress: { attempt_id: ATTEMPT, started_at: started, time_limit_minutes: 60, answers: [{ q_num: 1, user_answer: 'kept' }], submit_deadline_passed: false },
    });
    await page.getByRole('button', { name: 'Start a new attempt' }).click();
    const box = page.getByRole('alertdialog', { name: 'Start a new attempt?' });
    await expect(box).toBeVisible();
    const offline = (route) => route.abort('failed');
    await page.route(/\/api\/reading\//, offline);
    await box.getByRole('button', { name: 'Start a new attempt' }).click();
    await expect(box.getByRole('alert')).toHaveText('Could not connect. Check your connection and try again.');
    await expect(page.getByText(/Không thể bắt đầu bài thi/)).toHaveCount(0);
    await box.getByRole('button', { name: 'Continue current attempt' }).click();
    await expect(box).toHaveCount(0);
    // Still offline: the attempt is unverified, so Continue reads the server first and does not open it for writing.
    await page.getByRole('button', { name: 'Continue', exact: true }).click();
    await expect(page.getByText(/Không thể tiếp tục bài thi/)).toBeVisible();
    await expect(page.getByLabel('Answer 1')).toHaveCount(0);
    // Back online: Retry reads the canonical attempt, and Continue opens it.
    await page.unroute(/\/api\/reading\//, offline);
    await page.getByRole('button', { name: 'Thử lại' }).click();
    await page.getByRole('button', { name: 'Continue', exact: true }).click();
    await expect(page.getByLabel('Answer 1')).toHaveValue('kept');
    expect(state.attempts).toBe(0);
  });

  test('FR-005: past the submit deadline only "Start a new attempt" is offered, with the no-score notice', async ({ page }) => {
    const started = new Date(Date.now() - 70 * 60_000).toISOString();
    await open(page, {
      inProgress: { attempt_id: ATTEMPT, started_at: started, time_limit_minutes: 60, answers: [], submit_deadline_passed: true },
    });
    await expect(page.getByText('Your previous attempt ran out of time and was not submitted. It has no score.')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Continue', exact: true })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Start a new attempt' })).toBeVisible();
  });

  test('FR-005: an API that sends no deadline field is not read as overdue', async ({ page }) => {
    const started = new Date(Date.now() - 70 * 60_000).toISOString();
    await open(page, {
      inProgress: { attempt_id: ATTEMPT, started_at: started, time_limit_minutes: 60, answers: [] },
    });
    await expect(page.locator('[data-exam-room-surface="reading"]')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Continue', exact: true })).toBeVisible();
    await expect(page.getByText(/no score/)).toHaveCount(0);
  });
});

test.describe('in the room', () => {
  test('top bar, passage and question panes: "Reading · title", "Passage 1 of 1", never the email', async ({ page }) => {
    await enter(page);
    await expect(page.getByText('Reading · Native Reading fixture')).toBeVisible();
    await expect(page.getByText('Passage 1 of 1')).toBeVisible();
    await expect(page.getByText('A short passage')).toBeVisible();
    await expect(page.getByLabel('Answer 1')).toBeVisible();
    await expect(page.locator('body')).not.toContainText(EMAIL);
  });

  test('answering saves on its own, the strip marks answered questions, the saved time shows', async ({ page }) => {
    const { state } = await enter(page);
    await expect(strip(page)).toHaveCount(3);
    await expect(cell(page, 1)).not.toHaveAttribute('data-answered', '');
    await page.getByLabel('Answer 1').fill('first idea');
    await expect.poll(() => state.answers.get(1)).toBe('first idea');
    await expect(cell(page, 1)).toHaveAttribute('data-answered', '');
    await expect(page.getByText(/^Saved at /)).toBeVisible();
    expect(state.dialogs).toEqual([]);
  });

  test('the question strip jumps to a question and a flag toggles on the server', async ({ page }) => {
    const { state } = await enter(page);
    await cell(page, 3).click();
    await expect(cell(page, 3)).toHaveAttribute('aria-current', 'true');
    await page.getByRole('button', { name: 'Flag for review' }).click();
    await expect.poll(() => state.flags.get(3)?.flagged).toBe(true);
    await expect(cell(page, 3)).toHaveAttribute('data-flagged', '');
    await expect(page.locator('.exam-review-flag-status')).toHaveCount(0);
    await page.getByRole('button', { name: 'Remove flag' }).click();
    await expect.poll(() => state.flags.get(3)?.flagged).toBe(false);
    await expect(cell(page, 3)).not.toHaveAttribute('data-flagged', '');
    await expect(page.locator('.exam-review-flag-status')).toHaveCount(0);
  });

  test('a save that fails says so and keeps the answer; it is sent when the server answers again', async ({ page }) => {
    const { state } = await enter(page, { fixture: { saveFails: true } });
    await page.getByLabel('Answer 1').fill('typed while the server is down');
    await expect(page.getByText('Not saved. Retrying…')).toBeVisible({ timeout: 15_000 });
    await expect(page.getByLabel('Answer 1')).toHaveValue('typed while the server is down');
    state.saveFails = false;
    await expect.poll(() => state.answers.get(1), { timeout: 30_000 }).toBe('typed while the server is down');
    await expect(page.getByText(/^Saved at /)).toBeVisible({ timeout: 15_000 });
  });

  test('submit box lists blank questions, "Return to test" keeps working, then one submit shows the result', async ({ page }) => {
    const { state } = await enter(page);
    await page.getByLabel('Answer 1').fill('first idea');
    await page.getByRole('radiogroup', { name: 'Answer 2', exact: true }).getByRole('radio', { name: 'TRUE', exact: true }).check();
    await expect.poll(() => state.answers.size).toBe(2);
    await page.getByRole('button', { name: 'Submit', exact: true }).click();
    const box = page.getByRole('alertdialog', { name: 'Submit with 1 unanswered question?' });
    await expect(box).toContainText('Question Q3 is blank');
    await box.getByRole('button', { name: 'Return to test' }).click();
    await expect(box).toHaveCount(0);
    expect(state.submits).toHaveLength(0);
    await page.getByRole('radio', { name: /First/ }).check();
    await page.getByRole('button', { name: 'Submit', exact: true }).click();
    await page.getByRole('alertdialog', { name: 'Submit test?' }).getByRole('button', { name: 'Submit', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Kết quả' })).toBeVisible();
    expect(state.submits).toHaveLength(1);
    // D-208 (#3295): submitRoom sends only un-ACKed or server-diverged deltas via readingSubmitAnswers after flush.
    expect(state.submits[0].answers).toEqual([]);
    expect([...state.answers.entries()].sort((a, b) => a[0] - b[0])).toEqual([
      [1, 'first idea'],
      [2, 'TRUE'],
      [3, 'A'],
    ]);
    expect(state.dialogs).toEqual([]);
  });

  test('a submit the server refuses is not shown as done: the box stays with a retry', async ({ page }) => {
    const { state } = await enter(page, { fixture: { submitStatus: 500 } });
    await page.getByLabel('Answer 1').fill('first idea');
    await page.getByRole('button', { name: 'Submit', exact: true }).click();
    await page.getByRole('alertdialog').getByRole('button', { name: 'Submit', exact: true }).click();
    await expect(page.getByText('We could not submit your answers. Check your connection, then try again.')).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Kết quả' })).toHaveCount(0);
    state.submitStatus = 200;
    await page.getByRole('alertdialog').getByRole('button', { name: 'Submit', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Kết quả' })).toBeVisible();
  });
});

test.describe('connection, session, time and sealed', () => {
  test('offline: the banner, a locked submit, work kept and not sent; back online the answer is saved', async ({ page, context }) => {
    const { state } = await enter(page);
    await expect(page.locator('[data-exam-room][data-surface="reading"]')).toBeVisible();
    // setOffline does not stop requests that a Playwright route answers, so the fixture drops the saves too.
    state.saveFails = true;
    await context.setOffline(true);
    await expect(page.getByText(/Connection lost/)).toBeVisible();
    await page.getByLabel('Answer 1').fill('typed offline');
    await expect(page.getByRole('button', { name: /Waiting for connection/ })).toBeDisabled();
    // Longer than the save debounce: the server must still have nothing while offline.
    await page.waitForTimeout(1500);
    await expect(page.getByLabel('Answer 1')).toHaveValue('typed offline');
    expect(state.answers.has(1)).toBe(false);
    state.saveFails = false;
    await context.setOffline(false);
    await expect(page.getByText('Back online. Your work has been saved.')).toBeVisible({ timeout: 30_000 });
    await expect.poll(() => state.answers.get(1), { timeout: 30_000 }).toBe('typed offline');
  });

  test('401 on save: the sign-in-again box stays in the room and the text is still in the field', async ({ page }) => {
    const { state } = await enter(page, { fixture: { saveStatus: 401 } });
    await page.getByLabel('Answer 1').fill('half done');
    const box = page.getByRole('alertdialog', { name: 'Your session has expired' });
    await expect(box).toBeVisible({ timeout: 15_000 });
    await expect(box.getByRole('link', { name: 'Sign in again' })).toBeVisible();
    await page.waitForTimeout(1500);
    expect(new URL(page.url()).pathname).toBe('/reading/exam/session');
    await expect(page.getByLabel('Answer 1')).toHaveValue('half done');
    expect(state.dialogs).toEqual([]);
  });

  test('time up: the answers are sent once on their own and the confirmation shows', async ({ page }) => {
    const started = new Date(Date.now() - (60 * 60_000 - 4_000)).toISOString();
    const { state } = await open(page, {
      inProgress: { attempt_id: ATTEMPT, started_at: started, time_limit_minutes: 60, answers: [{ q_num: 1, user_answer: 'late' }], submit_deadline_passed: false },
    });
    await expect(page.locator('[data-exam-room-surface="reading"]')).toBeVisible();
    await page.getByRole('button', { name: 'Continue', exact: true }).click();
    await expect(page.locator('[data-exam-room][data-surface="reading"]')).toBeVisible();
    await expect.poll(() => state.submits.length, { timeout: 30_000 }).toBe(1);
    // D-208 (#3295): Q1 is already persisted in inProgress.answers so submitRoom sends no duplicate delta.
    expect(state.submits[0].answers).toEqual([]);
    expect(state.answers.get(1)).toBe('late');
    await expect(page.getByRole('heading', { name: 'Kết quả' })).toBeVisible({ timeout: 15_000 });
  });

  test('time up and the server cannot be reached: "not confirmed", never "submitted"', async ({ page }) => {
    const started = new Date(Date.now() - (60 * 60_000 - 3_000)).toISOString();
    const { state } = await open(page, {
      fixture: { submitStatus: 500 },
      inProgress: { attempt_id: ATTEMPT, started_at: started, time_limit_minutes: 60, answers: [{ q_num: 1, user_answer: 'late' }], submit_deadline_passed: false },
    });
    await page.getByRole('button', { name: 'Continue', exact: true }).click();
    await expect(page.locator('[data-outcome]').getByText(/We have not confirmed your submission yet/)).toBeVisible({ timeout: 30_000 });
    await expect(page.getByText('Your answers have been saved and submitted.')).toHaveCount(0);
    expect(state.submits.length).toBeGreaterThanOrEqual(1);
  });

  test('a sealed mock reply hands the learner back to the sitting and shows no score', async ({ page }) => {
    // The page's own mock hook (public/js/mock-exam-hook.js) decides what a sealed reply is.
    const handBack = page.waitForRequest(/\/mock-exam\?.*done=reading/);
    await page.route(/\/mock-exam\?/, (route) => route.abort()); // keep the page, the request is what we check
    const { state } = await enter(page, { fixture: { submitReply: { received: true, sealed: true } } });
    await expect(page.locator('[data-exam-room][data-surface="reading"]')).toBeVisible();
    await page.getByLabel('Answer 1').fill('first idea');
    await page.getByRole('button', { name: 'Submit', exact: true }).click();
    await page.getByRole('alertdialog').getByRole('button', { name: 'Submit', exact: true }).click();
    await handBack;
    expect(state.submits).toHaveLength(1);
    // D-208 (#3295): Q1 is flushed and ACKed before submit so submitRoom sends no duplicate delta.
    expect(state.submits[0].answers).toEqual([]);
    expect(state.answers.get(1)).toBe('first idea');
  });
});

test.describe('two tabs (FR-015)', () => {
  test('the second tab is told, cannot submit, and takes over with "Use this tab"', async ({ page, context }) => {
    const first = await enter(page);
    await page.getByLabel('Answer 1').fill('typed in the first tab');
    await expect.poll(() => first.state.answers.get(1)).toBe('typed in the first tab');

    const other = await context.newPage();
    const second = await open(other, {
      inProgress: { attempt_id: ATTEMPT, started_at: new Date().toISOString(), time_limit_minutes: 60, answers: [{ q_num: 1, user_answer: 'typed in the first tab' }] },
    });
    await other.getByRole('button', { name: 'Continue', exact: true }).click();
    await expect(other.getByText('This test is open in another tab.')).toBeVisible();
    await expect(other.getByRole('button', { name: 'Submit', exact: true })).toBeDisabled();
    const before = second.state.saves.length;
    await other.getByLabel('Answer 1').fill('typed in the second tab', { force: true }).catch(() => {});
    await other.waitForTimeout(1500);
    expect(second.state.saves.length).toBe(before);

    await other.getByRole('button', { name: 'Use this tab' }).click();
    await expect(other.getByText('This test is open in another tab.')).toHaveCount(0, { timeout: 15_000 });
    await expect(other.getByLabel('Answer 1')).toBeEditable();
    await expect(page.getByText('This test is open in another tab.')).toBeVisible({ timeout: 15_000 });
  });
});

/** What the server would send for the attempt in progress, built from what the fixture stored. */
const progress = (state) => ({
  attempt_id: ATTEMPT, started_at: state.startedAt, time_limit_minutes: 60, submit_deadline_passed: false,
  answers: [...state.answers].map(([q_num, user_answer]) => ({ q_num, user_answer })),
});

test.describe('leaving and coming back (ROOM-READING C6)', () => {
  test('every text in the room uses the new UI fonts, and the passage title is not page-sized', async ({ page }) => {
    await enter(page);
    const other = await page.locator('[data-exam-room]').evaluate((room) => {
      const walker = document.createTreeWalker(room, NodeFilter.SHOW_TEXT);
      const found = [];
      while (walker.nextNode()) {
        const el = walker.currentNode.parentElement;
        const text = walker.currentNode.textContent.trim();
        if (text && el.offsetParent && !/^"?Source S/.test(getComputedStyle(el).fontFamily)) found.push(text);
      }
      return found;
    });
    expect(other).toEqual([]);
    await expect(page.locator('.exam-passage__title')).toHaveCSS('font-size', '24px');
    // The bar and the question column name the same thing.
    await expect(page.locator('.exam-questions__part-heading')).toContainText('Passage 1');
  });

  test('Options > Text size changes the passage, the questions and the answer box, as in the old player', async ({ page }) => {
    await enter(page);
    const paper = [page.getByText('Paragraph A explains'), page.locator('.exam-q__prompt').first(), page.locator('.exam-q__option-text').first(), page.getByLabel('Answer 1')];
    await page.getByRole('button', { name: 'Options' }).click();
    for (const [choice, size] of [['small', '16px'], ['medium', '17px'], ['large', '19px']]) {
      await page.getByLabel('Text size').selectOption(choice);
      for (const part of paper) await expect(part).toHaveCSS('font-size', size);
    }
    await page.reload();
    await expect.poll(() => page.evaluate(() => document.body.dataset.textSize)).toBe('large');
  });

  test('FR-014: an answer typed offline survives a reload and is saved after "Continue"', async ({ page }) => {
    const inProgress = progress({ startedAt: new Date().toISOString(), answers: new Map([[1, 'saved']]) });
    const { state } = await open(page, { inProgress });
    await page.getByRole('button', { name: 'Continue', exact: true }).click();
    await expect(page.getByLabel('Answer 1')).toHaveValue('saved');
    state.saveFails = true;
    await page.getByLabel('Answer 1').fill('typed offline');
    await expect.poll(() => state.saves.length).toBeGreaterThan(0);
    await page.reload();
    expect(state.answers.get(1)).toBe('saved');
    state.saveFails = false;
    await page.getByRole('button', { name: 'Continue', exact: true }).click();
    await expect(page.getByLabel('Answer 1')).toHaveValue('typed offline');
    await expect.poll(() => state.answers.get(1), { timeout: 15_000 }).toBe('typed offline');
    expect(state.attempts).toBe(0);
  });

  test('FR-014: a value typed inside the save delay and left at once is kept too', async ({ page }) => {
    const { state } = await open(page, { inProgress: progress({ startedAt: new Date().toISOString(), answers: new Map() }) });
    await page.getByRole('button', { name: 'Continue', exact: true }).click();
    await expect(page.getByLabel('Answer 1')).toBeEditable();
    state.saveFails = true;
    await page.getByLabel('Answer 1').fill('last word');
    await page.reload();
    state.saveFails = false;
    await page.getByRole('button', { name: 'Continue', exact: true }).click();
    await expect.poll(() => state.answers.get(1), { timeout: 15_000 }).toBe('last word');
  });

  test('an attempt begun in the old player continues in the room: same attempt, same answers', async ({ page }) => {
    const old = fixture({ startedAt: new Date().toISOString() });
    let started = false;
    const handleApi = async (call) => {
      if (call.request.method() === 'POST' && call.url.pathname === STARTED) started = true;
      if (started && call.url.pathname === '/api/reading/test/RD-NATIVE-1/boot') {
        await call.route.fulfill({ json: { test: testBundle(), in_progress: { ...progress(old.state), renderer_affinity: 'next' } }, headers: cors });
        return true;
      }
      return old.handleApi(call);
    };
    await installReadingHarness(page, { handleApi, examRooms: [] });
    await page.getByRole('button', { name: 'Start test' }).click();
    await expect(page.locator('[data-exam-room]')).toHaveCount(0);
    await page.getByLabel('Answer 1').fill('from the old player');
    await expect.poll(() => old.state.answers.get(1)).toBe('from the old player');

    await page.goto(ROOM);
    await page.getByRole('button', { name: 'Continue', exact: true }).click();
    await expect(page.locator('[data-exam-room][data-surface="reading"]')).toBeVisible();
    await expect(page.getByLabel('Answer 1')).toHaveValue('from the old player');
    await page.getByLabel('Answer 1').fill('finished in the room');
    await expect.poll(() => old.state.answers.get(1)).toBe('finished in the room');
    expect(old.state.attempts).toBe(1);
  });
});

// Turning on Reading alone also changes what a mock test shows inside its frame: the real
// runner (old look) with the real embedded player.
test.describe('mock room off, Reading room on (ROOM-READING C6)', () => {
  const SITTING = '22222222-2222-4222-8222-222222222222';
  const SITTING_PATH = `/api/mock-exams/sittings/${SITTING}`;

  test('offline, time up, submit once, then the next section', async ({ page }) => {
    const { state, handleApi } = fixture({ startedAt: new Date().toISOString() });
    page.on('dialog', async (dialog) => { if (dialog.type() !== 'beforeunload') state.dialogs.push(dialog.message()); await dialog.accept(); });
    const sectionCalls = [];
    const current = {
      sitting: {
        id: SITTING, mock_exam_id: 'exam-1', user_id: '00000000-0000-4000-8000-0000000000bb', status: 'registered', sealed: true,
        listening_attempt_id: null, reading_attempt_id: null,
        listening_submitted_at: null, reading_submitted_at: null, writing_submitted_at: null, writing_submission: {},
      },
      exam: {
        listening_test_id: null, reading_test_code: 'RD-NATIVE-1', reading_title: 'Mock fixture',
        writing_task1: null, writing_task2: { prompt: 'Discuss both views.' }, speaking_topic_set: { part1: ['Work'] },
        total_minutes: 120, reading_minutes: 60, writing_minutes: 60, review_sla_days: 3,
      },
      exam_mode: 'sequential', assigned_skills: null, active_section: 'reading', collected_section: null,
      section_time_left_seconds: 600, section_duration_seconds: 600,
    };
    state.submitReply = { received: true, sealed: true };
    const mockApi = async (call) => {
      const { route, request, url } = call;
      if (url.pathname.startsWith(SITTING_PATH)) {
        const action = url.pathname.slice(SITTING_PATH.length);
        if (request.method() === 'POST' && action.startsWith('/sections/')) sectionCalls.push(action);
        if (action === '/sections/reading/submit') {
          current.sitting.reading_submitted_at = new Date().toISOString();
          current.collected_section = 'reading';
          current.section_time_left_seconds = 0;
        }
        await route.fulfill({ json: request.method() === 'GET' && !action ? current : { ok: true }, headers: cors });
        return true;
      }
      if (request.method() === 'POST' && url.pathname === STARTED) current.sitting.reading_attempt_id = ATTEMPT;
      return handleApi(call);
    };
    await installReadingHarness(page, { route: `/mock-exam?sitting=${SITTING}`, handleApi: mockApi, examRooms: ['reading'] });

    const paper = page.frameLocator('iframe');
    await expect(paper.locator('[data-exam-room][data-surface="reading"]')).toBeVisible({ timeout: 20_000 });
    await expect(page.locator('[data-exam-room][data-surface="mock"]')).toHaveCount(0);
    await expect(paper.getByRole('button', { name: /^(Submit|Leave test|Abandon test)$/ })).toHaveCount(0);
    await paper.getByLabel('Answer 1').fill('saved online');
    await expect.poll(() => state.answers.get(1)).toBe('saved online');

    state.saveFails = true;
    await page.context().setOffline(true);
    await paper.getByLabel('Answer 1').fill('typed offline');
    await page.waitForTimeout(1200);
    expect(state.answers.get(1)).toBe('saved online');
    state.saveFails = false;
    await page.context().setOffline(false);
    await expect.poll(() => state.answers.get(1), { timeout: 20_000 }).toBe('typed offline');

    // Time runs out with an edit still inside the save delay.
    current.section_time_left_seconds = 2;
    await page.evaluate(() => window.dispatchEvent(new Event('online')));
    await page.waitForTimeout(1000);
    await paper.getByLabel('Answer 1').fill('last second');
    await expect.poll(() => sectionCalls, { timeout: 20_000 }).toEqual(['/sections/reading/submit']);
    expect(state.answers.get(1)).toBe('last second');
    expect(state.submits).toHaveLength(1);
    expect(state.attempts).toBe(1);
    await expect(page.locator('iframe')).toHaveCount(0);

    Object.assign(current, { active_section: 'writing', collected_section: null, section_time_left_seconds: 600, section_duration_seconds: 600 });
    await page.evaluate(() => window.dispatchEvent(new Event('online')));
    await expect(page.getByLabel('Answer for Task 1')).toBeVisible({ timeout: 15_000 });
    expect(state.dialogs).toEqual([]);
  });
});
