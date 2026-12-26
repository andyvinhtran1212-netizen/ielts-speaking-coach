/**
 * Mục 776 (D-968): course-runner.js server-defined option order, retake gating,
 * and backward/forward skew compatibility.
 */
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';

import { createRunner, retakeClone, runClone } from '../js/course-runner.js';

function makeRng(values) {
  let i = 0;
  return () => values[i++ % values.length];
}

function makeQuestion(over = {}) {
  return {
    qid: 'Q1',
    type: 'mcq',
    subtype: 'A1',
    skill: 'CORE',
    item_key: 'axis-1',
    prompt: 'Pick one',
    options: ['alpha', 'beta', 'gamma', 'delta'],
    answer: 1,
    explain: 'Because beta.',
    why_wrong: { 0: 'trap alpha', 2: 'trap gamma', 3: 'trap delta' },
    points: 1,
    ...over,
  };
}

function makeMemoryStore() {
  const map = new Map();
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => { map.set(k, String(v)); },
    removeItem: (k) => { map.delete(k); },
  };
}

describe('runClone', () => {
  test('applies a valid option_order permutation to options, answer, and why_wrong', () => {
    const q = makeQuestion({ option_order: [2, 0, 3, 1] });
    const out = runClone(q);
    assert.deepEqual(out.options, ['gamma', 'alpha', 'delta', 'beta']);
    assert.equal(out.answer, 3);
    assert.deepEqual(out.why_wrong, { 0: 'trap gamma', 1: 'trap alpha', 2: 'trap delta' });
    assert.deepEqual(out._perm, [2, 0, 3, 1]);
    // Does not mutate source question.
    assert.deepEqual(q.options, ['alpha', 'beta', 'gamma', 'delta']);
    assert.equal(q.answer, 1);
  });

  test('keeps authored order when option_order is missing, null, or invalid', () => {
    for (const bad of [undefined, null, [0, 1], [0, 0, 1, 2], [0, 1, 2, 4], 'bad']) {
      const q = makeQuestion({ option_order: bad });
      const out = runClone(q);
      assert.equal(out, q);
    }
  });
});

describe('retakeClone', () => {
  test('keeps authored order when option_order is null while still consuming rng', () => {
    const seq = [0.2, 0.7, 0.4, 0.9, 0.1];
    const rngNull = makeRng(seq);
    const rngNorm = makeRng(seq);

    const kept = retakeClone(makeQuestion({ option_order: null }), rngNull);
    retakeClone(makeQuestion({ option_order: [0, 1, 2, 3] }), rngNorm);

    assert.deepEqual(kept.options, ['alpha', 'beta', 'gamma', 'delta']);
    assert.equal(kept.answer, 1);
    assert.equal(kept._perm, undefined);
    // Subsequent RNG draw matches identically.
    assert.equal(rngNull(), rngNorm());
  });

  test('still shuffles when option_order is undefined (old server skew)', () => {
    const q = makeQuestion();
    const out = retakeClone(q, makeRng([0.1, 0.3, 0.5, 0.7]));
    assert.ok(Array.isArray(out._perm));
    assert.equal(out.options[out.answer], 'beta');
  });
});

describe('createRunner with server option_order', () => {
  test('submits authored index and remaps withheld server feedback back to display index', async () => {
    const submitted = [];
    const q = makeQuestion({
      option_order: [2, 0, 3, 1],
      answer: undefined,
      explain: undefined,
      why_wrong: undefined,
    });
    const api = {
      async get(path) {
        if (path.endsWith('/course-resume')) {
          return { answered: [], completed: [], session_id: null, stage: 0, item_id: null };
        }
        if (path.startsWith('/api/quiz/banks/')) {
          return {
            bank: { id: 'b1', title: 'Course' },
            mastery: { answers_withheld: true },
            questions: [q],
          };
        }
        return {};
      },
      async post(path, body) {
        if (path === '/api/quiz/sessions') return { id: 's1', stage: 0 };
        if (path === '/api/quiz/sessions/s1/progress') {
          submitted.push(...body.attempts);
          return {
            ok: true,
            attempts: body.attempts.length,
            feedback: body.attempts.map((a) => ({
              client_id: a.client_id,
              qid: a.qid,
              is_correct: a.answer_given === '1',
              answer: 1,
              why_wrong: a.answer_given === '2' ? 'trap gamma' : null,
              explain: 'Because beta.',
            })),
          };
        }
        return {};
      },
    };

    const runner = createRunner({ api, storage: makeMemoryStore(), now: () => 1000 });
    await runner.load('b1');

    // Display index 0 is authored index 2 ("gamma").
    assert.deepEqual(runner.current().options, ['gamma', 'alpha', 'delta', 'beta']);
    const verdict = await runner.answer(0);

    assert.equal(submitted.length, 1);
    assert.equal(submitted[0].answer_given, '2');
    assert.equal(verdict.correct, false);
    assert.equal(verdict.trap, 'trap gamma');
    // Authored key 1 ("beta") is displayed at index 3.
    assert.equal(verdict.answer, 3);
  });

  test('runs unchanged on an old server payload without option_order', async () => {
    const submitted = [];
    const q = makeQuestion();
    const api = {
      async get(path) {
        if (path.endsWith('/course-resume')) {
          return { answered: [], completed: [], session_id: null, stage: 0, item_id: null };
        }
        return { bank: { id: 'b1', title: 'Course' }, mastery: null, questions: [q] };
      },
      async post(path, body) {
        if (path === '/api/quiz/sessions') return { id: 's1', stage: 0 };
        if (path === '/api/quiz/progress') {
          submitted.push(...body.attempts);
          return { ok: true };
        }
        return {};
      },
    };

    const runner = createRunner({ api, storage: makeMemoryStore(), now: () => 1000 });
    await runner.load('b1');

    assert.deepEqual(runner.current().options, ['alpha', 'beta', 'gamma', 'delta']);
    const verdict = await runner.answer(1);
    assert.equal(verdict.correct, true);
    assert.equal(verdict.answer, 1);
  });

  test('resumes an in-progress session when server introduces option_order', async () => {
    const q1 = makeQuestion({ qid: 'Q1', option_order: [2, 0, 3, 1] });
    const q2 = makeQuestion({ qid: 'Q2', option_order: [3, 1, 0, 2] });
    const api = {
      async get(path) {
        if (path.endsWith('/course-resume')) {
          return {
            answered: [{ qid: 'Q1', is_correct: false, answer_given: '2' }],
            completed: [],
            session_id: 's-open',
            stage: 0,
            item_id: null,
          };
        }
        return { bank: { id: 'b1', title: 'Course' }, mastery: null, questions: [q1, q2] };
      },
      async post() { return { ok: true }; },
    };

    const runner = createRunner({ api, storage: makeMemoryStore(), now: () => 1000 });
    await runner.load('b1');
    assert.equal(runner.hasOpenSession, true);
    assert.equal(runner.current().qid, 'Q2');
    assert.deepEqual(runner.current().options, ['delta', 'beta', 'alpha', 'gamma']);
    assert.equal(runner.marks[0], 'wrong');
  });
});
