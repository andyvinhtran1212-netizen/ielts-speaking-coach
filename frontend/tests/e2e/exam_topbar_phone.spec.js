// H57 (QA H53): the exam room's top bar must not widen the page on a phone.
// Optional tests show two buttons on the left ("Leave test" + "Abandon test");
// with the tools and the timer they were wider than 390px, the page scrolled
// sideways and the timer was cut. This renders the REAL FocusShell (bundled with
// its real CSS module) in Chromium and measures the layout. No backend.
const path = require('node:path');
const { test, expect } = require('@playwright/test');
const esbuild = require('esbuild');

const FRONTEND = path.resolve(__dirname, '../..');

function renderBar({ abandon, title }) {
  const out = esbuild.buildSync({
    stdin: {
      contents: [
        "import { createElement } from 'react';",
        "import { renderToStaticMarkup } from 'react-dom/server';",
        "import { FocusShell, FocusTimer } from './components/ui/shell/focus-shell.tsx';",
        'const options = createElement("button", { type: "button", style: { minHeight: 44, padding: "0 16px" } }, "Options");',
        'const right = createElement("span", { style: { display: "inline-flex", alignItems: "center", gap: 12 } }, options, createElement(FocusTimer, { label: "Time remaining", value: "13:58" }));',
        `module.exports = renderToStaticMarkup(createElement(FocusShell, { mode: 'exam', title: ${JSON.stringify(title)}, detail: 'Passage 1 of 3', exitHref: '/home', hasUnsavedWork: () => false, onAbandon: ${abandon ? '() => {}' : 'undefined'}, right }, createElement('p', null, 'Body')));`,
      ].join('\n'),
      resolveDir: FRONTEND,
      loader: 'tsx',
    },
    bundle: true,
    platform: 'node',
    format: 'cjs',
    jsx: 'automatic',
    outdir: path.join(FRONTEND, '.esbuild-out-unused'),
    write: false,
    logLevel: 'silent',
    loader: { '.module.css': 'local-css' },
  });
  const js = out.outputFiles.find((f) => f.path.endsWith('.js')).text;
  const css = out.outputFiles.filter((f) => f.path.endsWith('.css')).map((f) => f.text).join('\n');
  const mod = { exports: {} };
  new Function('module', 'exports', 'require', js)(mod, mod.exports, require);
  return { html: mod.exports, css };
}

async function open(page, opts) {
  const { html, css } = renderBar(opts);
  await page.goto('/tests/e2e/fixtures/harness.html');
  await page.setContent(
    '<!doctype html><html lang="en"><head><meta name="viewport" content="width=device-width, initial-scale=1">'
      + '<link rel="stylesheet" href="/styles/av2/tokens.css"><style>' + css + '</style></head>'
      + '<body class="av2" style="margin:0">' + html + '</body></html>',
    { waitUntil: 'load' },
  );
}

const LONG = 'Reading · Cambridge IELTS 18 Academic Reading Test 3 with a very long name that cannot fit on a phone';

for (const width of [390, 360]) {
  test.describe(`${width}px`, () => {
    test.use({ viewport: { width, height: 700 } });

    test('two-button bar (Leave + Abandon): no sideways scroll, timer and buttons fully visible', async ({ page }) => {
      await open(page, { abandon: true, title: LONG });
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
      await expect(page.getByRole('timer', { name: 'Time remaining' })).toBeInViewport({ ratio: 1 });
      await expect(page.getByRole('button', { name: /Abandon test/ })).toBeInViewport({ ratio: 1 });
      await expect(page.getByRole('button', { name: /Leave test/ })).toBeInViewport({ ratio: 1 });
      await expect(page.getByRole('button', { name: 'Options' })).toBeInViewport({ ratio: 1 });
      // The long title is cut with an ellipsis, but the whole text stays in the page.
      const title = page.locator('header p').first();
      expect(await title.evaluate((el) => el.scrollWidth > el.clientWidth)).toBe(true);
      await expect(title).toContainText(LONG);
    });

    test('one-button bar keeps a single row and does not scroll sideways', async ({ page }) => {
      await open(page, { abandon: false, title: LONG });
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
      await expect(page.getByRole('timer', { name: 'Time remaining' })).toBeInViewport({ ratio: 1 });
      expect(await page.locator('header').evaluate((el) => el.getBoundingClientRect().height)).toBeLessThanOrEqual(56);
    });
  });
}

test.describe('desktop', () => {
  test.use({ viewport: { width: 1280, height: 800 } });

  test('1280px: one 56px row with the buttons on the left and the timer on the right, unchanged', async ({ page }) => {
    await open(page, { abandon: true, title: 'Reading · ILR-RDG-LSN-L01 Reading mini test' });
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(1280);
    const header = page.locator('header');
    expect(await header.evaluate((el) => Math.round(el.getBoundingClientRect().height))).toBe(56);
    const leave = await page.getByRole('button', { name: /Leave test/ }).boundingBox();
    const abandon = await page.getByRole('button', { name: /Abandon test/ }).boundingBox();
    const timer = await page.getByRole('timer', { name: 'Time remaining' }).boundingBox();
    expect(Math.abs(leave.y - abandon.y)).toBeLessThan(2);
    expect(Math.abs(leave.y - timer.y)).toBeLessThan(30);
    expect(timer.x).toBeGreaterThan(abandon.x + abandon.width);
  });
});
