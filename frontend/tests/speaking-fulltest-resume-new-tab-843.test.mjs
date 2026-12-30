// Mục 843 (D-1069) — FULLTEST-RESUME-NEW-TAB-1 Commit 1 tests
// Real SpeakingFullTestController + resolveFullTestServerChain + real practice.js in jsdom.
import { JSDOM } from 'jsdom';
import { afterEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { installPracticePlayerController } from '../lib/practice-player-lifecycle.mjs';
import {
  SpeakingFullTestController,
  resolveFullTestServerChain,
} from '../public/js/speaking-full-test-controller.mjs';

const JS = readFileSync(
  join(dirname(fileURLToPath(import.meta.url)), '..', 'public', 'js', 'practice.js'),
  'utf8',
);
const COUNT = { 1: 9, 2: 1, 3: 5 };
const FUTURE = '2099-01-01T00:00:00.000Z';
const PAST = '2020-01-01T00:00:00.000Z';
const cleanups = [];
afterEach(() => { while (cleanups.length) cleanups.pop()(); });

const settle = async () => {
  await new Promise((r) => setTimeout(r, 25));
  for (let i = 0; i < 16; i += 1) await new Promise((r) => setImmediate(r));
};
const qsFor = (part) => Array.from({ length: COUNT[part] }, (_, i) => ({
  id: `p${part}-q${i + 1}`,
  part,
  question_text: `Question ${part}.${i + 1}?`,
}));
const respsFor = (part, upto = COUNT[part]) => qsFor(part).slice(0, upto).map((q) => ({
  id: `r-${q.id}`,
  question_id: q.id,
}));

function makeMemoryStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => { map.set(k, String(v)); },
    removeItem: (k) => { map.delete(k); },
    _map: map,
  };
}

describe('resolveFullTestServerChain (Mục 843)', () => {
  const NOW = Date.parse('2026-12-24T10:00:00.000Z');

  test('returns valid contiguous chain 1..currentPart', () => {
    const out = resolveFullTestServerChain({
      serverParts: [
        { id: 's3', part: 3, status: 'in_progress', resume_expires_at: FUTURE },
        { id: 's1', part: 1, status: 'in_progress', resume_expires_at: FUTURE },
        { id: 's2', part: 2, status: 'in_progress', resume_expires_at: FUTURE },
      ],
      currentPart: 3,
      currentSessionId: 's3',
      nowMs: NOW,
    });
    assert.deepEqual(out, { kind: 'valid', sessionIds: ['s1', 's2', 's3'], expiredPart: null, reason: null });
  });

  test('rejects missing predecessor and duplicate part', () => {
    const missing = resolveFullTestServerChain({
      serverParts: [
        { id: 's1', part: 1, status: 'in_progress', resume_expires_at: FUTURE },
        { id: 's3', part: 3, status: 'in_progress', resume_expires_at: FUTURE },
      ],
      currentPart: 3,
      currentSessionId: 's3',
      nowMs: NOW,
    });
    assert.equal(missing.kind, 'invalid_chain');
    assert.equal(missing.reason, 'missing_part');

    const dup = resolveFullTestServerChain({
      serverParts: [
        { id: 's1', part: 1, status: 'in_progress', resume_expires_at: FUTURE },
        { id: 's1b', part: 1, status: 'in_progress', resume_expires_at: FUTURE },
      ],
      currentPart: 1,
      currentSessionId: 's1',
      nowMs: NOW,
    });
    assert.equal(dup.kind, 'invalid_chain');
    assert.equal(dup.reason, 'duplicate_part');
  });

  test('blocks when any Part is expired (including Part 1 expired while Part 3 active)', () => {
    const out = resolveFullTestServerChain({
      serverParts: [
        { id: 's1', part: 1, status: 'in_progress', resume_expires_at: PAST },
        { id: 's2', part: 2, status: 'in_progress', resume_expires_at: FUTURE },
        { id: 's3', part: 3, status: 'in_progress', resume_expires_at: FUTURE },
      ],
      currentPart: 3,
      currentSessionId: 's3',
      nowMs: NOW,
    });
    assert.equal(out.kind, 'expired');
    assert.equal(out.expiredPart, 1);

    const missingExp = resolveFullTestServerChain({
      serverParts: [
        { id: 's1', part: 1, status: 'in_progress', resume_expires_at: null },
      ],
      currentPart: 1,
      currentSessionId: 's1',
      nowMs: NOW,
    });
    assert.equal(missingExp.kind, 'expired');
    assert.equal(missingExp.expiredPart, 1);
  });

  test('returns redirect_result when any Part is non-in_progress', () => {
    const out = resolveFullTestServerChain({
      serverParts: [
        { id: 's1', part: 1, status: 'in_progress', resume_expires_at: PAST },
        { id: 's2', part: 2, status: 'in_progress', resume_expires_at: FUTURE },
        { id: 's3', part: 3, status: 'completed', resume_expires_at: FUTURE },
      ],
      currentPart: 2,
      currentSessionId: 's2',
      nowMs: NOW,
    });
    assert.equal(out.kind, 'redirect_result');
    assert.deepEqual(out.sessionIds, ['s1', 's2', 's3']);
  });

  test('distinguishes lookup_failed from legacy none', () => {
    assert.equal(resolveFullTestServerChain({ lookupFailed: true }).kind, 'lookup_failed');
    assert.equal(resolveFullTestServerChain({ serverParts: null, lookupFailed: false }).kind, 'none');
  });
});

describe('SpeakingFullTestController.restore with server chain (Mục 843)', () => {
  test('valid server chain overwrites stale cross-attempt tab chain', () => {
    const storage = makeMemoryStorage({
      ielts_ft_session_ids: JSON.stringify(['old-1', 'old-2']),
      ielts_ft_state_v2: JSON.stringify({
        version: 2,
        owner_id: 'u1',
        controller_id: 'old-tab',
        session_ids: ['old-1', 'old-2'],
        confirmed: { 'old-1': ['oq1'] },
      }),
    });
    const ctrl = new SpeakingFullTestController({ storage });
    const snap = ctrl.restore({
      ownerId: 'u1',
      currentSessionId: 's2',
      currentPart: 2,
      serverParts: [
        { id: 's1', part: 1, status: 'in_progress', resume_expires_at: FUTURE },
        { id: 's2', part: 2, status: 'in_progress', resume_expires_at: FUTURE },
      ],
      responses: [],
    });
    assert.deepEqual(snap.sessionIds, ['s1', 's2']);
    assert.deepEqual(JSON.parse(storage.getItem('ielts_ft_session_ids')), ['s1', 's2']);
    assert.deepEqual(snap.confirmed, {});
  });

  test('lookup failure falls back to valid tab chain without losing it', () => {
    const storage = makeMemoryStorage({
      ielts_ft_state_v2: JSON.stringify({
        version: 2,
        owner_id: 'u1',
        controller_id: 'tab',
        session_ids: ['s1', 's2'],
        confirmed: {},
      }),
    });
    const ctrl = new SpeakingFullTestController({ storage });
    const snap = ctrl.restore({
      ownerId: 'u1',
      currentSessionId: 's2',
      currentPart: 2,
      serverParts: null,
      serverPartsLookupFailed: true,
    });
    assert.deepEqual(snap.sessionIds, ['s1', 's2']);
  });
});

async function mountPractice({
  sessionId,
  sessionData,
  questions,
  tabStorage = {},
  getHandler,
  postHandler,
  finalizeHandler,
  submitHandler,
} = {}) {
  const dom = new JSDOM('', {
    url: `https://example.test/practice/session?session_id=${encodeURIComponent(sessionId)}`,
    runScripts: 'outside-only',
  });
  const win = dom.window;
  win.__FT_COMPLETENESS_DELAYS_MS = [0];
  for (const [k, v] of Object.entries(tabStorage)) {
    win.sessionStorage.setItem(k, v);
  }
  const apiGets = [];
  const apiPosts = [];
  const navigations = [];
  const uploads = [];
  const finalizeCalls = [];
  win.fetch = async () => ({ ok: false });
  win.api = {
    get: async (url) => {
      apiGets.push(url);
      if (getHandler) return getHandler(url);
      throw new Error(`unexpected GET ${url}`);
    },
    patch: async () => ({}),
    post: async (url, body) => {
      apiPosts.push([url, body]);
      if (postHandler) return postHandler(url, body);
      throw new Error(`unexpected POST ${url}`);
    },
  };
  const fullTest = new SpeakingFullTestController({
    storage: win.sessionStorage,
    setTimer: (fn, ms) => setTimeout(fn, ms).unref(),
    clearTimer: clearTimeout,
    submit: (item) => {
      uploads.push(item);
      if (submitHandler) return submitHandler(item);
      return Promise.resolve({ response_id: 'r' });
    },
    finalize: async (body) => {
      finalizeCalls.push(body);
      if (finalizeHandler) return finalizeHandler(body);
      return { accepted: true, session_ids: [body.p1_id, body.p2_id, body.p3_id].filter(Boolean) };
    },
    getSession: async (sid) => (getHandler ? getHandler(`/sessions/${sid}`) : {}),
  });
  win.PracticeFullTest = fullTest;
  const player = installPracticePlayerController(win);
  cleanups.push(() => { fullTest.destroy(); player.cleanup(); win.close(); });
  win.eval(JS);
  const app = win.PracticeApp;
  await app.init({
    source: 'next-native-bootstrap-v1',
    rendererAffinity: 'next',
    examRoomMode: false,
    sessionId,
    userId: 'u1',
    sessionData,
    questions,
    navigate: (url) => navigations.push(url),
  });
  await settle();
  return {
    app,
    win,
    fullTest,
    apiGets,
    apiPosts,
    navigations,
    uploads,
    finalizeCalls,
    view: () => win.PracticePlayer.getViewSnapshot(),
    state: () => win.PracticePlayer.getStateSnapshot(),
  };
}

describe('practice.js new-tab Full Test resume (Mục 843)', () => {
  test('Part 3 in a fresh tab loads full chain from server and overwrites stale tab chain', async () => {
    const h = await mountPractice({
      sessionId: 's3',
      tabStorage: {
        ielts_ft_state_v2: JSON.stringify({
          version: 2,
          owner_id: 'u1',
          controller_id: 'old',
          session_ids: ['other-1', 'other-2', 'other-3'],
          confirmed: {},
        }),
      },
      sessionData: {
        id: 's3',
        mode: 'test_full',
        part: 3,
        topic: 'Travel',
        status: 'in_progress',
        responses: [],
        response_receipts: [],
        full_test_parts: [
          { id: 's1', part: 1, status: 'in_progress', resume_expires_at: FUTURE },
          { id: 's2', part: 2, status: 'in_progress', resume_expires_at: FUTURE },
          { id: 's3', part: 3, status: 'in_progress', resume_expires_at: FUTURE },
        ],
      },
      questions: qsFor(3),
    });
    assert.equal(h.state(), 'prep');
    assert.deepEqual(h.fullTest.getSnapshot().sessionIds, ['s1', 's2', 's3']);
  });

  test('Part 1 expired while Part 3 active blocks immediately before recording', async () => {
    const h = await mountPractice({
      sessionId: 's3',
      sessionData: {
        id: 's3',
        mode: 'test_full',
        part: 3,
        topic: 'Travel',
        status: 'in_progress',
        responses: [],
        full_test_parts: [
          { id: 's1', part: 1, status: 'in_progress', resume_expires_at: PAST },
          { id: 's2', part: 2, status: 'in_progress', resume_expires_at: FUTURE },
          { id: 's3', part: 3, status: 'in_progress', resume_expires_at: FUTURE },
        ],
      },
      questions: qsFor(3),
    });
    assert.equal(h.state(), 'error');
    assert.match(h.view().frame.errorMessage, /hết thời gian tiếp tục/i);
    assert.match(h.view().frame.errorMessage, /Part 1/);
  });

  test('non-in_progress Part redirects to result page', async () => {
    const h = await mountPractice({
      sessionId: 's2',
      sessionData: {
        id: 's2',
        mode: 'test_full',
        part: 2,
        topic: 'Travel',
        status: 'in_progress',
        responses: [],
        full_test_parts: [
          { id: 's1', part: 1, status: 'in_progress', resume_expires_at: FUTURE },
          { id: 's2', part: 2, status: 'in_progress', resume_expires_at: FUTURE },
          { id: 's3', part: 3, status: 'completed', resume_expires_at: FUTURE },
        ],
      },
      questions: qsFor(2),
    });
    assert.equal(h.navigations.length, 1);
    assert.equal(h.navigations[0], '/speaking/full-test/result?p1=s1&p2=s2&p3=s3');
  });

  test('lookup failure on Part 2 with empty tab shows Vietnamese retry error before recording', async () => {
    const h = await mountPractice({
      sessionId: 's2',
      sessionData: {
        id: 's2',
        mode: 'test_full',
        part: 2,
        topic: 'Travel',
        status: 'in_progress',
        responses: [],
        full_test_parts: null,
        full_test_parts_lookup_failed: true,
      },
      questions: qsFor(2),
    });
    assert.equal(h.state(), 'error');
    assert.equal(h.view().frame.errorMessage, 'Chưa tải được các phần trước. Hãy thử lại.');
  });

  test('lookup failure on Part 2 with valid tab chain falls back to tab chain', async () => {
    const h = await mountPractice({
      sessionId: 's2',
      tabStorage: {
        ielts_ft_state_v2: JSON.stringify({
          version: 2,
          owner_id: 'u1',
          controller_id: 'tab',
          session_ids: ['s1', 's2'],
          confirmed: {},
        }),
      },
      sessionData: {
        id: 's2',
        mode: 'test_full',
        part: 2,
        topic: 'Travel',
        status: 'in_progress',
        responses: [],
        full_test_parts: null,
        full_test_parts_lookup_failed: true,
      },
      questions: qsFor(2),
    });
    assert.equal(h.state(), 'p2a');
    assert.deepEqual(h.fullTest.getSnapshot().sessionIds, ['s1', 's2']);
  });

  test('Mandatory Bản 1.1: Part 2 already submitted, entering from Part 1 in new tab triggers 0 submits and 0 generate for Part 2', async () => {
    const serverParts = [
      { id: 's1', part: 1, status: 'in_progress', resume_expires_at: FUTURE },
      { id: 's2', part: 2, status: 'in_progress', resume_expires_at: FUTURE },
      { id: 's3', part: 3, status: 'in_progress', resume_expires_at: FUTURE },
    ];
    const h = await mountPractice({
      sessionId: 's1',
      sessionData: {
        id: 's1',
        mode: 'test_full',
        part: 1,
        topic: 'Home|||Work|||Food',
        status: 'in_progress',
        responses: respsFor(1),
        full_test_parts: serverParts,
      },
      questions: qsFor(1),
      getHandler: async (url) => {
        if (url === '/sessions/s2') {
          return {
            id: 's2',
            mode: 'test_full',
            part: 2,
            topic: 'Describe a favorite book',
            status: 'in_progress',
            responses: respsFor(2),
            response_receipts: respsFor(2),
            full_test_parts: serverParts,
          };
        }
        if (url === '/sessions/s2/questions') return qsFor(2);
        if (url === '/sessions/s3') {
          return {
            id: 's3',
            mode: 'test_full',
            part: 3,
            topic: 'Describe a favorite book',
            status: 'in_progress',
            responses: [],
            response_receipts: [],
            full_test_parts: serverParts,
          };
        }
        if (url === '/sessions/s3/questions') return qsFor(3);
        throw new Error(`unexpected GET ${url}`);
      },
      postHandler: async (url, body) => {
        if (url === '/sessions') {
          if (body.part === 2) {
            return { id: 's2', part: 2, mode: 'test_full', topic: 'Describe a favorite book', status: 'in_progress' };
          }
          if (body.part === 3) {
            return { id: 's3', part: 3, mode: 'test_full', topic: 'Describe a favorite book', status: 'in_progress' };
          }
        }
        if (url.endsWith('/renderer-affinity')) return { renderer_affinity: 'next' };
        throw new Error(`unexpected POST ${url}`);
      },
    });
    assert.equal(h.state(), 'prep');
    assert.equal(new URL(h.win.location.href).searchParams.get('session_id'), 's3');
    assert.deepEqual(h.fullTest.getSnapshot().sessionIds, ['s1', 's2', 's3']);
    assert.equal(h.uploads.length, 0);
    assert.equal(
      h.apiPosts.filter(([url]) => url.endsWith('/questions/generate')).length,
      0,
    );
    assert.equal(h.apiGets.includes('/topics?part=2'), false);
  });

  test('non-mock Part 2 without stored topic picks random topic from GET /topics?part=2 (never |||)', async () => {
    const h = await mountPractice({
      sessionId: 's1',
      sessionData: {
        id: 's1',
        mode: 'test_full',
        part: 1,
        topic: 'Home|||Work|||Food',
        status: 'in_progress',
        responses: respsFor(1),
        full_test_parts: [
          { id: 's1', part: 1, status: 'in_progress', resume_expires_at: FUTURE },
        ],
      },
      questions: qsFor(1),
      getHandler: async (url) => {
        if (url === '/topics?part=2') return [{ title: 'A park you visited' }];
        throw new Error(`unexpected GET ${url}`);
      },
      postHandler: async (url, body) => {
        if (url === '/sessions') {
          return { id: 's2', part: 2, mode: 'test_full', topic: body.topic, status: 'in_progress' };
        }
        if (url.endsWith('/renderer-affinity')) return { renderer_affinity: 'next' };
        if (url === '/sessions/s2/questions/generate') return qsFor(2);
        throw new Error(`unexpected POST ${url}`);
      },
    });
    assert.equal(h.state(), 'p2a');
    assert.equal(h.apiGets.includes('/topics?part=2'), true);
    const createCall = h.apiPosts.find(([url]) => url === '/sessions');
    assert.equal(createCall[1].topic, 'A park you visited');
    assert.equal(createCall[1].topic.includes('|||'), false);
  });

  test('Option A (#9762): mock sitting Part 2 without stored topic does NOT pick random topic', async () => {
    const h = await mountPractice({
      sessionId: 's1',
      sessionData: {
        id: 's1',
        mode: 'test_full',
        part: 1,
        topic: 'Home',
        sitting_id: 'mock-1',
        status: 'in_progress',
        responses: [],
        response_receipts: respsFor(1),
        results_sealed: true,
        full_test_parts: [
          { id: 's1', part: 1, status: 'in_progress', resume_expires_at: FUTURE },
        ],
      },
      questions: qsFor(1),
      postHandler: async (url, body) => {
        if (url === '/sessions') {
          return { id: 's2', part: 2, mode: 'test_full', topic: body.topic, status: 'in_progress' };
        }
        if (url.endsWith('/renderer-affinity')) return { renderer_affinity: 'next' };
        if (url === '/sessions/s2/questions/generate') return qsFor(2);
        throw new Error(`unexpected POST ${url}`);
      },
    });
    assert.equal(h.state(), 'p2a');
    assert.equal(h.apiGets.includes('/topics?part=2'), false);
    const createCall = h.apiPosts.find(([url]) => url === '/sessions');
    assert.equal(createCall[1].sitting_id, 'mock-1');
    assert.equal(createCall[1].topic, 'General');
  });

  test('Mục 452 in a fresh tab: missing Part 1 answer blocks finalize and invites re-record', async () => {
    const serverParts = [
      { id: 's1', part: 1, status: 'in_progress', resume_expires_at: FUTURE },
      { id: 's2', part: 2, status: 'in_progress', resume_expires_at: FUTURE },
      { id: 's3', part: 3, status: 'in_progress', resume_expires_at: FUTURE },
    ];
    const h = await mountPractice({
      sessionId: 's3',
      sessionData: {
        id: 's3',
        mode: 'test_full',
        part: 3,
        topic: 'Travel',
        status: 'in_progress',
        responses: respsFor(3),
        full_test_parts: serverParts,
      },
      questions: qsFor(3),
      getHandler: async (url) => {
        if (url === '/sessions/s1') {
          // p1-q9 is missing!
          return { id: 's1', part: 1, mode: 'test_full', status: 'in_progress', responses: respsFor(1, 8) };
        }
        if (url === '/sessions/s1/questions') return qsFor(1);
        if (url === '/sessions/s2') {
          return { id: 's2', part: 2, mode: 'test_full', status: 'in_progress', responses: respsFor(2) };
        }
        if (url === '/sessions/s2/questions') return qsFor(2);
        if (url === '/sessions/s3') {
          return { id: 's3', part: 3, mode: 'test_full', status: 'in_progress', responses: respsFor(3) };
        }
        if (url === '/sessions/s3/questions') return qsFor(3);
        throw new Error(`unexpected GET ${url}`);
      },
    });
    assert.equal(h.finalizeCalls.length, 0);
    const rejected = h.fullTest.getSnapshot().rejected;
    assert.equal(rejected.length, 1);
    assert.equal(rejected[0].sessionId, 's1');
    assert.equal(rejected[0].questionId, 'p1-q9');
  });
});
