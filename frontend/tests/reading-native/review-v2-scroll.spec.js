// READING-REVIEW-V2-SCROLL-1 (item 491, D-618): in the learner_v2 frame the review page scrolls, while the passage or
// transcript stays beside the questions and the question strip stays at the bottom of the window.
const { test, expect } = require('@playwright/test');
const { ATTEMPT, cors, installReadingHarness } = require('./reading-native-harness');

const paragraph = (passage, n) => `Passage ${passage} paragraph ${n}. The workshop opened in spring and the makers shared one long room, one kiln and one set of tools, and they divided the rent between them.`;
const PARAGRAPHS = 24;
const reading = {
  attempt_id: ATTEMPT, test_id: 'RD-LONG', title: 'Hand-made goods', status: 'submitted', score: 7, max_score: 14, band_estimate: 6,
  skill_breakdown: {},
  passages: [1, 2].map((passage) => ({
    passage_order: passage, title: `Source ${passage}`,
    body_markdown: Array.from({ length: PARAGRAPHS }, (_, n) => paragraph(passage, n + 1)).join('\n\n'),
  })),
  review: Array.from({ length: 28 }, (_, n) => ({
    q_num: n + 1, passage_order: n < 14 ? 1 : 2, correct: n % 2 === 0, question_type: 'sentence_completion',
    prompt: `Question ${n + 1}: the makers shared one long ____.`, user_answer: 'homes', expected: 'room',
    solution: { source_excerpt: `${n < 14 ? 'Passage 1' : 'Passage 2'} paragraph ${PARAGRAPHS - 2}`, why_correct: 'Câu gốc nói họ dùng chung một phòng dài.' },
  })),
};
const listening = {
  retry_allowed: true, attempt_id: ATTEMPT, test_id: 'LIS-LONG', title: 'Museum briefing', status: 'submitted', score: 7, max_score: 14, band_estimate: 6,
  audio_url: 'https://audio.test/long.mp3', audio_duration: 1800,
  sections: [1, 2].map((section) => ({
    section_num: section, theme: `Theme ${section}`,
    transcript: Array.from({ length: 40 }, (_, n) => `**Guide:** Section ${section} line ${n + 1}. We moved the tour to Friday, so please bring your badge with you.`).join('\n\n'),
  })),
  review: Array.from({ length: 28 }, (_, n) => ({
    q_num: n + 1, section: n < 14 ? 'Section 1' : 'Section 2', correct: n % 2 === 0, question_type: 'form_completion',
    prompt: `Question ${n + 1}: the tour is on ____.`, user_answer: 'Thursday', expected: 'Friday', transcript_anchor: 36,
    audio_window: { start: 10 * n, end: 10 * n + 6, section: n < 14 ? 'Section 1' : 'Section 2' }, solution: { why_correct: 'Người nói đổi ngày.' },
  })),
};
const me = {
  id: '00000000-0000-4000-8000-0000000000bb', email: 'reading-native@test.local', display_name: 'Học viên thử', avatar_url: null, role: 'user',
  is_active: true, onboarding_completed: true, target_band: null, exam_date: null, self_level: null, preferred_topics: [], permissions: [],
  vocab_bank_enabled: false, d1_enabled: false, d3_enabled: false, flashcard_enabled: false, vocab_curated_enabled: false,
};

const SKILLS = {
  reading: { column: '#rr-passage-pane', strip: '.exam-palette', number: '.rr-nav-q', card: (n) => `#reading-review-q-${n}`, evidence: 'Đến đoạn này trong bài đọc', target: '.rr-src-hl' },
  listening: { column: '#lr-transcript-pane', strip: '.lr-bottombar', number: '.lr-nav-q', card: (n) => `#listening-review-q-${n}`, evidence: /Nghe đoạn/, target: '.lr-src-hl' },
};

async function open(page, skill, size, learnerV2 = true) {
  await page.setViewportSize(size);
  await installReadingHarness(page, {
    route: `/${skill}/review?attempt_id=${ATTEMPT}`, realMarkdown: true,
    handleApi: async ({ route, url }) => {
      const json = url.pathname === '/auth/me' ? { ...me, learner_v2_enabled: learnerV2 }
        : url.pathname.endsWith(`/attempts/${ATTEMPT}/review`) ? (skill === 'reading' ? reading : listening)
          : url.pathname === '/api/review-notes' ? { notes: [] } : null;
      if (!json) return false;
      await route.fulfill({ json, headers: cors });
      return true;
    },
  });
  await expect(page.locator(SKILLS[skill].card(2))).toBeAttached();
}

/** Boxes in window coordinates once every scroll has come to rest. */
async function settled(page, selector) {
  return page.locator(selector).first().evaluate(async (el) => {
    let last = '';
    for (let still = 0; still < 6;) {
      await new Promise(requestAnimationFrame);
      const box = el.getBoundingClientRect(); const now = `${box.top},${window.scrollY}`;
      still = now === last ? still + 1 : 0; last = now;
    }
    const { top, bottom, height } = el.getBoundingClientRect();
    return { top, bottom, height };
  });
}

const toPageEnd = (page) => page.evaluate(() => window.scrollTo({ top: document.documentElement.scrollHeight, behavior: 'instant' }));

const WIDE = [{ width: 1280, height: 800 }, { width: 1920, height: 1080 }, { width: 1024, height: 700 }];

for (const skill of ['reading', 'listening']) {
  const at = SKILLS[skill];
  for (const size of WIDE) {
    test(`${skill} ${size.width}x${size.height}: the source and the strip stay in view beside every question`, async ({ page }) => {
      await open(page, skill, size);

      // Top of the page: wheel over the source reaches its last line, clear of the strip.
      const box = await settled(page, at.column);
      await page.mouse.move(size.width / 4, box.top + 60);
      const lastLine = `${at.column} ${skill === 'reading' ? 'p' : '.lr-tx-line'} >> nth=-1`;
      for (let turn = 0; turn < 40; turn += 1) await page.mouse.wheel(0, 400);
      await settled(page, at.column);
      const strip = await settled(page, at.strip);
      expect(strip.bottom).toBeLessThanOrEqual(size.height + 1);
      expect((await settled(page, lastLine)).bottom).toBeLessThanOrEqual(strip.top);

      // At the last question of the list the source is still there and still scrolls.
      const last = at.card(skill === 'reading' ? 14 : 28);
      await page.locator(last).evaluate((el) => el.scrollIntoView({ behavior: 'instant', block: 'center' }));
      await page.locator(at.column).evaluate((el) => { el.scrollTop = 0; });
      const column = await settled(page, at.column);
      expect(column.top).toBeGreaterThanOrEqual(-1);
      expect(column.bottom).toBeLessThanOrEqual((await settled(page, at.strip)).top + 1);
      expect(column.height).toBeGreaterThan(size.height * 0.6);

      // The evidence moves the source column; the question in hand stays put.
      await page.locator(`${last} :is(.rr-card__top, .lr-card__top)`).click();
      const link = page.locator(last).getByRole('button', { name: at.evidence }).first();
      await link.evaluate((el) => el.scrollIntoView({ behavior: 'instant', block: 'center' }));
      const before = await settled(page, last);
      await link.click();
      await expect(page.locator(at.target).first()).toBeInViewport();
      const line = await settled(page, `${at.column} ${at.target}`);
      expect(line.top).toBeGreaterThanOrEqual(0);
      expect(line.bottom).toBeLessThanOrEqual((await settled(page, at.strip)).top);
      expect(Math.abs((await settled(page, last)).top - before.top)).toBeLessThanOrEqual(1);
    });
  }

  test(`${skill}: another part starts at its first line, and its question is clear of the strip`, async ({ page }) => {
    await open(page, skill, WIDE[0]);
    await page.locator(at.column).evaluate((el) => { el.scrollTop = 900; });
    if (skill === 'listening') await page.getByRole('tab', { name: 'Section 2' }).click();
    else await page.locator(at.number).filter({ hasText: /^20$/ }).click();
    await expect(page.locator(at.column)).toContainText(skill === 'reading' ? 'Passage 2 paragraph 1.' : 'Section 2 line 1.');
    await expect.poll(() => page.locator(at.column).evaluate((el) => el.scrollTop)).toBe(0);

    const number = page.locator(at.number).filter({ hasText: /^20$/ });
    await number.click();
    const top = `${at.card(20)} :is(.rr-card__top, .lr-card__top)`;
    await expect.poll(async () => (await settled(page, top)).top).toBeGreaterThanOrEqual(0);
    const card = await settled(page, top);
    expect(card.top).toBeGreaterThanOrEqual(0);
    expect(card.bottom).toBeLessThanOrEqual((await settled(page, at.strip)).top);
  });

  test(`${skill}: moving along the strip with the keyboard leaves the page where it is`, async ({ page }) => {
    await open(page, skill, WIDE[0]);
    await page.evaluate(() => window.scrollTo({ top: 600, behavior: 'instant' }));
    await page.locator(at.number).first().evaluate((el) => el.focus({ preventScroll: true }));
    for (let step = 0; step < 5; step += 1) await page.keyboard.press('Tab');
    await settled(page, at.strip);
    expect(await page.evaluate(() => window.scrollY)).toBe(600);
  });

  test(`${skill}: Tab never lands behind the strip`, async ({ page }) => {
    await open(page, skill, WIDE[2]);
    await page.locator(`${at.card(1)} button`).first().focus();
    for (let step = 0; step < 40; step += 1) {
      await page.keyboard.press('Tab');
      const hidden = await page.evaluate((strip) => {
        const focused = document.activeElement; const bar = document.querySelector(strip);
        if (!focused || focused === document.body || bar.contains(focused)) return null;
        const box = focused.getBoundingClientRect();
        return box.height < 300 && (box.bottom > bar.getBoundingClientRect().top + 1 || box.top < -1) ? focused.outerHTML.slice(0, 120) : null;
      }, at.strip);
      expect(hidden).toBeNull();
    }
  });

  test(`${skill}: the open account menu lies above the sticky column`, async ({ page }) => {
    await open(page, skill, WIDE[0]);
    await page.locator('[data-account-trigger]').first().click();
    const covered = await page.locator('[data-account-menu]').evaluate((menu) => {
      const box = menu.getBoundingClientRect();
      const top = document.elementFromPoint(box.left + box.width / 2, box.bottom - 6);
      return !menu.contains(top);
    });
    expect(covered).toBe(false);
  });

  test(`${skill} 390: one column that does not stick, strip above the bottom menu`, async ({ page }) => {
    await open(page, skill, { width: 390, height: 664 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
    await expect(page.locator(at.column)).toBeHidden();
    await toPageEnd(page);
    const strip = await settled(page, at.strip);
    const menu = await page.locator('.av2-root nav').evaluateAll((navs) => Math.min(...navs
      .map((nav) => nav.getBoundingClientRect()).filter((box) => box.height && box.bottom >= window.innerHeight - 1).map((box) => box.top)));
    expect(strip.bottom).toBeLessThanOrEqual(menu + 1);
  });

  test(`${skill}: with learner_v2 off nothing is measured or padded`, async ({ page }) => {
    await open(page, skill, WIDE[0], false);
    await expect(page.locator(at.strip)).toBeVisible();
    expect(await page.evaluate(() => [document.documentElement.style.getPropertyValue('--rv2-strip-h'), getComputedStyle(document.documentElement).scrollPaddingBottom]))
      .toEqual(['', 'auto']);
  });
}

test('listening keeps one column at 820 and shows both at 821', async ({ page }) => {
  await open(page, 'listening', { width: 820, height: 1100 });
  await expect(page.locator('#lr-transcript-pane')).toBeHidden();
  await page.locator('.rv-panes button').first().click();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(820);
  await expect(page.locator('.rv-panes')).toBeVisible();
  await page.setViewportSize({ width: 821, height: 1100 });
  await expect(page.locator('#lr-transcript-pane')).toBeVisible();
  await expect(page.locator('#listening-review-q-1')).toBeVisible();
  await expect(page.locator('.rv-panes')).toBeHidden();
});

// LIS-REVIEW-V2-PHONE-NAV-1 (D-627): the player used to lie over the phone's bottom menu.
for (const size of [{ width: 390, height: 664 }, { width: 360, height: 640 }]) {
  test(`listening ${size.width}: the menu and the player are both at hand, and step aside for a note`, async ({ page }) => {
    await open(page, 'listening', size);
    const reach = () => page.evaluate(() => {
      const hit = (el) => { const box = el.getBoundingClientRect(); return el.contains(document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2)); };
      const bar = document.querySelector('.lr-bottombar'); const box = bar.getBoundingClientRect();
      const menu = [...document.querySelectorAll('.av2-root nav')].find((nav) => { const at = nav.getBoundingClientRect(); return at.height && Math.abs(at.bottom - innerHeight) <= 1; });
      return {
        menu: [...menu.querySelectorAll('a, button')].filter((el) => !hit(el)).map((el) => el.outerHTML.slice(0, 90)), player: hit(bar.querySelector('audio-player')),
        edges: [Math.round(box.left), Math.round(box.right)], share: (innerHeight - box.top) / innerHeight, overflow: document.documentElement.scrollWidth - innerWidth,
      };
    });
    for (const retrying of [false, true]) {
      if (retrying) await page.getByRole('button', { name: 'Thử lại câu sai trước' }).click();
      await page.locator(SKILLS.listening.card(6)).evaluate((el) => el.scrollIntoView({ behavior: 'instant', block: 'center' }));
      const seen = await reach();
      expect(seen).toMatchObject({ menu: [], player: true, edges: [0, size.width] });
      expect(seen.overflow).toBeLessThanOrEqual(0);
      expect(seen.share).toBeLessThanOrEqual(0.4);
    }
    await page.getByRole('button', { name: 'Thử lại câu sai trước' }).click();

    // The last button of the page is clear of the player.
    await toPageEnd(page);
    const last = await page.locator('.exam-questions').locator('a:visible, button:visible').last().boundingBox();
    expect(last.y + last.height).toBeLessThanOrEqual((await settled(page, '.lr-bottombar')).top);

    // Half the height is what a keyboard leaves.
    await page.locator(`${SKILLS.listening.card(6)} .lr-card__top`).click();
    const note = page.locator(SKILLS.listening.card(6)).getByLabel('Ghi chú của bạn');
    await note.click();
    await page.setViewportSize({ width: size.width, height: 340 });
    await note.evaluate((el) => el.scrollIntoView({ behavior: 'instant', block: 'nearest' }));
    await note.pressSequentially('đổi ngày');
    const covered = await note.evaluate((el) => {
      const box = el.getBoundingClientRect(); const bar = document.querySelector('.lr-bottombar').getBoundingClientRect();
      return bar.top < box.bottom && bar.bottom > box.top;
    });
    expect(covered).toBe(false);
    await note.blur();
    await page.setViewportSize(size);
    expect((await reach()).player).toBe(true);
  });
}

for (const skill of ['reading', 'listening']) {
  test(`${skill} 390x844: Tab and Shift+Tab never leave a control behind the bottom bars or cut at the side`, async ({ page }) => {
    await open(page, skill, { width: 390, height: 844 });
    await page.addStyleTag({ content: '*{scroll-behavior:auto!important}' });
    const at = () => page.evaluate(() => {
      const el = document.activeElement; if (!el || el === document.body) return null;
      const r = el.getBoundingClientRect(); const hit = document.elementFromPoint((r.left + r.right) / 2, (r.top + r.bottom) / 2);
      const row = el.closest('.exam-palette__grid')?.getBoundingClientRect();
      const cut = Boolean(row && (r.left < row.left - 1 || r.right > row.right + 1));
      return { name: (el.getAttribute('aria-label') || el.textContent || '').trim().slice(0, 40), seen: !cut && Boolean(hit && (el.contains(hit) || hit.contains(el))) };
    });
    await page.locator(`${SKILLS[skill].card(1)} [aria-expanded]`).first().focus();
    const behind = []; let stops = 0;
    for (const key of ['Tab', 'Shift+Tab']) {
      for (let n = 0; n < 60; n += 1) {
        await page.keyboard.press(key);
        const now = await at();
        if (now) { stops += 1; if (!now.seen) behind.push(`${key} ${now.name}`); }
      }
    }
    expect(stops).toBeGreaterThan(80);
    expect(behind).toEqual([]);
  });
}

test('the survey buttons show which one has the keyboard', async ({ page }) => {
  await open(page, 'reading', { width: 1280, height: 800 });
  const star = page.getByRole('radio', { name: '2 sao' }).first();
  await page.getByRole('radio', { name: '1 sao' }).first().focus();
  await page.keyboard.press('Tab');
  await expect(star).toBeFocused();
  expect(await star.evaluate((el) => { const s = getComputedStyle(el); return [s.outlineStyle, s.outlineWidth]; })).toEqual(['solid', '3px']);
});

for (const skill of ['reading', 'listening']) for (const size of [{ width: 390, height: 664 }, { width: 1280, height: 800 }]) {
  test(`${skill} ${size.width}x${size.height}: the trail links are 44px high and take the press over their whole height`, async ({ page }) => {
    await open(page, skill, size);
    const links = await page.locator('.rv-head__crumbs a').evaluateAll((all) => all.map((el) => {
      const box = el.getBoundingClientRect(); const x = box.left + box.width / 2;
      return { height: box.height, hits: [box.top + 1, box.bottom - 1].map((y) => document.elementFromPoint(x, y) === el) };
    }));
    expect(links).toHaveLength(2);
    for (const link of links) { expect(link.height).toBeGreaterThanOrEqual(44); expect(link.hits).toEqual([true, true]); }
  });
}
