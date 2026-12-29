import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  createPracticeBootstrapOnce,
  isNextPracticeBootstrap,
  loadPracticeBootstrap,
  PracticeBootstrapError,
  readPracticeSessionId,
} from '../lib/practice-session-bootstrap.mjs';

const FRONTEND = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const readFrontend = (...parts) => readFileSync(path.join(FRONTEND, ...parts), 'utf8');
const LEGACY_RUNTIME = readFrontend('public', 'js', 'practice.js');
const NEXT_BOOT = readFrontend(
  'app', '(authed-practice)', 'practice', 'session', 'practice-session-boot.tsx',
);

function fakeApi({
  session = { id: 's1', mode: 'practice' },
  questions = [{ id: 'q1' }],
  generated,
  claimedRenderer = 'next',
  failAt,
  error,
} = {}) {
  const calls = [];
  async function runGet(url, opts) {
    calls.push(['get', url, opts]);
    const stage = url.endsWith('/questions') ? 'questions' : 'session';
    if (failAt === stage) throw error;
    return stage === 'questions' ? questions : session;
  }
  async function runPost(url, body, opts) {
    calls.push(['post', url, body, opts]);
    const stage = url.endsWith('/renderer-affinity') ? 'affinity' : 'generation';
    if (failAt === stage) throw error;
    if (stage === 'affinity') {
      return { session_id: 's1', renderer_affinity: claimedRenderer };
    }
    return generated;
  }
  return {
    calls,
    get: (url) => runGet(url),
    post: (url, body) => runPost(url, body),
    getWith: (url, _headers, opts) => runGet(url, opts),
    postWith: (url, body, _headers, opts) => runPost(url, body, opts),
  };
}

describe('native Speaking session bootstrap contract', () => {
  test('shares one in-flight bootstrap across duplicate callers', async () => {
    let calls = 0;
    const once = createPracticeBootstrapOnce(async () => {
      calls += 1;
      await Promise.resolve();
      return { ok: true };
    });
    const first = once();
    const second = once();
    assert.equal(first, second);
    assert.deepEqual(await first, { ok: true });
    assert.equal(calls, 1);
  });

  test('reads one trimmed session id and rejects a missing value', () => {
    assert.equal(readPracticeSessionId('?session_id=%20abc-123%20'), 'abc-123');
    assert.equal(readPracticeSessionId('?other=x'), null);
    assert.equal(readPracticeSessionId('?session_id=%20%20'), null);
  });

  test('loads canonical session and questions without generating', async () => {
    const api = fakeApi();
    const phases = [];
    const result = await loadPracticeBootstrap({
      api,
      sessionId: 'session/unsafe',
      userId: 'user-1',
      onPhase: (message) => phases.push(message),
    });

    assert.deepEqual(api.calls.map(([method, url]) => [method, url]), [
      ['post', '/sessions/session%2Funsafe/renderer-affinity'],
      ['get', '/sessions/session%2Funsafe'],
      ['get', '/sessions/session%2Funsafe/questions'],
    ]);
    assert.ok(api.calls.every((call) => call.at(-1)?.noRedirect === true));
    assert.equal(result.sessionId, 'session/unsafe');
    assert.equal(result.userId, 'user-1');
    assert.equal(result.source, 'next-native-bootstrap-v1');
    assert.equal(result.rendererAffinity, 'next');
    assert.ok(Object.isFrozen(result));
    assert.deepEqual(phases, [
      'Đang xác nhận phiên bản player...',
      'Đang tải session...',
      'Đang tải câu hỏi...',
    ]);
    assert.equal(isNextPracticeBootstrap(result), true);
  });

  test('generates once only when the canonical question list is empty', async () => {
    const api = fakeApi({ questions: [], generated: [{ id: 'generated-q' }] });
    const phases = [];
    const result = await loadPracticeBootstrap({
      api,
      sessionId: 's1',
      userId: null,
      onPhase: (message) => phases.push(message),
    });

    assert.equal(api.calls.filter(([method]) => method === 'post').length, 2);
    assert.ok(api.calls.every((call) => call.at(-1)?.noRedirect === true));
    assert.deepEqual(result.questions, [{ id: 'generated-q' }]);
    assert.equal(phases.at(-1), 'Đang tạo câu hỏi với AI...');
  });

  test('fails closed on malformed session and question payloads', async () => {
    await assert.rejects(
      loadPracticeBootstrap({ api: fakeApi({ session: [] }), sessionId: 's1' }),
      (error) => error instanceof PracticeBootstrapError && error.code === 'invalid_session',
    );
    await assert.rejects(
      loadPracticeBootstrap({ api: fakeApi({ questions: { id: 'not-an-array' } }), sessionId: 's1' }),
      (error) => error instanceof PracticeBootstrapError && error.code === 'invalid_questions',
    );
  });

  test('claims Next before canonical reads and redirects mismatched affinity without booting', async () => {
    const legacy = fakeApi({ claimedRenderer: 'legacy' });
    await assert.rejects(
      loadPracticeBootstrap({ api: legacy, sessionId: 's1' }),
      (error) => error instanceof PracticeBootstrapError
        && error.code === 'renderer_affinity_mismatch'
        && error.renderer_affinity === 'legacy',
    );
    assert.deepEqual(legacy.calls.map(([method, url]) => [method, url]), [
      ['post', '/sessions/s1/renderer-affinity'],
    ]);

    await assert.rejects(
      loadPracticeBootstrap({ api: fakeApi({ claimedRenderer: null }), sessionId: 's1' }),
      (error) => error instanceof PracticeBootstrapError
        && error.code === 'invalid_renderer_affinity',
    );
  });

  // SPEAKING-ROOM-REENTRY-1: the claim answers 404 for a finished session too.
  function closedApi({ session, list = [] }) {
    const calls = [];
    const answer = (value) => { if (value instanceof Error) throw value; return value; };
    const status = (code) => Object.assign(new Error('Session không tồn tại'), { status: code });
    return {
      calls,
      get: async () => { throw new Error('unused'); },
      post: async () => { throw new Error('unused'); },
      postWith: async (url) => { calls.push('POST ' + url); throw status(404); },
      getWith: async (url, _headers, opts) => {
        calls.push('GET ' + url);
        assert.equal(opts?.noRedirect, true);
        return answer(url.startsWith('/sessions?') ? list : session);
      },
    };
  }
  const rejection = (api) => loadPracticeBootstrap({ api, sessionId: 's 1' }).then(
    () => assert.fail('must reject'),
    (error) => { assert.ok(error instanceof PracticeBootstrapError); return error; },
  );

  test('a finished session leads to the page that shows its answers, without a write', async () => {
    const fullList = [{ id: 'other', full_test_p1_id: 'wrong' }, { id: 's 1', full_test_p1_id: 'p 1' }];
    for (const status of ['completed', 'submitted', 'analysis_failed']) {
      for (const [session, list, destination] of [
        [{ mode: 'test_part', part: 1 }, [], '/result?id=s%201'],
        [{ mode: 'practice', part: 2 }, [], '/result?id=s%201'],
        [{ mode: 'test_full', part: 3, sitting_id: 'sit 1' }, fullList, '/mock-exam?sitting=sit%201'],
        [{ mode: 'test_full', part: 3 }, fullList, '/speaking/full-test/result?p1=p%201'],
        [{ mode: 'test_full', part: 3 }, [{ id: 's 1' }], '/result?id=s%201'],
        [{ mode: 'test_full', part: 3 }, new Error('offline'), '/result?id=s%201'],
      ]) {
        const api = closedApi({ session: { id: 's 1', status, ...session }, list });
        const error = await rejection(api);
        assert.equal(error.code, 'session_closed');
        assert.equal(error.destination, destination);
        const reads = ['POST /sessions/s%201/renderer-affinity', 'GET /sessions/s%201'];
        if (session.mode === 'test_full' && !session.sitting_id) reads.push('GET /sessions?part=3&limit=50');
        assert.deepEqual(api.calls, reads);
      }
    }
  });

  test('a refused claim that is not a finished session says what happened', async () => {
    const failed = (status) => Object.assign(new Error('internal detail'), { status });
    for (const [session, code, message] of [
      [failed(404), 'session_not_found', 'Không tìm thấy bài nói này.'],
      [failed(401), 'auth_required', ''],
      [failed(503), 'session_open_failed', 'Không mở được bài nói này. Hãy tải lại trang.'],
      [failed(null), 'session_open_failed', 'Không mở được bài nói này. Hãy tải lại trang.'],
      [{ id: 's 1', status: 'in_progress' }, 'session_open_failed', 'Không mở được bài nói này. Hãy tải lại trang.'],
    ]) {
      const api = closedApi({ session });
      const error = await rejection(api);
      assert.equal(error.code, code);
      assert.equal(error.message, message);
      assert.equal(error.destination, null);
      assert.equal(api.calls.length, 2);
    }
  });

  test('an expired session keeps its own message and is not read again', async () => {
    const expired = Object.assign(new Error('Phiên làm bài đã hết thời gian tiếp tục.'), { status: 410 });
    const api = fakeApi({ failAt: 'affinity', error: expired });
    await assert.rejects(loadPracticeBootstrap({ api, sessionId: 's1' }), (error) => error.message === expired.message);
    assert.equal(api.calls.length, 1);
  });

  test('uses explicit 401 status and preserves auth correlation at every request stage', async () => {
    for (const [stage, expectedPosts] of [
      ['affinity', 1],
      ['session', 1],
      ['questions', 1],
      ['generation', 2],
    ]) {
      const unauthorized = new Error('expired token');
      unauthorized.status = 401;
      unauthorized.request_id = 'request-' + stage;
      unauthorized.ref = 'ref-' + stage;
      const api = fakeApi({ questions: [], failAt: stage, error: unauthorized });
      await assert.rejects(
        loadPracticeBootstrap({ api, sessionId: 's1' }),
        (caught) => caught instanceof PracticeBootstrapError
          && caught.code === 'auth_required'
          && caught.status === 401
          && caught.request_id === unauthorized.request_id
          && caught.ref === unauthorized.ref
          && caught.cause === unauthorized,
      );
      assert.equal(api.calls.filter(([method]) => method === 'post').length, expectedPosts);
    }
  });

  test('does not misclassify empty 2xx payloads as authentication failures', async () => {
    await assert.rejects(
      loadPracticeBootstrap({ api: fakeApi({ session: null }), sessionId: 's1' }),
      (error) => error.code === 'invalid_session',
    );

    const questionsApi = fakeApi({ questions: null, generated: [{ id: 'generated-q' }] });
    const result = await loadPracticeBootstrap({ api: questionsApi, sessionId: 's1' });
    assert.deepEqual(result.questions, [{ id: 'generated-q' }]);
    assert.equal(questionsApi.calls.filter(([method]) => method === 'post').length, 2);

    await assert.rejects(
      loadPracticeBootstrap({
        api: fakeApi({ questions: [], generated: null }),
        sessionId: 's1',
      }),
      (error) => error.code === 'no_questions',
    );
  });

  test('preserves actionable 4xx detail but hides 5xx internals', async () => {
    const forbidden = new Error('Session không thuộc tài khoản hiện tại.');
    forbidden.status = 403;
    await assert.rejects(
      loadPracticeBootstrap({ api: fakeApi({ failAt: 'session', error: forbidden }), sessionId: 's1' }),
      (error) => error.code === 'session_load_failed'
        && error.status === 403
        && error.message === forbidden.message
        && error.cause === forbidden,
    );

    const internal = new Error('postgres connection string leaked here');
    internal.status = 500;
    internal.request_id = 'request-internal';
    internal.ref = 'ref-internal';
    await assert.rejects(
      loadPracticeBootstrap({ api: fakeApi({ failAt: 'session', error: internal }), sessionId: 's1' }),
      (error) => error.code === 'session_load_failed'
        && error.status === 500
        && !error.message.includes('postgres')
        && error.request_id === internal.request_id
        && error.ref === internal.ref
        && error.cause === internal,
    );
  });

  test('executes equivalent producer and player bootstrap validators', () => {
    const start = LEGACY_RUNTIME.indexOf('function _isNextPracticeBootstrap(bootstrap)');
    const end = LEGACY_RUNTIME.indexOf('\n  async function init(bootstrap)', start);
    assert.ok(start !== -1 && end > start, 'player validator source not found');
    const declaration = LEGACY_RUNTIME.slice(start, end).trim();
    const playerValidator = Function(`${declaration}; return _isNextPracticeBootstrap;`)();

    const valid = Object.freeze({
      source: 'next-native-bootstrap-v1',
      rendererAffinity: 'next',
      sessionId: 's1',
      userId: 'u1',
      sessionData: { id: 's1' },
      questions: [{ id: 'q1' }],
    });
    const variants = [
      valid,
      null,
      { ...valid, source: 'wrong' },
      { ...valid, rendererAffinity: 'legacy' },
      { ...valid, sessionId: '' },
      { ...valid, sessionData: null },
      { ...valid, sessionData: undefined },
      { source: valid.source, sessionId: valid.sessionId, questions: valid.questions },
      { ...valid, sessionData: 0 },
      { ...valid, sessionData: [] },
      { ...valid, questions: [] },
      { ...valid, questions: {} },
    ];
    for (const value of variants) {
      assert.equal(playerValidator(value), isNextPracticeBootstrap(value));
    }
  });

  test('fails visibly when generation still returns no questions', async () => {
    await assert.rejects(
      loadPracticeBootstrap({ api: fakeApi({ questions: [], generated: [] }), sessionId: 's1' }),
      (error) => error instanceof PracticeBootstrapError && error.code === 'no_questions',
    );
  });

  test('fails closed when Full Test response receipts could not be read', async () => {
    const api = fakeApi({
      session: { id: 's1', mode: 'test_full', response_lookup_failed: true },
    });
    await assert.rejects(
      loadPracticeBootstrap({ api, sessionId: 's1' }),
      (error) => error instanceof PracticeBootstrapError
        && error.code === 'response_lookup_failed',
    );
    assert.deepEqual(api.calls, [
      ['post', '/sessions/s1/renderer-affinity', { renderer_affinity: 'next' }, { noRedirect: true }],
      ['get', '/sessions/s1', { noRedirect: true }],
    ]);
  });

  test('Next owns auth and data loading while the shared player runtime receives its bootstrap', () => {
    assert.match(NEXT_BOOT, /const \{ status, user \} = useAuth\(\)/);
    assert.match(NEXT_BOOT, /loadPracticeBootstrap\(/);
    assert.match(NEXT_BOOT, /PracticeApp\.init\(bootstrap\)/);
    assert.match(NEXT_BOOT, /createPracticeBootstrapOnce/);
    assert.match(NEXT_BOOT, /ownerUserId\.current !== user\.id/);
    assert.match(NEXT_BOOT, /window\.location\.reload\(\)/);
    assert.match(NEXT_BOOT, /error\.code === 'auth_required'/);
    assert.match(NEXT_BOOT, /window\.location\.replace\('\/login'\)/);
    assert.match(NEXT_BOOT, /request_id: \(error as any\)\?\.request_id/);
    assert.match(NEXT_BOOT, /type: 'practice_native_bootstrap_failed',[\s\S]*?\n\s+code,/);
    assert.match(LEGACY_RUNTIME, /async function init\(bootstrap\)/);
    assert.match(LEGACY_RUNTIME, /throw handoffError/);
    assert.match(LEGACY_RUNTIME, /if \(hasNextBootstrap\)/);
    assert.match(LEGACY_RUNTIME, /sb\.auth\.getSession\(\)/);
    assert.match(LEGACY_RUNTIME, /_sessionData = bootstrap\.sessionData/);
    assert.match(LEGACY_RUNTIME, /questions = bootstrap\.questions\.slice\(\)/);
  });

  test('valid player init preloads Grammar metadata before the Next handoff', () => {
    const initStart = LEGACY_RUNTIME.indexOf('async function init(bootstrap)');
    const initEnd = LEGACY_RUNTIME.indexOf('// ── PDF Export', initStart);
    const body = LEGACY_RUNTIME.slice(initStart, initEnd);
    const grammarAt = body.indexOf('_fetchGrArticleIndex()');
    const handoffAt = body.indexOf('var hasNextBootstrap = _isNextPracticeBootstrap(bootstrap)');
    assert.ok(grammarAt !== -1 && handoffAt !== -1 && grammarAt < handoffAt,
      'every valid PracticeApp.init call must schedule Grammar metadata before handoff');

  });
});
