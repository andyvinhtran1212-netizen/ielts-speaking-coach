import test from 'node:test';
import assert from 'node:assert/strict';

import { createWriting } from '../public/js/course-writing.js';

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

async function make({ post, lab = null }) {
  const srv = { sub: null, attempt: 1, lab };
  const api = {
    get: async () => ({
      item_id: 'it',
      attempt_no: srv.attempt,
      questions: QS,
      submitted: !!srv.sub,
      submission: srv.sub,
      draft: null,
      ...(srv.lab ? { sentence_lab: srv.lab } : {}),
    }),
    post: async (p, b) => {
      if (p.endsWith('/draft')) return { saved: 1 };
      return post(srv, b);
    },
  };
  const storage = store();
  const w = createWriting({ api, storage, userId: 'u' });
  await w.load('b');
  return { w, srv, storage };
}

test('401 null from submit() is treated as not submitted and keeps the draft', async () => {
  const { w, storage } = await make({ post: () => null });
  w.write('E1', 'She goes.');
  w.write('E2', 'I am.');
  w.arm();

  await assert.rejects(() => w.submit(), (err) => err?.status === 401);
  assert.equal(w.submitted, false);
  assert.ok(storage.m.size > 0);
  w.dispose();
});

test('401 null from submitRevision() is treated as not revised and keeps revision text', async () => {
  const { w, srv } = await make({ post: () => null });
  srv.lab = { revision_done: false, max_revision_items: 6 };
  srv.sub = { items: [{ qid: 'E1', answer: 'a', ok: false }, { qid: 'E2', answer: 'b', ok: true }], total: 2, clean: 1 };
  await w.load('b');
  w.writeRevision('E1', 'revised sentence');

  await assert.rejects(() => w.submitRevision(), (err) => err?.status === 401);
  assert.equal(w.lab.revision_done, false);
  w.dispose();
});
