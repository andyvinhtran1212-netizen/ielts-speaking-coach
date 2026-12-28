import test from 'node:test';
import assert from 'node:assert/strict';

import {
  CHECK_DELAYS_MS,
  createWriting,
  draftKey,
  unsentKey,
} from '../public/js/course-writing.js';

const QS = [{ qid: 'E1', prompt: 'p' }, { qid: 'E2', prompt: 'q' }];

const store = () => {
  const m = new Map();
  return {
    getItem: (k) => (m.has(k) ? m.get(k) : null),
    setItem: (k, v) => m.set(k, v),
    removeItem: (k) => m.delete(k),
    m,
  };
};

const net = () => new TypeError('Failed to fetch');
const http = (status, detail) => Object.assign(new Error(`HTTP ${status}`), { status, detail });

async function make({ post, get = null, lab = null, onChecking = null } = {}) {
  const srv = { sub: null, attempt: 1, in_flight: false, posts: 0, gets: 0, lab, onWait: null };
  const stale = [];
  const checking = [];
  const state = () => ({
    item_id: 'it',
    attempt_no: srv.attempt,
    questions: QS,
    submitted: !!srv.sub,
    submission: srv.sub,
    in_flight: srv.in_flight,
    draft: null,
    ...(srv.lab ? { sentence_lab: srv.lab } : {}),
  });
  let live = false;
  const api = {
    get: async () => {
      srv.gets += 1;
      if (live && get) {
        const r = await get(srv);
        if (r) return r;
      }
      return state();
    },
    post: async (p, b) => {
      if (p.endsWith('/draft')) return { saved: 1 };
      srv.posts += 1;
      return post(srv, b, srv.posts);
    },
  };
  const storage = store();
  const waits = [];
  const w = createWriting({
    api,
    storage,
    userId: 'u',
    onStale: (r) => stale.push(r),
    onChecking: (info) => {
      checking.push(info);
      if (onChecking) onChecking(info);
    },
    wait: async (ms) => {
      waits.push(ms);
      if (srv.onWait) srv.onWait(waits.length);
    },
  });
  await w.load('b');
  live = true;
  srv.gets = 0;
  return { w, srv, stale, checking, waits, storage, api };
}

const save = (srv, b) => {
  srv.sub = {
    items: Object.entries(b.answers).map(([qid, answer]) => ({ qid, answer, ok: true })),
    total: 2,
    clean: 2,
    graded_at: 't',
  };
  return srv.sub;
};

const fill = (w) => {
  w.write('E1', 'She goes.');
  w.write('E2', 'I am.');
  w.arm();
};

test('401 null from submit() is treated as not submitted and keeps the draft', async () => {
  const { w, storage, srv } = await make({ post: () => null });
  fill(w);

  await assert.rejects(() => w.submit(), (err) => err?.status === 401);
  assert.equal(w.submitted, false);
  assert.equal(srv.gets, 0);
  assert.ok(storage.m.size > 0);
  w.dispose();
});

test('401 null from submitRevision() is treated as not revised and keeps revision text', async () => {
  const { w, srv } = await make({ post: () => null });
  srv.lab = { revision_done: false, max_revision_items: 6 };
  save(srv, { answers: { E1: 'a', E2: 'b' } });
  await w.load('b');
  srv.gets = 0;
  w.writeRevision('E1', 'revised sentence');

  await assert.rejects(() => w.submitRevision(), (err) => err?.status === 401);
  assert.equal(w.lab.revision_done, false);
  assert.equal(srv.gets, 0);
  w.dispose();
});

test('saved then dropped: result shown, one POST', async () => {
  const { w, srv, storage } = await make({
    post: (s, b) => { save(s, b); throw net(); },
  });
  fill(w);
  const o = await w.submit();
  assert.equal(o.recovered, true);
  assert.equal(o.unsent, false);
  assert.equal(w.submitted, true);
  assert.equal(srv.posts, 1);
  assert.equal(storage.m.size, 0);
  w.dispose();
});

test('typed during grading (dropped reply): unsent items persisted and rendered', async () => {
  let W;
  const { w, storage } = await make({
    post: (s, b) => {
      save(s, b);
      W.write('E1', 'She goes to <school>.');
      throw net();
    },
  });
  W = w;
  fill(w);
  const o = await w.submit();
  assert.equal(o.unsent, true);
  assert.equal(o.unsentItems.length, 1);
  assert.equal(o.unsentItems[0].qid, 'E1');
  assert.equal(o.unsentItems[0].text, 'She goes to <school>.');
  const savedKey = unsentKey(draftKey('b', 'u', 'it', 1));
  assert.ok(storage.m.has(savedKey));
  const notice = w.renderUnsentNotice();
  assert.match(notice, /Đây là bản đã chấm/);
  assert.match(notice, /Chữ bạn viết thêm \(1 câu\)/);
  assert.match(notice, /She goes to &lt;school&gt;\./);
  assert.match(notice, /id="cw-unsent-copy"/);
  assert.match(notice, /id="cw-unsent-dismiss"/);
  w.dispose();
});

test('typed during a normal grading: unsent items persisted too', async () => {
  let W;
  const { w } = await make({
    post: (s, b) => {
      const r = save(s, b);
      W.write('E1', 'longer text');
      return r;
    },
  });
  W = w;
  fill(w);
  const o = await w.submit();
  assert.equal(o.unsent, true);
  assert.equal(w.unsentItems[0].text, 'longer text');
  assert.equal(w.unsentSource, 'submit');
  w.dispose();
});

test('a box emptied during grading is not shown as text the learner added', async () => {
  let W;
  const { w } = await make({
    post: (s, b) => { const r = save(s, b); W.write('E1', '  '); return r; },
  });
  W = w;
  fill(w);
  const o = await w.submit();
  assert.equal(o.unsent, false);
  assert.deepEqual(w.unsentItems, []);
  w.dispose();
});

test('not received: error, newest text resubmits', async () => {
  const { w, srv } = await make({
    post: (s, b, n) => { if (n === 1) throw net(); return save(s, b); },
  });
  fill(w);
  await assert.rejects(w.submit(), /Failed/);
  w.write('E1', 'new');
  w.arm();
  await w.submit();
  assert.equal(srv.sub.items[0].answer, 'new');
  w.dispose();
});

test('still grading then done', async () => {
  const x = await make({
    post: (s, b) => {
      s.in_flight = true;
      s.onWait = (n) => {
        if (n === 3) { s.in_flight = false; save(s, b); }
      };
      throw net();
    },
  });
  fill(x.w);
  assert.equal((await x.w.submit()).recovered, true);
  assert.deepEqual(x.waits, [3000, 5000, 8000]);
  assert.ok(x.checking.every((c) => c.grading === true));
  assert.equal(x.srv.posts, 1);
  x.w.dispose();
});

test('grading seen in poll then grader failed: returns notReceived with gradingFailed', async () => {
  const x = await make({
    post: (s) => {
      s.in_flight = true;
      s.onWait = () => { s.in_flight = false; };
      throw net();
    },
  });
  fill(x.w);
  const o = await x.w.submit();
  assert.deepEqual(o, { notReceived: true, gradingFailed: true });
  assert.equal(x.w.unsure, false);
  assert.match(x.w.renderBar(), /cw-submit/);
  x.w.dispose();
});

test('409 in_flight then server absent: returns notReceived with gradingFailed', async () => {
  const x = await make({
    post: () => { throw http(409, { in_flight: true, message: 'Đang chấm' }); },
  });
  fill(x.w);
  const o = await x.w.submit();
  assert.deepEqual(o, { notReceived: true, gradingFailed: true });
  assert.equal(x.w.unsure, false);
  x.w.dispose();
});

test('GET dead too: unsure, no submit button, recheck recovers', async () => {
  let dead = true;
  const x = await make({
    post: (s, b) => { save(s, b); throw net(); },
    get: () => { if (dead) throw net(); },
  });
  fill(x.w);
  assert.deepEqual(await x.w.submit(), { unsure: true });
  assert.match(x.w.renderBar(), /cw-recheck/);
  assert.doesNotMatch(x.w.renderBar(), /cw-submit|cw-confirm/);
  assert.equal(x.w.arm(), true);
  assert.deepEqual(await x.w.submit(), { unsure: true });
  assert.equal(x.srv.posts, 1);
  assert.equal(x.checking[0].grading, false);
  dead = false;
  assert.equal((await x.w.recheck()).recovered, true);
  x.w.dispose();
});

test('recheck says not received when never saw grading', async () => {
  let dead = true;
  const x = await make({
    post: () => { throw net(); },
    get: () => { if (dead) throw net(); },
  });
  fill(x.w);
  await x.w.submit();
  dead = false;
  assert.deepEqual(await x.w.recheck(), { notReceived: true });
  assert.match(x.w.renderBar(), /cw-submit/);
  x.w.dispose();
});

test('grading forever stops after CHECK_DELAYS_MS and keeps unsure grading copy', async () => {
  const x = await make({
    post: (s) => { s.in_flight = true; throw net(); },
  });
  fill(x.w);
  assert.deepEqual(await x.w.submit(), { unsure: true });
  assert.equal(x.waits.length, CHECK_DELAYS_MS.length);
  assert.match(x.w.renderBar(), /Bài đã tới máy chủ, đang chấm…/);
  assert.match(x.w.renderBar(), /cw-recheck/);
  x.w.dispose();
});

test('409 already submitted: adopts and preserves unsent text', async () => {
  const x = await make({
    post: (s) => {
      save(s, { answers: { E1: 'old', E2: 'I am.' } });
      throw http(409, 'một lần');
    },
  });
  fill(x.w);
  const o = await x.w.submit();
  assert.equal(o.recovered, true);
  assert.equal(o.unsent, true);
  assert.equal(x.w.unsentItems[0].text, 'She goes.');
  x.w.dispose();
});

test('refusals do not ask GET state', async () => {
  for (const e of [http(422, { message: 'm' }), http(403, 'x'), http(503, { grader_down: true })]) {
    const x = await make({ post: () => { throw e; } });
    fill(x.w);
    await assert.rejects(x.w.submit());
    assert.equal(x.srv.gets, 0);
    x.w.dispose();
  }
});

test('new attempt is not taken as submitted', async () => {
  const x = await make({
    post: (s, b) => { save(s, b); s.attempt = 2; throw net(); },
  });
  fill(x.w);
  assert.deepEqual(await x.w.submit(), { stale: true });
  assert.deepEqual(x.stale, ['attempt']);
  assert.equal(x.w.submitted, false);
  x.w.dispose();
});

test('reload after: unsent survives two reloads and clears only on dismissUnsent()', async () => {
  const x = await make({ post: () => { throw net(); } });
  fill(x.w);
  save(x.srv, { answers: { E1: 'old', E2: 'I am.' } });

  const first = await x.w.load('b');
  assert.equal(first.unsent, true);
  assert.equal(x.w.unsentSource, 'reload');
  assert.match(x.w.renderUnsentNotice(), /Chữ còn lưu trên máy này khác bản đã nộp/);

  const second = await x.w.load('b');
  assert.equal(second.unsent, true);
  assert.equal(x.w.unsentItems[0].text, 'She goes.');

  x.w.dismissUnsent();
  assert.equal(x.w.renderUnsentNotice(), '');
  const third = await x.w.load('b');
  assert.equal(third.unsent, false);
  x.w.dispose();
});

test('revision saved then dropped recovers', async () => {
  const x = await make({
    post: (s) => { s.lab = { ...s.lab, revision_done: true }; throw net(); },
  });
  x.srv.lab = { revision_done: false, max_revision_items: 6 };
  save(x.srv, { answers: { E1: 'a', E2: 'b' } });
  await x.w.load('b');
  x.w.writeRevision('E1', 'aa');
  const o = await x.w.submitRevision();
  assert.equal(o.recovered, true);
  assert.equal(o.revised, true);
  assert.equal(x.w.lab.revision_done, true);
  x.w.dispose();
});

test('the server had only just received it', async () => {
  const x = await make({
    post: (s, b) => {
      s.onWait = (n) => {
        if (n === 1) s.in_flight = true;
        if (n === 2) { s.in_flight = false; save(s, b); }
      };
      throw net();
    },
  });
  fill(x.w);
  assert.equal((await x.w.submit()).recovered, true);
  assert.equal(x.srv.posts, 1);
  x.w.dispose();
});

test('submit() called twice concurrently sends only one POST and stays disabled when typing', async () => {
  let resolvePost;
  const x = await make({
    post: (s, b) => new Promise((resolve) => {
      resolvePost = () => resolve(save(s, b));
    }),
  });
  fill(x.w);
  const p1 = x.w.submit();
  const p2 = await x.w.submit();
  assert.deepEqual(p2, { already: true });
  assert.equal(x.srv.posts, 1);
  x.w.write('E1', 'typed while grading');
  assert.match(x.w.renderBar(), /disabled[^>]*>Đang chấm…/);
  resolvePost();
  const o1 = await p1;
  assert.equal(o1.unsent, true);
  assert.equal(x.srv.posts, 1);
  x.w.dispose();
});

test('submitRevision() called twice concurrently sends only one POST and stays disabled when typing', async () => {
  let resolvePost;
  const x = await make({
    post: (s) => new Promise((resolve) => {
      resolvePost = () => {
        s.lab = { ...s.lab, revision_done: true };
        resolve({ sentence_lab: s.lab, submission: s.sub });
      };
    }),
  });
  x.srv.lab = { revision_done: false, max_revision_items: 6 };
  save(x.srv, { answers: { E1: 'a', E2: 'b' } });
  await x.w.load('b');
  x.w.writeRevision('E1', 'first');
  const p1 = x.w.submitRevision();
  const p2 = await x.w.submitRevision();
  assert.deepEqual(p2, { already: true });
  assert.equal(x.srv.posts, 1);
  x.w.writeRevision('E1', 'second');
  assert.match(x.w.renderReviseBar(), /disabled[^>]*>Đang chấm…/);
  resolvePost();
  await p1;
  assert.equal(x.srv.posts, 1);
  x.w.dispose();
});

const openLab = async (post) => {
  const x = await make({ post });
  x.srv.lab = { revision_done: false, max_revision_items: 6 };
  save(x.srv, { answers: { E1: 'a', E2: 'b' } });
  await x.w.load('b');
  return x;
};
const revise = (s, b) => {
  s.sub = { ...s.sub, items: s.sub.items.map((g) => ({
    ...g, revision: b.answers[g.qid] ? { answer: b.answers[g.qid] } : null })) };
  s.lab = { ...s.lab, revision_done: true };
  return { items: s.sub.items, total: 2, clean: 2 };
};

for (const lost of [false, true]) {
  test(`typed while the rewrite is graded is kept (${lost ? 'lost reply' : 'normal reply'})`, async () => {
    let W;
    const x = await openLab((s, b) => {
      const r = revise(s, b);
      W.writeRevision('E1', 'aa more <b>');
      W.writeRevision('E2', 'new');
      if (lost) throw net();
      return r;
    });
    W = x.w;
    W.writeRevision('E1', ' aa ');
    const o = await W.submitRevision();
    assert.equal(o.revised, true);
    assert.equal(o.unsent, true);
    assert.deepEqual(W.unsentItems.map((i) => [i.qid, i.text]), [['E1', 'aa more <b>'], ['E2', 'new']]);
    const html = W.renderUnsentNotice();
    assert.match(html, /Lượt viết lại đã chốt/);
    assert.match(html, /Câu 1 \(viết lại\):/);
    assert.match(html, /aa more &lt;b&gt;/);
    await W.load('b');
    assert.equal(W.unsentItems.length, 2);
    W.dispose();
  });
}

test('nothing typed after sending the rewrite: no notice', async () => {
  const x = await openLab(revise);
  x.w.writeRevision('E1', ' aa ');
  assert.deepEqual(await x.w.submitRevision(), { revised: true });
  assert.equal(x.w.renderUnsentNotice(), '');
  x.w.dispose();
});

test('another device sent its rewrite first: this one is kept', async () => {
  const x = await openLab((s) => { revise(s, { answers: { E1: 'other' } }); throw http(409, {}); });
  x.w.writeRevision('E1', 'mine');
  const o = await x.w.submitRevision().catch((e) => e);
  assert.equal(o.recovered, true);
  assert.equal(x.w.unsentItems[0].text, 'mine');
  x.w.dispose();
});

test('the rewrite notice keeps what the first round had put aside', async () => {
  let W;
  const x = await openLab((s, b) => { const r = revise(s, b); W.writeRevision('E1', 'late'); return r; });
  W = x.w;
  x.storage.setItem(unsentKey(draftKey('b', 'u', 'it')), JSON.stringify({
    source: 'submit', items: [{ qid: 'E1', index: 1, text: 'first round' }] }));
  await W.load('b');
  W.writeRevision('E1', 'sent');
  await W.submitRevision();
  assert.deepEqual(W.unsentItems.map((i) => i.text), ['first round', 'late']);
  W.dispose();
});

test('a recovered submit carries the next step, waiting for the ledger', async () => {
  const x = await make({
    post: (s, b) => { save(s, b); s.in_flight = true; s.onWait = () => { s.in_flight = false; s.next = 'retry_full'; }; throw net(); },
    get: (s) => ({ item_id: 'it', attempt_no: 1, questions: QS, submitted: !!s.sub, submission: s.sub,
      in_flight: s.in_flight, next_action: s.next || null }),
  });
  fill(x.w);
  const o = await x.w.submit();
  assert.equal(o.recovered, true);
  assert.equal(x.w.course.next_action, 'retry_full');
  assert.equal(x.waits.length, 1);
  x.w.dispose();
});

test('ledger never closes: the graded paper is still shown', async () => {
  const x = await make({ post: (s, b) => { save(s, b); s.in_flight = true; throw net(); } });
  fill(x.w);
  const o = await x.w.submit();
  assert.equal(o.recovered, true);
  assert.equal(x.w.course, null);
  assert.deepEqual(x.waits, [3000, 3000]);
  x.w.dispose();
});

test('814: 404 closed refreshes state, saves revision, switches to close-only, sends empty answers next', async () => {
  const posted = [];
  let closed = false;
  const x = await make({
    post: (s, b, n) => {
      posted.push(b);
      if (n === 1) {
        closed = true;
        s.lab = { ...s.lab, revision_open: false };
        throw http(404, 'Bài giao đã đóng — không viết lại được nữa. Bấm Chốt để xem đáp án.');
      }
      return revise(s, b);
    },
    get: (s) => (closed ? {
      item_id: 'it',
      attempt_no: 1,
      questions: QS.map((q) => ({ ...q, explain: 'Ref' })),
      submitted: true,
      submission: s.sub,
      in_flight: false,
      sentence_lab: s.lab,
    } : null),
  });
  x.srv.lab = { revision_done: false, revision_open: true, max_revision_items: 6 };
  save(x.srv, { answers: { E1: 'a', E2: 'b' } });
  await x.w.load('b');
  x.srv.gets = 0;

  x.w.writeRevision('E1', 'my late rewrite');
  const first = await x.w.submitRevision();
  assert.deepEqual(first, { closed: true, reason: 'closed', unsent: true });
  assert.equal(x.srv.gets, 1);
  assert.match(x.w.renderReviseBar(), /Chốt và xem đáp án/);
  assert.match(x.w.renderReviseBar(), /hết hạn nộp/);
  assert.equal(x.w.unsentItems[0].text, 'my late rewrite');
  assert.match(x.w.renderUnsentNotice(), /lưu tạm/);

  // Reload before closing: saved revision survives.
  await x.w.load('b');
  assert.equal(x.w.unsentItems[0].text, 'my late rewrite');

  // Second submit sends empty answers and keeps unsent text readable after closing.
  const second = await x.w.submitRevision();
  assert.equal(second.revised, true);
  assert.deepEqual(posted[1].answers, {});
  assert.equal(x.w.unsentItems[0].text, 'my late rewrite');
  assert.match(x.w.renderUnsentNotice(), /Lượt viết lại đã chốt/);
  x.w.dispose();
});

test('814: 409 changed forces close-only even when refreshState still says revision_open=true', async () => {
  const posted = [];
  const x = await make({
    post: (s, b, n) => {
      posted.push(b);
      if (n === 1) {
        throw http(409, {
          message: 'Đề của bài này đã thay đổi — không chấm lại được. Bấm Chốt để xem đáp án.',
          changed: ['E1'],
        });
      }
      return revise(s, b);
    },
  });
  x.srv.lab = { revision_done: false, revision_open: true, max_revision_items: 6 };
  save(x.srv, { answers: { E1: 'a', E2: 'b' } });
  await x.w.load('b');
  x.srv.gets = 0;

  x.w.writeRevision('E1', 'rewrite before prompt changed');
  const first = await x.w.submitRevision();
  assert.deepEqual(first, { closed: true, reason: 'changed', unsent: true });
  assert.equal(x.srv.gets, 1);
  assert.equal(x.waits.length, 0);
  const bar = x.w.renderReviseBar();
  assert.match(bar, /Đề của bài này đã thay đổi nên không viết lại được nữa\. Bấm chốt để xem đáp án tham khảo\./);
  assert.doesNotMatch(bar, /hết hạn nộp/);
  assert.match(bar, /Chốt và xem đáp án/);
  assert.equal(x.w.unsentItems[0].text, 'rewrite before prompt changed');
  assert.ok(!x.w.renderResult().includes('cw-revise"'));

  const second = await x.w.submitRevision();
  assert.equal(second.revised, true);
  assert.deepEqual(posted[1].answers, {});
  assert.equal(x.w.unsentItems[0].text, 'rewrite before prompt changed');
  x.w.dispose();
});

test('814: 404 closed with failed refreshState keeps text in boxes and persists for reload', async () => {
  let failGet = false;
  const x = await make({
    post: () => {
      failGet = true;
      throw http(404, 'Bài giao đã đóng — không viết lại được nữa. Bấm Chốt để xem đáp án.');
    },
    get: () => { if (failGet) throw net(); },
  });
  x.srv.lab = { revision_done: false, revision_open: true, max_revision_items: 6 };
  save(x.srv, { answers: { E1: 'a', E2: 'b' } });
  await x.w.load('b');

  x.w.writeRevision('E1', 'keep me in textarea');
  await assert.rejects(() => x.w.submitRevision(), (err) => err?.status === 404);
  assert.match(x.w.renderResult(), /keep me in textarea/);
  assert.match(x.w.renderReviseBar(), /Gửi bài viết lại/);
  assert.equal(x.w.unsentItems[0].text, 'keep me in textarea');
  x.w.dispose();
});

test('814: unrelated 404 does not call refreshState or enter close-only mode', async () => {
  const x = await make({
    post: () => { throw http(404, 'Không tìm thấy bài đã nộp'); },
  });
  x.srv.lab = { revision_done: false, revision_open: true, max_revision_items: 6 };
  save(x.srv, { answers: { E1: 'a', E2: 'b' } });
  await x.w.load('b');
  x.srv.gets = 0;

  x.w.writeRevision('E1', 'still editable');
  await assert.rejects(() => x.w.submitRevision(), (err) => err?.status === 404);
  assert.equal(x.srv.gets, 0);
  assert.match(x.w.renderReviseBar(), /Gửi bài viết lại/);
  x.w.dispose();
});

test('814: a rewrite the server accepts later is no longer listed as unsent', async () => {
  let offline = false;
  const x = await make({
    post: (s, b, n) => {
      if (n > 1) return revise(s, b);
      offline = true;
      throw http(404, 'Bài giao đã đóng — không viết lại được nữa. Bấm Chốt để xem đáp án.');
    },
    get: () => { if (offline) throw net(); },
  });
  x.srv.lab = { revision_done: false, revision_open: true, max_revision_items: 6 };
  save(x.srv, { answers: { E1: 'a', E2: 'b' } });
  await x.w.load('b');
  x.w.writeRevision('E1', 'mine');
  await assert.rejects(() => x.w.submitRevision(), (err) => err?.status === 404);
  offline = false; // the teacher extended the deadline
  assert.deepEqual(await x.w.submitRevision(), { revised: true });
  assert.equal(x.w.renderUnsentNotice(), '');
  await x.w.load('b');
  assert.equal(x.w.renderUnsentNotice(), '');
  x.w.dispose();
});

test('814: after a reload, rewriting one sentence keeps the other saved ones', async () => {
  const x = await make({ post: () => { throw http(409, { message: 'x', changed: ['E1'] }); } });
  x.srv.lab = { revision_done: false, revision_open: true, max_revision_items: 6 };
  save(x.srv, { answers: { E1: 'a', E2: 'b' } });
  await x.w.load('b');
  x.w.writeRevision('E1', 'one');
  x.w.writeRevision('E2', 'two');
  await x.w.submitRevision();
  await x.w.load('b');
  x.w.writeRevision('E1', 'one again');
  await x.w.submitRevision();
  assert.deepEqual(x.w.unsentItems.map((i) => [i.qid, i.text]).sort(), [['E1', 'one again'], ['E2', 'two']]);
  x.w.dispose();
});
