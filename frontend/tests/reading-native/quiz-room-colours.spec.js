// Mục 865 (QUIZ-ROOM-OLD-COLOURS-1): Quick Check in the practice room uses the room's own colours in light and dark.
// Every ratio comes from the colours the browser resolved, not from the stylesheet text. All questions are invented.
const { test, expect } = require('@playwright/test');
const { cors, installReadingHarness } = require('./reading-native-harness');

const SESSION = '00000000-0000-4000-8000-000000000865';
const TEXT = 4.5;
const EDGE = 3;
const bank = {
  bank: {
    id: 'bank-1', code: 'fixture-quiz', title: 'Fixture Quick-Check', skill_area: 'vocab',
    meta: { correct_to_master: 1, require_distinct_skill: false, require_production_to_master: false, provisional_on_single_mcq: false, max_attempts_per_word: 2 },
  },
  questions: [
    { qid: 'q-choice', item_key: 'alpha', input: 'choice', type: 'meaning', skill: 'meaning', prompt: 'Choose alpha.', options: ['Distractor', 'Correct choice'], answer: 1, explain: 'Fixture explanation.', audio_url: 'https://audio.fixture/alpha.mp3' },
    { qid: 'q-text', item_key: 'beta', input: 'text', type: 'recall', skill: 'recall', prompt: 'Type beta ____', accept: ['answer'], explain: 'Fixture explanation.' },
    { qid: 'q-bool', item_key: 'gamma', input: 'boolean', type: 'meaning', skill: 'meaning', prompt: 'Gamma is a letter.', answer: 1, explain: 'Fixture explanation.' },
  ],
  word_cards: Object.fromEntries(['alpha', 'beta', 'gamma'].map((word) => [word, {
    headword: word, pronunciation: '/fixture/', definition_vi: 'nghĩa thử', example: 'A fixture sentence.', collocations: ['fixture pair'], audio_headword: 'https://audio.fixture/word.mp3',
  }])),
};

/** Text, border and focus ring of one element against what is painted behind them. */
function measure(locator) {
  return locator.evaluate((el) => {
    const parse = (value) => {
      const nums = (value.match(/[\d.]+/g) || []).map(Number);
      return value.startsWith('color(srgb') ? [...nums.slice(0, 3).map((n) => n * 255), nums[3] ?? 1] : [...nums.slice(0, 3), nums[3] ?? 1];
    };
    const over = (top, under) => [0, 1, 2].map((i) => top[i] * top[3] + under[i] * (1 - top[3]));
    const lin = (v) => { const s = v / 255; return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4; };
    const lum = ([r, g, b]) => 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
    const behind = (from) => {
      const layers = [];
      for (let e = from; e; e = e.parentElement) {
        const c = parse(getComputedStyle(e).backgroundColor);
        if (c[3] > 0) layers.push(c);
        if (c[3] >= 1) break;
      }
      return layers.reverse().reduce((under, layer) => over(layer, under), [255, 255, 255]);
    };
    const ratio = (colour, bg) => {
      const [hi, lo] = [lum(over(parse(colour), bg)), lum(bg)].sort((x, y) => y - x);
      return Number(((hi + 0.05) / (lo + 0.05)).toFixed(2));
    };
    const style = getComputedStyle(el);
    const outside = behind(el.parentElement);
    const ring = style.boxShadow === 'none' ? null : style.boxShadow.match(/^(?:rgba?|color)\([^)]*\)/)?.[0];
    return {
      text: ratio(style.color, behind(el)),
      border: ratio(style.borderLeftColor, outside),
      ring: ring ? ratio(ring, outside) : 0,
      fill: behind(el).map(Math.round).join(),
    };
  });
}

async function expectColours(locator, name, { border = false } = {}) {
  await expect(locator, name).toBeVisible();
  // Colours fade in on answer; poll until the final ones are on screen.
  await expect.poll(async () => (await measure(locator)).text, { message: `${name}: text` }).toBeGreaterThanOrEqual(TEXT);
  if (border) await expect.poll(async () => (await measure(locator)).border, { message: `${name}: border` }).toBeGreaterThanOrEqual(EDGE);
}

async function expectRing(page, locator, name) {
  await locator.focus();
  await page.keyboard.press('Shift+Tab');
  await page.keyboard.press('Tab');
  await expect(locator, name).toBeFocused();
  await expect.poll(async () => (await measure(locator)).ring, { message: `${name}: focus ring` }).toBeGreaterThanOrEqual(EDGE);
}

for (const theme of ['light', 'dark']) {
  for (const viewport of [{ width: 390, height: 844 }, { width: 1280, height: 800 }]) {
    test(`Quick Check room, ${theme}, ${viewport.width}px: questions, word card and answer review use readable room colours`, async ({ page }) => {
      await page.setViewportSize(viewport);
      await page.addInitScript((value) => localStorage.setItem('av-theme', value), theme);
      await page.route('https://audio.fixture/**', (route) => route.abort());
      await installReadingHarness(page, {
        route: '/quiz?bank=bank-1',
        examRooms: ['drill'],
        handleApi: async ({ route, url }) => {
          if (!url.pathname.startsWith('/api/quiz/')) return false;
          const reply = url.pathname.endsWith('/resume') ? []
            : url.pathname === '/api/quiz/banks/bank-1' ? bank
              : url.pathname === '/api/quiz/sessions' ? { session_id: SESSION, resume: [] }
                : { ok: true, id: SESSION, ended_by: 'completed' };
          await route.fulfill({ json: reply, headers: cors });
          return true;
        },
      });
      const room = page.locator('[data-exam-room]');
      await expect(room).toBeVisible();
      const next = page.getByRole('button', { name: 'Câu tiếp theo' });
      const done = page.getByRole('heading', { name: 'Xong phiên' });
      const seen = new Set();
      let choseWrong = false;

      for (let guard = 0; guard < 8; guard += 1) {
        const input = page.getByRole('textbox', { name: 'Đáp án của bạn' });
        const option = page.locator('.qz-opt').first();
        await expect(input.or(option).or(done).first()).toBeVisible();
        if (await done.isVisible()) break;
        if (await input.isVisible()) {
          seen.add('text');
          await expectColours(input, 'answer box', { border: true });
          await expectRing(page, input, 'answer box');
          await input.fill('đáp');
          await expectColours(page.locator('.lr-telex-hint'), 'Vietnamese keyboard hint', { border: true });
          await input.fill('answer');
          await input.press('Enter');
          await expectColours(page.locator('.qz-input.is-correct'), 'right answer box', { border: true });
          await expectColours(page.locator('.qz-feedback.ok'), 'right feedback', { border: true });
        } else if (await page.getByRole('button', { name: 'Correct choice' }).isVisible()) {
          seen.add('choice');
          await expectColours(option, 'answer button', { border: true });
          await expectRing(page, option, 'answer button');
          const listen = page.getByRole('button', { name: 'Nghe', exact: true });
          await expectColours(listen, 'listen button', { border: true });
          await expectRing(page, listen, 'listen button');
          await page.getByRole('button', { name: choseWrong ? 'Correct choice' : 'Distractor' }).click();
          await expectColours(page.locator('.qz-opt.is-correct'), 'right button', { border: true });
          if (!choseWrong) {
            choseWrong = true;
            await expectColours(page.locator('.qz-opt.is-wrong'), 'wrong button', { border: true });
            await expectColours(page.locator('.qz-opt.is-wrong .qz-opt__mark'), 'wrong mark');
            await expectColours(page.locator('.qz-feedback.no'), 'wrong feedback', { border: true });
            await page.getByRole('button', { name: 'Xem nhanh thẻ từ' }).click();
            const card = page.getByRole('dialog');
            await expectColours(card.getByRole('button', { name: 'Nghe phát âm' }), 'card listen button', { border: true });
            await expectColours(card.locator('.qz-chip'), 'card chip');
            await page.keyboard.press('Escape');
            await expect(card).toHaveCount(0);
          }
        } else {
          seen.add('boolean');
          await page.getByRole('button', { name: 'Sai', exact: true }).click();
        }
        await next.click();
        await expect(next).toHaveCount(0);
      }

      await expect(done).toBeVisible();
      expect([...seen].sort()).toEqual(['boolean', 'choice', 'text']);
      await expectColours(page.locator('button.qz-res-chip').first(), 'word to review', { border: true });
      await page.getByRole('button', { name: /^Hiện tất cả/ }).click();
      for (const state of ['is-right', 'is-wrong', 'is-fixed']) {
        const row = page.locator(`.qz-review-item.${state}`).first();
        await expectColours(row, `review ${state}`, { border: true });
        for (const line of await row.locator('strong, p, b').all()) await expectColours(line, `review ${state} line`);
      }
      // The old palette is navy; the room's dark is a warm brown. A review row must sit on the room's own shade.
      const token = await room.evaluate((el) => {
        const probe = document.createElement('i');
        probe.style.backgroundColor = 'var(--av2-off)';
        el.append(probe);
        const value = getComputedStyle(probe).backgroundColor;
        probe.remove();
        return value;
      });
      await expect(page.locator('.qz-review-item').first()).toHaveCSS('background-color', token);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    });
  }
}
