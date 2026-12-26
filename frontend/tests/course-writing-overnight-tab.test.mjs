/**
 * COURSE-WRITING-DRAFT-TWO-DEVICES-1 phần B (mục 610): thẻ để mở qua đêm. Quá 60
 * giây không nói chuyện với máy chủ thì phải đọc lại và ghép trước khi gửi.
 */
import { afterEach, beforeEach, describe, mock, test } from 'node:test';
import assert from 'node:assert/strict';

import {
  FRESH_MS, PUSH_DELAY_MS, REREAD_DELAY_MS, createWriting, draftKey,
} from '../public/js/course-writing.js';

const DRAFT = '/api/quiz/course/writing/draft';
const QIDS = ['E1', 'E2', 'E3'];
const ALL = { E1: 'one', E2: 'two', E3: 'three' };

function device() {
  const m = new Map();
  return {
    getItem: (k) => (m.has(k) ? m.get(k) : null),
    setItem: (k, v) => m.set(k, String(v)),
    removeItem: (k) => m.delete(k),
    json: (k) => JSON.parse(m.get(k) || 'null'),
  };
}

function server(draft = null) {
  const s = { draft, attempt: 1, submitted: false, getDown: false, gate: null, reads: 0, sent: [], graded: [], refuse: 0 };
  const post = async (path, body, _h, opts) => {
    if (path !== DRAFT) {
      s.graded.push(body.answers); s.submitted = true; s.draft = null;
      return { items: [], total: 3, clean: 3 };
    }
    s.sent.push({ answers: body.answers, keepalive: !!opts?.keepalive });
    if (s.refuse) throw Object.assign(new Error('từ chối'), { status: s.refuse });
    s.draft = Object.fromEntries(Object.entries(body.answers).filter(([, v]) => v.trim()));
    return { saved: 1 };
  };
  s.api = {
    post, postWith: post,
    get: async () => {
      s.reads += 1;
      if (s.gate) await s.gate;
      if (s.getDown) throw new Error('mất mạng');
      return {
        questions: QIDS.map((qid) => ({ qid, prompt: qid, subtype: 'E1' })),
        submitted: s.submitted, submission: s.submitted ? { items: [], total: 3, clean: 3 } : null,
        item_id: 'it1', attempt_no: s.attempt, draft: s.draft ? { answers: { ...s.draft } } : null,
      };
    },
  };
  return s;
}

async function settle() { for (let i = 0; i < 30; i += 1) await Promise.resolve(); }
async function pass(ms) { mock.timers.tick(ms); await settle(); }
async function type(w, answers) {
  Object.entries(answers).forEach(([qid, text]) => w.write(qid, text));
  await pass(PUSH_DELAY_MS);
}
async function open(s, storage = device(), over = {}) {
  const w = createWriting({ api: s.api, storage, userId: 'u1', ...over });
  await w.load('b1');
  await settle();
  return w;
}
const night = () => pass(FRESH_MS + 1);

beforeEach(() => mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_800_000_000_000 }));
afterEach(() => mock.timers.reset());

describe('gõ tiếp ở thẻ để qua đêm', () => {
  test('máy khác đã viết tiếp: ghép trước, gửi đủ cả hai bên', async () => {
    const s = server(); const merged = [];
    const laptop = await open(s, device(), { onMerge: (qids) => merged.push(...qids) });
    await type(laptop, { E1: 'laptop one' });
    await type(await open(s), { E2: 'phone two' });
    await night();
    await type(laptop, { E3: 'laptop three' });
    assert.deepEqual(s.draft, { E1: 'laptop one', E2: 'phone two', E3: 'laptop three' });
    assert.deepEqual(laptop.draft, s.draft);
    assert.deepEqual(merged, ['E2']);
    assert.deepEqual(laptop.conflicts, []);
  });

  test('cùng một câu bị sửa ở cả hai máy: không gửi, chờ chọn', async () => {
    const s = server();
    const laptop = await open(s);
    await type(laptop, { E1: 'first' });
    await type(await open(s), { E1: 'phone' });
    await night();
    const sent = s.sent.length;
    await type(laptop, { E1: 'laptop' });
    assert.equal(s.sent.length, sent);
    assert.equal(s.draft.E1, 'phone');
    assert.equal(laptop.conflicts.length, 1);
    laptop.choose('E1', 'local');
    await settle();
    assert.equal(s.draft.E1, 'laptop');
  });

  test('còn trong 60 giây thì gửi thẳng, không đọc thêm', async () => {
    const s = server();
    const w = await open(s);
    await type(w, { E1: 'a' });
    await pass(FRESH_MS - PUSH_DELAY_MS - 1);
    const reads = s.reads;
    await type(w, { E1: 'ab' });
    assert.equal(s.reads, reads);
    assert.equal(s.draft.E1, 'ab');
  });

  test('đọc hỏng thì hoãn gửi và tự thử lại', async () => {
    const s = server();
    const w = await open(s);
    await type(w, { E1: 'a' });
    await night();
    s.getDown = true;
    await type(w, { E1: 'ab' });
    assert.equal(s.draft.E1, 'a');
    s.getDown = false;
    await pass(REREAD_DELAY_MS);
    assert.equal(s.draft.E1, 'ab');
  });

  test('gõ thêm trong lúc đang đọc lại: lượt gửi mang chữ mới nhất', async () => {
    const s = server();
    const w = await open(s);
    await type(w, { E1: 'a' });
    await type(await open(s), { E2: 'phone' });
    await night();
    let go; s.gate = new Promise((r) => { go = r; });
    await type(w, { E1: 'ab' });
    w.write('E1', 'abc');
    s.gate = null; go(); await settle();
    assert.deepEqual(s.draft, { E1: 'abc', E2: 'phone' });
  });

  test('rời trang khi đã lâu: không gửi, chữ còn ở máy này và lần mở sau được ghép', async () => {
    const s = server(); const disk = device();
    const w = await open(s, disk);
    await type(w, { E1: 'a' });
    await type(await open(s), { E2: 'phone' });
    await night();
    const sent = s.sent.length;
    w.write('E3', 'last words');
    await w.flushDraft(); w.dispose();
    assert.equal(s.sent.length, sent);
    assert.equal(disk.json(draftKey('b1', 'u1', 'it1')).E3, 'last words');
    await open(s, disk);
    assert.deepEqual(s.draft, { E1: 'a', E2: 'phone', E3: 'last words' });
  });

  test('hai thẻ cùng một laptop: thẻ cũ không xoá câu của thẻ mới', async () => {
    const s = server(); const disk = device();
    const old = await open(s, disk);
    await type(old, { E1: 'old tab' });
    await type(await open(s, disk), { E2: 'new tab' });
    await night();
    await type(old, { E3: 'old tab again' });
    assert.deepEqual(s.draft, { E1: 'old tab', E2: 'new tab', E3: 'old tab again' });
  });
});

describe('đã nộp hoặc đã sang lượt khác ở nơi khác', () => {
  for (const [name, change, reason] of [
    ['đã nộp', (s) => { s.submitted = true; s.draft = null; }, 'submitted'],
    ['sang lượt mới', (s) => { s.attempt = 2; s.draft = null; }, 'attempt'],
  ]) {
    test(`${name}: báo một lần, không ghép, không gửi`, async () => {
      const s = server(); const told = [];
      const w = await open(s, device(), { onStale: (why, more) => told.push([why, more.unsent]) });
      await type(w, { E1: 'a' });
      change(s);
      await night();
      const sent = s.sent.length;
      await type(w, { E2: 'more' });
      await type(w, { E2: 'more and more' });
      assert.equal(s.sent.length, sent);
      assert.deepEqual(told, [[reason, true]]);
    });
  }

  test('máy chủ từ chối 409 trong vòng 60 giây: đọc lại rồi báo', async () => {
    const s = server(); const told = [];
    const w = await open(s, device(), { onStale: (why) => told.push(why) });
    s.submitted = true; s.refuse = 409;
    await type(w, { E1: 'a' });
    await pass(REREAD_DELAY_MS);
    assert.deepEqual(told, ['submitted']);
  });
});

describe('nộp từ thẻ để qua đêm', () => {
  async function ready(s, over) {
    const w = await open(s, device(), over);
    await type(w, ALL);
    return w;
  }

  test('máy khác đã viết tiếp: chưa nộp, hiện bản ghép, phải xác nhận lại', async () => {
    const s = server();
    const w = await ready(s);
    await type(await open(s), { E2: 'two, revised' });
    await night();
    w.arm();
    assert.deepEqual(await w.submit(), { changed: true });
    assert.deepEqual(s.graded, []);
    assert.equal(w.armed, false);
    w.arm();
    await w.submit();
    assert.deepEqual(s.graded, [{ ...ALL, E2: 'two, revised' }]);
  });

  test('đang đọc lại thì đặt con trỏ vào đúng câu máy khác vừa sửa: không nộp bản cũ, không ghi vào ô ấy', async () => {
    const s = server(); let focused = null;
    const w = await ready(s, { focusedQid: () => focused });
    await type(await open(s), { E2: 'two, revised' });
    await night();
    let go; s.gate = new Promise((r) => { go = r; });
    w.arm();
    const pressed = w.submit();
    focused = 'E2';
    s.gate = null; go();
    assert.deepEqual(await pressed, { changed: true });
    assert.deepEqual(s.graded, []);
    assert.equal(w.armed, false);
    assert.equal(w.draft.E2, 'two');
    focused = null;
    w.arm();
    assert.deepEqual(await w.submit(), { changed: true });
    assert.equal(w.draft.E2, 'two, revised');
    w.arm();
    await w.submit();
    assert.deepEqual(s.graded, [{ ...ALL, E2: 'two, revised' }]);
  });

  test('không có gì mới: nộp luôn, bấm hai lần chỉ nộp một lượt', async () => {
    const s = server();
    const w = await ready(s);
    await night();
    w.arm();
    await Promise.all([w.submit(), w.submit()]);
    assert.deepEqual(s.graded, [ALL]);
  });

  test('không đọc lại được thì vẫn nộp bài đang thấy', async () => {
    const s = server();
    const w = await ready(s);
    await night();
    s.getDown = true;
    w.arm();
    await w.submit();
    assert.deepEqual(s.graded, [ALL]);
  });

  test('đã nộp ở máy khác: không nộp lần hai', async () => {
    const s = server(); const told = [];
    const w = await ready(s, { onStale: (why, more) => told.push([why, more.unsent]) });
    s.submitted = true; s.draft = null;
    await night();
    w.arm();
    assert.deepEqual(await w.submit(), { stale: true });
    assert.deepEqual(s.graded, []);
    assert.deepEqual(told, [['submitted', false]]);
  });
});
