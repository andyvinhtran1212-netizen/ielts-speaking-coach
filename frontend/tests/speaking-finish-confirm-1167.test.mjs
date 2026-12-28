// SPEAKING-FINISH-FAIL-1 (mục 1167): "Hoàn thành" in one-question practice opens
// /result only after the server has closed the session, as an answered test_part
// does (speaking-part-result-wait-1030.test.mjs). The real practice.js in jsdom.
import { JSDOM, VirtualConsole } from 'jsdom';
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { installPracticePlayerController } from '../lib/practice-player-lifecycle.mjs';
import { flushMicrotasks } from './fixtures/exam-room-fakes.mjs';

const JS = readFileSync(new URL('../public/js/practice.js', import.meta.url), 'utf8');
const RESULT = '/result?id=s1';
const FAILED = 'Máy chủ chưa xác nhận hoàn tất bài Speaking. Các câu trả lời đã được lưu.';
const done = { status: 'completed', session_id: 's1' };
const refused = (status) => Object.assign(new Error('refused'), { status });

async function open(t, { room = false, recorder } = {}) {
  const pageErrors = [];
  const virtualConsole = new VirtualConsole();
  virtualConsole.on('jsdomError', (error) => pageErrors.push(error.message));
  const dom = new JSDOM('', { url: 'https://example.test/practice/session', runScripts: 'outside-only', virtualConsole });
  const browser = dom.window;
  const timers = [];
  browser.setTimeout = (run, ms) => { timers.push({ run, ms, live: true }); return timers.length; };
  browser.clearTimeout = (id) => { if (timers[id - 1]) timers[id - 1].live = false; };
  browser.fetch = async () => ({ ok: false });
  const sent = [];
  const opened = [];
  // What practice-submission-bridge.tsx installs: `noRedirect` is the room's choice.
  browser.PracticeSubmission = {
    submit: async () => ({}), destroy() {},
    complete: (sessionId, options) => new Promise((resolve, reject) => sent.push({ sessionId, options, resolve, reject })),
  };
  if (recorder) browser.PracticeRecorder = recorder;
  const player = installPracticePlayerController(browser);
  t.after(() => { player.cleanup(); dom.window.close(); });
  browser.eval(JS);
  await browser.PracticeApp.init({
    source: 'next-native-bootstrap-v1', rendererAffinity: 'next', examRoomMode: room,
    sessionId: 's1', questions: [{ id: 'q1', question_text: 'Do you cook?' }], navigate: (url) => opened.push(url),
    sessionData: { mode: 'practice', part: 1, responses: [] },
  });
  if (room) browser.PracticeApp.setWriteRight(true);
  await flushMicrotasks();
  const view = (section) => player.controller.getViewSnapshot()[section];
  return {
    api: browser.PracticeApp, browser, sent, opened, pageErrors, view,
    state: () => player.controller.getStateSnapshot(),
    finish: async () => { browser.PracticeApp.finishSession(); await flushMicrotasks(); },
    retry: async () => { browser.PracticeApp.retryResumeCompletion(); await flushMicrotasks(); },
    pass: async (ms) => { timers.filter((x) => x.live && x.ms === ms).forEach((x) => { x.live = false; x.run(); }); await flushMicrotasks(); },
    answer: async (n, how) => { (how instanceof Error ? sent[n].reject : sent[n].resolve)(how); await flushMicrotasks(); },
  };
}

for (const room of [false, true]) {
  describe(`exam room ${room ? 'on' : 'off'}`, () => {
    test('waits for the server, then opens the result once', async (t) => {
      const page = await open(t, { room });
      assert.equal(page.sent.length, 0);
      await page.finish();
      assert.equal(page.sent.length, 1);
      assert.equal(page.sent[0].sessionId, 's1');
      assert.equal(page.state(), 'loading');
      assert.equal(page.view('frame').loadingMessage, 'Đang tổng hợp kết quả…');
      assert.deepEqual(page.opened, []);
      if (room) assert.equal((await page.api.roomFlush()).secured, false, 'another tab must not take over a session that is closing');
      await page.answer(0, done);
      assert.deepEqual(page.opened, [RESULT]);
      if (room) assert.equal((await page.api.roomFlush()).secured, true);
    });

    for (const [name, failure] of [['HTTP 500', refused(500)], ['network', new Error('offline')]]) {
      test(`${name} once: the page stays with the retry, which finishes and opens the result once`, async (t) => {
        const page = await open(t, { room });
        await page.finish();
        await page.answer(0, failure);
        assert.deepEqual(page.opened, []);
        assert.equal(page.state(), 'error');
        assert.equal(page.view('frame').errorMessage, FAILED);
        assert.equal(page.view('frame').retryResumeCompletionVisible, true);
        await page.retry();
        await page.retry();
        assert.equal(page.sent.length, 2);
        await page.answer(1, done);
        assert.deepEqual(page.opened, [RESULT]);
      });
    }

    test('422 twice, or 409: the result page explains it', async (t) => {
      const twice = await open(t, { room });
      await twice.finish();
      await twice.answer(0, refused(422));
      assert.deepEqual(twice.opened, []);
      await twice.pass(2000);
      await twice.answer(1, refused(422));
      assert.deepEqual(twice.opened, [RESULT]);
      const conflict = await open(t, { room });
      await conflict.finish();
      await conflict.answer(0, refused(409));
      assert.deepEqual(conflict.opened, [RESULT]);
    });

    test('pressed twice: one request', async (t) => {
      const page = await open(t, { room });
      await page.finish();
      await page.finish();
      assert.equal(page.sent.length, 1);
      await page.answer(0, done);
      assert.deepEqual(page.opened, [RESULT]);
    });

    test('pressed while recording: the same reminder, nothing sent', async (t) => {
      const recorder = {
        start: async () => true, stop: () => true, reset() {}, release() {}, destroy() {},
        isStarting: () => false, getAnalyser: () => null,
      };
      const page = await open(t, { room, recorder });
      assert.equal(await page.api.startRecording(), true);
      await page.finish();
      assert.equal(page.view('recording').error, 'Hãy nhấn "Dừng ghi âm" trước khi hoàn thành phiên.');
      assert.equal(page.sent.length, 0);
      assert.deepEqual(page.opened, []);
    });
  });
}

test('signed out, room off: the send is left to the page\'s own sign-in dialog, which replies null; the retry stays behind it', async (t) => {
  const page = await open(t);
  await page.finish();
  assert.notEqual(page.sent[0].options?.noRedirect, true, 'api.js announces the 401 only without noRedirect');
  await page.answer(0, null);
  assert.deepEqual(page.opened, []);
  assert.equal(page.view('frame').retryResumeCompletionVisible, true);
});

test('signed out, room on: the room\'s own box, and the retry works after signing in again', async (t) => {
  const page = await open(t, { room: true });
  await page.finish();
  assert.equal(page.sent[0].options?.noRedirect, true);
  await page.answer(0, refused(401));
  assert.deepEqual(page.opened, []);
  assert.equal(page.view('dialog').kind, 'expired');
  await page.retry();
  await page.answer(1, done);
  assert.deepEqual(page.opened, [RESULT]);
});

test('Back from the result, restored as it was left: the page is opened afresh, not left waiting', async (t) => {
  const page = await open(t);
  await page.finish();
  const restore = () => page.browser.dispatchEvent(Object.assign(new page.browser.Event('pageshow'), { persisted: true }));
  restore();
  assert.deepEqual(page.pageErrors, [], 'not while still waiting for the server');
  await page.answer(0, done);
  restore();
  assert.equal(page.pageErrors.length, 1);
  assert.match(page.pageErrors[0], /navigation/i); // jsdom has no reload()
});

test('without the Next page around it, the player keeps the rollback result page', async (t) => {
  const page = await open(t);
  delete page.browser.PracticePlayer;
  await page.finish();
  await page.answer(0, done);
  assert.deepEqual(page.opened, ['/pages/result.html?id=s1']);
});
