// Mục 983 READING-REVIEW-SHARED-BLOCK-1: the review gives a group's block, word bank and diagram to each of its questions.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { normalizeReadingReview, readingReviewPrompt } from '../lib/reading-review-model.mjs';
import { readingRetryControl } from '../lib/reading-review-retry-model.mjs';

const NAMES = ['template', 'options', 'instruction', 'word_limit', 'image_url', 'image_alt'];
/** One review row as the backend sends it: absent payload fields arrive as null. */
const row = (q_num, question_type, payload = {}, extra = {}) => ({
  q_num, question_type, passage_order: 1, correct: false, prompt: '(see summary above)', expected: 'x', user_answer: '',
  question_context: {
    ...Object.fromEntries(NAMES.map((name) => [name, payload[name] ?? null])),
    context_provenance: Object.fromEntries(NAMES.map((name) => [name, payload[name] === undefined ? 'unavailable' : `from-${q_num}`])),
  },
  ...extra,
});
const read = (review, passages = 2) => {
  const payload = {
    status: 'submitted', score: 0, max_score: review.length, review,
    passages: Array.from({ length: passages }, (_, index) => ({ passage_order: index + 1, title: `P${index + 1}` })),
  };
  const before = JSON.stringify(payload);
  const items = new Map(normalizeReadingReview(payload).review.map((item) => [item.q_num, item]));
  assert.equal(JSON.stringify(payload), before, 'the payload is not changed');
  return (q) => items.get(q);
};
const context = (get, q) => get(q).question_context;

// Inline fixtures standing in for sample papers deleted by mục 718 (backend/content/reading/*.md).
const SAMPLE_PAPERS = {
  1: [
    row(35, 'true_false_not_given', {}, { passage_order: 3, prompt: 'Q35' }),
    row(36, 'summary_completion', {
      template: { summary_text: 'Summary one {{36}} {{37}} {{38}} {{39}} {{40}}.' },
    }, { passage_order: 3, prompt: '(see summary above)' }),
    row(37, 'summary_completion', {}, { passage_order: 3 }),
    row(38, 'summary_completion', {}, { passage_order: 3 }),
    row(39, 'summary_completion', {}, { passage_order: 3 }),
    row(40, 'summary_completion', {}, { passage_order: 3 }),
  ],
  2: [
    row(26, 'true_false_not_given', {}, { passage_order: 3, prompt: 'Q26' }),
    row(27, 'summary_completion', {
      template: { summary_text: 'Summary two {{27}} {{28}} {{29}} {{30}} {{31}} {{32}}.' },
      options: [
        { label: 'A', text: 'word 1' },
        { label: 'B', text: 'word 2' },
        { label: 'C', text: 'word 3' },
        { label: 'D', text: 'word 4' },
        { label: 'E', text: 'word 5' },
        { label: 'F', text: 'word 6' },
        { label: 'G', text: 'word 7' },
        { label: 'H', text: 'word 8' },
        { label: 'I', text: 'word 9' },
        { label: 'J', text: 'word 10' },
      ],
    }, { passage_order: 3, prompt: '(see summary above)' }),
    row(28, 'summary_completion', {}, { passage_order: 3 }),
    row(29, 'summary_completion', {}, { passage_order: 3 }),
    row(30, 'summary_completion', {}, { passage_order: 3 }),
    row(31, 'summary_completion', {}, { passage_order: 3 }),
    row(32, 'summary_completion', {}, { passage_order: 3 }),
    row(33, 'summary_completion', {}, { passage_order: 3 }),
  ],
};

function samplePaper(number) {
  return read(SAMPLE_PAPERS[number], 3);
}

describe('the sample papers of the repository', () => {
  test('every question of both summaries has the summary, and says which gap it is', () => {
    for (const [number, from, to] of [[1, 36, 40], [2, 27, 32]]) {
      const get = samplePaper(number);
      for (let q = from; q <= to; q += 1) {
        assert.match(context(get, q).template.summary_text, new RegExp(`\\{\\{${q}\\}\\}`));
        assert.equal(readingReviewPrompt(get(q)), `Chỗ trống ${q} trong đoạn chung.`);
        assert.equal(context(get, q).context_provenance.template, `from-${from}`);
      }
      assert.equal(context(get, from - 1).template, null);
    }
  });
  test('questions with a word bank are tried again by choosing from it', () => {
    const get = samplePaper(2);
    for (let q = 28; q <= 32; q += 1) {
      assert.equal(readingRetryControl(get(q)).choices.length, 10);
      assert.equal(context(get, q).context_provenance.options, 'from-27');
    }
    assert.equal(context(get, 28).options.find((option) => option.label === 'E').text, 'word 5');
    assert.equal(context(get, 33).options, null);
    assert.equal(readingRetryControl(samplePaper(1)(37)).kind, 'text');
  });
});

describe('blocks', () => {
  test('two blocks of one passage are not mixed, whatever comes between them', () => {
    const get = read([
      row(1, 'summary_completion', { template: { summary_text: 'First {{1}} {{2}} {{4}}' }, options: ['a', 'b'] }), row(2, 'summary_completion'),
      row(3, 'summary_completion', { template: { summary_text: 'Second {{3}} {{5}}' } }), row(4, 'summary_completion'), row(5, 'summary_completion'),
      row(6, 'summary_completion'),
    ]);
    assert.match(context(get, 2).template.summary_text, /^First/);
    assert.match(context(get, 4).template.summary_text, /^First/);
    assert.match(context(get, 5).template.summary_text, /^Second/);
    assert.equal(context(get, 5).options, null);
    assert.equal(context(get, 6).template, null);
    assert.equal(readingReviewPrompt(get(6)), '(see summary above)');
  });

  for (const [name, type, template] of [
    ['steps', 'flow_chart_completion', { steps: ['Start {{1}}', { text: 'then', q_num: 2 }] }],
    ['groups', 'notes_completion', { groups: [{ heading: 'Notes', items: ['One {{1}}', { text: 'two', items: [{ segments: [{ q_num: 2 }] }] }] }] }],
    ['a table', 'table_completion', { headers: ['A', '{{1}}'], rows: [['x', ['y', '{{ 2 }} ____']]] }],
    ['a heading', 'notes_completion', { heading: 'About {{2}}', rows: ['{{1}}'] }],
  ]) test(`the numbers are found in ${name}`, () => {
    const get = read([row(1, type, { template, instruction: 'ONE WORD ONLY' }), row(2, type)]);
    assert.deepEqual(context(get, 2).template, template);
    assert.equal(context(get, 2).instruction, 'ONE WORD ONLY');
    assert.equal(context(get, 2).context_provenance.instruction, 'from-1');
  });

  test('another passage, another type, and a question without context take nothing', () => {
    const first = row(1, 'summary_completion', { template: { summary_text: '{{1}} {{2}} {{3}} {{4}}' } });
    const get = read([first, row(2, 'summary_completion', {}, { passage_order: 2 }), row(3, 'notes_completion'),
      row(4, 'summary_completion', {}, { question_context: null })]);
    assert.equal(context(get, 2).template, null);
    assert.equal(context(get, 3).template, null);
    assert.equal(context(get, 4), null);
  });

  test('what a question has of its own is kept', () => {
    const template = { summary_text: '{{1}} {{2}} {{3}} {{4}} {{5}}' };
    const get = read([
      row(1, 'summary_completion', { template, options: ['a', 'b'], instruction: 'shared' }),
      row(2, 'summary_completion', { options: { A: 'own' }, instruction: 'own' }),
      row(3, 'summary_completion', { options: ['own'] }),
      row(4, 'summary_completion', { options: [] }),
      row(5, 'summary_completion', { template: { heading: 'Its own' } }),
    ]);
    assert.deepEqual(context(get, 2).options, { A: 'own' });
    assert.equal(context(get, 2).instruction, 'own');
    assert.equal(context(get, 2).context_provenance.options, 'from-2');
    assert.equal(context(get, 2).context_provenance.template, 'from-1');
    assert.deepEqual(context(get, 3).options, ['own']);
    assert.deepEqual(context(get, 4).options, ['a', 'b']);
    assert.deepEqual(context(get, 5).template, { heading: 'Its own' });
    assert.equal(context(get, 5).options, null);
  });

  test('an authored sentence still wins over the gap line, and an empty prompt gets the gap line', () => {
    const template = { summary_text: '{{1}} {{2}} {{3}}' };
    const get = read([row(1, 'summary_completion', { template }), row(2, 'summary_completion', {}, { solution: { question_text: '“The {{2}} ____ grows”' } }),
      row(3, 'summary_completion', {}, { prompt: '' })]);
    assert.equal(readingReviewPrompt(get(2)), 'The ____ grows');
    assert.equal(readingReviewPrompt(get(3)), 'Chỗ trống 3 trong đoạn chung.');
  });
});

describe('diagrams', () => {
  const D = 'diagram_label_completion';
  const image = (name) => ({ image_url: `/${name}.png`, image_alt: name });
  const urls = (get, ...numbers) => numbers.map((q) => context(get, q).image_url);

  test('the questions after the first share its image, until a question has its own', () => {
    const get = read([row(1, D, image('one')), row(2, D), row(3, D, { image_url: '/two.png' }), row(4, D)]);
    assert.deepEqual(urls(get, 1, 2, 3, 4), ['/one.png', '/one.png', '/two.png', '/two.png']);
    assert.equal(context(get, 2).image_alt, 'one');
    assert.equal(context(get, 2).context_provenance.image_url, 'from-1');
    assert.equal(context(get, 4).image_alt, null);
  });
  test('a flow chart shares its image as well; other types do not', () => {
    const flow = read([row(1, 'flow_chart_completion', image('one')), row(2, 'flow_chart_completion'), row(3, D)]);
    assert.deepEqual(urls(flow, 2, 3), ['/one.png', null]);
    assert.deepEqual(urls(read([row(1, 'short_answer', image('one')), row(2, 'short_answer')]), 2), [null]);
  });
  for (const [name, second] of [['instruction', { instruction: 'Label the pump.' }], ['word limit', { word_limit: 'TWO WORDS' }]]) {
    test(`a second diagram whose image was forgotten, with its own ${name}, does not take the first one`, () => {
      const get = read([row(1, D, { ...image('one'), instruction: 'Label the mill.', word_limit: 'one word' }), row(2, D),
        row(3, D, second), row(4, D)]);
      assert.deepEqual(urls(get, 2, 3, 4), ['/one.png', null, null]);
    });
  }
  test('the same instruction repeated on each question is one group, also around a second image', () => {
    const rubric = { instruction: 'Label the mill.', word_limit: 'ONE WORD' };
    const get = read([row(1, D, { ...image('one'), ...rubric }), row(2, D, { ...rubric, word_limit: 'one word' }), row(3, D, image('two')), row(4, D, rubric)]);
    assert.deepEqual(urls(get, 2, 4), ['/one.png', '/two.png']);
  });
  test('a missing number, another passage, a block of its own, and an unknown passage stop the sharing', () => {
    assert.deepEqual(urls(read([row(1, D, image('one')), row(3, D), row(4, D)]), 3, 4), [null, null]);
    assert.deepEqual(urls(read([row(1, D, image('one')), row(2, D, {}, { passage_order: 2 })]), 2), [null]);
    assert.deepEqual(urls(read([row(1, D, image('one')), row(2, D, { template: { heading: 'Other' } }), row(3, D)]), 2, 3), [null, null]);
    assert.deepEqual(urls(read([row(1, D, image('one'), { passage_order: 9 }), row(2, D, {}, { passage_order: 9 })]), 1, 2), ['/one.png', null]);
  });
});
