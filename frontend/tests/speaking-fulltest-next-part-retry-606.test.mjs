// SPK-FULLTEST-PART-RETRY-1 (mục 606 · D-716): a Full Test Part that did not
// open can be opened again from the error screen, and the answers that failed to
// upload are kept. The real practice.js runs in jsdom with the real player and
// Full Test controllers against a fake server; it enters through the resume of
// a fully answered Part, which opens the next one.
import { JSDOM } from 'jsdom';
import { afterEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { installPracticePlayerController } from '../lib/practice-player-lifecycle.mjs';
import { SpeakingFullTestController } from '../public/js/speaking-full-test-controller.mjs';

const JS = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'public', 'js', 'practice.js'), 'utf8');
const COUNT = { 1: 9, 2: 1, 3: 5 };
const KEPT = 'Bản ghi vừa rồi vẫn được giữ trong trang này, đừng tải lại hoặc đóng trang.';
const LOST = (part) => `Chưa mở được Part ${part} vì mất kết nối. Kiểm tra mạng rồi bấm Thử lại.`;
const cleanups = [];
afterEach(() => { while (cleanups.length) cleanups.pop()(); });

const offline = () => new TypeError('Failed to fetch');
const http = (status, message, code) => Object.assign(new Error(message), { status, code: code || null });
const settle = async () => { for (let i = 0; i < 12; i += 1) await new Promise((r) => setImmediate(r)); };
const ids = (part) => Array.from({ length: COUNT[part] }, (_, i) => ({ id: `p${part}-q${i + 1}`, part, question_text: `Question ${i + 1}?` }));

/**
 * `fail` maps a step ('session' | 'affinity' | 'questions' | 'upload') to a
 * queue of failures: an Error rejects before the server acts, { after: Error }
 * rejects after it acted. An empty queue means the call succeeds.
 */
async function open({ part = 1, fail = {}, failedAnswers = [], room = false, sittingId = null, questions = null } = {}) {
  const dom = new JSDOM('', { url: `https://example.test/practice/session?session_id=s${part}`, runScripts: 'outside-only' });
  const win = dom.window;
  const posts = [];
  const created = new Map();
  const uploads = [];
  const answered = [];
  const step = async (name, act) => {
    const next = (fail[name] || []).shift();
    if (next instanceof Error) throw next;
    const reply = act();
    if (next?.after) throw next.after;
    if (next?.wait) await next.wait;
    return reply;
  };
  win.fetch = async () => ({ ok: false });
  win.api = {
    get: async () => { throw offline(); },
    patch: async () => ({}),
    post(url, body) {
      posts.push([url, body]);
      if (url === '/sessions') {
        return step('session', () => {
          // Same contract as _find_replayable_full_test_part: one child per predecessor.
          if (!created.has(body.previous_session_id)) {
            created.set(body.previous_session_id, { id: `s${body.part}`, part: body.part, topic: body.topic, mode: 'test_full' });
          }
          return created.get(body.previous_session_id);
        });
      }
      if (url.endsWith('/renderer-affinity')) return step('affinity', () => ({ renderer_affinity: 'next' }));
      if (url.endsWith('/questions/generate')) return step('questions', () => questions || ids(part + 1));
      return Promise.reject(new Error(`unexpected ${url}`));
    },
  };
  const fullTest = new SpeakingFullTestController({
    storage: win.sessionStorage,
    setTimer: (fn, ms) => setTimeout(fn, ms).unref(),
    clearTimer: clearTimeout,
    submit: (item) => {
      uploads.push(item.questionId);
      return step('upload', () => { answered.push(item.questionId); return { response_id: 'r' }; });
    },
    finalize: async () => ({ accepted: true }),
    getSession: async () => ({}),
  });
  win.PracticeFullTest = fullTest;
  const player = installPracticePlayerController(win);
  cleanups.push(() => { fullTest.destroy(); player.cleanup(); win.close(); });
  win.eval(JS);
  for (const questionId of failedAnswers) {
    await fullTest.submitAnswer({ sessionId: `s${part}`, questionId, blob: new win.Blob([questionId]), part }).catch(() => {});
  }
  const app = win.PracticeApp;
  await app.init({
    source: 'next-native-bootstrap-v1', rendererAffinity: 'next', examRoomMode: room, sessionId: `s${part}`, userId: 'u1',
    sessionData: { id: `s${part}`, mode: 'test_full', part, topic: 'Home', sitting_id: sittingId, responses: ids(part).map((q) => ({ id: `r-${q.id}`, question_id: q.id })) },
    questions: ids(part), navigate: () => {},
  });
  await settle();
  const view = () => win.PracticePlayer.getViewSnapshot();
  const state = () => win.PracticePlayer.getStateSnapshot();
  return {
    app, win, fullTest, posts, uploads, answered, created, view, state, fail,
    creates: () => posts.filter(([url]) => url === '/sessions'),
    generates: () => posts.filter(([url]) => url.endsWith('/questions/generate')).map(([url]) => url),
    error: () => view().frame.errorMessage,
    offered: () => view().frame.retryNextPartVisible,
    retry: async () => { app.retryNextPart(); await settle(); },
  };
}

const opened = (h, part) => {
  assert.equal(h.state(), part === 2 ? 'p2a' : 'prep');
  assert.equal(h.offered(), false);
  assert.equal(new URL(h.win.location.href).searchParams.get('session_id'), `s${part}`);
};

describe('the connection drops while a Part opens', () => {
  test('at POST /sessions: plain words, the recording kept, then "Thử lại" opens the Part and sends the answer once', async () => {
    const h = await open({ fail: { upload: [offline()], session: [offline()] }, failedAnswers: ['p1-q9'] });
    assert.equal(h.state(), 'error');
    assert.equal(h.error(), `${LOST(2)} ${KEPT}`);
    assert.equal(h.offered(), true);
    await h.retry();
    opened(h, 2);
    assert.deepEqual(h.answered, ['p1-q9']);
    assert.equal(h.fullTest.hasUnsavedAudio(), false);
  });

  test('without an unsent recording the page does not claim to keep one', async () => {
    const h = await open({ fail: { session: [offline()] } });
    assert.equal(h.error(), LOST(2));
  });

  test('the reply is lost after the server created the session: the same session is opened', async () => {
    const h = await open({ fail: { session: [{ after: offline() }] } });
    await h.retry();
    opened(h, 2);
    assert.equal(h.created.size, 1);
    assert.deepEqual(h.creates().map(([, body]) => body.previous_session_id), ['s1', 's1']);
    assert.deepEqual(h.fullTest.getSnapshot().sessionIds, ['s1', 's2']);
  });

  test('at the renderer claim: opened again from the same predecessor, chain not doubled', async () => {
    const h = await open({ fail: { affinity: [offline()] } });
    assert.equal(h.error(), LOST(2));
    await h.retry();
    opened(h, 2);
    assert.equal(h.created.size, 1);
    assert.deepEqual(h.fullTest.getSnapshot().sessionIds, ['s1', 's2']);
  });

  test('at question generation: resumes that session without a second POST /sessions', async () => {
    const h = await open({ fail: { questions: [offline()] } });
    assert.equal(h.offered(), true);
    await h.retry();
    opened(h, 2);
    assert.equal(h.creates().length, 1);
    assert.deepEqual(h.generates(), ['/sessions/s2/questions/generate', '/sessions/s2/questions/generate']);
  });

  test('Part 2 to Part 3', async () => {
    const h = await open({ part: 2, fail: { session: [offline()] } });
    assert.equal(h.error(), LOST(3));
    await h.retry();
    opened(h, 3);
  });

  test('a mock sitting keeps its sitting_id on every attempt', async () => {
    const h = await open({ sittingId: 'sit-1', fail: { session: [offline()] } });
    await h.retry();
    opened(h, 2);
    assert.deepEqual(h.creates().map(([, body]) => body.sitting_id), ['sit-1', 'sit-1']);
  });

  test('still offline: the recording stays and the button comes back', async () => {
    const h = await open({ fail: { upload: [offline(), offline()], session: [offline(), offline()] }, failedAnswers: ['p1-q9'] });
    await h.retry();
    assert.equal(h.state(), 'error');
    assert.equal(h.offered(), true);
    assert.equal(h.error(), `${LOST(2)} ${KEPT}`);
    assert.equal(h.fullTest.getSnapshot().retryCount, 1);
    await h.retry();
    opened(h, 2);
    assert.deepEqual(h.answered, ['p1-q9']);
  });

  test('nothing is sent again until the learner asks', async () => {
    const h = await open({ fail: { upload: [offline()], session: [offline()] }, failedAnswers: ['p1-q9'] });
    h.win.dispatchEvent(new h.win.Event('online'));
    await settle();
    assert.equal(h.creates().length, 1);
    assert.equal(h.uploads.length, 1);
  });
});

describe('kept answers never hold the next Part', () => {
  test('an answer the server finds too short', async () => {
    const h = await open({ fail: { upload: [offline(), http(422, 'ngắn', 'audio_too_short')], session: [offline()] }, failedAnswers: ['p1-q9'] });
    await h.retry();
    opened(h, 2);
    assert.equal(h.fullTest.getSnapshot().rejectedCount, 1);
  });

  test('one refused answer and one that fails again, together', async () => {
    const h = await open({
      fail: { upload: [http(422, 'im', 'no_answer'), offline(), offline()], session: [offline()] },
      failedAnswers: ['p1-q8', 'p1-q9'],
    });
    assert.equal(h.error(), `${LOST(2)} ${KEPT}`);
    await h.retry();
    opened(h, 2);
    const snap = h.fullTest.getSnapshot();
    assert.equal(snap.rejectedCount, 1);
    assert.equal(snap.retryCount, 1);
  });

  test('a refused answer alone is not described as kept', async () => {
    const h = await open({ fail: { upload: [http(422, 'im', 'no_answer')], session: [offline()] }, failedAnswers: ['p1-q9'] });
    assert.equal(h.error(), LOST(2));
  });

  test('an upload that never settles', async () => {
    const h = await open({ fail: { upload: [offline(), { wait: new Promise(() => {}) }], session: [offline()] }, failedAnswers: ['p1-q9'] });
    await h.retry();
    opened(h, 2);
  });

  test('without the Full Test controller the Part still opens', async () => {
    const h = await open({ fail: { session: [offline()] } });
    delete h.win.PracticeFullTest;
    await h.retry();
    opened(h, 2);
  });
});

describe('which failures offer "Thử lại"', () => {
  const cases = [
    ['503 at POST /sessions', { session: [http(503, 'x')] }, true, 'Chưa mở được Part 2 vì máy chủ đang bận. Kiểm tra mạng rồi bấm Thử lại.'],
    ['500 at question generation', { questions: [http(500, 'x')] }, true, 'Chưa mở được Part 2 vì máy chủ đang bận. Kiểm tra mạng rồi bấm Thử lại.'],
    ['408 at POST /sessions', { session: [http(408, 'Hết giờ chờ')] }, true, 'Không thể bắt đầu Part 2: Hết giờ chờ'],
    ['429 at POST /sessions (quota spent)', { session: [http(429, 'Đã hết lượt hôm nay')] }, false, 'Không thể bắt đầu Part 2: Đã hết lượt hôm nay'],
    ['429 at question generation', { questions: [http(429, 'Thử lại sau')] }, true, 'Không thể bắt đầu Part 2: Thử lại sau'],
    ['403', { session: [http(403, 'Không có quyền')] }, false, 'Không thể bắt đầu Part 2: Không có quyền'],
    ['409', { questions: [http(409, 'Phiên đã đóng')] }, false, 'Không thể bắt đầu Part 2: Phiên đã đóng'],
  ];
  for (const [name, fail, offered, message] of cases) {
    test(name, async () => {
      const h = await open({ fail });
      assert.equal(h.state(), 'error');
      assert.equal(h.offered(), offered);
      assert.equal(h.error(), message);
      if (!offered) {
        const before = h.posts.length;
        await h.retry();
        assert.equal(h.posts.length, before);
      }
    });
  }

  test('a short question set is not a lost connection, on the first run or on a retry', async () => {
    const first = await open({ part: 2, questions: ids(3).slice(0, 3) });
    assert.equal(first.offered(), false);
    assert.match(first.error(), /Không tạo đủ câu hỏi cho Full Test Part 3 \(cần 5, nhận được 3\)/);
    const later = await open({ part: 2, questions: ids(3).slice(0, 3), fail: { questions: [offline()] } });
    assert.equal(later.offered(), true);
    await later.retry();
    assert.equal(later.offered(), false);
    assert.match(later.error(), /Không tạo đủ câu hỏi/);
  });
});

describe('the button', () => {
  test('a double click is one run', async () => {
    let release;
    const h = await open({ fail: { session: [offline(), { wait: new Promise((r) => { release = r; }) }] } });
    h.app.retryNextPart();
    h.app.retryNextPart();
    await settle();
    assert.equal(h.creates().length, 2);
    release();
    await settle();
    opened(h, 2);
  });

  test('the view says whether this tab may write', async () => {
    const h = await open({ room: true });
    assert.equal(h.view().frame.writeLocked, true);
    h.app.setWriteRight(true);
    assert.equal(h.view().frame.writeLocked, false);
  });

  test('in the room: locked while read-only, works again with the right', async () => {
    const h = await open({ room: true, fail: { session: [offline()] } });
    assert.equal(h.offered(), true);
    await h.retry();
    assert.equal(h.creates().length, 1);
    h.app.setWriteRight(true);
    await h.retry();
    opened(h, 2);
  });

  test('another error afterwards withdraws it', async () => {
    const h = await open({ fail: { session: [offline(), http(403, 'Không có quyền')] } });
    assert.equal(h.offered(), true);
    await h.retry();
    assert.equal(h.offered(), false);
    assert.equal(h.error(), 'Không thể bắt đầu Part 2: Không có quyền');
  });

  test('a new player does not inherit the offer or the lock', async () => {
    const h = await open({ fail: { session: [offline(), { wait: new Promise(() => {}) }] } });
    h.app.retryNextPart();
    await settle();
    await h.app.init({
      source: 'next-native-bootstrap-v1', rendererAffinity: 'next', sessionId: 's1', userId: 'u1',
      sessionData: { id: 's1', mode: 'test_full', part: 1, topic: 'Home', responses: ids(1).map((q) => ({ id: `r-${q.id}`, question_id: q.id })) },
      questions: ids(1), navigate: () => {},
    });
    await settle();
    opened(h, 2);
  });
});
