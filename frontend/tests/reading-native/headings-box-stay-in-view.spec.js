// Mục 1036 · D-1338: a question matched to a heading, reached by its number or by Tab, is never behind the sticky
// "List of Headings" box; and the bottom bar of the room keeps its height while an answer is being saved.
// Each test names its room itself, so both run whatever READING_EXAM_ROOM_FLAG says.
const { test, expect } = require('@playwright/test');
const { ATTEMPT, cors, installReadingHarness } = require('./reading-native-harness');

const SHORT = 'An unexpected consequence';
const LONG = 'An unexpected consequence of agricultural reform in the northern provinces that went unnoticed until many decades after the event';
const NUMERALS = ['i', 'ii', 'iii', 'iv', 'v', 'vi', 'vii', 'viii', 'ix', 'x'];

function bundle(headings, text) {
  const options = NUMERALS.slice(0, headings).map((label) => ({ label, text }));
  const question = (q_num, question_type, extra) => ({ q_num, passage_order: 1, question_type, ...extra });
  return {
    test_id: 'RD-NATIVE-1', title: 'Headings fixture', module: 'academic', time_limit_minutes: 60, total_questions: 13,
    passages: [{ id: 'p1', passage_order: 1, title: 'A passage', body_markdown: 'Paragraph A explains the first idea.' }],
    questions: [
      ...[1, 2, 3].map((n) => question(n, 'short_answer', { prompt: `What is idea ${n}?` })),
      ...[4, 5, 6, 7, 8, 9].map((n) => question(n, 'matching_headings', { prompt: `Paragraph ${'ABCDEF'[n - 4]}`, payload: { options } })),
      ...[10, 11, 12, 13].map((n) => question(n, 'short_answer', { prompt: `What is idea ${n}?` })),
    ],
  };
}

async function open(page, [width, height], data, newRoom) {
  await page.setViewportSize({ width, height });
  await installReadingHarness(page, {
    bundle: data,
    examRooms: newRoom ? ['reading'] : [],
    inProgress: { attempt_id: ATTEMPT, started_at: new Date().toISOString(), time_limit_minutes: 60, renderer_affinity: 'next', answers: [] },
    handleApi: async ({ route, request, url }) => {
      if (request.method() !== 'PATCH' || !url.pathname.endsWith('/answers')) return false;
      await new Promise((done) => setTimeout(done, 700));
      await route.fulfill({ json: {}, headers: cors });
      return true;
    },
  });
  await page.getByRole('button', { name: newRoom ? 'Continue' : 'Resume test', exact: true }).click();
}

/** Press the question's number and nothing else: the room itself must bring it into view. */
async function jumpTo(page, width, q, newRoom) {
  if (!newRoom) return page.locator(`.exam-palette button[data-q="${q}"]`).click();
  if (width >= 1024) return page.locator(`button[data-q="${q}"]`).click();
  await page.getByRole('button', { name: 'Review', exact: true }).click();
  return page.getByRole('dialog').locator(`button[data-q="${q}"]`).click();
}

/** Whether the number and the select of question `q` are clear in the column and not behind the box. */
const place = (page, q) => page.evaluate((q) => {
  const card = document.getElementById(`q-${q}`);
  let column = card.parentElement;
  while (!/auto|scroll/.test(getComputedStyle(column).overflowY)) column = column.parentElement;
  const [c, box] = [column, document.querySelector('.exam-headings-box')].map((node) => node.getBoundingClientRect());
  return [card.querySelector('.exam-q__num'), card.querySelector('select')].every((node) => {
    const r = node.getBoundingClientRect();
    return r.height > 0 && r.top >= c.top - 1 && r.bottom <= c.bottom + 1 && (r.top >= box.bottom - 1 || r.bottom <= box.top + 1);
  });
}, q);
const seen = (page, q) => expect.poll(() => place(page, q), { message: `question ${q} is in view and not behind the box` }).toBe(true);

for (const newRoom of [false, true]) {
  const room = newRoom ? 'new room' : 'old room';
  for (const size of [[1024, 768], [1280, 720], [1366, 657], [390, 844]]) {
    for (const [headings, text] of [[9, SHORT], [10, LONG]]) {
      test(`${room}, ${size.join('x')}, ${headings} headings: by number, Tab and Shift+Tab the question is not behind the box`, async ({ page }) => {
        await open(page, size, bundle(headings, text), newRoom);
        // On a phone the new room starts on the passage, with the questions still hidden.
        for (const q of [4, 7, 9]) {
          await jumpTo(page, size[0], q, newRoom);
          await seen(page, q);
        }
        for (const [key, from] of [['Tab', 4], ['Shift+Tab', 9]]) {
          await page.locator(`#q-${from} select`).focus();
          const visited = new Set();
          for (let step = 0; step < 14; step += 1) {
            await page.keyboard.press(key);
            const q = await page.evaluate(() => (document.activeElement.tagName === 'SELECT' ? Number(document.activeElement.closest('.exam-q')?.dataset.q) : 0));
            if (!q) continue;
            visited.add(q);
            await seen(page, q);
          }
          expect(visited.size).toBe(5);
        }
      });
    }
  }
}

test('nine one-line headings keep the box in place at 1280x720 in the new room', async ({ page }) => {
  await open(page, [1280, 720], bundle(9, SHORT), true);
  await jumpTo(page, 1280, 9, true);
  await seen(page, 9);
  await expect(page.locator('.exam-headings-box')).toBeInViewport({ ratio: 1 });
  await expect(page.locator('.exam-headings-box')).toHaveCSS('position', 'sticky');
});

for (const width of [390, 768, 1024, 1112, 1280]) {
  test(`${width}: the bottom bar and Submit do not move while an answer is being saved`, async ({ page }) => {
    await open(page, [width, 844], bundle(9, SHORT), true);
    await jumpTo(page, width, 1, true);
    const submit = page.getByRole('button', { name: 'Submit', exact: true });
    await submit.waitFor();
    await page.evaluate(() => {
      const button = [...document.querySelectorAll('button')].filter((node) => node.textContent.trim() === 'Submit').at(-1);
      window.__places = new Set();
      const look = () => {
        const r = button.getBoundingClientRect();
        window.__places.add([r.left, r.top, button.closest('footer, [class*=bottomBar]').getBoundingClientRect().height].map(Math.round).join());
        requestAnimationFrame(look);
      };
      look();
    });
    await page.locator('#q-1 input').fill('coal');
    await expect(page.getByText('Saving…', { exact: true }).first()).toBeInViewport({ ratio: 1 });
    await expect(submit).toBeDisabled();
    await expect(submit).toHaveAccessibleDescription('Saving your answers…');
    await expect(submit).toBeEnabled();
    expect(await page.evaluate(() => [...window.__places])).toHaveLength(1);
  });
}
