// READING-SAVE-LAYOUT-SHIFT-1 (item 1243, D-1633): a save in the Reading room learners use today moves nothing. A learner clicks the next field while
// "Saving…" is on screen; when the line pushed the fields away, the click missed and what they typed next was dropped.
// Positions are the ones the browser laid out, for every kind of question, at the largest text size.
const { test, expect } = require('@playwright/test');
const { ATTEMPT, cors, installReadingHarness } = require('./reading-native-harness');

const PIXEL = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==';
const choices = (labels) => ({ options: labels.map((label) => ({ label, text: `invented choice ${label}` })) });
const summary = (summary_text, extra = {}) => ({ word_limit: 'ONE WORD ONLY', template: { summary_text }, ...extra });
const question = (q_num, question_type, prompt, payload) => ({ q_num, passage_order: 1, question_type, prompt, payload });
const bundle = {
  test_id: 'RD-NATIVE-1', title: 'Invented save fixture', module: 'academic', time_limit_minutes: 60, total_questions: 21,
  passages: [{ id: 'p1', passage_order: 1, title: 'Invented passage', body_markdown: 'Invented text.' }],
  questions: [
    question(1, 'short_answer', 'What was sold first?'),
    question(2, 'short_answer', 'What was sold next?'),
    question(3, 'short_answer', 'The shop sold ____ last.'),
    question(4, 'true_false_not_given', 'The town had a shop.'),
    question(5, 'mcq_single', 'Choose one.', choices(['A', 'B'])),
    question(6, 'mcq_single', 'Which TWO are named?', choices(['A', 'B', 'C'])),
    question(7, 'mcq_single', 'Which TWO are named?', choices(['A', 'B', 'C'])),
    question(8, 'matching_headings', 'Paragraph A', choices(['i', 'ii'])),
    question(9, 'matching_features', 'It fell.', choices(['A', 'B'])),
    question(10, 'matching_features', 'It rose.', choices(['A', 'B'])),
    question(11, 'summary_completion', '(see summary above)', summary('In the town the {{11}} tower fell, the {{12}} river froze, the {{13}} market closed and nobody was {{14}} again.')),
    question(12, 'summary_completion', '(see summary above)'),
    question(13, 'summary_completion', '(see summary above)'),
    question(14, 'summary_completion', '(see summary above)'),
    question(15, 'notes_completion', '(see summary above)', summary('Notes\n• first {{15}}\n• second {{16}}')),
    question(16, 'notes_completion', '(see summary above)'),
    question(17, 'table_completion', '(see summary above)', { template: { summary_text: '', headers: ['Year', 'Event'], rows: [['1901', 'the {{17}} fell'], ['1902', 'the {{18}} rose']] } }),
    question(18, 'table_completion', '(see summary above)'),
    question(19, 'diagram_label_completion', 'First callout', { word_limit: 'ONE WORD ONLY', image_url: PIXEL }),
    question(20, 'diagram_label_completion', 'Second callout'),
    question(21, 'short_answer', 'What closed the last shop?'),
  ],
};
const TYPED = [1, 2, 3, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21];

async function open(page, { width, height, embedded = false }) {
  const saves = { hold: false, status: 200, waiting: [] };
  await page.setViewportSize({ width, height });
  await page.addInitScript(() => localStorage.setItem('ielts-text-size', 'large'));
  await installReadingHarness(page, {
    bundle,
    examRooms: [],
    route: `/reading/exam/session?test_id=RD-NATIVE-1${embedded ? '&mock_embed=1' : ''}`,
    inProgress: { attempt_id: ATTEMPT, started_at: new Date().toISOString(), time_limit_minutes: 60, renderer_affinity: 'next', answers: [] },
    handleApi: async ({ route, request, url }) => {
      if (request.method() !== 'PATCH' || !url.pathname.endsWith('/answers')) return false;
      if (saves.hold) await new Promise((resolve) => saves.waiting.push(resolve));
      await route.fulfill({ status: saves.status, json: saves.status === 200 ? { saved: true } : { detail: 'fixture' }, headers: cors });
      return true;
    },
  });
  if (!embedded) await page.getByRole('button', { name: 'Resume test', exact: true }).click();
  await page.getByRole('textbox', { name: 'Answer 1', exact: true }).waitFor();
  return { ...saves, release: () => { saves.hold = false; saves.waiting.splice(0).forEach((go) => go()); }, set: (next) => Object.assign(saves, next) };
}

/** Every field, option and button of the page, by position in the document, plus the bar and the question pane. */
const layout = (page) => page.evaluate(() => [...document.querySelectorAll('#exam-questions, .exam-palette, #exam-questions :is(input, select, button), .exam-palette :is(button, input, label)')]
  .filter((node) => !node.closest('.reading-next-save-banner'))
  .map((node) => { const { x, y, width, height } = node.getBoundingClientRect(); return [node.getAttribute('aria-label')?.replace(', current', '') || node.textContent.trim().slice(0, 30) || node.id || node.value, ...[x, y, width, height].map((n) => Math.round(n * 100) / 100)].join(' | '); }));

/** Fields, options and buttons that a save message lies on. */
const covered = (page) => page.evaluate(() => {
  // What is scrolled out of the question pane is not on screen.
  const pane = document.getElementById('exam-questions').getBoundingClientRect();
  const box = (node) => {
    const own = node.getBoundingClientRect();
    if (!node.closest('#exam-questions')) return own;
    const top = Math.max(own.top, pane.top); const bottom = Math.max(top, Math.min(own.bottom, pane.bottom));
    return { left: own.left, right: own.right, width: own.width, top, bottom };
  };
  const messages = [...document.querySelectorAll('.reading-next-gap-save, .reading-next-save-banner')];
  const controls = [...document.querySelectorAll('#exam-questions :is(input, select, button, .exam-q__option), .exam-palette :is(button, label)')];
  return messages.flatMap((message) => controls.filter((control) => !message.contains(control)).filter((control) => {
    const a = box(message); const b = box(control);
    return a.width && b.width && Math.min(a.right, b.right) - Math.max(a.left, b.left) > 0.5 && Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 0.5;
  }).map((control) => `${message.textContent} on ${control.getAttribute('aria-label') || control.textContent || control.name}`));
});

const answerAll = async (page, text) => {
  for (const n of TYPED) await page.getByRole('textbox', { name: `Answer ${n}`, exact: true }).fill(text);
  await page.locator('input[name="q-4"]').first().check();
  await page.locator('input[name="q-5"]').first().check();
  for (const n of [0, 1]) await page.getByRole('group', { name: /^Choose 2/ }).getByRole('checkbox').nth(n).check();
  await page.getByRole('combobox', { name: 'Answer 8', exact: true }).selectOption('i');
  for (const n of [9, 10]) await page.locator(`input[name="q-${n}"]`).first().check();
};

for (const [width, height, embedded] of [[1280, 800, false], [1280, 800, true], [768, 1024, false], [390, 844, false]]) {
  const where = `${width}px${embedded ? ' inside the mock test' : ''}`;

  test(`${where}: typing goes on in the next field while the answer before it is being saved`, async ({ page }) => {
    const saves = await open(page, { width, height, embedded });
    const first = page.getByRole('textbox', { name: 'Answer 1', exact: true });
    const next = page.getByRole('textbox', { name: 'Answer 2', exact: true });
    // An answered question is indented by 10px, so a long prompt can take one line more. That comes with the first letter, not with the save.
    await first.fill('an older answer');
    await expect(page.locator('#q-1')).toHaveClass(/is-answered/);
    await expect(page.locator('.exam-q.is-unsaved')).toHaveCount(0);
    await page.locator('#q-1').evaluate((card) => card.scrollIntoView({ block: 'start' }));
    await first.selectText();
    const before = await next.boundingBox();
    saves.set({ hold: true });
    await page.keyboard.type('rope');
    await expect(page.locator('#q-1').getByRole('status').filter({ hasText: 'Saving…' })).toBeVisible();
    await expect(page.locator('.exam-palette').getByText('Keep this tab open until saving finishes.')).toBeVisible();
    expect(await next.boundingBox()).toEqual(before);
    // The click a learner aimed before the message appeared.
    await page.mouse.click(before.x + before.width / 2, before.y + before.height / 2);
    await page.keyboard.type('string');
    const during = await layout(page);
    saves.release();
    await expect(page.getByText('Saving…')).toHaveCount(0);
    expect(await layout(page)).toEqual(during);
    await expect(first).toHaveValue('rope');
    await expect(next).toHaveValue('string');
  });

  test(`${where}: every kind of question stays in place while it is saved, and a failed save can be read and retried`, async ({ page }) => {
    const saves = await open(page, { width, height, embedded });
    const toTop = () => page.locator('#exam-questions').evaluate((pane) => { pane.scrollTop = 0; });
    await answerAll(page, 'one');
    await expect(page.getByText('Saving…')).toHaveCount(0);
    await expect(page.locator('.reading-next-save-banner')).toHaveCount(0);
    await toTop();
    const rest = await layout(page);

    saves.set({ hold: true });
    for (const n of TYPED) await page.getByRole('textbox', { name: `Answer ${n}`, exact: true }).fill('two');
    await page.locator('input[name="q-4"]').nth(1).check();
    await page.locator('input[name="q-5"]').nth(1).check();
    await page.getByRole('group', { name: /^Choose 2/ }).getByRole('checkbox').nth(0).uncheck();
    await page.getByRole('group', { name: /^Choose 2/ }).getByRole('checkbox').nth(2).check();
    await page.getByRole('combobox', { name: 'Answer 8', exact: true }).selectOption('ii');
    await expect(page.getByText('Saving…')).toHaveCount(TYPED.length + 5);
    await toTop();
    expect(await layout(page)).toEqual(rest);
    expect(await covered(page)).toEqual([]);
    if (process.env.SHOT) await page.screenshot({ path: `${process.env.SHOT}-${width}${embedded ? 'm' : ''}-saving.png` });

    saves.set({ status: 422 });
    saves.release();
    await expect(page.getByText('Not saved to the server.').first()).toBeVisible();
    await expect(page.getByText('Saving…')).toHaveCount(0);
    // A save that failed for good may take room at its question; it still covers nothing.
    expect(await covered(page)).toEqual([]);
    const retry = page.locator('.reading-next-save-banner').getByRole('button', { name: 'Retry' });
    await expect(page.locator('.reading-next-save-banner span')).toBeInViewport({ ratio: 1 });
    expect(await page.locator('.reading-next-save-banner span').evaluate((node) => { const slot = node.closest('p').getBoundingClientRect(); const text = node.getBoundingClientRect(); return text.top >= slot.top && text.bottom <= slot.bottom; })).toBe(true);
    await expect(retry).toBeInViewport({ ratio: 1 });

    if (process.env.SHOT) await page.screenshot({ path: `${process.env.SHOT}-${width}${embedded ? 'm' : ''}-failed.png` });
    saves.set({ status: 200 });
    await retry.click();
    await expect(page.locator('.reading-next-save-banner')).toHaveCount(0);
    await toTop();
    expect(await layout(page)).toEqual(rest);
    expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBe(0);
  });
}
