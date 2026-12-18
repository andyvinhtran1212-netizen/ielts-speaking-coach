// Real-browser verification of SPK-P2-SR-FOCUS-1 (D-232):
// Holding Enter across the p2b -> p2c handoff must move focus onto "Dừng sớm"
// without triggering stopP2SpeakingEarly, while fresh Enter/Space and timer
// expiry behave as specified.
const { test, expect } = require('@playwright/test');
const { SID, installHarness } = require('./native-speaking-harness');

async function installMockRecorder(page) {
  await page.evaluate(() => {
    const samples = 8_000;
    const bytes = new ArrayBuffer(44 + samples * 2);
    const view = new DataView(bytes);
    const text = (offset, value) => {
      for (let i = 0; i < value.length; i++) view.setUint8(offset + i, value.charCodeAt(i));
    };
    text(0, 'RIFF'); view.setUint32(4, bytes.byteLength - 8, true);
    text(8, 'WAVE'); text(12, 'fmt '); view.setUint32(16, 16, true);
    view.setUint16(20, 1, true); view.setUint16(22, 1, true);
    view.setUint32(24, samples, true); view.setUint32(28, samples * 2, true);
    view.setUint16(32, 2, true); view.setUint16(34, 16, true);
    text(36, 'data'); view.setUint32(40, samples * 2, true);
    const blob = new Blob([bytes], { type: 'audio/wav' });
    let onRecorded;
    window.__p2StopCalls = 0;
    window.__p2cRepeatKeyDowns = 0;
    window.PracticeRecorder.start = async (options) => { onRecorded = options.onRecorded; return true; };
    window.PracticeRecorder.getAnalyser = () => null;
    window.PracticeRecorder.stop = () => {
      window.__p2StopCalls += 1;
      onRecorded(blob, 15);
      return true;
    };
    window.PracticeRecorder.getBlob = () => blob;
  });
}

function part2HarnessOptions() {
  return {
    session: {
      id: SID,
      session_id: SID,
      mode: 'test_part',
      part: 2,
      topic: 'A memorable trip',
      status: 'in_progress',
      responses: [],
    },
    questions: [{
      id: 'q1',
      part: 2,
      order_num: 1,
      question_text: 'Describe a memorable trip you took.',
    }],
    handleApi: async ({ route, request, path, cors }) => {
      if (request.method() === 'POST' && path === `/sessions/${SID}/responses`) {
        await route.fulfill({
          headers: cors,
          json: {
            response_id: 'p2-focus-r1',
            overall_band: 6.5,
            transcript: 'I took a memorable trip last year.',
          },
        });
        return true;
      }
      return false;
    },
  };
}

for (const freshKey of ['Enter', ' ']) {
  test(`holding Enter across "Bỏ qua" -> p2c does not stop recording; releasing and pressing fresh ${freshKey === ' ' ? 'Space' : 'Enter'} stops`, async ({ page }) => {
    const { pageErrors } = await installHarness(page, part2HarnessOptions());
    await installMockRecorder(page);

    await page.locator('#p2a-start-btn').click();
    await expect(page.locator('#state-p2b')).toHaveClass(/\bactive\b/);

    const skipBtn = page.locator('#state-p2b button');
    const stopBtn = page.locator('#state-p2c button');

    await page.evaluate(() => {
      const btn = document.querySelector('#state-p2c button');
      btn?.addEventListener('keydown', (event) => {
        if ((event.key === 'Enter' || event.key === ' ') && event.repeat) {
          window.__p2cRepeatKeyDowns += 1;
        }
      });
    });

    await skipBtn.focus();
    await page.keyboard.down('Enter');

    await expect(page.locator('#state-p2c')).toHaveClass(/\bactive\b/);
    await expect(stopBtn).toBeFocused();

    // Keep Enter held across the handoff so Chromium delivers repeat keydowns onto "Dừng sớm".
    await page.keyboard.down('Enter');
    await page.keyboard.down('Enter');
    await expect.poll(() => page.evaluate(() => window.__p2cRepeatKeyDowns)).toBeGreaterThanOrEqual(2);
    await expect(page.locator('#state-p2c')).toHaveClass(/\bactive\b/);
    expect(await page.evaluate(() => window.__p2StopCalls)).toBe(0);

    await page.keyboard.up('Enter');
    await page.keyboard.press(freshKey);

    await expect.poll(() => page.evaluate(() => window.__p2StopCalls)).toBe(1);
    await expect(page.locator('#state-p2c')).not.toHaveClass(/\bactive\b/);
    expect(pageErrors).toEqual([]);
  });
}

test('prep timer expiry moves focus to "Dừng sớm" and does not auto-stop recording', async ({ page }) => {
  await page.clock.install();
  const { pageErrors } = await installHarness(page, part2HarnessOptions());
  await installMockRecorder(page);

  await page.locator('#p2a-start-btn').click();
  await expect(page.locator('#state-p2b')).toHaveClass(/\bactive\b/);

  const notes = page.locator('#p2b-notes');
  const stopBtn = page.locator('#state-p2c button');
  await notes.focus();
  await expect(notes).toBeFocused();

  // Advance through the 60s Part 2 preparation countdown.
  await page.clock.runFor(61_000);

  await expect(page.locator('#state-p2c')).toHaveClass(/\bactive\b/);
  await expect(stopBtn).toBeFocused();
  expect(await page.evaluate(() => window.__p2StopCalls)).toBe(0);

  await page.keyboard.press('Enter');
  await expect.poll(() => page.evaluate(() => window.__p2StopCalls)).toBe(1);
  await expect(page.locator('#state-p2c')).not.toHaveClass(/\bactive\b/);
  expect(pageErrors).toEqual([]);
});
