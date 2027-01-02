// READING-PASSAGE-PLAIN-1 (item 1153, D-1510): the passage is readable while the scripts that render it are missing or
// late, on the test page, in the exam room and on the review. Invented text.
const { test, expect } = require('@playwright/test');
const { ATTEMPT, cors, installReadingHarness, ROOM_ON } = require('./reading-native-harness');

const LINE = 'The potters of the valley dug their clay by hand\nand carried it up to the kiln before the rain came. ';
const body = [
  '*Invented opening line.* It introduces the valley.',
  // Taller as a table than as plain lines, so the text below it moves when the full version arrives.
  ['| Year | Pots |', '|---|---|', ...Array.from({ length: 14 }, (_, n) => `| ${1901 + n} | ${12 + n} |`)].join('\n'),
  ...['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H'].map((label, n) => `**${label}** Paragraph number ${n + 1} starts here. ${LINE.repeat(6)}`),
].join('\n\n');
const passages = [{ id: 'p1', passage_order: 1, title: 'Potters', body_markdown: body }];
const paper = {
  test_id: 'RD-NATIVE-1', title: 'Plain passage', module: 'academic', test_type: 'mini', time_limit_minutes: 60, total_questions: 1, passages,
  questions: [{ q_num: 1, passage_order: 1, question_type: 'short_answer', prompt: 'What did they dig?' }],
};
const review = {
  attempt_id: ATTEMPT, test_id: 'RD-NATIVE-1', title: 'Plain passage', status: 'submitted', score: 0, max_score: 1, band_estimate: 4, skill_breakdown: {}, passages,
  review: [{ q_num: 1, passage_order: 1, correct: false, question_type: 'short_answer', prompt: 'What did they dig?', user_answer: 'sand', expected: 'clay' }],
};
const me = {
  id: '00000000-0000-4000-8000-0000000000bb', email: 'reading-native@test.local', display_name: 'Học viên thử', avatar_url: null, role: 'user',
  is_active: true, onboarding_completed: true, target_band: null, exam_date: null, self_level: null, preferred_topics: [], permissions: [],
  vocab_bank_enabled: false, d1_enabled: false, d3_enabled: false, flashcard_enabled: false, vocab_curated_enabled: false, learner_v2_enabled: true,
};
const MISSING = { marked: '**/vendor/marked.min.js', DOMPurify: '**/vendor/purify.min.js', 'markdown.js': '**/js/markdown.js' };
const SURFACES = {
  exam: { route: '/reading/exam/session?test_id=RD-NATIVE-1', text: '.reading-next-passage-body' },
  room: { route: '/reading/exam/session?test_id=RD-NATIVE-1', text: '.reading-next-passage-body', examRooms: ['reading'] },
  review: { route: `/reading/review?attempt_id=${ATTEMPT}`, text: '.rr-passage__body' },
  'new review': { route: `/reading/review?attempt_id=${ATTEMPT}`, text: '.rv2-root .rr-passage__body', me },
};

const inExam = (surface) => surface === 'exam' || surface === 'room';

async function open(page, surface, width) {
  await page.setViewportSize({ width, height: 800 });
  const inProgress = { attempt_id: ATTEMPT, started_at: new Date().toISOString(), time_limit_minutes: 60, renderer_affinity: 'next', answers: [] };
  await installReadingHarness(page, {
    ...(SURFACES[surface].examRooms && { examRooms: SURFACES[surface].examRooms }), route: SURFACES[surface].route, realMarkdown: true, bundle: paper, inProgress,
    handleApi: async ({ route, url }) => {
      const json = url.pathname.endsWith(`/attempts/${ATTEMPT}/review`) ? review
        : url.pathname === '/auth/me' ? SURFACES[surface].me : url.pathname === '/api/review-notes' ? { notes: [] } : null;
      if (!json) return false;
      await route.fulfill({ json, headers: cors });
      return true;
    },
  });
  await enter(page, surface);
}
async function enter(page, surface) {
  if (inExam(surface)) await page.getByRole('button', { name: surface === 'room' || ROOM_ON ? 'Continue' : 'Resume test', exact: true }).click();
  // On a phone the new review shows the questions first.
  if (surface === 'new review' && page.viewportSize().width < 768) await page.getByRole('button', { name: 'Bài đọc', exact: true }).click();
  await expect(page.locator(`${SURFACES[surface].text} p`).nth(8)).toBeVisible();
}
const starts = (page, surface) => page.locator(`${SURFACES[surface].text} p`).evaluateAll((els) => els.map((el) => el.textContent.replace(/\s+/g, ' ').slice(0, 22)));
const labelled = ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H'].map((label, n) => `${label} Paragraph number ${n + 1} s`);

async function select(page, words) {
  await page.evaluate((needle) => {
    const walker = document.createTreeWalker(document.querySelector('.reading-next-passage-body'), NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const at = node.data.indexOf(needle);
      if (at < 0) continue;
      node.parentElement.scrollIntoView({ block: 'center' });
      window.getSelection().setBaseAndExtent(node, at, node, at + needle.length);
      node.parentElement.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, clientX: 60, clientY: 300 }));
      return;
    }
    throw new Error('words not found');
  }, words);
}
const marked = (page) => page.evaluate(() => [...(CSS.highlights.get('reading-highlight') || [])].map(String));

for (const surface of Object.keys(SURFACES)) for (const width of [360, 1280]) {
  for (const [name, url] of Object.entries(MISSING)) {
    test(`${surface} ${width}px without ${name}: paragraphs apart, labels first, no marks`, async ({ page }) => {
      await page.route(url, (route) => route.fulfill({ status: 404, body: '' }));
      await open(page, surface, width);
      const text = page.locator(SURFACES[surface].text);
      expect((await starts(page, surface)).slice(2, 10)).toEqual(labelled);
      await expect(text).not.toContainText('*');
      await expect(text.locator('pre')).toHaveCount(0);
      const boxes = await text.locator('p').evaluateAll((els) => els.slice(0, 9).map((el) => el.getBoundingClientRect().toJSON()));
      for (let n = 1; n < boxes.length; n += 1) expect(boxes[n].top - boxes[n - 1].bottom).toBeGreaterThan(8);
      expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
      if (inExam(surface)) {
        await select(page, 'Paragraph number 2');
        await expect(page.getByRole('button', { name: 'Highlight', exact: true })).toHaveCount(0);
      }
    });
  }

  test(`${surface} ${width}px: a script that comes after the wait turns the text full and keeps the place`, async ({ page }) => {
    let release;
    const held = new Promise((resolve) => { release = resolve; });
    await page.route(MISSING.marked, async (route) => { await held; await route.continue(); });
    await page.clock.install();
    await open(page, surface, width);
    await page.clock.runFor(12_000);
    const reading = page.locator(`${SURFACES[surface].text} p`, { hasText: 'Paragraph number 6' });
    const top = () => reading.evaluate((el) => el.getBoundingClientRect().top);
    await reading.evaluate((el) => el.scrollIntoView({ block: 'start', behavior: 'instant' }));
    const before = await top();
    release();
    await page.waitForFunction(() => Boolean(window.marked?.parse && window.renderMarkdown));
    await page.clock.runFor(3_000);
    await expect(page.locator(`${SURFACES[surface].text} strong`).first()).toBeAttached();
    await expect(page.locator('[data-passage-plain]')).toHaveCount(0);
    await expect(page.locator(`${SURFACES[surface].text} table`)).toHaveCount(1);
    expect(Math.abs(await top() - before)).toBeLessThan(4);
  });
}

for (const surface of ['exam', 'room']) test(`${surface}: marks made on the full text survive a load without the scripts`, async ({ page }) => {
  await open(page, surface, 1280);
  await expect(page.locator('.reading-next-passage-body strong').first()).toBeAttached();
  await select(page, 'Paragraph number 2');
  await page.getByRole('button', { name: 'Highlight', exact: true }).click();
  await expect.poll(() => marked(page)).toEqual(['Paragraph number 2']);
  if (surface === 'room') {
    await select(page, 'Paragraph number 3');
    await page.getByRole('button', { name: 'Note', exact: true }).click();
    await page.getByLabel('Your note').fill('check this one');
    await page.getByRole('button', { name: 'Save note' }).click();
    await expect(page.getByRole('button', { name: 'Note 1' })).toBeVisible();
  }

  await page.route(MISSING.marked, (route) => route.abort());
  await page.reload();
  await enter(page, surface);
  await expect(page.locator('[data-passage-plain]')).toBeVisible();
  expect(await marked(page)).toEqual([]);
  await expect(page.getByRole('button', { name: 'Note 1' })).toHaveCount(0);

  await page.unroute(MISSING.marked);
  await page.reload();
  await enter(page, surface);
  await expect.poll(() => marked(page)).toEqual(['Paragraph number 2']);
  if (surface === 'room') {
    await page.getByRole('button', { name: 'Note 1' }).click();
    await expect(page.getByText('check this one')).toBeVisible();
  }
});
