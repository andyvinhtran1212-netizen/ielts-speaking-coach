// EXAM-INPUT-IOS-ZOOM-1. iPhone Safari zooms the page into a field whose text is smaller than 16px, so on a touch
// screen every field a learner types or picks in keeps 16px, in the rooms learners use today and in the new ones, at
// every text size. Measured from the size the browser resolved. All questions here are invented.
const { test, expect } = require('@playwright/test');
const { ATTEMPT, completionBundle, cors, installReadingHarness } = require('./reading-native-harness');

const ROOMS = [['the player used today', false], ['the new room', true]];

const row = (n) => ({ q_num: n, prompt: `Sample ${n} ____` });
const paper = {
  id: 'LS-UI', test_id: 'LS-UI', title: 'Practice', test_type: 'practice', audio_url: 'https://audio.fixture/recording.wav',
  sections: [{ section_num: 1, exercises: [
    { id: 'form', payload: { template_kind: 'form_completion', questions: [row(1)], template: { heading: 'Form', rows: [{ label: 'Colour', q_num: 1 }] } } },
    { id: 'table', payload: { template_kind: 'table_completion', questions: [row(2)], template: { headers: ['Item', 'Size'], rows: [['Box', { q_num: 2 }]] } } },
    { id: 'short', payload: { template_kind: 'short_answer', questions: [row(3)] } },
    { id: 'plan', payload: { template_kind: 'plan_label', questions: [{ q_num: 4, prompt: 'Door' }], metadata: { letter_options: ['A', 'B'] } } },
  ].map((exercise) => ({ exercise_type: 'dictation', ...exercise })) }],
};
const attempt = () => ({ attempt_id: ATTEMPT, started_at: new Date().toISOString(), time_limit_minutes: 60, renderer_affinity: 'next', answers: [] });

async function openListening(page, room) {
  await page.route('https://audio.fixture/**', (route) => route.abort());
  await installReadingHarness(page, {
    route: '/listening/test/session?id=LS-UI', examRooms: room ? ['listening'] : [],
    handleApi: async ({ route, url }) => {
      const root = '/api/listening/tests/LS-UI';
      const json = url.pathname === root ? paper : url.pathname === `${root}/attempts/in-progress` ? { attempt: attempt() } : null;
      if (!json) return false;
      await route.fulfill({ json, headers: cors });
      return true;
    },
  });
  await page.getByRole('button', { name: /resume|continue/i }).first().click();
  await expect(page.locator('.ielts-test-paper [data-q-num="4"]')).toBeAttached();
}

async function openReading(page, room) {
  await installReadingHarness(page, { examRooms: room ? ['reading'] : [], bundle: completionBundle(), inProgress: attempt() });
  await page.getByRole('button', { name: room ? 'Continue' : 'Resume test', exact: true }).click();
  await expect(page.locator('#exam-questions, .exam-questions').first().locator('input, select').first()).toBeAttached();
}

const DAY = '/api/listening/source-collections/80-days/days/1';
const block = (part, items) => ({ block_id: `block-${part}`, part_id: part, display_kind: 'practice', instruction: {}, native: { text: 'Sample text.' }, item_ids: items });
const extra = (part, id, response_type, fields = []) => ({
  item_id: id, part_id: part, block_id: `block-${part}`, source_display_number: '9', prompt: 'Sample question', reason_vi: 'Câu mẫu',
  response_type, options: [], fields,
});
const part = (id, form) => ({ part_id: id, source_label: id, source_position_count: 1, audio_status: 'ready', form });
const longName = 'Bản ghi mẫu có tên rất dài để đo ô chọn trên màn hình hẹp, '.repeat(3);

/** One invented day: a part learners answer on the page, then a part they only listen to and practise. */
async function openDay(page, room) {
  await page.route('https://audio.fixture/**', (route) => route.abort());
  const replies = {
    [DAY]: {
      day: 1, title: 'Sample day', manifest_sha256: 'a'.repeat(64), source_position_count: 2, parts: [part('Part 1', { id: 'F1' }), part('Part 2', null)],
      blocks: [block('Part 1', ['q1', 's1']), block('Part 2', ['s2', 's3'])],
      supplemental_questions: [
        extra('Part 1', 's1', 'written'), extra('Part 2', 's2', 'written'),
        extra('Part 2', 's3', 'multi_gap_completion', [{ field_id: 'g1', prompt: 'Gap' }]),
      ],
    },
    [`${DAY}/audio`]: {
      day: 1, question_clips: [],
      variants: ['original', 'kokoro-v1'].map((id) => ({ variant_id: id, label_vi: longName + id, note_vi: 'Bản mẫu', url: `https://audio.fixture/${id}.mp3` })),
    },
    '/api/listening/tests/F1/attempts': { attempt_id: ATTEMPT, answers: [] },
    '/api/listening/tests/F1': {
      scoring_policy: 'report_only', programme_id: 'ielts-80-days-listening', source_day: 1, title: 'Sample form', replay_policy: 'allowed',
      audio_url: 'https://audio.fixture/original.mp3',
      sections: [{ exercises: [{ payload: { variant: 'programme_form_v1', questions: [{ q_num: 1, source_item_id: 'q1', prompt: 'Sample one', response_type: 'written', options: {} }] } }] }],
    },
    [`/api/listening/tests/attempts/${ATTEMPT}/guided-state`]: { attempt_id: ATTEMPT, assisted: false, items: [] },
  };
  await installReadingHarness(page, {
    route: '/listening/ielts/80-days/1', examRooms: room ? ['listening-practice'] : [],
    handleApi: async ({ route, url }) => {
      if (!replies[url.pathname]) return false;
      await route.fulfill({ json: replies[url.pathname], headers: cors });
      return true;
    },
  });
  await expect(page.locator('.source-audio-select')).toHaveCount(1);
}

async function openOwnWriting(page) {
  const prompt = { id: 'p-1', task_type: 'task2', title: 'Sample prompt', prompt_text: 'Discuss a sample.' };
  const replies = {
    '/api/student/permissions': { writing: true },
    '/api/writing/my-assignments': { student: { full_name: 'Learner' }, assignments: [] },
    '/api/writing/my-essays': { essays: [] },
    '/api/writing/prompt-bank': { enabled: true, prompts: [prompt] },
    '/api/writing/self-practice/eligibility': { enabled: true, eligible: true, limit: 3, used: 0, remaining: 3, active_sessions: [] },
    '/api/writing/self-practice/sessions': { session_id: 'sp-1', prompt_id: 'p-1', draft_text: '', prompt },
  };
  await installReadingHarness(page, {
    route: '/writing/dashboard?self_practice_prompt_id=p-1',
    handleApi: async ({ route, url }) => {
      if (!replies[url.pathname]) return false;
      await route.fulfill({ json: replies[url.pathname], headers: cors });
      return true;
    },
  });
  await page.locator('#sp-outline-summary').click();
  await expect(page.locator('#sp-outline-thesis')).toBeVisible();
}

/** Every text field and picker on the page, shown or not, with the size its text has. */
const fields = (page) => page.evaluate(() => [...document.querySelectorAll('input, select, textarea')]
  .filter((el) => !['radio', 'checkbox', 'range', 'hidden'].includes(el.type))
  .map((el) => ({ field: el.outerHTML.slice(0, 110), px: parseFloat(getComputedStyle(el).fontSize) })));

test.describe('touch screen', () => {
  test.use({ hasTouch: true, isMobile: true, viewport: { width: 390, height: 844 } });

  for (const [where, room] of ROOMS) for (const [skill, open, least] of [['Listening', openListening, 5], ['Reading', openReading, 14]]) {
    for (const size of ['small', 'medium', 'large']) {
      test(`${skill}, ${where}, ${size} text: every field is at least 16px and nothing scrolls sideways`, async ({ page }) => {
        await page.addInitScript((value) => localStorage.setItem('ielts-text-size', value), size);
        await open(page, room);
        expect(await page.evaluate(() => matchMedia('(pointer: coarse)').matches)).toBe(true);
        const found = await fields(page);
        expect(found.length).toBeGreaterThanOrEqual(least);
        expect(found.filter(({ px }) => px < 16)).toEqual([]);
        expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(0);
      });
    }
  }

  const allFit = async (page, least) => {
    const found = await fields(page);
    expect(found.length).toBeGreaterThanOrEqual(least);
    expect(found.filter(({ px }) => px < 16)).toEqual([]);
    expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(0);
  };
  for (const [where, room] of [['the page learners use today', false], ['the new room', true]]) {
    test(`80-day Listening, ${where}: the audio version picker and every answer field are at least 16px`, async ({ page }) => {
      await openDay(page, room);
      await allFit(page, 3);
      await page.getByRole('tab', { name: /Part 2/ }).click();
      await expect(page.locator('.source-multiple-gaps input')).toBeVisible();
      await allFit(page, 6);
    });
  }

  test('own Writing practice: the outline and the essay are at least 16px', async ({ page }) => {
    await openOwnWriting(page);
    await allFit(page, 4);
  });
});
