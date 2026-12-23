// Item 432 follow-up: the hidden "Mở" column header of the Speaking mock queue
// (/admin/speaking/grading) must stay inside the scrolling table, so a phone
// page does not scroll sideways. Real page CSS, no backend.
const { test, expect } = require('@playwright/test');

const CELLS = ['TMP Học viên thử nghiệm', 'Speaking thi thử 01', 'Lớp TMP-QA', '22/12 11:05', '1 giờ 20 phút', 'Chưa ai nhận'];
const HEADS = ['Học viên', 'Đề', 'Lớp', 'Nộp lúc', 'Đã chờ', 'Người nhận'];
const HTML = '<!doctype html><html lang="vi"><head>'
  + '<meta name="viewport" content="width=device-width, initial-scale=1">'
  + '<link rel="stylesheet" href="/css/admin-credits-next.css">'
  + '<link rel="stylesheet" href="/css/admin-speaking-grading-next.css">'
  + '</head><body style="margin:0"><main class="cr-shell"><div class="cr-table-scroll"><table class="cr-table"><thead><tr>'
  + HEADS.map((head) => `<th scope="col">${head}</th>`).join('')
  + '<th scope="col"><span class="sg-visually-hidden">Mở</span></th></tr></thead><tbody><tr>'
  + CELLS.map((cell) => `<td style="white-space:nowrap">${cell}</td>`).join('')
  + '<td style="white-space:nowrap"><a href="#">Mở bàn duyệt thi thử</a></td>'
  + '</tr></tbody></table></div></main></body></html>';

test.use({ viewport: { width: 390, height: 844 } });

test('Speaking mock queue with a row: the table scrolls, the page does not', async ({ page }) => {
  await page.goto('/tests/e2e/fixtures/harness.html');
  await page.setContent(HTML, { waitUntil: 'load' });
  const size = await page.evaluate(() => {
    const table = document.querySelector('.cr-table-scroll');
    return { page: document.documentElement.scrollWidth, table: table.scrollWidth, box: table.clientWidth };
  });
  expect(size.table).toBeGreaterThan(size.box);
  expect(size.page).toBeLessThanOrEqual(390);
});
