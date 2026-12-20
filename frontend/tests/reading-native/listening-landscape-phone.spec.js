const { test, expect } = require('@playwright/test');
const { cors, installReadingHarness } = require('./reading-native-harness');

// D-361 (LISTENING-LANDSCAPE-PHONE-1): a phone held sideways keeps the
// Listening question area in view. Behaviour is measured in the browser
// (bounding boxes), never by reading the stylesheet text.

const WAV = (() => {
  const n = 8000;
  const b = Buffer.alloc(44 + n);
  b.write('RIFF', 0); b.writeUInt32LE(36 + n, 4); b.write('WAVE', 8); b.write('fmt ', 12);
  b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22); b.writeUInt32LE(8000, 24);
  b.writeUInt32LE(8000, 28); b.writeUInt16LE(1, 32); b.writeUInt16LE(8, 34); b.write('data', 36);
  b.writeUInt32LE(n, 40); b.fill(128, 44);
  return b;
})();

const paper = (testType) => ({
  id: 'LS-UI', test_id: 'LS-UI', title: 'Full Listening layout', test_type: testType, audio_url: 'https://audio.fixture/recording.wav',
  sections: [1, 2, 3, 4].map(part => ({ section_num: part, exercises: [{ id: `ex-${part}`, exercise_type: 'dictation', payload: {
    template_kind: 'form_completion', instruction: 'Write ONE WORD for each answer.',
    questions: Array.from({ length: 10 }, (_, i) => ({ q_num: (part - 1) * 10 + i + 1, prompt: 'Collection ____' })),
    template: { heading: 'Collection information', rows: Array.from({ length: 10 }, (_, i) => ({ label: `Detail ${i + 1}`, q_num: (part - 1) * 10 + i + 1 })) },
  } }] })),
});

const MODES = [['test', 'full'], ['practice', 'practice']];

async function openPlayer(page, testType, viewport) {
  // The headphone check is a modal; open it at a usable height, then shrink (keyboard open).
  await page.setViewportSize({ width: viewport.width, height: Math.max(viewport.height, 390) });
  await page.route('https://audio.fixture/**', route => route.fulfill({ status: 200, contentType: 'audio/wav', body: WAV }));
  await page.addInitScript(() => {
    HTMLMediaElement.prototype.play = function () { this.dispatchEvent(new Event('play')); return Promise.resolve(); };
  });
  const state = await installReadingHarness(page, {
    route: '/listening/test/session?id=LS-UI&admin_preview=1',
    handleApi: async ({ route, url }) => {
      if (url.pathname === '/admin/listening/tests/LS-UI/player-preview') { await route.fulfill({ json: paper(testType), headers: cors }); return true; }
      return false;
    },
  });
  await page.addStyleTag({ content: 'nextjs-portal { display: none; }' });
  const prompt = page.getByRole('dialog', { name: 'Check your headphones' });
  if (testType === 'full') await prompt.getByRole('button', { name: /Play/ }).click();
  await expect(page.locator('.ielts-test-paper input').first()).toBeVisible();
  if (viewport.height < 390) await page.setViewportSize(viewport);
  return state;
}

function layout(page) {
  return page.evaluate(() => {
    const box = (selector) => {
      const el = document.querySelector(selector);
      if (!el) return null;
      const r = el.getBoundingClientRect();
      const cs = getComputedStyle(el);
      const shown = cs.display !== 'none' && cs.visibility !== 'hidden' && r.width > 0 && r.height > 0;
      return { top: r.top, bottom: r.bottom, left: r.left, right: r.right, width: r.width, height: r.height, shown };
    };
    const groups = document.querySelector('.listening-next-palette-groups');
    return {
      innerHeight, innerWidth,
      topbar: box('.listening-next-topbar'),
      candidate: box('.exam-topbar__candidate'),
      section: box('.exam-topbar__section'),
      audioState: box('.listening-next-audio-state'),
      answered: box('.listening-next-topbar-progress'),
      strip: box('.listening-next-part-strip'),
      player: box('.listening-next-player'),
      volume: box('.listening-next-player input[aria-label="Volume"]'),
      paper: box('.ielts-test-paper'),
      palette: box('.listening-next-palette'),
      labels: [...document.querySelectorAll('.listening-next-palette-label')].map(el => el.getBoundingClientRect().top),
      squares: [...document.querySelectorAll('.listening-next-palette .progress-square')].filter(el => el.offsetParent).map(el => ({ w: el.getBoundingClientRect().width, h: el.getBoundingClientRect().height })),
      nav: [...document.querySelectorAll('.listening-next-nav-btn')].map(el => el.getBoundingClientRect().height),
      groupsScroll: groups ? { overflowX: getComputedStyle(groups).overflowX, wrap: getComputedStyle(groups).flexWrap } : null,
      squareTops: [...document.querySelectorAll('.listening-next-palette .progress-square')].filter(el => el.offsetParent).map(el => el.getBoundingClientRect().top),
      preview: box('.listening-admin-preview'),
    };
  });
}

const inViewport = (b, m) => b && b.shown && b.top >= -0.5 && b.left >= -0.5 && b.bottom <= m.innerHeight + 0.5 && b.right <= m.innerWidth + 0.5;
// The visible question area is the paper between the audio row and the palette.
const questionArea = (m) => Math.min(m.paper.bottom, m.palette.top) - Math.max(m.paper.top, m.player.bottom, m.strip.bottom);

for (const [mode, testType] of MODES) {
  test.describe(`Listening ${mode} on a phone held sideways`, () => {
    test('844×390: question area ≥55% and every kept control stays visible', async ({ page }) => {
      const state = await openPlayer(page, testType, { width: 844, height: 390 });
      const m = await layout(page);
      expect(questionArea(m) / m.innerHeight).toBeGreaterThanOrEqual(0.55);
      // One-row top bar without the candidate and section lines.
      expect(m.topbar.height).toBeLessThanOrEqual(40);
      expect(m.candidate.shown).toBe(false);
      expect(m.section.shown).toBe(false);
      // Kept: volume, audio state, answered count, Prev/Next, Part strip.
      for (const key of ['audioState', 'answered', 'volume', 'strip', 'player', 'palette']) expect(inViewport(m[key], m), key).toBe(true);
      await expect(page.locator('.listening-next-topbar-progress')).toHaveText('0/40 answered');
      await expect(page.getByRole('slider', { name: 'Volume' })).toBeVisible();
      // Part strip and audio controls share one row; DOM order is unchanged.
      expect(Math.abs(m.strip.top - m.player.top)).toBeLessThanOrEqual(1);
      // Palette is one row; the open Part scrolls sideways.
      expect(Math.max(...m.labels) - Math.min(...m.labels)).toBeLessThanOrEqual(1);
      expect(m.groupsScroll.overflowX).toBe('auto');
      expect(Math.max(...m.squareTops) - Math.min(...m.squareTops)).toBeLessThanOrEqual(1);
      expect(m.squares.length).toBe(10);
      for (const sq of m.squares) { expect(sq.w).toBeGreaterThanOrEqual(32); expect(sq.h).toBeGreaterThanOrEqual(34); }
      expect(m.nav).toHaveLength(2);
      for (const h of m.nav) expect(h).toBeGreaterThanOrEqual(44);
      expect(state.pageErrors).toEqual([]);
    });

    test('667×375: every audio control stays inside the viewport', async ({ page }) => {
      await openPlayer(page, testType, { width: 667, height: 375 });
      const boxes = await page.evaluate(() => [...document.querySelectorAll('.listening-next-player button, .listening-next-player input, .listening-next-player select')]
        .filter(el => el.offsetParent)
        .map(el => { const r = el.getBoundingClientRect(); return { name: el.getAttribute('aria-label') || el.textContent.trim(), left: r.left, right: r.right, top: r.top, bottom: r.bottom }; }));
      expect(boxes.length).toBeGreaterThan(0);
      const vw = page.viewportSize().width;
      for (const b of boxes) expect(b.left >= -0.5 && b.right <= vw + 0.5, `${b.name} ${b.left}-${b.right}`).toBe(true);
      const m = await layout(page);
      expect(questionArea(m) / m.innerHeight).toBeGreaterThanOrEqual(0.45);
      // The visible words are dropped here, but the controls keep their names.
      await expect(page.getByRole('slider', { name: 'Volume' })).toBeVisible();
      await expect(page.getByRole('combobox', { name: 'Text size' })).toBeVisible();
    });

    test('844×340: question area ≥45%', async ({ page }) => {
      await openPlayer(page, testType, { width: 844, height: 340 });
      const m = await layout(page);
      expect(questionArea(m) / m.innerHeight).toBeGreaterThanOrEqual(0.45);
      for (const key of ['audioState', 'answered', 'volume']) expect(inViewport(m[key], m), key).toBe(true);
    });

    test('780×360: the audio state stays visible (the ≤780px rule no longer hides it)', async ({ page }) => {
      await openPlayer(page, testType, { width: 780, height: 360 });
      const m = await layout(page);
      expect(inViewport(m.audioState, m)).toBe(true);
      await expect(page.locator('.listening-next-audio-state strong')).toBeVisible();
    });

    test('844×200 with the keyboard open: a focused gap sits wholly between the bars', async ({ page }) => {
      await openPlayer(page, testType, { width: 844, height: 200 });
      const inputs = page.locator('.ielts-test-paper input');
      await expect(inputs).toHaveCount(10);
      for (const index of [0, 4, 9]) {
        await inputs.nth(index).focus();
        await expect(inputs.nth(index)).toBeFocused();
        const r = await inputs.nth(index).evaluate((el) => {
          const box = el.getBoundingClientRect();
          const above = Math.max(...['.listening-next-topbar', '.listening-admin-preview', '.listening-next-part-strip', '.listening-next-player']
            .map(s => document.querySelector(s)).filter(Boolean).map(n => n.getBoundingClientRect().bottom));
          const below = document.querySelector('.listening-next-palette').getBoundingClientRect().top;
          return { top: box.top, bottom: box.bottom, above, below };
        });
        expect(r.top, `gap ${index + 1} top`).toBeGreaterThanOrEqual(r.above - 0.5);
        expect(r.bottom, `gap ${index + 1} bottom`).toBeLessThanOrEqual(r.below + 0.5);
      }
    });

    for (const viewport of [{ width: 1280, height: 800 }, { width: 390, height: 844 }]) {
      test(`${viewport.width}×${viewport.height}: layout is exactly as before`, async ({ page }) => {
        await openPlayer(page, testType, viewport);
        const pick = (m) => Object.fromEntries(['topbar', 'candidate', 'section', 'audioState', 'answered', 'strip', 'player', 'volume', 'paper', 'palette', 'preview']
          .map(key => [key, m[key] && { top: Math.round(m[key].top), left: Math.round(m[key].left), width: Math.round(m[key].width), height: Math.round(m[key].height), shown: m[key].shown }]));
        const withRule = pick(await layout(page));
        // Drop the landscape media rules from the live stylesheet and measure again.
        const removed = await page.evaluate(() => {
          let count = 0;
          for (const sheet of document.styleSheets) {
            let rules;
            try { rules = sheet.cssRules; } catch { continue; }
            for (let i = rules.length - 1; i >= 0; i -= 1) {
              const rule = rules[i];
              if (rule instanceof CSSMediaRule && /orientation:\s*landscape/.test(rule.conditionText) && /max-height/.test(rule.conditionText)
                && rule.cssText.includes('listening-next')) { sheet.deleteRule(i); count += 1; }
            }
          }
          return count;
        });
        expect(removed).toBeGreaterThanOrEqual(1);
        expect(pick(await layout(page))).toEqual(withRule);
      });
    }
  });
}
