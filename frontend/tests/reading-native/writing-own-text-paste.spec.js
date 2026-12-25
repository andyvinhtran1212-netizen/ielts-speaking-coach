// WRITING-MOVE-OWN-PARAGRAPH-1 (FREETRIAL-0047 FR-019, Q-9): in the Writing exam room a long paragraph can be moved with
// the real keys and the real clipboard; text from outside is still stopped. The assignment and the text are invented.
const { test, expect } = require('@playwright/test');
const { cors, installReadingHarness } = require('./reading-native-harness');

const ASSIGNMENT = '00000000-0000-4000-8000-000000000892';
const BASE = `/api/writing/my-assignments/${ASSIGNMENT}`;
const paragraph = 'Parks give people in crowded cities a place to rest. '.repeat(5).trim();

test('Ctrl+X and Ctrl+V move a paragraph of more than 200 characters; outside text is stopped', async ({ page }) => {
  const logged = [];
  const timer = { is_timed: false, time_limit_minutes: null, time_remaining_seconds: null, is_expired: false, status: 'in_progress', started_at: new Date().toISOString() };
  const assignment = { id: ASSIGNMENT, name: 'Fixture', status: 'in_progress', deadline: null, has_draft: false, draft_word_count: 0, renderer_affinity: 'next', is_timed: false, time_limit_minutes: null, allow_soft_check: false, instructions: '', writing_prompts: { id: 'p1', title: 'Fixture prompt', task_type: 'task2', prompt_text: 'Discuss parks.', prompt_image_url: null } };
  await installReadingHarness(page, {
    route: `/writing/dashboard?view=all&assignment_id=${ASSIGNMENT}`, examRooms: ['writing'],
    handleApi: async ({ route, url, request }) => {
      const reply = (json) => route.fulfill({ headers: cors, json }).then(() => true);
      const path = url.pathname;
      if (path === '/api/student/permissions') return reply({ writing: true });
      if (path === `${BASE}/paste-log`) { logged.push(request.postDataJSON()); return reply({ ok: true }); }
      if (path === `${BASE}/renderer-affinity`) return reply({ assignment_id: ASSIGNMENT, renderer_affinity: 'next' });
      if (path === `${BASE}/start`) return reply({ started: true, timer });
      if (path === `${BASE}/draft`) return reply({ assignment_id: ASSIGNMENT });
      if (path === BASE) return reply({ assignment, draft: null, timer });
      if (path === '/api/writing/my-assignments') return reply({ student: { id: 's1', student_code: 'S1', full_name: 'Fixture' }, assignments: [assignment] });
      if (path === '/api/writing/my-essays') return reply({ essays: [] });
      if (path === '/api/writing/prompt-bank') return reply({ enabled: true, prompts: [] });
      if (path.startsWith('/api/writing/')) return reply({ tips: [], enabled: false });
      return false;
    },
  });
  const essay = page.locator('[data-writing-exam-room-root] #modal-essay-textarea');
  await expect(essay).toBeEditable();
  await essay.pressSequentially('End.');
  await essay.evaluate((el, text) => { el.setRangeText(`${text} `, 0, 0); el.dispatchEvent(new Event('input', { bubbles: true })); }, paragraph);
  await essay.evaluate((el, length) => el.setSelectionRange(0, length), paragraph.length + 1);
  await page.keyboard.press('ControlOrMeta+X');
  await expect(essay).toHaveValue('End.');
  await page.keyboard.press('ControlOrMeta+End');
  await page.keyboard.press('ControlOrMeta+V');
  await expect(essay).toHaveValue(`End.${paragraph} `);
  await expect(page.getByText(/Không dán được đoạn dài/)).toHaveCount(0);
  expect(logged).toEqual([]);

  // Text copied in another field of the page is outside text.
  await page.evaluate((text) => {
    const other = Object.assign(document.createElement('textarea'), { id: 'outside', value: text });
    document.querySelector('[data-writing-exam-room-root]').append(other);
    other.focus(); other.select();
  }, 'Written by someone else. '.repeat(12));
  await page.keyboard.press('ControlOrMeta+C');
  await essay.focus();
  await page.keyboard.press('ControlOrMeta+V');
  await expect(page.getByText(/Không dán được đoạn dài 300 ký tự/)).toBeVisible();
  await expect(essay).toHaveValue(`End.${paragraph} `);
  expect(logged).toEqual([{ char_count: 300, blocked: true }]);
});
