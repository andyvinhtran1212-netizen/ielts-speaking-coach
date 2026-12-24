// EXAMREAD-0067 H80: in the Reading exam room the passage title and the Options button must stay legible in dark mode.
// Before the fix the "default" Options palette kept the legacy `--exam-text-*` light values while the bars and panes
// followed the app theme, so in dark mode the title was dark on dark (1.05:1) and Options was white on the cream bar (1.24:1).
// Instruction blocks and answered cards are measured too: they sit on surfaces the same tokens colour.
// The ratio is computed from the colours the browser resolved (text colour over the first opaque background above it),
// not read from the CSS, so it fails for any rule that brings the problem back. Axe is not a dependency of this suite.
const { test, expect } = require('@playwright/test');
const { ATTEMPT, ROOM_ON, completionBundle, cors, installReadingHarness, resumeTest, submitAnswers } = require('./reading-native-harness');

const ROOM = '/reading/exam/session?test_id=RD-NATIVE-1&exam_room=on';
const AA = 4.5;

/** Compute WCAG contrast ratio of a foreground CSS property (e.g. color, borderBottomColor, outlineColor) over the resolved background. */
function measureProperty(selector, property = 'color') {
  return (page) => page.evaluate(({ sel, prop }) => {
    const parse = (value) => {
      const nums = (value.match(/[\d.]+/g) || []).map(Number);
      if (value.startsWith('color(srgb')) return [nums[0] * 255, nums[1] * 255, nums[2] * 255, ...(nums.length > 3 ? [nums[3]] : [])];
      return nums;
    };
    const lin = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; };
    const lum = ([r, g, b]) => 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
    const over = (top, under) => { const a = top[3] ?? 1; return [0, 1, 2].map((i) => top[i] * a + under[i] * (1 - a)); };
    const el = document.querySelector(sel);
    if (!el) return null;
    const layers = [];
    for (let e = el; e; e = e.parentElement) {
      const c = parse(getComputedStyle(e).backgroundColor);
      if (c.length >= 3 && (c[3] ?? 1) > 0) { layers.push(c); if ((c[3] ?? 1) >= 1) break; }
    }
    let bg = [255, 255, 255];
    for (const layer of layers.reverse()) bg = over(layer, bg);
    const fgRaw = parse(getComputedStyle(el)[prop]);
    if (fgRaw.length < 3) return null;
    const fg = over(fgRaw, bg);
    const [hi, lo] = [lum(fg), lum(bg)].sort((x, y) => y - x);
    return { ratio: (hi + 0.05) / (lo + 0.05), fg, bg };
  }, { sel: selector, prop: property });
}

const measure = (selector) => measureProperty(selector, 'color');

async function focusViaKeyboard(page, selector) {
  const loc = page.locator(selector).first();
  await page.keyboard.press('Tab');
  await loc.focus();
  const focused = await loc.evaluate((el) => document.activeElement === el && el.matches(':focus-visible'));
  expect(focused, `${selector} has keyboard focus-visible`).toBe(true);
}

const TARGETS = {
  'passage title': '.reading-room-palette .exam-passage__title',
  'Options button': 'button.exam-tool',
};
// Surfaces the default palette's tokens colour; the other three palettes keep their own answered-card colour (follow-up).
const DEFAULT_ONLY = {
  'instruction block': '.exam-questions__instructions',
  'answered question card': '.exam-q.is-answered',
  'typed short answer': '.exam-q.is-answered input',
  'part label': '.exam-questions__part-heading strong',
};

for (const width of [1280, 390]) {
  for (const scheme of ['light', 'dark']) {
    for (const palette of ['default', 'cream', 'dark', 'yellow-on-blue']) {
      test(`${width}px, ${scheme} mode, "${palette}" palette: title, Options, instructions and an answered card reach AA`, async ({ page }) => {
        await page.setViewportSize({ width, height: 844 });
        await page.emulateMedia({ colorScheme: scheme });
        await page.addInitScript((value) => localStorage.setItem('ielts-exam-theme', value), palette);
        await installReadingHarness(page, {
          route: ROOM,
          inProgress: { attempt_id: ATTEMPT, started_at: new Date().toISOString(), time_limit_minutes: 60, renderer_affinity: 'next', answers: [{ q_num: 1, user_answer: 'kept' }] },
        });
        await page.getByRole('button', { name: 'Continue' }).click();
        await expect(page.locator('[data-exam-room]').first()).toBeVisible();
        // The room locks its inputs while it takes the write right; a disabled box has other colours.
        await expect(page.locator('.exam-q.is-answered input').first()).toBeEnabled();
        // Keyboard focus ring of Options (WCAG 1.4.11, 3:1): the ring colour over the bar behind it.
        await focusViaKeyboard(page, 'button.exam-tool');
        const ring = await measureProperty('button.exam-tool', 'outlineColor')(page);
        expect(ring, 'Options focus ring resolves').not.toBeNull();
        expect(ring.ratio, `Options focus ring ${JSON.stringify(ring.fg.map(Math.round))} on ${JSON.stringify(ring.bg.map(Math.round))}`).toBeGreaterThanOrEqual(3);
        for (const [name, selector] of Object.entries(palette === 'default' ? { ...TARGETS, ...DEFAULT_ONLY } : TARGETS)) {
          const m = await measure(selector)(page);
          expect(m, `${name} is on the page`).not.toBeNull();
          expect(m.ratio, `${name}: text ${JSON.stringify(m.fg.map(Math.round))} on ${JSON.stringify(m.bg.map(Math.round))}`).toBeGreaterThanOrEqual(AA);
        }
      });
    }
  }
}

// Completion formats (summary, notes, table, form, flow chart, diagram) sit in `.exam-gap-box*` boxes whose background
// the default palette's tokens do not reach; their text, inline gap underline and focus rings must stay legible in dark mode.
for (const width of [1280, 390]) {
  for (const scheme of ['light', 'dark']) {
    test(`${width}px, ${scheme} mode, default palette: completion boxes, inline blanks and focus rings reach AA / 3:1`, async ({ page }) => {
      await page.setViewportSize({ width, height: 844 });
      await page.emulateMedia({ colorScheme: scheme });
      const base = completionBundle();
      await installReadingHarness(page, {
        route: ROOM,
        bundle: {
          ...base,
          total_questions: base.questions.length + 1,
          questions: [
            ...base.questions,
            { q_num: base.questions.length + 1, passage_order: 1, question_type: 'sentence_completion', prompt: 'An inline ____ blank.' },
          ],
        },
        inProgress: { attempt_id: ATTEMPT, started_at: new Date().toISOString(), time_limit_minutes: 60, renderer_affinity: 'next', answers: [] },
      });
      await page.getByRole('button', { name: 'Continue' }).click();
      await expect(page.locator('[data-exam-room]').first()).toBeVisible();
      const qTab = page.getByRole('tab', { name: 'Questions' });
      if (width === 390) await qTab.click(); else await expect(qTab).toBeHidden();
      // The room shows up one step before this tab holds the write right; until then the fields are locked and the browser
      // paints a disabled select grey (3.9:1). Measure the state the learner works in.
      await expect(page.locator('.exam-q__select').first()).toBeEnabled();
      await expect(page.locator('.exam-q__gap--inline').first()).toBeEditable();
      for (const [name, selector] of Object.entries({
        'completion box': '.exam-gap-box',
        'summary box': '.exam-gap-box--summary',
        'summary gap number': '.exam-summary__gnum',
        'summary select': '.exam-q__select',
        'inline blank': '.exam-q__gap--inline',
      })) {
        const m = await measure(selector)(page);
        expect(m, `${name} is on the page`).not.toBeNull();
        expect(m.ratio, `${name}: text ${JSON.stringify(m.fg.map(Math.round))} on ${JSON.stringify(m.bg.map(Math.round))}`).toBeGreaterThanOrEqual(AA);
      }
      const underline = await measureProperty('.exam-q__gap--inline', 'borderBottomColor')(page);
      expect(underline, 'inline blank underline resolves').not.toBeNull();
      expect(underline.ratio, `inline blank underline ${JSON.stringify(underline.fg.map(Math.round))} on ${JSON.stringify(underline.bg.map(Math.round))}`).toBeGreaterThanOrEqual(3);
      for (const [name, selector] of Object.entries({
        'gap input': '.exam-q__gap',
        'inline blank': '.exam-q__gap--inline',
        'summary select': '.exam-q__select',
      })) {
        await focusViaKeyboard(page, selector);
        const focusRing = await measureProperty(selector, 'outlineColor')(page);
        expect(focusRing, `${name} focus ring resolves`).not.toBeNull();
        expect(focusRing.ratio, `${name} focus ring ${JSON.stringify(focusRing.fg.map(Math.round))} on ${JSON.stringify(focusRing.bg.map(Math.round))}`).toBeGreaterThanOrEqual(3);
        if (selector === '.exam-q__gap--inline') {
          const focusedUnderline = await measureProperty('.exam-q__gap--inline', 'borderBottomColor')(page);
          expect(focusedUnderline, 'focused inline blank underline resolves').not.toBeNull();
          expect(focusedUnderline.ratio, `focused inline blank underline ${JSON.stringify(focusedUnderline.fg.map(Math.round))} on ${JSON.stringify(focusedUnderline.bg.map(Math.round))}`).toBeGreaterThanOrEqual(3);
        }
      }
    });
  }
}

// Highlighted passage text: `::highlight(reading-highlight)` paints a yellow background, so its text colour must be dark.
for (const scheme of ['light', 'dark']) {
  test(`${scheme} mode, default palette: highlighted passage text stays legible`, async ({ page }) => {
    await page.emulateMedia({ colorScheme: scheme });
    await installReadingHarness(page, {
      route: ROOM,
      inProgress: { attempt_id: ATTEMPT, started_at: new Date().toISOString(), time_limit_minutes: 60, renderer_affinity: 'next', answers: [] },
    });
    await page.getByRole('button', { name: 'Continue' }).click();
    await expect(page.locator('[data-exam-room]').first()).toBeVisible();
    const m = await page.evaluate(() => {
      const target = document.querySelector('.reading-room-palette');
      const parse = (v) => (v.match(/[\d.]+/g) || []).map(Number);
      const lin = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; };
      const lum = ([r, g, b]) => 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
      const style = getComputedStyle(target, '::highlight(reading-highlight)');
      const fg = parse(style.color); const bg = parse(style.backgroundColor);
      if (bg.length < 3 || fg.length < 3) return null;
      const [hi, lo] = [lum(fg), lum(bg)].sort((a, b) => b - a);
      return { ratio: (hi + 0.05) / (lo + 0.05), fg, bg };
    });
    expect(m, 'the highlight pseudo-element resolves a colour and a background').not.toBeNull();
    expect(m.ratio, `highlight text ${JSON.stringify(m.fg)} on ${JSON.stringify(m.bg)}`).toBeGreaterThanOrEqual(AA);
  });
}

// K-70: post-submit Reading result screen ("Làm gì tiếp", status pill, primary/secondary action buttons)
// preserves accessibility exam presets (dark / cream / yellow-on-blue) even when the app is in dark mode,
// and flips default-preset results onto dark --av-* tokens with >= 4.5:1 contrast.
for (const [scheme, palette, mode] of [
  ['light', 'default', 'explicit'],
  ['dark', 'default', 'explicit'],
  ['dark', 'default', 'os-unset'],
  ['dark', 'default', 'os-no-data-theme'],
  ['dark', 'yellow-on-blue', 'explicit'],
  ['dark', 'dark', 'explicit'],
  ['dark', 'cream', 'explicit'],
]) {
  test(`result screen (${scheme} app [${mode}], "${palette}" exam preset): Làm gì tiếp, status pill and buttons keep preset colours and >= 4.5:1 contrast`, async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 844 });
    await page.emulateMedia({ colorScheme: scheme });
    await page.addInitScript(({ appTheme, examTheme, themeMode }) => {
      if (themeMode === 'explicit') {
        localStorage.setItem('av-theme', appTheme);
      } else {
        localStorage.removeItem('av-theme');
      }
      localStorage.setItem('ielts-exam-theme', examTheme);
    }, { appTheme: scheme, examTheme: palette, themeMode: mode });
    await installReadingHarness(page, {
      inProgress: { attempt_id: ATTEMPT, started_at: new Date().toISOString(), time_limit_minutes: 60, renderer_affinity: 'next', answers: [] },
      handleApi: async ({ route, request, url }) => {
        if (request.method() === 'POST' && url.pathname === `/api/reading/test/attempts/${ATTEMPT}/submit`) {
          await route.fulfill({
            json: {
              attempt_id: ATTEMPT, score: 2, max_score: 3, band_estimate: 6.5,
              per_question: [
                { q_num: 1, user_answer: 'first', correct: true },
                { q_num: 2, user_answer: 'FALSE', correct: false },
                { q_num: 3, user_answer: '', correct: false },
              ],
            },
            headers: cors,
          });
          return true;
        }
        return false;
      },
    });
    await resumeTest(page);
    await submitAnswers(page);
    await expect(page.getByRole('heading', { level: 1, name: 'Kết quả' })).toBeVisible();
    await expect(page.getByRole('heading', { level: 2, name: 'Làm gì tiếp' })).toBeVisible();

    if (mode === 'os-no-data-theme') {
      await page.evaluate(() => document.documentElement.removeAttribute('data-theme'));
    }

    if (palette === 'yellow-on-blue') {
      const preset = await page.evaluate(() => {
        const heading = getComputedStyle(document.querySelector('.exam-result-next-step h2'));
        const card = getComputedStyle(document.querySelector('.exam-result-review-card'));
        const shell = getComputedStyle(document.querySelector('.exam-result-shell'));
        return {
          headingColor: heading.color,
          cardBg: card.backgroundColor,
          cardBorder: card.borderTopColor,
          shellBg: shell.backgroundColor,
        };
      });
      expect(preset.headingColor).toBe('rgb(255, 233, 107)');
      expect(preset.cardBg).toBe('rgb(6, 33, 74)');
      expect(preset.cardBorder).toBe('rgb(90, 122, 166)');
      expect(preset.shellBg).toBe('rgb(10, 42, 90)');
    } else if (scheme === 'dark' && palette === 'default') {
      const darkSurfaces = await page.evaluate(() => ({
        shellBg: getComputedStyle(document.querySelector('.exam-result-shell')).backgroundColor,
        cardBg: getComputedStyle(document.querySelector('.exam-result-review-card')).backgroundColor,
      }));
      expect(darkSurfaces.shellBg).toBe('rgb(10, 22, 40)');
      expect(darkSurfaces.cardBg).toBe('rgb(17, 34, 54)');
    }

    for (const [name, selector] of Object.entries({
      'status pill': '.exam-result-status',
      'next-step eyebrow': '.exam-result-next-step .exam-result-eyebrow',
      'next-step heading': '.exam-result-next-step h2',
      'next-step copy': '.exam-result-next-step div > p:last-child',
      'primary button': '.exam-result-actions .exam-btn--primary',
      'secondary button': '.exam-result-actions .exam-btn:not(.exam-btn--primary)',
    })) {
      const m = await measure(selector)(page);
      expect(m, `${name} resolves on result screen`).not.toBeNull();
      expect(m.ratio, `${name}: ${JSON.stringify(m.fg.map(Math.round))} on ${JSON.stringify(m.bg.map(Math.round))}`).toBeGreaterThanOrEqual(AA);
    }
  });
}

// Item 478 (READING-SAVE-BANNER-CONTRAST-1): the save and submit notices sit on the navy footer in every theme,
// so their colour must reach AA in light mode too, and so must their buttons (also while disabled).
for (const scheme of ['light', 'dark']) {
  for (const palette of ['default', 'cream', 'dark', 'yellow-on-blue']) {
    test(`${scheme} mode, "${palette}" palette: save and submit notices reach AA`, async ({ page }) => {
      test.skip(ROOM_ON, 'the notice belongs to the old player; the room draws its own');
      await page.emulateMedia({ colorScheme: scheme });
      await page.addInitScript(([app, exam]) => {
        localStorage.setItem('av-theme', app);
        localStorage.setItem('ielts-exam-theme', exam);
      }, [scheme, palette]);
      let releaseSave;
      const saveHeld = new Promise((resolve) => { releaseSave = resolve; });
      await installReadingHarness(page, {
        inProgress: { attempt_id: ATTEMPT, started_at: new Date().toISOString(), time_limit_minutes: 60, renderer_affinity: 'next', answers: [] },
        handleApi: async ({ route, request, url }) => {
          if (request.method() === 'POST' && url.pathname.endsWith('/submit')) {
            await route.fulfill({ status: 503, json: { detail: { error_code: 'reading_reimport_in_progress', message: 'Đề đang được cập nhật.' } }, headers: cors });
            return true;
          }
          if (request.method() === 'PATCH') {
            await saveHeld;
            await route.fulfill({ status: 400, json: { detail: 'not saved' }, headers: cors });
            return true;
          }
          return false;
        },
      });
      await resumeTest(page);
      const check = async (name, selector) => {
        const m = await measure(selector)(page);
        expect(m, `${name} is on the page`).not.toBeNull();
        expect(m.ratio, `${name}: text ${JSON.stringify(m.fg.map(Math.round))} on ${JSON.stringify(m.bg.map(Math.round))}`).toBeGreaterThanOrEqual(AA);
      };
      const checkButton = async (name, selector) => {
        await check(name, selector);
        await page.locator(selector).evaluate((el) => { el.disabled = true; });
        await check(`${name}, disabled`, selector);
        await page.locator(selector).evaluate((el) => { el.disabled = false; });
      };

      await submitAnswers(page);
      await expect(page.getByRole('button', { name: 'Nộp lại' })).toBeVisible();
      await check('submit notice', '.reading-next-save-banner[role="alert"] span');
      await checkButton('Nộp lại', '.reading-next-save-banner[role="alert"] button');

      const saving = page.locator('.reading-next-save-banner[role="status"]');
      await page.locator('#q-1 input').fill('idea');
      await expect(saving).toContainText('Saving 1 answers.');
      await check('saving notice', '.reading-next-save-banner[role="status"]');
      releaseSave();
      await expect(saving).toContainText('1 answers have not been saved to the server.', { timeout: 20_000 });
      await check('unsaved notice', '.reading-next-save-banner[role="status"]');
      await checkButton('Retry', '.reading-next-save-banner[role="status"] button');
    });
  }
}
