/**
 * COURSE-WRITING-DRAFT-TWO-DEVICES-1 (mục 610): tự luận bài khoá mở trên hai
 * máy. Nháp cũ không được đè nháp mới lúc mở trang, và không câu nào mất im lặng.
 */
import { afterEach, beforeEach, describe, mock, test } from 'node:test';
import assert from 'node:assert/strict';

import {
  PUSH_DELAY_MS, REREAD_DELAY_MS, ackedKey, backupKey, createWriting, draftKey,
} from '../public/js/course-writing.js';
import { mergeDrafts, wireText } from '../public/js/course-writing-merge.js';

const KEY = draftKey('b1', 'u1', 'it1');

function device() {
  const m = new Map();
  return {
    getItem: (k) => (m.has(k) ? m.get(k) : null),
    setItem: (k, v) => m.set(k, String(v)),
    removeItem: (k) => m.delete(k),
    json: (k) => JSON.parse(m.get(k) || 'null'),
    keys: () => [...m.keys()],
  };
}

/** Máy chủ giả giữ nháp như máy chủ thật: bỏ câu trống, cắt 600 ký tự, ghi sau cùng thắng. */
function server(draft = null) {
  const s = {
    draft, attempt: 1, submitted: false, unavailable: false, down: false, sent: [], loseReply: false,
    gate: null,
    questions: ['E1', 'E2', 'E3'].map((qid) => ({ qid, prompt: qid, subtype: 'E1' })),
  };
  const post = async (path, body, _h, opts) => {
    if (path !== '/api/quiz/course/writing/draft') { s.submitted = true; s.draft = null; return { items: [], total: 3, clean: 3 }; }
    s.sent.push({ answers: body.answers, keepalive: !!opts?.keepalive });
    if (s.down) throw new Error('mất mạng');
    if (s.gate) await s.gate;
    s.draft = Object.fromEntries(Object.entries(body.answers)
      .filter(([, v]) => v.trim()).map(([k, v]) => [k, Array.from(v).slice(0, 600).join('')]));
    if (s.loseReply) throw new Error('mất trả lời');
    return { saved: 1 };
  };
  s.api = {
    post, postWith: post,
    get: async () => {
      if (s.getDown) throw new Error('mất mạng');
      return {
        questions: s.questions, submitted: s.submitted, submission: null, item_id: 'it1', attempt_no: s.attempt,
        draft: s.unavailable || !s.draft ? null : { answers: { ...s.draft } },
        draft_unavailable: s.unavailable,
      };
    },
  };
  return s;
}

async function settle() { for (let i = 0; i < 30; i += 1) await Promise.resolve(); }
async function pass(ms) { mock.timers.tick(ms); await settle(); }

async function open(s, storage, over = {}) {
  const w = createWriting({ api: s.api, storage, userId: 'u1', ...over });
  await w.load('b1');
  await settle();
  return w;
}
async function writeAndSync(w, answers) {
  Object.entries(answers).forEach(([qid, text]) => w.write(qid, text));
  await pass(PUSH_DELAY_MS);
}

beforeEach(() => mock.timers.enable({ apis: ['setTimeout'] }));
afterEach(() => mock.timers.reset());

describe('mở lại máy cũ', () => {
  test('ba bước trong báo lỗi: bản điện thoại còn nguyên ở máy chủ và hiện trên laptop', async () => {
    const s = server(); const laptop = device(); const phone = device();
    const first = await open(s, laptop);
    await writeAndSync(first, { E1: 'laptop one' });
    await first.flushDraft(); first.dispose();

    await writeAndSync(await open(s, phone), { E1: 'phone one', E2: 'phone two', E3: 'phone three' });
    const sent = s.sent.length;

    const again = await open(s, laptop);
    const all = { E1: 'phone one', E2: 'phone two', E3: 'phone three' };
    assert.deepEqual(again.draft, all);
    assert.deepEqual(s.draft, all);
    assert.equal(s.sent.length, sent, 'mở trang không được gửi gì');
    assert.deepEqual(again.conflicts, []);
    assert.deepEqual(laptop.json(backupKey(KEY)), { E1: 'laptop one' }, 'chữ bị thay được cất một bản');
  });

  test('hai máy viết hai câu khác nhau: ghép cả hai, không hỏi', async () => {
    const s = server(); const laptop = device();
    const first = await open(s, laptop);
    await writeAndSync(first, { E1: 'one' });
    s.down = true;
    await writeAndSync(first, { E2: 'laptop, chưa gửi được' });
    s.down = false;
    await writeAndSync(await open(s, device()), { E3: 'phone three' });

    const again = await open(s, laptop);
    const all = { E1: 'one', E2: 'laptop, chưa gửi được', E3: 'phone three' };
    assert.deepEqual(again.draft, all);
    assert.deepEqual(s.draft, all);
    assert.deepEqual(again.conflicts, []);
  });

  test('mất mạng rồi tải lại: chữ chưa gửi còn và được gửi', async () => {
    const s = server(); const laptop = device();
    const first = await open(s, laptop);
    await writeAndSync(first, { E1: 'one' });
    s.down = true;
    await writeAndSync(first, { E1: 'one, longer' });
    s.down = false;
    const again = await open(s, laptop);
    assert.equal(again.draft.E1, 'one, longer');
    assert.equal(s.draft.E1, 'one, longer');
  });

  test('câu máy chủ thiếu thì không xoá ở máy này', async () => {
    const s = server(); const laptop = device();
    await writeAndSync(await open(s, laptop), { E1: 'one', E2: 'two' });
    s.draft = { E1: 'one' };
    const again = await open(s, laptop);
    assert.deepEqual(again.draft, { E1: 'one', E2: 'two' });
    assert.deepEqual(s.draft, { E1: 'one', E2: 'two' });
  });

  test('câu vừa xoá trắng ở máy này không hiện lại', async () => {
    const s = server(); const laptop = device();
    const first = await open(s, laptop);
    await writeAndSync(first, { E1: 'one', E2: 'two' });
    s.down = true;
    await writeAndSync(first, { E2: '' });
    s.down = false;
    const again = await open(s, laptop);
    assert.equal(again.draft.E2, '');
    assert.deepEqual(s.draft, { E1: 'one' });
  });
});

describe('cùng một câu bị sửa khác nhau', () => {
  async function clash() {
    const s = server(); const laptop = device();
    const first = await open(s, laptop);
    await writeAndSync(first, { E1: 'one', E2: 'two', E3: 'three' });
    s.down = true;
    await writeAndSync(first, { E1: 'laptop one' });
    s.down = false;
    s.draft = { E1: 'phone one', E2: 'phone two', E3: 'three' };
    s.sent.length = 0;
    return { s, laptop, w: await open(s, laptop) };
  }

  test('chưa chọn thì không gửi, không nộp được; câu khác vẫn viết và lưu trong máy', async () => {
    const { s, laptop, w } = await clash();
    assert.deepEqual(w.conflicts, ['E1']);
    assert.equal(w.draft.E2, 'phone two');
    await writeAndSync(w, { E3: 'three, longer' });
    await w.flushDraft();
    assert.equal(s.sent.length, 0);
    assert.equal(w.arm(), false);
    assert.deepEqual(await w.submit(), { conflicts: ['E1'] });
    assert.equal(laptop.json(KEY).E3, 'three, longer');
    w.write('E1', 'không được ghi khi đang chờ chọn');
    assert.equal(w.draft.E1, 'laptop one');
  });

  test('tải lại vẫn hỏi, còn đủ hai bản', async () => {
    const { s, laptop } = await clash();
    const again = await open(s, laptop);
    assert.deepEqual(again.conflicts, ['E1']);
    const html = again.renderForm();
    assert.match(html, /laptop one/);
    assert.match(html, /phone one/);
    assert.equal(s.sent.length, 0);
  });

  for (const [side, kept, other] of [['local', 'laptop one', 'phone one'], ['server', 'phone one', 'laptop one']]) {
    test(`chọn ${side}: gửi một lần, bản kia được cất, mở lại không hỏi nữa`, async () => {
      const { s, laptop, w } = await clash();
      assert.equal(w.choose('E1', side), true);
      await settle();
      assert.equal(w.draft.E1, kept);
      assert.equal(s.draft.E1, kept);
      assert.equal(laptop.json(backupKey(KEY)).E1, other);
      const again = await open(s, laptop);
      assert.deepEqual(again.conflicts, []);
      assert.equal(again.draft.E1, kept);
      assert.equal(w.arm(), true);
    });
  }

  test('màn viết: lời báo dẫn tới câu, hai bản đủ chữ, mỗi bản một nút; HTML bị thoát', async () => {
    const s = server({ E1: '<b>x</b> phone', E3: 'phone 3' }); const laptop = device();
    laptop.setItem(KEY, JSON.stringify({ E1: 'laptop 1', E3: 'laptop 3' }));
    const w = await open(s, laptop);
    assert.match(w.renderConflictNotice(), /href="#cw-E1">Câu 1<\/a> và <a href="#cw-E3">câu 3<\/a> có hai bản khác nhau/);
    const card = w.renderCard('E1');
    assert.ok(card.includes('&lt;b&gt;x&lt;/b&gt; phone') && card.includes('laptop 1'));
    assert.equal(card.match(/>Dùng bản này</g).length, 2);
    assert.ok(!card.includes('<textarea'));
    assert.ok(w.renderCard('E2').includes('<textarea'));
    assert.match(w.renderBar(), /<button[^>]*id="cw-submit"[^>]*disabled/);
    assert.match(w.renderNote(), /Còn <strong>2<\/strong> câu có hai bản chưa chọn/);
    w.choose('E1', 'local'); w.choose('E3', 'server');
    assert.equal(w.renderConflictNotice(), '');
    assert.ok(w.renderCard('E1').includes('<textarea'));
  });
});

describe('nháp có từ trước khi có dấu "đã nhận"', () => {
  test('một bên trống thì lấy bên có chữ; hai bên khác nhau thì hỏi', async () => {
    const s = server({ E1: 'server one', E2: 'server two' }); const laptop = device();
    laptop.setItem(KEY, JSON.stringify({ E1: 'laptop one', E3: 'laptop three' }));
    const w = await open(s, laptop);
    assert.deepEqual(w.conflicts, ['E1']);
    assert.equal(w.draft.E2, 'server two');
    assert.equal(w.draft.E3, 'laptop three');
    assert.equal(s.sent.length, 0);
  });
});

describe('dấu "đã nhận" chỉ đặt khi chắc chắn', () => {
  test('gửi lúc rời trang khi lượt khác còn bay: lượt cũ tới sau thì đoạn cuối vẫn còn', async () => {
    const s = server(); const laptop = device();
    const w = await open(s, laptop);
    let release;
    s.gate = new Promise((resolve) => { release = resolve; });
    await writeAndSync(w, { E1: 'first' });               // còn treo
    s.gate = null;
    w.write('E1', 'first and last words');
    await w.flushDraft(); w.dispose();                     // tới trước
    release(); await settle();                             // lượt cũ tới sau, đè máy chủ
    assert.equal(s.draft.E1, 'first');
    const again = await open(s, laptop);
    assert.equal(again.draft.E1, 'first and last words');
    assert.equal(s.draft.E1, 'first and last words');
  });

  test('máy chủ đã ghi mà trả lời bị mất: mở lại không hỏi', async () => {
    const s = server(); const laptop = device();
    const w = await open(s, laptop);
    s.loseReply = true;
    w.write('E1', 'last words');
    await w.flushDraft(); w.dispose();
    s.loseReply = false;
    const again = await open(s, laptop);
    assert.deepEqual(again.conflicts, []);
    assert.equal(again.draft.E1, 'last words');
  });

  test('không ghi được dấu thì bỏ dấu, lần sau xử như nháp cũ: hỏi, không đoán', async () => {
    const s = server(); const laptop = device();
    const raw = laptop.setItem;
    laptop.setItem = (k, v) => { if (k.startsWith('cwack:')) throw new Error('đầy'); raw(k, v); };
    await writeAndSync(await open(s, laptop), { E1: 'laptop' });
    assert.equal(laptop.getItem(ackedKey(KEY)), null);
    s.draft = { E1: 'phone' };
    const again = await open(s, laptop);
    assert.deepEqual(again.conflicts, ['E1']);
  });

  test('hai thẻ cùng máy: dấu của thẻ này không gắn vào nháp của thẻ kia', async () => {
    const s = server(); const laptop = device();
    const a = await open(s, laptop); const b = await open(s, laptop);
    let release;
    s.gate = new Promise((resolve) => { release = resolve; });
    await writeAndSync(a, { E1: 'thẻ A' });
    b.write('E1', 'thẻ B');                                // ghi đè nháp trong máy
    release(); s.gate = null; await settle();
    a.dispose(); b.dispose();
    const again = await open(s, laptop);
    assert.ok(again.conflicts.includes('E1') || again.draft.E1 === 'thẻ B', 'chữ thẻ B không được mất im lặng');
  });
});

describe('máy chủ không đọc được nháp', () => {
  test('không gửi cho tới khi đọc lại được; chữ vẫn lưu trong máy và vẫn nộp được', async () => {
    const s = server({ E1: 'phone one' }); const laptop = device();
    s.unavailable = true;
    const merged = [];
    const w = await open(s, laptop, { onMerge: (qids) => merged.push(...qids) });
    await writeAndSync(w, { E2: 'laptop two' });
    await w.flushDraft();
    assert.equal(s.sent.length, 0);
    assert.equal(laptop.json(KEY).E2, 'laptop two');
    s.unavailable = false;
    await pass(REREAD_DELAY_MS);
    assert.deepEqual(s.draft, { E1: 'phone one', E2: 'laptop two' });
    assert.deepEqual(merged, ['E1']);
    s.unavailable = true;
    const other = await open(s, device());
    ['E1', 'E2', 'E3'].forEach((qid) => other.write(qid, 'x'));
    assert.equal(other.arm(), true);
    assert.ok((await other.submit()).graded);
  });

  test('đọc lại được đúng lúc đang gõ câu ấy: không ghi vào ô, thử lại sau', async () => {
    const s = server({ E1: 'phone one' });
    s.unavailable = true;
    let focused = 'E1';
    const w = await open(s, device(), { focusedQid: () => focused });
    s.unavailable = false;
    await writeAndSync(w, { E2: 'two' });
    assert.equal(w.draft.E1, undefined);
    assert.equal(s.sent.length, 0);
    focused = null;
    await pass(REREAD_DELAY_MS);
    assert.deepEqual(s.draft, { E1: 'phone one', E2: 'two' });
  });

  test('gõ trong lúc đang đọc lại thì không mất chữ', async () => {
    const s = server({ E1: 'phone one' });
    s.unavailable = true;
    const w = await open(s, device());
    s.unavailable = false;
    const raw = s.api.get; let release;
    s.api.get = async () => { const r = await raw(); await new Promise((resolve) => { release = resolve; }); return r; };
    await writeAndSync(w, { E2: 'two' });
    w.write('E2', 'two, longer');
    release(); await settle();
    assert.deepEqual(s.draft, { E1: 'phone one', E2: 'two, longer' });
  });
});

describe('lượt làm và người dùng', () => {
  test('làm lại toàn bài: `load()` lần hai không mang nháp hay dấu của lượt cũ', async () => {
    const s = server(); const laptop = device();
    const w = await open(s, laptop);
    await writeAndSync(w, { E1: 'attempt one' });
    s.attempt = 2; s.draft = { E1: 'attempt two, từ máy khác' };
    await w.load('b1'); await settle();
    assert.equal(w.draft.E1, 'attempt two, từ máy khác');
    assert.deepEqual(w.conflicts, []);
    assert.deepEqual(laptop.json(ackedKey(draftKey('b1', 'u1', 'it1', 2))), { E1: 'attempt two, từ máy khác' });
  });

  test('giáo viên trả bài, học viên viết lại ở máy khác: máy cũ không đè', async () => {
    const s = server(); const laptop = device();
    const first = await open(s, laptop);
    await writeAndSync(first, { E1: 'nộp lần trước' });
    first.dispose();
    s.draft = { E1: 'viết lại sau khi được trả' };
    const again = await open(s, laptop);
    assert.equal(again.draft.E1, 'viết lại sau khi được trả');
    assert.equal(s.draft.E1, 'viết lại sau khi được trả');
  });

  test('tài khoản khác trên cùng máy: không thấy nháp, không hỏi', async () => {
    const s = server(); const laptop = device();
    await writeAndSync(await open(s, laptop), { E1: 'của A' });
    s.draft = null;
    const b = await open(s, laptop, { userId: 'u2' });
    assert.deepEqual(b.draft, {});
    assert.deepEqual(b.conflicts, []);
  });

  test('nộp xong hoặc máy khác đã nộp: xoá nháp, dấu và bản cất', async () => {
    const s = server(); const laptop = device();
    const w = await open(s, laptop);
    await writeAndSync(w, { E1: '1', E2: '2', E3: '3' });
    laptop.setItem(backupKey(KEY), '{"E1":"cũ"}');
    const other = device();
    ['', 'cwack:', 'cwbak:'].forEach((p) => other.setItem(p ? p + KEY.slice(3) : KEY, '{"E1":"x"}'));
    w.arm(); await w.submit();
    assert.deepEqual(laptop.keys(), []);
    const late = await open(s, other);
    assert.equal(late.submitted, true);
    assert.deepEqual(late.conflicts, []);
    assert.deepEqual(other.keys(), []);
  });
});

describe('so như máy chủ giữ', () => {
  test('cắt theo ký tự Unicode quanh trần 600, khoảng trắng coi là trống', () => {
    const text = 'a'.repeat(599) + '😀' + 'đuôi';
    assert.equal(wireText(text), 'a'.repeat(599) + '😀');
    assert.equal(wireText('😀'.repeat(600)), '😀'.repeat(600));
    assert.equal(wireText('  \n '), '');
  });

  test('chữ dài hơn trần không bị coi là khác, và bản đủ còn trên trang', async () => {
    const long = 'a'.repeat(599) + '😀 và đoạn vượt trần';
    const s = server(); const laptop = device();
    await writeAndSync(await open(s, laptop), { E1: long });
    const again = await open(s, laptop);
    assert.deepEqual(again.conflicts, []);
    assert.equal(again.draft.E1, long);
    assert.equal(s.sent.length, 1);
  });

  test('mã câu không còn trong đề: không gửi, không hỏi, được cất lại', async () => {
    const s = server({ OLD: 'server' }); const laptop = device();
    laptop.setItem(KEY, JSON.stringify({ OLD: 'laptop', E1: 'one' }));
    const w = await open(s, laptop);
    assert.deepEqual(w.draft, { E1: 'one' });
    assert.deepEqual(s.sent.map((x) => x.answers), [{ E1: 'one' }]);
    assert.deepEqual(laptop.json(backupKey(KEY)), { OLD: 'laptop' });
  });

  test('đề về rỗng thì giữ nguyên bản trong máy', async () => {
    const s = server(); s.questions = []; const laptop = device();
    laptop.setItem(KEY, '{"E1":"one"}');
    await open(s, laptop);
    assert.deepEqual(laptop.json(KEY), { E1: 'one' });
  });

  test('bảng quyết định cho một câu', () => {
    const one = (local, there, acked) => {
      const r = mergeDrafts({
        qids: ['q'], local: local == null ? {} : { q: local }, server: there ? { q: there } : {},
        acked: acked === undefined ? null : acked ? { q: acked } : {},
      });
      return 'q' in r.conflicts ? 'hỏi' : r.draft.q ?? null;
    };
    assert.equal(one('a', 'a', 'b'), 'a');
    assert.equal(one('a', 'b', 'a'), 'b');
    assert.equal(one('a', 'b', 'b'), 'a');
    assert.equal(one('a', 'b', 'c'), 'hỏi');
    assert.equal(one('a', 'b', ''), 'hỏi');
    assert.equal(one('a', 'b'), 'hỏi');
    assert.equal(one('a', ''), 'a');
    assert.equal(one('a', '', 'a'), 'a');
    assert.equal(one(null, 'b', 'b'), 'b');
    assert.equal(one('', 'b', 'c'), 'b');
    assert.equal(one('', 'b'), 'b');
  });
});
