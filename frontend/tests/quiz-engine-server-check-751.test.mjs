/**
 * Unit tests for Mục 751 T005 (SERVERCHECK-0108 FR-010):
 * - recordAnswer / applyVerdict / discardPending split in quiz-engine.js
 * - zero local grading or premature credit/counter/queue changes
 * - serverCheck mode leaves attemptsBatch empty (server /check is sole writer)
 * - Kho 160 curly apostrophe equivalence in exact text match
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { createEngine, gradeText, normalizeText } from '../public/js/quiz-engine.js';

function keyFreeBank() {
  return {
    meta: { correct_to_master: 1, require_distinct_skill: false, require_production_to_master: false, provisional_on_single_mcq: false },
    questions: [
      { qid: 'q1', item_key: 'alpha', input: 'choice', skill: 'meaning', options: ['A', 'B'], text_match_eligible: false },
      { qid: 'q2', item_key: 'beta', input: 'text', skill: 'production', type: 'gap_text', text_match_eligible: true, answer_word_count: 2 },
    ],
  };
}

describe('quiz-engine server-check split (T005 / FR-010)', () => {
  test('recordAnswer does not mutate counters, credits, queue, or word_stats before applyVerdict', () => {
    const engine = createEngine(keyFreeBank(), { serverCheck: true });
    const first = engine.next();
    assert.equal(first.question.qid, 'q1');

    const pending = engine.recordAnswer(1);
    assert.ok(pending.client_id);
    assert.equal(pending.qid, 'q1');
    assert.equal(pending.answer_given, '1');
    assert.equal(pending.attempt_no, 1);

    // Zero premature mutations before verdict arrives.
    assert.deepEqual(engine.progress(), { mastered: 0, total: 2, remaining: 2 });
    assert.equal(engine.summary().total_questions, 0);
    assert.deepEqual(engine.drainBatch(), { attempts: [], word_stats: [] });

    // Apply wrong verdict -> wrong count increments, word stays in queue.
    const wrongRes = engine.applyVerdict(pending.client_id, {
      is_correct: false,
      corrected: null,
      answer: 0,
      explain: 'A is right',
    });
    assert.equal(wrongRes.correct, false);
    assert.equal(wrongRes.mastered, false);
    assert.equal(engine.summary().total_wrong, 1);
    assert.deepEqual(engine.progress(), { mastered: 0, total: 2, remaining: 2 });
    // serverCheck mode keeps attemptsBatch empty (only dirty word_stats drain).
    const batch = engine.drainBatch();
    assert.deepEqual(batch.attempts, []);
    assert.equal(batch.word_stats.length, 1);
    assert.equal(batch.word_stats[0].wrong_count, 1);

    // Re-applying the same client_id is ignored (already consumed).
    assert.equal(engine.applyVerdict(pending.client_id, { is_correct: true }), null);
  });

  test('applyVerdict masters item from server verdict even without keys in bank', () => {
    const engine = createEngine(keyFreeBank(), { serverCheck: true });
    const item = engine.next();
    const pending = engine.recordAnswer(0);
    const res = engine.applyVerdict(pending.client_id, {
      is_correct: true,
      corrected: null,
      answer: 0,
      explain: 'Correct!',
    });
    assert.equal(res.correct, true);
    assert.equal(res.mastered, true);
    assert.equal(res.item_key, item.item_key);
    assert.deepEqual(engine.progress(), { mastered: 1, total: 2, remaining: 1 });
    assert.equal(engine.summary().total_correct, 1);
  });

  test('discardPending with skip advances past unanswered review question without crediting', () => {
    const engine = createEngine(keyFreeBank(), { serverCheck: true });
    assert.equal(engine.next().question.qid, 'q1');
    const pending = engine.recordAnswer(0);
    assert.equal(engine.discardPending(pending.client_id, { skip: true }), true);
    assert.deepEqual(engine.progress(), { mastered: 0, total: 2, remaining: 1 });
    assert.equal(engine.summary().total_questions, 0);
    assert.equal(engine.next().question.qid, 'q2');
  });

  test('kho 160: curly apostrophe matches straight apostrophe in exact mode', () => {
    assert.equal(normalizeText('don\u2019t'), "don't");
    assert.equal(
      gradeText({ input: 'text', type: 'gap_text', accept: ['don\u2019t'] }, "don't", 'exact').correct,
      true
    );
    assert.equal(
      gradeText({ input: 'text', type: 'gap_text', accept: ["it's fine"] }, 'it\u2019s fine', 'exact').correct,
      true
    );
  });
});
