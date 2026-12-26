import { describe, test } from 'node:test';
import assert from 'node:assert/strict';

import {
  correctAnswerText,
  displayItemKey,
  displayPointLabel,
  normalizeQuizBank,
  normalizeQuizQuery,
  quizAreaModel,
  quizCorrectedBankHref,
  quizCounterText,
  quizMasteryRuleText,
  quizCourseLessonId,
  quizEndPayload,
  quizResultModel,
  quizReturnTo,
  quizStartBody,
  resolveQuizBank,
  MISSING_QUIZ_MESSAGE,
  safeInternalReturnTo,
  safeQuizLink,
  shuffledAnswerIndices,
  stripAudioToken,
  validQuizEnd,
} from '../lib/quiz-player-model.mjs';
import { QuizProgressOutbox } from '../lib/quiz-progress-outbox.mjs';

describe('native Quiz player model', () => {
  test('query identity is scalar and duplicate values fail closed', () => {
    assert.deepEqual(normalizeQuizQuery('bank=b1&skill_area=vocab'), {
      bank: 'b1', skillArea: 'vocab', topicId: null,
    });
    assert.throws(() => normalizeQuizQuery('bank=a&bank=b'), /duplicate-query:bank/);
  });

  test('bank resolution preserves explicit, one-bank, picker and empty contracts', () => {
    assert.deepEqual(resolveQuizBank({ bank: 'b1' }, null), { kind: 'bank', bankId: 'b1' });
    assert.deepEqual(resolveQuizBank({ skillArea: 'vocab' }, [{ id: 'b2' }]), { kind: 'bank', bankId: 'b2' });
    assert.equal(resolveQuizBank({ skillArea: 'vocab' }, [{ id: 'a' }, { id: 'b' }]).kind, 'redirect');
    assert.equal(resolveQuizBank({ skillArea: 'vocab', topicId: 'missing' }, []).kind, 'redirect');
    assert.equal(resolveQuizBank({ skillArea: 'vocab' }, []).kind, 'error');
  });

  test('U-16: a link with neither bank nor skill_area is a non-retryable link error, resolved without the bank list', () => {
    const missing = resolveQuizBank(normalizeQuizQuery(''), null);
    assert.equal(missing.kind, 'error');
    assert.equal(missing.retryable, false);
    assert.equal(missing.message, MISSING_QUIZ_MESSAGE);
    assert.doesNotMatch(missing.message, /tham số|bank/);
    assert.notEqual(resolveQuizBank({ skillArea: 'vocab' }, []).retryable, false);
  });

  test('bank and link normalization fail closed', () => {
    assert.equal(normalizeQuizBank({ bank: {}, questions: [] }), null);
    assert.equal(normalizeQuizBank({ bank: {}, questions: [{ qid: 'q1' }] }), null);
    assert.equal(normalizeQuizBank({ bank: {}, questions: [{ qid: 'q1', item_key: 'word', input: 'choice' }] }).questions.length, 1);
    assert.equal(normalizeQuizBank({ bank: {}, questions: [{ qid: 'q1', item_key: 'word', input: 'match' }] }), null);
    assert.equal(safeQuizLink('javascript:alert(1)'), null);
    assert.equal(safeQuizLink('/\\evil.example/path'), null);
    assert.equal(safeQuizLink('/grammar/articles'), '/grammar/articles');
    assert.equal(safeQuizLink('https://example.com/a'), 'https://example.com/a');
  });

  test('copy, answer and result models preserve grammar and canonical totals', () => {
    assert.equal(quizAreaModel({ bank: { skill_area: 'grammar' } }).backHref, '/grammar');
    assert.equal(quizAreaModel({ bank: { skill_area: 'grammar' } }).lessonBackHref, null);
    assert.equal(safeInternalReturnTo('/course/learn/C1/B02'), '/course/learn/C1/B02');
    assert.equal(safeInternalReturnTo('/grammar/verbs/tenses?from=learning'), '/grammar/verbs/tenses?from=learning');
    assert.equal(safeInternalReturnTo('https://evil.example/a'), null);
    assert.equal(safeInternalReturnTo('//evil.example/a'), null);
    assert.equal(safeInternalReturnTo('/\\evil.example/a'), null);
    assert.equal(safeInternalReturnTo('/..//evil.example/a'), null);
    assert.equal(safeInternalReturnTo('/%2e%2e//evil.example/a'), null);
    assert.equal(quizReturnTo('bank=b1&return_to=%2Fcourse%2Flearn%2FC1%2FB02'), '/course/learn/C1/B02');
    assert.equal(quizReturnTo('bank=b1&return_to=%2Fa&return_to=%2Fb'), null);
    assert.equal(quizAreaModel({ bank: { skill_area: 'vocab' } }, '/course/learn/C1/B02').lessonBackHref, '/course/learn/C1/B02');
    assert.equal(quizAreaModel({ bank: { skill_area: 'vocab' } }, '/course/learn/C1/B02').lessonBackLabel, 'Về bài giảng');
    assert.equal(quizAreaModel({ bank: { skill_area: 'grammar' } }, '/grammar/verbs/tenses').lessonBackHref, '/grammar/verbs/tenses');
    assert.equal(quizAreaModel({ bank: { skill_area: 'grammar' } }, '/grammar/verbs/tenses').lessonBackLabel, 'Về bài vừa đọc');
    assert.equal(quizCorrectedBankHref('b2', '/course/learn/C1/B02'), '/quiz?bank=b2&return_to=%2Fcourse%2Flearn%2FC1%2FB02');
    assert.equal(quizCorrectedBankHref('b2', '/course/learn/C1/B02?tab=quiz'), '/quiz?bank=b2&return_to=%2Fcourse%2Flearn%2FC1%2FB02%3Ftab%3Dquiz');
    assert.equal(quizCorrectedBankHref('b2', null), '/quiz?bank=b2');
    assert.equal(quizCorrectedBankHref('b2', 'https://evil.example/a'), '/quiz?bank=b2');
    assert.equal(quizCorrectedBankHref('b2', '//evil.example/a'), '/quiz?bank=b2');
    assert.equal(stripAudioToken('Choose **{{audio}}** now'), 'Choose now');
    assert.equal(correctAnswerText({ input: 'boolean', answer: 1 }), 'Đúng');
    assert.deepEqual(quizResultModel({ total_questions: 3, total_correct: 2, total_wrong: 1 }, 61.4, false), {
      durationSeconds: 61,
      totalQuestions: 3,
      totalCorrect: 2,
      totalWrong: 1,
      mastered: 0,
      total: 0,
      accuracy: 67,
      carriedKeys: [],
      hardest: null,
      saved: false,
    });
    assert.equal(quizEndPayload({ total_questions: 1 }, 5, false).ended_by, 'paused');
    const validLessonUuid = '22222222-0000-0000-0000-000000000001';
    assert.equal(quizCourseLessonId(`bank=b1&course_lesson_id=${validLessonUuid}`), validLessonUuid);
    assert.equal(quizCourseLessonId('bank=b1&course_lesson_id=not-uuid'), null);
    assert.equal(quizStartBody({ bank: { id: 'b1' }, managed: null }, false, validLessonUuid).course_lesson_id, validLessonUuid);
    assert.equal('course_lesson_id' in quizStartBody({ bank: { id: 'b1' }, managed: null }, true, validLessonUuid), false);
    assert.equal('course_lesson_id' in quizStartBody({ bank: { id: 'b1' }, managed: { revision: 'a'.repeat(64), requiresAck: false } }, true, validLessonUuid), false);
    assert.equal('course_lesson_id' in quizStartBody({ bank: { id: 'b1' }, managed: null }, false, null), false);
    assert.equal('course_lesson_id' in quizEndPayload({ total_questions: 2 }, 5, true), false);
    assert.equal(validQuizEnd(undefined, 's1', { managed: null }, 'completed'), false);
    assert.equal(validQuizEnd({}, 's1', { managed: null }, 'completed'), false);
    assert.equal(validQuizEnd({ id: 's1', ended_by: 'paused' }, 's1', { managed: null }, 'completed'), false);
    assert.equal(validQuizEnd({ id: 's1', ended_by: 'time_cap' }, 's1', { managed: null }, 'completed'), false);
    assert.equal(validQuizEnd({ id: 's1', ended_by: 'completed' }, 's1', { managed: null }, 'completed'), true);
  });

  test('answer permutation is deterministic without changing original indices', () => {
    const first = shuffledAnswerIndices(6, 'session:q1');
    assert.deepEqual(first, shuffledAnswerIndices(6, 'session:q1'));
    assert.deepEqual([...first].sort((a, b) => a - b), [0, 1, 2, 3, 4, 5]);
  });
});

describe('Quiz progress outbox', () => {
  test('serializes writes, retains failed chunks and removes only acknowledged rows', async () => {
    const batches = [
      { attempts: [{ client_id: 'a1' }], word_stats: [{ item_key: 'one', status: 'testing' }] },
      { attempts: [{ client_id: 'a2' }], word_stats: [{ item_key: 'one', status: 'mastered' }] },
      { attempts: [], word_stats: [] },
      { attempts: [], word_stats: [] },
    ];
    const payloads = [];
    let calls = 0;
    const outbox = new QuizProgressOutbox({
      sessionId: 'session-1',
      engine: { drainBatch: () => batches.shift() || { attempts: [], word_stats: [] } },
      api: { post: async (_path, body) => { payloads.push(body); calls += 1; if (calls === 1) throw new Error('offline'); } },
    });
    assert.equal(await outbox.flush(true), false);
    assert.equal(await outbox.flush(true), true);
    assert.deepEqual(payloads[1].attempts.map((row) => row.client_id), ['a1', 'a2']);
    assert.equal(payloads[1].word_stats[0].status, 'mastered');
    assert.equal(outbox.keepalivePayload(), null);
  });

  test('review mode drains engine but never persists or emits keepalive data', async () => {
    let posts = 0;
    let drains = 0;
    const outbox = new QuizProgressOutbox({
      sessionId: 'session-1', review: true,
      engine: { drainBatch: () => { drains += 1; return { attempts: [{ client_id: 'x' }], word_stats: [] }; } },
      api: { post: async () => { posts += 1; } },
    });
    assert.equal(await outbox.flush(true), true);
    assert.equal(outbox.keepalivePayload(), null);
    assert.ok(drains >= 1);
    assert.equal(posts, 0);
  });
});

// EXAMDRILL-0073 FR-008, FR-011.
describe('Quick Check in the practice room: counter and labels', () => {
  const grammarBank = (meta = {}) => ({
    bank: { id: 'g1', skill_area: 'grammar', meta },
    questions: [
      { qid: 'a1', item_key: 'present-perfect-vs-past-simple' },
      { qid: 'a2', item_key: 'present-perfect-vs-past-simple' },
      { qid: 'b1', item_key: 'since-for' },
    ],
  });

  test('a grammar point shows the bank name when it has one, else "Điểm ngữ pháp N", never the key', () => {
    assert.equal(displayPointLabel(grammarBank(), 'since-for'), 'Điểm ngữ pháp 2');
    assert.equal(displayPointLabel(grammarBank(), 'present-perfect-vs-past-simple'), 'Điểm ngữ pháp 1');
    assert.equal(displayPointLabel(grammarBank(), 'unknown-key'), 'Điểm ngữ pháp');
    assert.equal(displayPointLabel(grammarBank({ item_labels: { 'since-for': 'Since và for' } }), 'since-for'), 'Since và for');
    assert.equal(displayPointLabel(grammarBank({ point_labels: { 'since-for': { title: 'Since / for' } } }), 'since-for'), 'Since / for');
    assert.equal(displayPointLabel(grammarBank({ item_labels: { 'since-for': '  ' } }), 'since-for'), 'Điểm ngữ pháp 2');
    assert.equal(displayPointLabel(grammarBank({ item_labels: {} }), 'constructor'), 'Điểm ngữ pháp');
    // The old branch still renders the key as before.
    assert.equal(displayItemKey('since-for', true), 'since for');
  });

  test('a vocabulary key is the word itself and stays', () => {
    const bank = { bank: { id: 'v1', skill_area: 'vocab' }, questions: [{ qid: 'q', item_key: 'resilient' }] };
    assert.equal(displayPointLabel(bank, 'resilient'), 'resilient');
  });

  test('the counter says "Câu N" with the mastery count and never "trên M"', () => {
    assert.equal(quizCounterText(5, { mastered: 3, total: 10 }, false), 'Câu 5 · Đã thuộc 3/10');
    assert.equal(quizCounterText(2, { mastered: 0, total: 4 }, true), 'Câu 2 · Đã nắm 0/4');
    assert.equal(quizCounterText(0, { mastered: 0, total: 4 }, false), 'Câu 1 · Đã thuộc 0/4');
    assert.doesNotMatch(quizCounterText(7, { mastered: 1, total: 4 }, false), /trên/);
  });

  test('the mastery rule in words follows the settings of the bank', () => {
    assert.equal(quizMasteryRuleText({ bank: {} }, false), 'Trả lời đúng mỗi từ ở nhiều dạng câu (có ít nhất 1 câu tự gõ) để được tính là thuộc. Bài sẽ tự lặp lại từ bạn còn sai.');
    assert.match(quizMasteryRuleText({ bank: { meta: { require_production_to_master: false } } }, true), /^Trả lời đúng mỗi điểm ngữ pháp ở nhiều dạng câu để được tính là nắm\. Bài sẽ tự lặp lại điểm/);
    assert.match(quizMasteryRuleText({ meta: { require_distinct_skill: false, require_production_to_master: false } }, false), /^Trả lời đúng mỗi từ nhiều lần để/);
    assert.match(quizMasteryRuleText({ meta: { correct_to_master: 1, require_production_to_master: false } }, false), /^Trả lời đúng mỗi từ để/);
  });
});
