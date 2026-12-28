// SPEAKING-PART-RESULT-RACE-1 (mục 1030): an answered "Theo Part" session opens
// /result only after the server has closed it. The real practice.js runs in jsdom;
// a reopened session with every question answered takes the same path as the
// last answer (_finishTestAndShowResults).
import { JSDOM } from 'jsdom';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { installPracticePlayerController } from '../lib/practice-player-lifecycle.mjs';
import { flushMicrotasks } from './fixtures/exam-room-fakes.mjs';

const JS = readFileSync(new URL('../public/js/practice.js', import.meta.url), 'utf8');
const RESULT = '/result?id=s1';
const done = { status: 'completed', session_id: 's1' };
const refused = (status) => Object.assign(new Error('refused'), { status });

async function open(t, { room = false, extra = {} } = {}) {
  const dom = new JSDOM('', { url: 'https://example.test/practice/session', runScripts: 'outside-only' });
  const browser = dom.window;
  const timers = [];
  browser.setTimeout = (run, ms) => { timers.push({ run, ms, live: true }); return timers.length; };
  browser.clearTimeout = (id) => { if (timers[id - 1]) timers[id - 1].live = false; };
  browser.fetch = async () => ({ ok: false });
  const sent = [];
  const opened = [];
  browser.api = { patch: (url) => new Promise((resolve, reject) => sent.push({ url, resolve, reject })) };
  const player = installPracticePlayerController(browser);
  t.after(() => { player.cleanup(); dom.window.close(); });
  browser.eval(JS);
  await browser.PracticeApp.init({
    source: 'next-native-bootstrap-v1', rendererAffinity: 'next', examRoomMode: room,
    sessionId: 's1', questions: [{ id: 'q1' }], navigate: (url) => opened.push(url),
    sessionData: { mode: 'test_part', part: 2, responses: [{ question_id: 'q1' }], ...extra },
  });
  if (room) browser.PracticeApp.setWriteRight(true);
  await flushMicrotasks();
  return {
    api: browser.PracticeApp, sent, opened,
    state: () => player.controller.getStateSnapshot(),
    frame: () => player.controller.getViewSnapshot().frame,
    pass: async (ms) => { timers.filter((x) => x.live && x.ms === ms).forEach((x) => { x.live = false; x.run(); }); await flushMicrotasks(); },
    answer: async (n, how) => { (how instanceof Error ? sent[n].reject : sent[n].resolve)(how); await flushMicrotasks(); },
  };
}

test('waits for the server, with the waiting line, then opens the result once', async (t) => {
  const page = await open(t);
  assert.deepEqual(page.sent.map((x) => x.url), ['/sessions/s1/complete']);
  assert.equal(page.state(), 'loading');
  assert.equal(page.frame().loadingMessage, 'Đang tổng hợp kết quả…');
  assert.deepEqual(page.opened, []);
  await page.answer(0, done);
  assert.deepEqual(page.opened, [RESULT]);
});

test('a one-question class task also leaves only after the server has closed it', async (t) => {
  const page = await open(t, { extra: { class_assignment_item_id: 'item-1' } });
  assert.deepEqual(page.opened, []);
  await page.answer(0, done);
  assert.equal(page.opened.length, 1);
});

for (const [name, failure] of [['network', new Error('offline')], ...[500, 503, 408, 429, 401].map((s) => [`HTTP ${s}`, refused(s)])]) {
  test(`${name}: the page stays, offers the retry, and pressing it twice sends one request`, async (t) => {
    const page = await open(t);
    await page.answer(0, failure);
    assert.deepEqual(page.opened, []);
    assert.equal(page.state(), 'error');
    assert.equal(page.frame().errorMessage, 'Máy chủ chưa xác nhận hoàn tất bài Speaking. Các câu trả lời đã được lưu.');
    assert.equal(page.frame().retryResumeCompletionVisible, true);
    page.api.retryResumeCompletion();
    page.api.retryResumeCompletion();
    await flushMicrotasks();
    assert.equal(page.sent.length, 2);
    assert.equal(page.frame().retryResumeCompletionVisible, false);
    await page.answer(1, done);
    assert.deepEqual(page.opened, [RESULT]);
  });
}

test('422 is asked once more after two seconds; the second answer decides', async (t) => {
  const page = await open(t);
  await page.answer(0, refused(422));
  assert.equal(page.sent.length, 1, 'not at once');
  await page.pass(2000);
  assert.equal(page.sent.length, 2);
  assert.deepEqual(page.opened, []);
  await page.answer(1, done);
  assert.deepEqual(page.opened, [RESULT]);
});

test('422 twice: the result page explains it, no third request', async (t) => {
  const page = await open(t);
  await page.answer(0, refused(422));
  await page.pass(2000);
  await page.answer(1, refused(422));
  assert.deepEqual(page.opened, [RESULT]);
  assert.equal(page.sent.length, 2);
});

for (const status of [404, 409, 410]) {
  test(`HTTP ${status}: straight to the result, no retry button`, async (t) => {
    const page = await open(t);
    await page.answer(0, refused(status));
    assert.deepEqual(page.opened, [RESULT]);
    assert.equal(page.frame().retryResumeCompletionVisible, false);
  });
}

test('no answer for 20 seconds: the retry shows; an answer that comes later still opens the result, once', async (t) => {
  const page = await open(t, { room: true });
  await page.pass(20000);
  assert.equal(page.state(), 'error');
  assert.equal(page.frame().retryResumeCompletionVisible, true);
  assert.equal((await page.api.roomFlush()).secured, false, 'the room keeps the write right while the request is out');
  page.api.retryResumeCompletion();
  await flushMicrotasks();
  await page.answer(0, done);
  await page.answer(1, done);
  assert.deepEqual(page.opened, [RESULT]);
  assert.equal((await page.api.roomFlush()).secured, true);
});

test('a page that has moved on is never sent to the result', async (t) => {
  const page = await open(t);
  page.api.destroy();
  await page.answer(0, done);
  assert.deepEqual(page.opened, []);
});
