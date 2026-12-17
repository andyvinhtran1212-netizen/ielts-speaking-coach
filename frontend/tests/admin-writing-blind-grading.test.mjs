import { describe, test } from 'node:test';
import assert from 'node:assert/strict';

import {
  CRITERION_BAND_SLOTS,
  applyHumanCriterionBands,
  computeIeltsOverallFromCriteria,
  extractCriterionBands,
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
