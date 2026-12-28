// Entering the room again without loading the document: the App Router keeps
// the last visit, so the room must load afresh instead of waiting for ever.
const { test, expect } = require('@playwright/test');
const { SID, installHarness } = require('./native-speaking-harness');

const OTHER = '11111111-1111-4111-8111-111111111102';
const TEXT = { [SID]: 'First session?', [OTHER]: 'Second session?' };

async function openRooms(page, { hold = null } = {}) {
  const claimed = [];
  await installHarness(page, {
    routePath: '/grammar',
    includeSessionQuery: false,
    waitForPlayer: false,
    handleApi: async ({ route, request, path, cors }) => {
      const match = /^\/sessions\/([^/]+)(\/renderer-affinity|\/questions)?$/.exec(path);
      if (!match || !TEXT[match[1]]) return false;
      const [, id, rest = ''] = match;
      let json = { id, session_id: id, mode: 'practice', part: 1, topic: 'Home', status: 'in_progress', responses: [], submission_retry_safe: true };
      if (rest === '/renderer-affinity') {
        claimed.push(id);
        if (hold && id === SID && claimed.length === 1) await hold;
        json = { session_id: id, renderer_affinity: 'next' };
      }
      if (rest === '/questions') json = [{ id: `q-${id}`, part: 1, order_num: 1, question_text: TEXT[id] }];
      await route.fulfill({ json, headers: cors, status: request.method() === 'OPTIONS' ? 204 : 200 }).catch(() => {});
      return true;
    },
  });
  await page.waitForFunction(() => typeof window.next?.router?.push === 'function');
  const enter = (id) => page.evaluate((to) => window.next.router.push(to), `/practice/session?session_id=${id}`);
  const leave = async () => {
    await page.goBack();
    // The address changes first; the learner can press nothing until the page is there.
    await expect(page.locator('h1:visible').first()).toBeVisible();
    await expect(page.locator('#state-prep')).toBeHidden();
    await expect(page.locator('#state-loading')).toBeHidden();
    await expect(page).toHaveURL(/\/grammar$/);
  };
  // The left room stays in the document, hidden, with its old question.
  const shows = async (id, times) => {
    await expect.poll(() => claimed.filter((entry) => entry === id).length).toBe(times);
    await expect(page).toHaveURL(new RegExp(`session_id=${id}$`));
    await expect(page.locator('#state-prep')).toBeVisible();
    await expect(page.locator('#prep-q-text')).toHaveText(TEXT[id]);
  };
  return { claimed, enter, leave, shows };
}

for (const [name, second] of [['the same session', SID], ['another session', OTHER]]) {
  test(`Back, then ${name} without a document load, shows its question`, async ({ page }) => {
    const { claimed, enter, leave, shows } = await openRooms(page);
    await enter(SID);
    await shows(SID, 1);
    await leave();
    await enter(second);
    await shows(second, second === SID ? 2 : 1);
    // And once more: every visit loads, not only the second.
    await leave();
    await enter(SID);
    await shows(SID, second === SID ? 3 : 2);
    expect(claimed).toEqual([SID, second, SID]);
  });
}

test('a session left while still loading never opens under the next one', async ({ page }) => {
  let release = () => {};
  const hold = new Promise((resolve) => { release = resolve; });
  const { claimed, enter, leave, shows } = await openRooms(page, { hold });
  await enter(SID);
  await expect.poll(() => claimed.length).toBe(1);
  await leave();
  await enter(OTHER);
  release();
  await shows(OTHER, 1);
});
