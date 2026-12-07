import { describe, test } from 'node:test';
import assert from 'node:assert/strict';

import { writingTopFixes } from '../lib/writing-result-model.mjs';

const criteria = (bands) => Object.fromEntries(
  Object.entries(bands).map(([key, bandScore]) => [key, { bandScore }]),
);
const mistake = (mistakeType, criterion, extra = {}) => ({
  original: `orig ${mistakeType}`,
  mistakeType,
  explanation: `why ${mistakeType}`,
  suggestion: `fix ${mistakeType}`,
  criterion,
  ...extra,
});

describe('writingTopFixes (G12-B0a / PC-J382 R3)', () => {
  test('orders verified mistake groups by the lowest criterion band first', () => {
    const essay = 'orig Article orig Word choice orig Linking orig Off topic';
    const fixes = writingTopFixes({
      criteriaFeedback: criteria({ mainCriterion: 7, coherenceCohesion: 6, lexicalResource: 5, grammaticalRange: 6.5 }),
      mistakeAnalysis: [
        mistake('Article', 'Grammatical Range'),
        mistake('Word choice', 'Lexical Resource'),
        mistake('Linking', 'Coherence and Cohesion'),
        mistake('Off topic', 'Task Response'),
      ],
    }, essay);
    assert.deepEqual(fixes.map((fix) => fix.title), ['Word choice', 'Linking', 'Article']);
  });

  test('breaks a band tie by verified group size, then by first appearance', () => {
    const essay = [
      'first tense',
      'orig Collocation',
      'orig Article',
      'orig Article',
      'first tense',
      'orig Article',
      'orig Spelling',
    ].join(' and ');
    const fixes = writingTopFixes({
      criteriaFeedback: criteria({ grammaticalRange: 6, lexicalResource: 6 }),
      mistakeAnalysis: [
        mistake('Tense', 'Grammatical Range', { original: 'first tense' }),
        mistake('Collocation', 'Từ vựng'),
        mistake('Article', 'GRA'),
        mistake('Article', 'ngữ pháp'),
        mistake('Tense', 'grammar', { original: 'first tense' }),
        mistake('Article', 'Grammatical Range'),
        mistake('Spelling', 'Lexical Resource'),
      ],
    }, essay);
    assert.deepEqual(fixes, [
      { kind: 'mistake', title: 'Article', detail: 'fix Article', example: 'orig Article', count: 3 },
      { kind: 'mistake', title: 'Tense', detail: 'fix Tense', example: 'first tense', count: 2 },
      { kind: 'mistake', title: 'Collocation', detail: 'fix Collocation', example: 'orig Collocation', count: 1 },
    ]);
  });

  test('does not match short quotes inside longer words and matches beside punctuation', () => {
    const essay = 'The thesis explores whether "he," alone in the city, succeeded.';
    assert.deepEqual(writingTopFixes({
      mistakeAnalysis: [
        mistake('Pronoun', 'GRA', { original: 'he' }),
        mistake('Missing word', 'GRA', { original: 'she' }),
      ],
    }, 'The thesis explores only this point.'), []);

    const fixes = writingTopFixes({
      mistakeAnalysis: [mistake('Pronoun', 'GRA', { original: 'he' })],
    }, essay);
    assert.deepEqual(fixes, [
      { kind: 'mistake', title: 'Pronoun', detail: 'fix Pronoun', example: 'he', count: 1 },
    ]);
  });

  test('does not inflate count when duplicate feedback entries cite a quote appearing once', () => {
    const essay = 'Working from home save a lot of time.';
    const fixes = writingTopFixes({
      criteriaFeedback: criteria({ grammaticalRange: 5.5 }),
      mistakeAnalysis: [
        mistake('Subject-verb agreement', 'GRA', { original: 'save' }),
        mistake('Subject-verb agreement', 'GRA', { original: 'save' }),
      ],
    }, essay);
    assert.deepEqual(fixes, [
      { kind: 'mistake', title: 'Subject-verb agreement', detail: 'fix Subject-verb agreement', example: 'save', count: 1 },
    ]);
  });

  test('places an unknown or band-less criterion after every banded group', () => {
    const essay = 'orig Mystery, orig Mystery, orig Word choice, orig Article';
    const fixes = writingTopFixes({
      criteriaFeedback: criteria({ grammaticalRange: 8 }),
      mistakeAnalysis: [
        mistake('Mystery', 'z'),
        mistake('Mystery', 'z'),
        mistake('Word choice', 'Lexical Resource'),
        mistake('Article', 'Grammatical Range'),
      ],
    }, essay);
    assert.deepEqual(fixes.map((fix) => fix.title), ['Article', 'Mystery', 'Word choice']);
    assert.equal(fixes[1].count, 2);
  });

  test('never tops up from keyTakeaways.areasForImprovement even when fewer than three fixes verify', () => {
    const essay = 'orig Article orig Tense';
    const fixes = writingTopFixes({
      criteriaFeedback: criteria({ grammaticalRange: 6 }),
      mistakeAnalysis: [mistake('Article', 'Grammatical Range'), mistake('Tense', 'Grammatical Range')],
      keyTakeaways: { areasForImprovement: ['Phát triển ý rõ hơn', 'Thêm ví dụ'] },
    }, essay);
    assert.deepEqual(fixes.map((fix) => fix.title), ['Article', 'Tense']);
    assert.deepEqual(fixes.map((fix) => fix.kind), ['mistake', 'mistake']);
  });

  test('returns [] when only areasForImprovement exist or essayText is missing/empty', () => {
    assert.deepEqual(writingTopFixes({
      mistakeAnalysis: [],
      keyTakeaways: { areasForImprovement: ['Phát triển ý rõ hơn', 'Thêm ví dụ'] },
    }, 'A valid student essay body.'), []);
    assert.deepEqual(writingTopFixes({
      mistakeAnalysis: [mistake('Article', 'GRA', { original: 'a error' })],
    }), []);
    assert.deepEqual(writingTopFixes({
      mistakeAnalysis: [mistake('Article', 'GRA', { original: 'a error' })],
    }, '   '), []);
    assert.deepEqual(writingTopFixes({}, 'Essay text'), []);
    assert.deepEqual(writingTopFixes(null, 'Essay text'), []);
  });

  test('drops mistakes whose quote is missing from essayText, even within partially valid groups', () => {
    const essay = 'Working from home save a lot of time.';
    const fixes = writingTopFixes({
      criteriaFeedback: criteria({ grammaticalRange: 5.5, lexicalResource: 5.5 }),
      mistakeAnalysis: [
        mistake('Article usage', 'Grammatical Range', { original: 'people do not need to go to the office daily' }),
        mistake('Subject-verb agreement', 'Grammatical Range', { original: 'hallucinated first quote' }),
        mistake('Subject-verb agreement', 'Grammatical Range', { original: 'working from home save a lot of time' }),
      ],
      keyTakeaways: { areasForImprovement: ['Develop examples more fully'] },
    }, essay);
    assert.deepEqual(fixes, [
      {
        kind: 'mistake',
        title: 'Subject-verb agreement',
        detail: 'fix Subject-verb agreement',
        example: 'working from home save a lot of time',
        count: 1,
      },
    ]);
  });

  test('matches quotes after normalizing whitespace, curly quotes/dashes, NFC/NFD and case', () => {
    const essay = 'Nowadays,\n  people\u00A0don\u2019t read \u201Cclassic books\u201D \u2014 especially\te-books.';
    const fixes = writingTopFixes({
      mistakeAnalysis: [
        mistake('Quote & spacing', 'GRA', {
          original: 'PEOPLE don\'t  read "classic books" - especially e-books.',
          suggestion: '',
          explanation: 'Kiểm tra cách diễn đạt',
        }),
      ],
    }, essay);
    assert.deepEqual(fixes, [
      {
        kind: 'mistake',
        title: 'Quote & spacing',
        detail: 'Kiểm tra cách diễn đạt',
        example: 'PEOPLE don\'t  read "classic books" - especially e-books.',
        count: 1,
      },
    ]);
  });

  test('matches quotes with backend grounding parity (edge punctuation, Unicode hyphens, zero-width/soft-hyphen, NFKC)', () => {
    assert.deepEqual(writingTopFixes({
      mistakeAnalysis: [mistake('Subject-verb agreement', 'GRA', { original: 'save time.' })],
    }, 'It save time, so learners progress.'), [
      { kind: 'mistake', title: 'Subject-verb agreement', detail: 'fix Subject-verb agreement', example: 'save time.', count: 1 },
    ]);

    assert.deepEqual(writingTopFixes({
      mistakeAnalysis: [mistake('Compound', 'LR', { original: 'well-known' })],
    }, 'A well\u2011known issue in cities.'), [
      { kind: 'mistake', title: 'Compound', detail: 'fix Compound', example: 'well-known', count: 1 },
    ]);

    assert.deepEqual(writingTopFixes({
      mistakeAnalysis: [mistake('Spelling', 'LR', { original: 'e-mail' })],
    }, 'Sending e\u2010mail daily.'), [
      { kind: 'mistake', title: 'Spelling', detail: 'fix Spelling', example: 'e-mail', count: 1 },
    ]);

    assert.deepEqual(writingTopFixes({
      mistakeAnalysis: [mistake('Word choice', 'LR', { original: 'ﬁrst\u200b step' })],
    }, 'The \ufefffirst\u00ad step matters.'), [
      { kind: 'mistake', title: 'Word choice', detail: 'fix Word choice', example: 'ﬁrst\u200b step', count: 1 },
    ]);
  });

  test('skips empty quotes, empty titles and non-object entries', () => {
    const essay = 'orig Tense in the essay.';
    const fixes = writingTopFixes({
      mistakeAnalysis: [
        null,
        'Article',
        7,
        { mistakeType: '   ', original: 'orig Tense' },
        { mistakeType: 3, original: 'orig Tense' },
        { mistakeType: 'NoQuote', original: '   ', suggestion: 'fix' },
        mistake('Tense', 'x'),
      ],
      keyTakeaways: { areasForImprovement: [null, 5, '   '] },
    }, essay);
    assert.deepEqual(fixes.map((fix) => fix.title), ['Tense']);
  });

  test('groups NFD and NFC spellings, case and spacing of the same mistake type', () => {
    const nfc = 'Lỗi  dùng từ'.normalize('NFC');
    const nfd = ' lỗi dùng   TỪ '.normalize('NFD');
    assert.notEqual(nfc.normalize('NFD'), nfc);
    const essay = 'First phrase and second phrase in essay.';
    const fixes = writingTopFixes({
      mistakeAnalysis: [
        mistake(nfc, 'Lexical Resource', { original: 'first phrase' }),
        mistake(nfd, 'Lexical Resource', { original: 'second phrase' }),
      ],
      keyTakeaways: { areasForImprovement: ['LỖI DÙNG TỪ'.normalize('NFD')] },
    }, essay);
    assert.equal(fixes.length, 1);
    assert.equal(fixes[0].title, nfc.trim());
    assert.equal(fixes[0].count, 2);
  });

  test('never returns more than three fixes and leaves AI text unchanged', () => {
    const essay = 'orig A orig B orig C orig D';
    const fixes = writingTopFixes({
      mistakeAnalysis: ['A', 'B', 'C', 'D'].map((type) => mistake(type, 'Grammatical Range', { suggestion: `<b>${type}</b>` })),
      keyTakeaways: { areasForImprovement: ['E'] },
    }, essay);
    assert.equal(fixes.length, 3);
    assert.deepEqual(fixes.map((fix) => fix.kind), ['mistake', 'mistake', 'mistake']);
    assert.equal(fixes[0].detail, '<b>A</b>');
  });
});
