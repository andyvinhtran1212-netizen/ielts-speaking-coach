import { describe, test } from 'node:test';
import assert from 'node:assert/strict';

import {
  quizProgressChromeTab,
  quizProgressCopy,
  quizProgressMasteredPrefix,
  resolveQuizProgressSkillArea,
} from '../lib/quiz-progress-copy.mjs';

describe('quiz-progress skill_area display mapping (K-D52-S075)', () => {
  test('maps explicit skill_area values and infers single-skill payloads when omitted', () => {
    assert.equal(resolveQuizProgressSkillArea('grammar'), 'grammar');
    assert.equal(resolveQuizProgressSkillArea('VOCAB'), 'vocab');
    assert.equal(resolveQuizProgressSkillArea('course'), 'course');
    assert.equal(resolveQuizProgressSkillArea('', [{ skill_area: 'grammar' }], []), 'grammar');
    assert.equal(resolveQuizProgressSkillArea('', [], [{ skill_area: 'course' }]), 'course');
    assert.equal(
      resolveQuizProgressSkillArea('', [{ skill_area: 'vocab' }], [{ skill_area: 'grammar' }]),
      'mixed',
    );
    assert.equal(resolveQuizProgressSkillArea('', [], []), 'mixed');
  });

  test('maps <aver-chrome> active tab per skill_area', () => {
    assert.equal(quizProgressChromeTab('grammar'), 'grammar');
    assert.equal(quizProgressChromeTab('course'), 'class');
    assert.equal(quizProgressChromeTab('vocab'), 'vocabulary');
    assert.equal(quizProgressChromeTab(''), 'grammar');
  });

  test('provides distinct learner-facing labels for grammar, vocab, course, and mixed', () => {
    const grammar = quizProgressCopy('grammar');
    assert.equal(grammar.chromeActive, 'grammar');
    assert.equal(grammar.masteredLabel, 'Câu đã nắm');
    assert.equal(grammar.masteredUnit, 'câu');
    assert.equal(grammar.masteredPrefix, 'Đã nắm');
    assert.equal(grammar.masteredColumn, 'Đã nắm');
    assert.equal(grammar.mistakesHint, 'Mở từng câu để xem đáp án');
    assert.equal(grammar.backHref, '/grammar');
    assert.equal(grammar.practiceHref, '/grammar/exercises');

    const vocab = quizProgressCopy('vocab');
    assert.equal(vocab.chromeActive, 'vocabulary');
    assert.equal(vocab.masteredLabel, 'Từ đã thuộc');
    assert.equal(vocab.masteredUnit, 'từ');
    assert.equal(vocab.mistakesHint, 'Mở từng từ để xem đáp án');

    const mixed = quizProgressCopy('mixed');
    assert.equal(mixed.chromeActive, 'grammar');
    assert.equal(mixed.backHref, '/grammar/exercises');
    assert.equal(mixed.practiceHref, '/grammar/exercises');
    assert.equal(mixed.masteredLabel, 'Mục đã nắm');
    assert.equal(mixed.masteredUnit, 'mục');
    assert.equal(mixed.mistakesHint, 'Mở từng mục để xem đáp án');
    assert.equal(quizProgressMasteredPrefix('vocab', mixed), 'Đã thuộc');
    assert.equal(quizProgressMasteredPrefix('grammar', mixed), 'Đã nắm');
  });
});
