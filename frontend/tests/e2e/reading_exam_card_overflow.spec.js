// READING-EXAM-CARD-OVERFLOW-1 (#252, D-277): behavioral layout check for
// `.exam-card` and `.exam-card--results` using the real Reading exam CSS.
// No backend, no source-reading CSS assertions (TESTPOLICY-0057).
const { test, expect } = require('@playwright/test');

const HTML = ({ title, meta, resume, results }) => {
  const cardClass = results ? 'exam-card exam-card--results' : 'exam-card';
  const actions = resume
    ? '<a class="exam-btn" href="/reading">← Back</a>'
      + '<button class="exam-btn exam-btn--primary" type="button">Resume test</button>'
      + '<button class="exam-btn" type="button">Start a new attempt</button>'
    : '<a class="exam-btn" href="/reading">← Back</a>'
      + '<button class="exam-btn exam-btn--primary" type="button">Start test</button>';
  return '<!doctype html><html lang="en"><head>'
    + '<meta name="viewport" content="width=device-width, initial-scale=1">'
    + '<link rel="stylesheet" href="/css/reading-exam.css">'
    + '<link rel="stylesheet" href="/css/reading-exam-next.css">'
    + '</head><body style="margin:0">'
    + `<main class="exam-state-shell reading-next-state"><div class="${cardClass}">`
    + `<h1 class="exam-card__title">${title}</h1>`
    + `<div class="exam-card__meta">${meta}</div>`
    + '<div class="exam-rules"><h3>Before you start</h3><ul>'
    + '<li>The timer runs continuously once you start.</li>'
    + '<li>Your answers are saved automatically.</li>'
    + '<li>Reloading the page resumes your current attempt.</li>'
    + '<li>Your answers are submitted automatically when time runs out.</li>'
    + '</ul></div>'
    + `<div class="reading-next-prestart-actions">${actions}</div>`
    + '</div></main></body></html>';
};

async function openCard(page, opts) {
  await page.goto('/tests/e2e/fixtures/harness.html');
  await page.setContent(HTML(opts), { waitUntil: 'load' });
}

const CASES = [
  { name: 'mini pre-start', title: 'ILR-RDG-MINI-1 Reading mini test', meta: '1 passage · 13 questions · 20 minutes', resume: false },
  { name: 'mini resume', title: 'ILR-RDG-MINI-1 Reading mini test', meta: '1 passage · 13 questions · 20 minutes', resume: true },
  { name: 'full pre-start', title: 'Cambridge IELTS 18 Academic Reading Test 3', meta: '3 passages · 40 questions · 60 minutes', resume: false },
  { name: 'full resume', title: 'Cambridge IELTS 18 Academic Reading Test 3', meta: '3 passages · 40 questions · 60 minutes', resume: true },
];

test.describe('390x844 phone viewport', () => {
  test.use({ viewport: { width: 390, height: 844 } });

  for (const c of CASES) {
    test(`${c.name}: no horizontal overflow`, async ({ page }) => {
      await openCard(page, c);
      const docScroll = await page.evaluate(() => document.documentElement.scrollWidth);
      expect(docScroll).toBeLessThanOrEqual(390);
      const cardBox = await page.locator('.exam-card').boundingBox();
      expect(cardBox).not.toBeNull();
      expect(cardBox.x).toBeGreaterThanOrEqual(0);
      expect(cardBox.x + cardBox.width).toBeLessThanOrEqual(390);
    });
  }

  test('results card: no horizontal overflow', async ({ page }) => {
    await openCard(page, { title: 'Results', meta: '3 passages · 40 questions', resume: false, results: true });
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  });
});

test.describe('1280x800 desktop viewport', () => {
  test.use({ viewport: { width: 1280, height: 800 } });

  test('preserves outer widths: .exam-card 786px and .exam-card--results 986px', async ({ page }) => {
    await openCard(page, CASES[0]);
    const cardWidth = await page.locator('.exam-card').evaluate((el) => Math.round(el.getBoundingClientRect().width));
    expect(cardWidth).toBe(786);

    await openCard(page, { title: 'Results', meta: '3 passages · 40 questions', resume: false, results: true });
    const resultsWidth = await page.locator('.exam-card--results').evaluate((el) => Math.round(el.getBoundingClientRect().width));
    expect(resultsWidth).toBe(986);
  });
});
