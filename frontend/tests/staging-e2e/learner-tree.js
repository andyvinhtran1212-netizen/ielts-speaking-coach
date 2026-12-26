// Which learner UI the signed-in account gets on staging, and how a learner
// reaches the same controls in each (STAGING-E2E-LEARNER-V2-BOTH-1).
//
// The answer comes from the server's own `learner_v2_enabled` for that token,
// never from what the page happens to show: with the flag on, the old tree can
// still paint first while `/auth/me` loads, so waiting for "whichever appears"
// would let a broken new page pass on the old one.
// @ts-check
const { expect } = require('./fixtures');
const { STAGING_API } = require('./helpers');

const APPEAR = { timeout: 20_000 };

/** True when the server puts this account on the new learner UI. */
async function usesLearnerV2(request, accessToken) {
  const res = await request.get(`${STAGING_API}/auth/me`, {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  expect(res.status(), 'GET /auth/me decides which UI to test').toBe(200);
  return (await res.json()).learner_v2_enabled === true;
}

/** The /profile controls, by role in the new UI and by id in the old one. */
function profilePage(page, v2) {
  if (v2) {
    const form = page.getByRole('region', { name: 'Thông tin cá nhân' });
    const goal = form.getByLabel('Mục tiêu luyện tập');
    return {
      name: form.getByLabel('Tên hiển thị'),
      // Its label changes to "Đang lưu…" while busy; it is the form's only button.
      save: form.getByRole('button'),
      setGoal: (value) => goal.selectOption(String(value)),
      expectGoal: (value) => expect(goal).toHaveValue(String(value), APPEAR),
      expectEmail: (email) => expect(
        page.getByRole('region', { name: 'Email đăng nhập' }).getByText(email, { exact: true }),
      ).toBeVisible(APPEAR),
      expectShownName: (value) => expect(page.getByRole('heading', { level: 1 })).toHaveText(value),
      expectSaved: () => expect(form.getByRole('status')).toHaveText('Đã lưu.', APPEAR),
    };
  }
  return {
    name: page.locator('#inp-display-name'),
    save: page.locator('#btn-save'),
    setGoal: (value) => page.locator('#inp-weekly-goal').fill(String(value)),
    expectGoal: (value) => expect(page.locator('#goal-display')).toHaveText(String(value), APPEAR),
    expectEmail: (email) => expect(page.locator('#profile-email')).toHaveText(email, APPEAR),
    expectShownName: (value) => expect(page.locator('#profile-display-name')).toHaveText(value),
    expectSaved: () => expect(page.locator('#toast')).toHaveText('✓ Đã lưu thành công', APPEAR),
  };
}

/**
 * From a loaded /speaking to the page with the practice panel. The new UI shows
 * the Speaking hub first; its "Tất cả đề Speaking" link opens that page.
 */
async function openSpeakingPracticePage(page, v2) {
  if (v2) {
    await expect(page.locator('[data-skill-hub="speaking"]')).toBeVisible(APPEAR);
    await page.getByRole('link', { name: 'Tất cả đề Speaking' }).click();
    await page.waitForURL(/\/speaking\?view=all$/, APPEAR);
  }
  await expect(page.locator('.mode-card[data-mode="practice"]').first()).toBeVisible(APPEAR);
}

module.exports = { usesLearnerV2, profilePage, openSpeakingPracticePage };
