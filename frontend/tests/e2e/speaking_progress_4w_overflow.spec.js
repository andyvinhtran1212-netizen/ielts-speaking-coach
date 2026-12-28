// SPK-PROGRESS-4W-1: the "4 tuần qua" card keeps a screen-reader table next to
// its charts, hidden by a `.srOnly` wrapper (the component's own markup is
// checked in tests/react/speaking-progress-4w-card.test.tsx). It must not make
// the page wider or taller, and must stay a table (rows, headers, cells) in
// the accessibility tree.
const { test, expect } = require('@playwright/test');

const WEEKS = ['3 tuần trước', '2 tuần trước', 'Tuần trước', '7 ngày qua'];

async function mountCard(page) {
  await page.goto('/tests/e2e/fixtures/harness.html');
  await page.evaluate(async (weeks) => {
    const res = await fetch('/components/learner/speaking-progress-4w-card.module.css');
    if (!res.ok) throw new Error(`card css: ${res.status}`);
    const style = document.createElement('style');
    style.textContent = await res.text();
    document.head.appendChild(style);
    const rows = weeks.map((label) => `<tr><th scope="row">${label}</th><td>5.5</td><td>6.0</td><td>112 từ/phút</td></tr>`).join('');
    document.body.innerHTML = `
      <main style="padding: 32px; font-size: 17px">
        <section class="card">
          <h2 class="title">4 tuần qua</h2>
          <div class="srOnly"><table>
            <caption>Tiến bộ Speaking 4 tuần qua</caption>
            <thead><tr><th scope="col">Tuần</th><th scope="col">Phát âm</th><th scope="col">Độ trôi chảy</th><th scope="col">Tốc độ nói</th></tr></thead>
            <tbody>${rows}</tbody>
          </table></div>
        </section>
      </main>`;
  }, WEEKS);
}

for (const width of [320, 360, 390, 1280]) {
  test(`the hidden weekly table adds no width or height to a ${width}px page`, async ({ page }) => {
    // Short viewport: the card ends the page, so extra height would show.
    await page.setViewportSize({ width, height: 100 });
    await mountCard(page);
    const size = await page.evaluate(() => {
      const root = document.documentElement;
      const overflow = root.scrollWidth - root.clientWidth;
      const withTable = root.scrollHeight;
      document.querySelector('.srOnly').remove();
      return { overflow, extraHeight: withTable - root.scrollHeight };
    });
    expect(size).toEqual({ overflow: 0, extraHeight: 0 });
  });
}

test('the hidden weekly table is still a table for screen readers', async ({ page }) => {
  await mountCard(page);
  const table = page.getByRole('table', { name: 'Tiến bộ Speaking 4 tuần qua' });
  await expect(table.getByRole('columnheader')).toHaveCount(4);
  await expect(table.getByRole('rowheader')).toHaveCount(4);
  await expect(table.getByRole('cell')).toHaveCount(12);
});
