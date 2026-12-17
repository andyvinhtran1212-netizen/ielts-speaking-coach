import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  answersFromRows,
  claimReadingAttemptRenderer,
  clockOffsetMs,
  consecutiveReadingQuestionRuns,
  createReadingSaveCoordinator,
  groupedReadingMcqChoiceCount,
  hasUsableClockSample,
  isRetriableReadingSave,
  normalizeReadingBoot,
  READING_RENDERER_AFFINITY_PROTOCOL,
  readingDisplayQuestionRuns,
  readingExamParams,
  readingLibraryHref,
  readingPlayerQuery,
  readingQuestionInstruction,
  readingRemainingSeconds,
  readingReviewHref,
  reconcileReadingReload,
} from '../lib/reading-exam-controller.mjs';
import { CORE_PLAYER_AFFINITY_POLICY } from '../lib/core-player-affinity.mjs';

const FRONTEND = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const ROOT = path.dirname(FRONTEND);
const read = (file) => readFileSync(path.join(ROOT, file), 'utf8');

describe('native Reading exam controller', () => {
  test('parses the stable player identity and preserves mock/class context', () => {
    assert.deepEqual(readingExamParams('?test_id=RD-1&class_item=homework-1&sitting_id=s1&mock_embed=1&admin_preview=1'), {
      testId: 'RD-1', share: null, classItem: 'homework-1', from: null,
      sittingId: 's1', mockEmbed: true, adminPreview: true,
    });
    assert.equal(readingExamParams('?share=abc').share, 'abc');
    assert.throws(() => readingExamParams('?from=full'), /missing-reading-exam-identity/);
    assert.deepEqual(readingPlayerQuery(readingExamParams(
      '?test_id=RD-1&class_item=homework-1&sitting_id=s1&mock_embed=1&admin_preview=1&from=mock',
    )), {
      test_id: 'RD-1', class_item: 'homework-1', sitting_id: 's1',
      mock_embed: '1', admin_preview: '1', from: 'mock',
    });
  });

  test('normalizes canonical boot + server-owned resume answers', () => {
    const normalized = normalizeReadingBoot({
      test: {
        test_id: 'RD-1', title: 'Test', time_limit_minutes: 60,
        passages: [{ passage_order: 2 }, { passage_order: 1 }],
        questions: [{ q_num: 2 }, { q_num: 1 }],
      },
      in_progress: {
        attempt_id: 'a1', started_at: '2026-08-11T00:00:00Z',
        server_now: '2026-08-11T00:10:00Z',
        time_limit_minutes: 60,
        renderer_affinity: 'next',
        answers: [{ q_num: 2, user_answer: 'B' }],
      },
    });
    assert.deepEqual(normalized.test.passages.map((p) => p.passage_order), [1, 2]);
    assert.deepEqual(normalized.test.questions.map((q) => q.q_num), [1, 2]);
    assert.deepEqual([...answersFromRows(normalized.inProgress.answers)], [[2, 'B']]);
    assert.equal(normalized.inProgress.renderer_affinity, 'next');
    assert.equal(normalized.inProgress.server_now, '2026-08-11T00:10:00Z');
  });

  test('passes submit_deadline_passed through only when the server sent it (EXAMREAD-0067 FR-005)', () => {
    const boot = (extra) => normalizeReadingBoot({
      test: { test_id: 'RD-1', title: 'Test', passages: [], questions: [] },
      in_progress: { attempt_id: 'a1', started_at: '2026-08-11T00:00:00Z', time_limit_minutes: 60, answers: [], ...extra },
    });
    assert.equal(boot({ submit_deadline_passed: true }).inProgress.submit_deadline_passed, true);
    assert.equal(boot({ submit_deadline_passed: false }).inProgress.submit_deadline_passed, false);
    assert.equal(boot({ submit_deadline_passed: 'yes' }).inProgress.submit_deadline_passed, false);
    assert.equal('submit_deadline_passed' in boot({}).inProgress, false);
  });

  test('claims the attempt renderer through the canonical endpoint', async () => {
    const calls = [];
    const canonical = await claimReadingAttemptRenderer({
      api: {
        postWith: async (...args) => {
          calls.push(args);
          return { attempt_id: 'a/1', renderer_affinity: 'legacy' };
        },
      },
      attemptId: 'a/1',
      renderer: 'next',
      headers: { 'X-Reading-Anon': 'secret' },
    });
    assert.equal(canonical, 'legacy');
    assert.deepEqual(calls, [[
      '/api/reading/test/attempts/a%2F1/renderer-affinity',
      { renderer_affinity: 'next' },
      { 'X-Reading-Anon': 'secret' },
      { noRedirect: true },
    ]]);
    await assert.rejects(
      claimReadingAttemptRenderer({
        api: { postWith: async () => ({ renderer_affinity: 'unknown' }) },
        attemptId: 'a1', renderer: 'next',
      }),
      /invalid-reading-renderer-affinity/,
    );
  });

  test('countdown is anchored to the backend started_at', () => {
    assert.equal(readingRemainingSeconds('2026-08-11T00:00:00Z', 60, Date.parse('2026-08-11T00:10:00Z')), 3000);
    assert.equal(readingRemainingSeconds('2026-08-11T00:00:00Z', 1, Date.parse('2026-08-11T00:02:00Z')), 0);
    assert.throws(() => readingRemainingSeconds('bad', 60), /invalid-reading-start-time/);
  });

  test('corrects devices ten minutes slow or 61 minutes fast using the request midpoint', () => {
    const startedAt = '2026-08-11T00:00:00Z';
    const serverNow = '2026-08-11T00:10:00Z';
    for (const deviceSkew of [-10 * 60_000, 61 * 60_000]) {
      const deviceMidpoint = Date.parse(serverNow) + deviceSkew;
      const sentAt = deviceMidpoint - 1000;
      const receivedAt = deviceMidpoint + 1000;
      const offset = clockOffsetMs(serverNow, sentAt, receivedAt);
      assert.equal(offset, -deviceSkew);
      assert.equal(readingRemainingSeconds(startedAt, 60, receivedAt, offset), 2999);
    }
  });

  test('keeps the last finite offset when the timestamp or round trip is invalid', () => {
    const serverNow = '2026-08-11T00:10:00Z';
    const now = Date.parse(serverNow);
    for (const invalid of [
      undefined, '', 'garbage', '0', '2026', '2026-08-11',
      '2026-02-30T00:00:00Z', '2026-13-01T00:00:00Z',
      '2026-08-11T24:00:00Z', '2026-08-11T00:60:00Z', '2026-08-11T00:00:60Z',
      '2026-08-11T00:00:00+24:00', '2026-08-11T00:00:00-00:60',
    ]) {
      assert.equal(hasUsableClockSample(invalid, now, now), false);
      assert.equal(clockOffsetMs(invalid, now, now, 600_000), 600_000);
      assert.equal(clockOffsetMs(invalid, now, now, NaN), 0);
    }
    for (const [sentAt, receivedAt] of [[now, now + 5001], [now, now - 1], [NaN, now], [now, Infinity]]) {
      assert.equal(hasUsableClockSample(serverNow, sentAt, receivedAt), false);
      assert.equal(clockOffsetMs(serverNow, sentAt, receivedAt, 600_000), 600_000);
    }
    assert.equal(hasUsableClockSample(serverNow, now, now + 5000), true);
    assert.equal(hasUsableClockSample('2024-02-29T00:00:00.123456+07:00', now, now), true);
    assert.equal(readingRemainingSeconds(serverNow, 60, now, Infinity), 3600);
  });

  test('ignores offsets below two seconds and accepts samples on both thresholds', () => {
    const serverNow = '2026-08-11T00:10:00Z';
    const now = Date.parse(serverNow);
    assert.equal(clockOffsetMs(serverNow, now - 1999, now - 1999, 600_000), 0);
    assert.equal(clockOffsetMs(serverNow, now + 1999, now + 1999, 600_000), 0);
    assert.equal(clockOffsetMs(serverNow, now - 4500, now + 500, 600_000), 2000);
  });

  test('groups consecutive question types and keeps authored word-limit instructions', () => {
    const questions = [
      { q_num: 1, question_type: 'summary_completion', payload: { word_limit: 'ONE WORD ONLY' } },
      { q_num: 2, question_type: 'summary_completion' },
      { q_num: 3, question_type: 'mcq_single', payload: { options: ['A', 'B', 'C'] } },
    ];
    const runs = consecutiveReadingQuestionRuns(questions);
    assert.deepEqual(runs.map((run) => run.map((q) => q.q_num)), [[1, 2], [3]]);
    assert.match(readingQuestionInstruction(runs[0], 1), /Questions 1–2:.*ONE WORD ONLY/);
    assert.match(readingQuestionInstruction(runs[1], 1), /A, B or C/);
  });

  test('splits and identifies Cambridge choose-TWO rows without merging ordinary MCQs', () => {
    const options = [
      { label: 'A', text: 'Alpha' }, { label: 'B', text: 'Beta' }, { label: 'C', text: 'Gamma' },
    ];
    const questions = [
      { q_num: 20, question_type: 'mcq_single', prompt: 'Choose one.', payload: { options } },
      { q_num: 21, question_type: 'mcq_single', prompt: 'Which TWO statements are made?', payload: { options } },
      { q_num: 22, question_type: 'mcq_single', prompt: 'Which TWO statements are made?', payload: { options } },
      { q_num: 23, question_type: 'mcq_single', prompt: 'Choose another one.', payload: { options } },
    ];
    const runs = readingDisplayQuestionRuns(questions);
    assert.deepEqual(runs.map((run) => run.map((q) => q.q_num)), [[20], [21, 22], [23]]);
    assert.equal(groupedReadingMcqChoiceCount(runs[1]), 2);
    assert.match(readingQuestionInstruction(runs[1], 2), /Questions 21–22: Choose TWO letters/);
    assert.equal(groupedReadingMcqChoiceCount([questions[0], questions[3]]), 0);
  });

  test('separates adjacent answer rubrics without orphaning a shared summary template', () => {
    const questions = [
      { q_num: 10, question_type: 'short_answer', payload: { instruction: 'Choose ONE WORD from the passage.', word_limit: 'ONE WORD' } },
      { q_num: 11, question_type: 'short_answer', payload: { instruction: 'Choose ONE WORD AND/OR A NUMBER from the passage.', word_limit: 'ONE WORD AND/OR A NUMBER' } },
      { q_num: 12, question_type: 'short_answer', payload: { instruction: 'Choose NO MORE THAN TWO WORDS from the passage.', word_limit: 'NO MORE THAN TWO WORDS' } },
      { q_num: 36, question_type: 'summary_completion', payload: { instruction: 'Complete the summary.', word_limit: 'ONE WORD', template: { summary_text: '{{36}} and {{37}}' } } },
      { q_num: 37, question_type: 'summary_completion', payload: {} },
    ];
    const runs = readingDisplayQuestionRuns(questions);
    assert.deepEqual(runs.map(run => run.map(question => question.q_num)), [[10], [11], [12], [36, 37]]);
    assert.match(readingQuestionInstruction(runs[1]), /ONE WORD AND\/OR A NUMBER/);
    assert.match(readingQuestionInstruction(runs[2]), /NO MORE THAN TWO WORDS/);
    assert.equal(runs[3][0].payload.template.summary_text, '{{36}} and {{37}}');
  });

  test('preserves source-authored instructions, paragraph limits and explicit reuse wording', () => {
    const instruction = 'Reading Passage 2 has nine paragraphs, A-I. Which paragraph contains the following information? NB You may use any letter more than once.';
    const run = [14, 15].map((q_num) => ({ q_num, question_type: 'matching_information', payload: { instruction: `  ${instruction}  ` } }));
    assert.equal(readingQuestionInstruction(run, 2), `Questions 14–15: ${instruction}`);
    run[0].payload.instruction = `Questions 14-15\n${instruction}`;
    assert.equal(readingQuestionInstruction(run, 2), `Questions 14-15\n${instruction}`);
  });

  test('retains existing generated rubrics when authored instructions are empty or not text', () => {
    for (const instruction of [undefined, null, {}, 123, '  ']) {
      assert.equal(readingQuestionInstruction([{ q_num: 1, question_type: 'sentence_completion', payload: { instruction, word_limit: 'ONE WORD ONLY' } }], 1),
        'Questions 1: Complete the sentences below. Choose ONE WORD ONLY from the passage for each answer.');
    }
  });

  test('builds a capability-safe review URL with an allowlisted origin', () => {
    assert.equal(
      readingReviewHref('attempt 1', { anonId: 'anon/token', from: 'mini' }),
      '/reading/review?attempt_id=attempt+1&anon=anon%2Ftoken&from=mini',
    );
    assert.equal(readingReviewHref('a1', { from: 'my-class' }), '/reading/review?attempt_id=a1&from=my-class');
    assert.equal(readingReviewHref('a1', { classItem: 'ci-1' }), '/reading/review?attempt_id=a1&from=my-class&class_item=ci-1');
    assert.equal(readingReviewHref('a1', { from: 'mock', sittingId: 's1', classItem: 'ci-1' }), '/reading/review?attempt_id=a1&from=mock&sitting=s1&class_item=ci-1');
    assert.equal(readingReviewHref('a1', { from: 'mini', classItem: 'ci-1' }), '/reading/review?attempt_id=a1&from=mini&class_item=ci-1');
    assert.equal(readingReviewHref('a1', { from: 'full', classItem: 'ci-1' }), '/reading/review?attempt_id=a1&from=full&class_item=ci-1');
    assert.equal(readingReviewHref('a1', { from: 'https://evil.test', classItem: 'ci-1' }), '/reading/review?attempt_id=a1&from=my-class&class_item=ci-1');
    assert.equal(readingReviewHref('a1', { from: 'https://evil.test' }), '/reading/review?attempt_id=a1&from=full');
    assert.equal(readingReviewHref('a1', { from: 'mock', sittingId: 's1' }), '/reading/review?attempt_id=a1&from=mock&sitting=s1');
    assert.equal(readingLibraryHref('mini'), '/reading/mini-test');
    assert.equal(readingLibraryHref('mock', 's/1'), '/tests/mock/result?sitting=s%2F1');
    assert.equal(readingLibraryHref('https://evil.test'), '/reading/test');
  });

  test('retries transient HTTP back-pressure but not validation failures', () => {
    for (const status of [408, 425, 429, 500, 503]) assert.equal(isRetriableReadingSave({ status }), true);
    assert.equal(isRetriableReadingSave(new TypeError('network')), true);
    for (const status of [400, 401, 403, 409, 422]) assert.equal(isRetriableReadingSave({ status }), false);
  });

  test('debounces a save and persists the latest value only', async () => {
    const timers = [];
    const writes = [];
    const coordinator = createReadingSaveCoordinator({
      save: async (qNum, value) => writes.push([qNum, value]),
      setTimer: (callback) => { timers.push(callback); return callbacksId(callback); },
      clearTimer: () => {},
    });
    coordinator.update(1, 'old');
    coordinator.update(1, 'new');
    await timers.at(-1)();
    assert.deepEqual(writes, [[1, 'new']]);
    coordinator.dispose();
  });

  test('a stale response cannot clear the failed state of a newer edit', async () => {
    const timers = [];
    const resolvers = [];
    const coordinator = createReadingSaveCoordinator({
      save: (_qNum, value) => new Promise((resolve, reject) => resolvers.push({ value, resolve, reject })),
      debounceMs: 0,
      retryDelays: [],
      setTimer: (callback) => { timers.push(callback); return callbacksId(callback); },
      clearTimer: () => {},
    });
    coordinator.update(1, 'old');
    void timers.shift()();
    await Promise.resolve();
    coordinator.update(1, 'new');
    void timers.shift()();
    await Promise.resolve();
    resolvers.find((item) => item.value === 'new').reject(Object.assign(new Error('bad'), { status: 422 }));
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(coordinator.snapshot().get(1), 'failed');
    resolvers.find((item) => item.value === 'old').resolve({ ok: true });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(coordinator.snapshot().get(1), 'failed');
    coordinator.dispose();
  });

  test('a queued answer survives a reload and is retried with the learner\'s value, not the server\'s (EXAMREAD-0067 FR-015)', async () => {
    const writes = [];
    let failing = true;
    const coordinator = createReadingSaveCoordinator({
      save: async (qNum, value) => { writes.push([qNum, value]); if (failing) throw Object.assign(new Error('bad'), { status: 422 }); },
      debounceMs: 0, retryDelays: [], setTimer: (cb) => { setImmediate(cb); return 1; }, clearTimer: () => {},
    });
    coordinator.update(1, 'mine');
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(coordinator.snapshot().get(1), 'failed');
    // What the player does on regaining the write right: reconcile, never re-seed.
    const { answers, keep, discard } = reconcileReadingReload({
      server: new Map([[1, 'Smith']]), base: new Map([[1, 'Smith']]), pending: coordinator.snapshot().keys(), local: new Map([[1, 'mine']]),
    });
    assert.equal(answers.get(1), 'mine');
    assert.deepEqual([keep, discard], [[1], []]);
    failing = false;
    coordinator.retryFailed();
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(writes.at(-1), [1, 'mine']);
    assert.equal(coordinator.snapshot().size, 0);
    coordinator.dispose();
  });

  test('a queued answer is dropped, not sent, when another tab changed the question meanwhile', async () => {
    const writes = [];
    const coordinator = createReadingSaveCoordinator({ save: async (qNum, value) => writes.push([qNum, value]), debounceMs: 60_000 });
    coordinator.update(2, 'mine');
    const { answers, keep, discard } = reconcileReadingReload({
      server: new Map([[2, 'theirs']]), base: new Map([[2, 'old']]), pending: coordinator.snapshot().keys(), local: new Map([[2, 'mine']]),
    });
    assert.equal(answers.get(2), 'theirs');
    assert.deepEqual([keep, discard], [[], [2]]);
    for (const qNum of discard) coordinator.discard(qNum);
    assert.equal(coordinator.snapshot().size, 0);
    await coordinator.flush();
    assert.deepEqual(writes, []);
    coordinator.dispose();
  });

  test('flush sends values still inside the debounce window', async () => {
    const writes = [];
    const coordinator = createReadingSaveCoordinator({
      save: async (qNum, value, options) => writes.push([qNum, value, options.keepalive]),
      setTimer: () => 1,
      clearTimer: () => {},
    });
    coordinator.update(3, 'answer');
    await coordinator.flush({ keepalive: true });
    await Promise.resolve();
    assert.deepEqual(writes, [[3, 'answer', true]]);
    coordinator.dispose();
  });

  test('flush awaits an in-flight save without sending the same value twice', async () => {
    const timers = [];
    const writes = [];
    let release;
    const coordinator = createReadingSaveCoordinator({
      save: (qNum, value) => new Promise((resolve) => {
        writes.push([qNum, value]);
        release = resolve;
      }),
      setTimer: (callback) => { timers.push(callback); return callbacksId(callback); },
      clearTimer: () => {},
    });
    coordinator.update(4, 'current');
    timers.shift()();
    await Promise.resolve();
    const flushing = coordinator.flush();
    assert.deepEqual(writes, [[4, 'current']]);
    release({ ok: true });
    await flushing;
    assert.deepEqual(writes, [[4, 'current']]);
    coordinator.dispose();
  });

  test('keepalive flush re-sends an in-flight save before unload', async () => {
    const timers = [];
    const writes = [];
    let releaseFirst;
    const coordinator = createReadingSaveCoordinator({
      save: (qNum, value, options) => {
        writes.push([qNum, value, options.keepalive]);
        if (writes.length === 1) {
          return new Promise((resolve) => { releaseFirst = resolve; });
        }
        return Promise.resolve({ ok: true });
      },
      setTimer: (callback) => { timers.push(callback); return callbacksId(callback); },
      clearTimer: () => {},
    });
    coordinator.update(4, 'latest before navigation');
    timers.shift()();
    await Promise.resolve();
    await coordinator.flush({ keepalive: true });
    await Promise.resolve();
    assert.deepEqual(writes, [
      [4, 'latest before navigation', false],
      [4, 'latest before navigation', true],
    ]);
    releaseFirst({ ok: true });
    await new Promise((resolve) => setImmediate(resolve));
    coordinator.dispose();
  });

  test('retryFailed resends a terminally failed answer', async () => {
    const timers = [];
    let writes = 0;
    const coordinator = createReadingSaveCoordinator({
      save: async () => {
        writes += 1;
        if (writes === 1) throw Object.assign(new Error('invalid'), { status: 422 });
        return { ok: true };
      },
      setTimer: (callback) => { timers.push(callback); return callbacksId(callback); },
      clearTimer: () => {},
    });
    coordinator.update(5, 'answer');
    timers.shift()();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(coordinator.snapshot().get(5), 'failed');
    coordinator.retryFailed();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(writes, 2);
    assert.equal(coordinator.snapshot().has(5), false);
    coordinator.dispose();
  });

  test('drains a delayed older save and re-confirms latest value when a newer edit finishes first', async () => {
    const timers = [];
    const writes = [];
    let releaseFirst;
    const coordinator = createReadingSaveCoordinator({
      save: (qNum, value) => {
        writes.push([qNum, value]);
        if (writes.length === 1) {
          return new Promise((resolve) => { releaseFirst = resolve; });
        }
        return Promise.resolve({ ok: true });
      },
      debounceMs: 0,
      setTimer: (callback) => { timers.push(callback); return callbacksId(callback); },
      clearTimer: () => {},
    });

    coordinator.update(1, 'first');
    void timers.shift()();
    await Promise.resolve();
    assert.deepEqual(writes, [[1, 'first']]);

    coordinator.update(1, 'second');
    await timers.shift()();
    await new Promise((resolve) => setImmediate(resolve));
    // Older 'first' write is still in flight, so question 1 stays pending until drained & re-confirmed.
    assert.equal(coordinator.snapshot().get(1), 'pending');

    let flushed = false;
    const flushing = coordinator.flush().then((ok) => {
      flushed = ok;
      return ok;
    });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(flushed, false);

    releaseFirst({ ok: true });
    const ok = await flushing;
    assert.equal(ok, true);
    assert.equal(flushed, true);
    assert.equal(coordinator.snapshot().size, 0);
    assert.deepEqual(writes.at(-1), [1, 'second']);
    coordinator.dispose();
  });
});

describe('native Reading exam route contract', () => {
  const page = read('frontend/app/(authed-reading-player)/reading/exam/session/reading-exam-session.tsx');
  const layout = read('frontend/app/(authed-reading-player)/layout.tsx');

  test('stable Next route owns fresh admission after the core cutover', () => {
    const policy = CORE_PLAYER_AFFINITY_POLICY.surfaces.reading_exam;
    assert.equal(policy.next.path, '/reading/exam/session');
    assert.equal(policy.next.route_ready, true);
    assert.equal(policy.admit_new, 'next');
  });

  test('React owns the player and never boots the legacy reading-exam script', () => {
    assert.doesNotMatch(layout, /reading-exam\.js/);
    assert.match(page, /export function ReadingExamSession/);
    assert.match(page, /useState<ExamPhase>/);
  });

  test('uses the canonical boot, start, autosave and submit endpoints', () => {
    assert.match(page, /\/api\/reading\/test\/share\/\$\{encodeURIComponent\(params\.share\)\}\/boot/);
    assert.match(page, /\/api\/reading\/test\/\$\{encodeURIComponent\(params\.testId!\)\}\/boot/);
    assert.match(page, /\/api\/reading\/test\/attempts\/\$\{encodeURIComponent\(attempt\.attempt_id\)\}\/answers/);
    assert.match(page, /\/api\/reading\/test\/attempts\/\$\{encodeURIComponent\(attempt\.attempt_id\)\}\/submit/);
    assert.match(page, /claimReadingAttemptRenderer/);
    assert.match(page, /READING_RENDERER_AFFINITY_PROTOCOL/);
    assert.equal(READING_RENDERER_AFFINITY_PROTOCOL.renderer_affinity_protocol, 'claim-v1');
    assert.match(page, /\[\.\.\.answersRef\.current\]\.map/);
  });

  test('admin preview reuses the player without creating an attempt', () => {
    assert.match(page, /\/admin\/reading\/content\/tests\/\$\{encodeURIComponent\(params\.testId!\)\}/);
    assert.match(page, /normalizeReadingBoot\(\{ test: adminTest, in_progress: null \}/);
    assert.match(page, /Admin preview/);
  });

  test('legacy and Next players claim before entering and redirect on mismatch', () => {
    const legacy = read('frontend/public/js/reading-exam.js');
    assert.match(legacy, /renderer_affinity_protocol: 'claim-v1'/);
    assert.match(legacy, /renderer_affinity: 'legacy'/);
    assert.match(legacy, /window\.location\.replace\(_stableReadingPlayerHref\(canonical\)\)/);
    assert.match(page, /renderer: 'next'/);
    assert.match(page, /window\.location\.replace\(corePlayerUrl\('reading_exam', canonical/);
  });

  test('preserves anonymous capability, password and mock-sitting boundaries', () => {
    assert.match(page, /'X-Reading-Anon'/);
    assert.match(page, /'X-Reading-Password'/);
    assert.match(page, /MockHook\.attach\('reading', nextAttempt\.attempt_id\)/);
    assert.match(page, /hook\?\.isSealedResponse/);
  });

  test('renders shared completion templates by display run instead of placeholder cards', () => {
    assert.match(page, /readingDisplayQuestionRuns\(questions\)/);
    assert.match(page, /function FlowingCompletionRun/);
    assert.match(page, /template\?\.summary_text/);
    assert.match(page, /function DiagramImageRun/);
    assert.match(page, /readingQuestionInstruction\(run, part\)/);
  });

  test('preserves the interaction model of each Reading question type', () => {
    assert.match(page, /choices\.map\(\(choice\) => <label className="exam-q__option exam-q__option--claim"/);
    assert.match(page, /type="radio" name=\{`q-\$\{question\.q_num\}`\}/);
    assert.match(page, /function MatchingMatrixRun/);
    assert.match(page, /type === 'matching_features'/);
    assert.match(page, /type === 'matching_headings' \? 'headings'/);
    assert.match(page, /type === 'matching_sentence_endings' \? 'endings'/);
    assert.match(page, /className=\{`exam-\$\{family\}-box`\}/);
  });

  test('ships computer-test navigation, resizable panes and selection highlighting', () => {
    assert.match(page, /exam-palette__group/);
    assert.match(page, /is-current/);
    assert.match(page, /aria-valuemin=\{30\}/);
    assert.match(page, /setPointerCapture/);
    assert.match(page, /\['ArrowLeft', 'ArrowRight', 'Home', 'End'\]/);
    assert.match(page, /CSS as any\)\.highlights/);
    assert.match(page, /> Review<\/label>/);
  });

  test('uses a Safari 15-safe testing-state hook for the four-row exam grid', () => {
    const css = read('frontend/public/css/reading-exam-next.css');
    assert.doesNotMatch(css, /:has\(/);
    assert.match(css, /\.reading-next-player-page\.reading-next-testing/);
    assert.match(page, /document\.body\.classList\.toggle\('reading-next-testing', testing\)/);
  });

  test('renders string options once and reserves prefixes for labeled objects', () => {
    assert.match(page, /function optionPrefix\(option: Option\)/);
    assert.match(page, /if \(typeof option === 'string'\) return '';/);
    assert.match(page, /prefix \? <span className="exam-q__option-prefix">\{prefix\}<\/span> : null/);
    assert.match(page, /prefix \? <strong className=\{`exam-\$\{family\}-box__roman`\}>\{prefix\}<\/strong> : null/);
  });

  test('hands completion off from a scannable result summary to protected review detail', () => {
    assert.match(layout, /exam-result-next\.css/);
    assert.match(page, /READING · HOÀN THÀNH/);
    assert.match(page, /exam-result-question-map/);
    assert.match(page, /So sánh bài đọc, đáp án và giải thích/);
    assert.doesNotMatch(page, /<td>\{row\.expected/);
  });
});

function callbacksId(callback) {
  return callback;
}
