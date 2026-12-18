import { describe, test } from 'node:test';
import assert from 'node:assert/strict';

import {
  CRITERION_BAND_SLOTS,
  applyCriterionText,
  applyHumanCriterionBands,
  computeIeltsOverallFromCriteria,
  extractCriterionBands,
  extractCriterionTexts,
  formatReviewMinutesLabel,
  formatReviewTimer,
  isBlindGradingIncomplete,
} from '../lib/admin-writing-grade-model.mjs';

describe('K-P10 blind grading & review duration model', () => {
  test('computeIeltsOverallFromCriteria mirrors IELTS half-up rounding and requires all 4 criteria', () => {
    assert.equal(computeIeltsOverallFromCriteria(null), null);
    assert.equal(computeIeltsOverallFromCriteria({
      mainCriterion: { bandScore: 6 },
      coherenceCohesion: { bandScore: 6 },
      lexicalResource: { bandScore: 7 },
      grammaticalRange: { bandScore: null },
    }), null);
    assert.equal(computeIeltsOverallFromCriteria({
      mainCriterion: { bandScore: 6 },
      coherenceCohesion: { bandScore: 6 },
      lexicalResource: { bandScore: 6 },
      grammaticalRange: { bandScore: 7 },
    }), 6.5); // 6.25 -> 6.5
    assert.equal(computeIeltsOverallFromCriteria({
      mainCriterion: { bandScore: 7 },
      coherenceCohesion: { bandScore: 7 },
      lexicalResource: { bandScore: 7 },
      grammaticalRange: { bandScore: 6 },
    }), 7.0); // 6.75 -> 7.0
    assert.equal(computeIeltsOverallFromCriteria({
      mainCriterion: { bandScore: 6.5 },
      coherenceCohesion: { bandScore: 6 },
      lexicalResource: { bandScore: 6 },
      grammaticalRange: { bandScore: 6 },
    }), null); // criterion bands must be integer 0..9
  });

  test('applyHumanCriterionBands updates criterion scores and derives overall band', () => {
    const updated = applyHumanCriterionBands(
      { overallBandScore: null, overallBandScoreSummary: 'Draft' },
      { mainCriterion: '6', coherenceCohesion: '7', lexicalResource: '7', grammaticalRange: '7' },
    );
    assert.equal(updated.overallBandScore, 7.0);
    assert.deepEqual(extractCriterionBands(updated.criteriaFeedback), {
      mainCriterion: '6',
      coherenceCohesion: '7',
      lexicalResource: '7',
      grammaticalRange: '7',
    });
    assert.equal(CRITERION_BAND_SLOTS.length, 4);

    const preserved = applyHumanCriterionBands(
      { overallBandScore: 6.5, overallBandScoreSummary: 'Bài viết đạt band 6.5.', criteriaFeedback: updated.criteriaFeedback },
      { mainCriterion: '8', coherenceCohesion: '7', lexicalResource: '7', grammaticalRange: '7' },
      { preserveOverall: true },
    );
    assert.equal(preserved.overallBandScore, 6.5);
    assert.equal(preserved.criteriaFeedback.mainCriterion.bandScore, 8);
    assert.equal(computeIeltsOverallFromCriteria(preserved.criteriaFeedback), 7.5);
  });

  test('isBlindGradingIncomplete blocks saving only when blind_grading_active and any score is missing', () => {
    const partial = { criteriaFeedback: { mainCriterion: { bandScore: 6 } } };
    const complete = applyHumanCriterionBands({}, {
      mainCriterion: '6', coherenceCohesion: '6', lexicalResource: '7', grammaticalRange: '7',
    });
    assert.equal(isBlindGradingIncomplete({ blind_grading_active: true }, partial), true);
    assert.equal(isBlindGradingIncomplete({ blind_grading_active: true }, complete), false);
    assert.equal(isBlindGradingIncomplete({ blind_grading_active: false }, partial), false);
  });

  test('formats timer MM:SS and saved minutes labels cleanly', () => {
    assert.equal(formatReviewTimer(0), '00:00');
    assert.equal(formatReviewTimer(425), '07:05');
    assert.equal(formatReviewMinutesLabel(420), '7 phút');
    assert.equal(formatReviewMinutesLabel(450), '7.5 phút');
  });
});

describe('WR-GRADE-CRITERION-FEEDBACK-1 applyCriterionText', () => {
  const base = () => ({
    overallBandScore: 6.5,
    overallBandScoreSummary: 'Bài viết đạt band 6.5.',
    criteriaFeedback: {
      mainCriterion: { title: 'Task Response', explanation: 'Ok TR', feedback: 'Focus', bandScore: 6 },
      coherenceCohesion: { title: 'Coherence & Cohesion', explanation: 'Ok CC', feedback: 'Clear', bandScore: 6 },
      lexicalResource: { title: 'Lexical Resource', explanation: 'Ok LR', feedback: 'Good', bandScore: 7 },
      grammaticalRange: { title: 'Grammatical Range', explanation: 'Ok GRA', feedback: 'Solid', bandScore: 7 },
    },
  });

  test('writes only feedback of one slot; band, title, explanation, other slots and overall stay', () => {
    const before = base();
    const after = applyCriterionText(before, 'lexicalResource', 'Vocabulary is wide but repetitive.');
    assert.equal(after.criteriaFeedback.lexicalResource.feedback, 'Vocabulary is wide but repetitive.');
    assert.deepEqual(
      { ...after.criteriaFeedback.lexicalResource, feedback: 'Good' },
      before.criteriaFeedback.lexicalResource,
    );
    for (const slot of ['mainCriterion', 'coherenceCohesion', 'grammaticalRange']) {
      assert.deepEqual(after.criteriaFeedback[slot], before.criteriaFeedback[slot]);
    }
    assert.equal(after.overallBandScore, 6.5);
    assert.equal(after.overallBandScoreSummary, before.overallBandScoreSummary);
    // pure: the input object is untouched
    assert.equal(before.criteriaFeedback.lexicalResource.feedback, 'Good');
  });

  test('a slot without an object is not created; unknown slot or non-string value changes nothing', () => {
    const partial = { overallBandScore: 6, criteriaFeedback: { mainCriterion: { title: 'TR', feedback: 'x', bandScore: 6 } } };
    assert.equal(applyCriterionText(partial, 'lexicalResource', 'new'), partial);
    assert.equal(Object.hasOwn(applyCriterionText(partial, 'lexicalResource', 'new').criteriaFeedback, 'lexicalResource'), false);
    assert.equal(applyCriterionText(partial, 'nonsense', 'new'), partial);
    assert.equal(applyCriterionText(partial, 'mainCriterion', 42), partial);
    assert.equal(applyCriterionText({}, 'mainCriterion', 'new').criteriaFeedback, undefined);
    assert.equal(applyCriterionText(null, 'mainCriterion', 'new'), null);
    const arrayEntry = { criteriaFeedback: { mainCriterion: ['legacy'] } };
    assert.equal(applyCriterionText(arrayEntry, 'mainCriterion', 'new'), arrayEntry);
  });

  test('an empty string is written as given (JSON editing allows it too)', () => {
    assert.equal(applyCriterionText(base(), 'mainCriterion', '').criteriaFeedback.mainCriterion.feedback, '');
  });

  test('extractCriterionTexts lists object slots whose feedback is a string and leaves the rest to JSON', () => {
    const texts = extractCriterionTexts({
      mainCriterion: { feedback: 'A' },
      coherenceCohesion: { feedback: ['legacy', 'array'] },
      lexicalResource: { title: 'LR' },
      grammaticalRange: null,
    });
    assert.deepEqual(texts.map((t) => [t.slot, t.text]), [['mainCriterion', 'A'], ['lexicalResource', '']]);
    assert.deepEqual(extractCriterionTexts(null), []);
  });
});
