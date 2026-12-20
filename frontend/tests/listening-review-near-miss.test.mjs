import { describe, test } from 'node:test';
import assert from 'node:assert/strict';

import {
  listeningReviewNearMiss,
  nearMissSpelling,
} from '../lib/listening-review-model.mjs';

describe('nearMissSpelling & listeningReviewNearMiss (D-105)', () => {
  test('matches missing or extra trailing s on >=4-letter words', () => {
    assert.equal(nearMissSpelling('apple', 'apples'), 'plural_s');
    assert.equal(nearMissSpelling('apples', 'apple'), 'plural_s');
    assert.equal(nearMissSpelling('APPLES', 'apple'), 'plural_s');
  });

  test('matches single-vs-double letter differences', () => {
    assert.equal(nearMissSpelling('ocurred', 'occurred'), 'double_letter');
    assert.equal(nearMissSpelling('occurred', 'ocurred'), 'double_letter');
    assert.equal(nearMissSpelling('accomodation', 'accommodation'), 'double_letter');
  });

  test('matches adjacent character transpositions including from/form', () => {
    assert.equal(nearMissSpelling('form', 'from'), 'swap');
    assert.equal(nearMissSpelling('recieve', 'receive'), 'swap');
  });

  test('does not use general Levenshtein for unrelated substitutions', () => {
    assert.equal(nearMissSpelling('ship', 'shop'), null);
    assert.equal(nearMissSpelling('book', 'boot'), null);
  });

  test('rejects words shorter than 4 letters', () => {
    assert.equal(nearMissSpelling('cat', 'cats'), null);
    assert.equal(nearMissSpelling('car', 'cars'), null);
    assert.equal(nearMissSpelling('hte', 'the'), null);
    assert.equal(nearMissSpelling('A', 'B'), null);
  });

  test('rejects capitalized expected answers (proper nouns / dates)', () => {
    assert.equal(nearMissSpelling('Lodon', 'London'), null);
    assert.equal(nearMissSpelling('londons', 'London'), null);
    assert.equal(nearMissSpelling('new yorks', 'new York'), null);
    assert.equal(nearMissSpelling('januarys', 'January'), null);
  });

  test('rejects answers containing digits or dates', () => {
    assert.equal(nearMissSpelling('1000', '100'), null);
    assert.equal(nearMissSpelling('room 4', 'rooms 4'), null);
    assert.equal(nearMissSpelling('rooms 4', 'room 4'), null);
    assert.equal(nearMissSpelling('24/05', '24/04'), null);
  });

  test('handles multi-word answers: matches when exactly 1 word differs and rest match grader normalization', () => {
    assert.equal(nearMissSpelling('large apple', 'large apples'), 'plural_s');
    assert.equal(nearMissSpelling('in the garden', 'in the gardens'), 'plural_s');
    assert.equal(nearMissSpelling('public color', 'publics colour'), 'plural_s');
    assert.equal(nearMissSpelling('small apple', 'large apples'), null);
    assert.equal(nearMissSpelling('apple', 'large apples'), null);
  });

  test('checks multiple expected alternatives (space-delimited slash or array) without splitting compact slashes', () => {
    assert.equal(nearMissSpelling('apple', 'banana / apples'), 'plural_s');
    assert.equal(nearMissSpelling('inputs', 'input/output'), null);
    assert.equal(nearMissSpelling('ocurred', ['happened', 'occurred']), 'double_letter');
    assert.equal(
      listeningReviewNearMiss({
        q_num: 1,
        correct: false,
        user_answer: 'apple',
        expected: 'banana',
        alternatives: ['apples'],
      }),
      'plural_s',
    );
  });

  test('rejects choice/matching question types and option-backed items', () => {
    for (const questionType of ['mcq_3option', 'mcq_letter_label', 'mcq_multi', 'matching', 'keep_change']) {
      assert.equal(nearMissSpelling('option', 'options', { questionType }), null);
    }
    assert.equal(
      listeningReviewNearMiss({
        q_num: 2,
        correct: false,
        question_type: 'dictation_gap_fill',
        user_answer: 'option',
        expected: 'options',
        question_context: { options: [{ label: 'A', text: 'option' }] },
      }),
      null,
    );
  });

  test('rejects items with L12-NAME_SPELLING or name_spelling explanation codes', () => {
    assert.equal(
      nearMissSpelling('ocurred', 'occurred', { errorSubtypes: ['L12-NAME_SPELLING'] }),
      null,
    );
    assert.equal(
      listeningReviewNearMiss({
        q_num: 3,
        correct: false,
        user_answer: 'apples',
        expected: 'apple',
        web_explanation_object: {
          remediation: { candidate_error_subtypes: ['L12-NAME_SPELLING'] },
        },
      }),
      null,
    );
    assert.equal(
      listeningReviewNearMiss({
        q_num: 4,
        correct: false,
        user_answer: 'apples',
        expected: 'apple',
        solution: { trap_mechanisms: ['name_spelling'] },
      }),
      null,
    );
  });

  test('rejects correct, unanswered, and self_check items', () => {
    assert.equal(listeningReviewNearMiss({ q_num: 5, correct: true, user_answer: 'apple', expected: 'apples' }), null);
    assert.equal(listeningReviewNearMiss({ q_num: 6, correct: false, user_answer: '', expected: 'apples' }), null);
    assert.equal(
      listeningReviewNearMiss({ q_num: 7, self_check: true, correct: null, user_answer: 'apple', expected: 'apples' }),
      null,
    );
  });
});

describe('listeningReviewNearMiss D-228 one_letter spelling rule', () => {
  const reviewItem = (user_answer, expected) => ({
    q_num: 10,
    correct: false,
    user_answer,
    expected,
  });

  test('matches mid-word missing/extra letter and single vowel substitution as one_letter', () => {
    const positiveCases = [
      ['goverment', 'government'],
      ['enviroment', 'environment'],
      ['libary', 'library'],
      ['seperate', 'separate'],
      ['definately', 'definitely'],
      ['calender', 'calendar'],
      ['stationary', 'stationery'],
      ['fourty', 'forty'],
      ['local goverment', 'local government'],
    ];
    for (const [userAnswer, expected] of positiveCases) {
      assert.equal(listeningReviewNearMiss(reviewItem(userAnswer, expected)), 'one_letter', `${userAnswer} vs ${expected}`);
    }
  });

  test('rejects early differences (<2), end-of-word additions, short words, consonant swaps, and capitalized expected nouns', () => {
    const negativeCases = [
      ['wonder', 'wander'],
      ['former', 'farmer'],
      ['better', 'butter'],
      ['vacation', 'vocation'],
      ['lunch', 'launch'],
      ['price', 'prize'],
      ['heart', 'heard'],
      ['plane', 'planet'],
      ['cloth', 'clothe'],
      ['ship', 'shop'],
      ['Goverment', 'Government'],
    ];
    for (const [userAnswer, expected] of negativeCases) {
      assert.equal(listeningReviewNearMiss(reviewItem(userAnswer, expected)), null, `${userAnswer} vs ${expected}`);
    }
  });

  test('accepts borderline real-word pairs per D-228 and keeps double_letter precedence', () => {
    // Accepted-labeled borderline pairs (differing only in mid-word letter/vowel and >= 6 chars):
    // though/through (missing r at index 2), county/country (missing r at index 5), complement/compliment (e/i at index 5).
    assert.equal(listeningReviewNearMiss(reviewItem('though', 'through')), 'one_letter');
    assert.equal(listeningReviewNearMiss(reviewItem('county', 'country')), 'one_letter');
    assert.equal(listeningReviewNearMiss(reviewItem('complement', 'compliment')), 'one_letter');

    // Precedence: double_letter is checked before one_letter.
    assert.equal(listeningReviewNearMiss(reviewItem('begining', 'beginning')), 'double_letter');
  });
});
