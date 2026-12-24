const { test, expect } = require('@playwright/test');
const { ATTEMPT, cors, installReadingHarness } = require('./reading-native-harness');

// EXAM-ROOM-SHEET-COLUMNS-1 (FR-008): ten 44px cells a row, six on a phone, and never a cell
// past the edge of the sheet: a sheet too narrow for the row wraps.
test.describe('the question list behind "Review"', () => {
  const paper = (count) => ({
    test_id: 'RD-NATIVE-1', title: 'Question list', time_limit_minutes: 60, total_questions: count,
    passages: [{ passage_order: 1, title: 'Source', body_markdown: 'Source paragraph.' }],
    questions: Array.from({ length: count }, (_, i) => ({ q_num: i + 1, passage_order: 1, question_type: 'short_answer', prompt: `Question ${i + 1}.` })),
  });
  for (const [width, height, count, perRow] of [
    [360, 780, 40, 6], [390, 844, 40, 6], [500, 844, 40, 9], [767, 900, 40, 10], [768, 900, 40, 10], [768, 900, 10, 10], [1023, 768, 40, 10],
  ]) {
    test(`${count} questions at ${width}px: ${perRow} whole cells a row, in order`, async ({ page }) => {
      await page.setViewportSize({ width, height });
      await installReadingHarness(page, {
        route: '/reading/exam/session?test_id=RD-NATIVE-1&exam_room=on', bundle: paper(count),
        handleApi: async ({ route, request, url }) => {
          if (request.method() !== 'POST' || url.pathname !== '/api/reading/test/RD-NATIVE-1/attempts') return false;
          await route.fulfill({ json: { attempt_id: ATTEMPT, started_at: new Date().toISOString(), time_limit_minutes: 60 }, headers: cors });
          return true;
        },
      });
      await page.getByRole('button', { name: 'Start test' }).click();
      await page.getByRole('button', { name: 'Review', exact: true }).click();
      const sheet = page.getByRole('dialog');
      const cells = sheet.locator('button[data-q]');
      await expect(cells).toHaveCount(count);
      const seen = await sheet.evaluate((dialog) => {
        const grid = dialog.querySelector('button[data-q]').parentElement;
        const body = grid.closest('section').parentElement.getBoundingClientRect();
        const boxes = [...grid.querySelectorAll('button[data-q]')].map((el) => el.getBoundingClientRect());
        const wide = [dialog, ...dialog.querySelectorAll('*')].filter((el) => /auto|scroll/.test(getComputedStyle(el).overflowX) && el.scrollWidth > el.clientWidth).length;
        return {
          firstRow: boxes.filter((box) => box.top === boxes[0].top).length,
          cut: boxes.filter((box) => box.left < Math.max(0, body.left) || box.right > Math.min(innerWidth, body.right)).length,
          small: boxes.filter((box) => box.width < 43.99 || box.height < 43.99).length,
          wide,
        };
      });
      expect(seen).toEqual({ firstRow: perRow, cut: 0, small: 0, wide: 0 });
      await cells.first().focus();
      for (const q of ['2', '3']) {
        await page.keyboard.press('Tab');
        expect(await page.evaluate(() => document.activeElement.getAttribute('data-q'))).toBe(q);
      }
    });
  }
});
