import { describe, test } from 'node:test';
import assert from 'node:assert/strict';

import {
  flashcardSourceCopy,
  nextIntervalLabel,
  normalizePersonalStack,
  normalizePublicStack,
  normalizeReviewReceipt,
  parseFlashcardStack,
} from '../lib/flashcard-study-model.mjs';

const V = '00000000-0000-4000-8000-000000000101';
const personalCard = {
  id: V,
  headword: 'mitigate',
  definition_vi: 'giảm nhẹ',
  definition_en: 'make less severe',
  ipa: '/ˈmɪtɪɡeɪt/',
  example_sentence: 'Trees mitigate urban heat.',
  context_sentence: 'We can mitigate this issue.',
  topic: 'environment',
  source_type: 'used_well',
  audio_headword: 'https://cdn.example/mitigate.mp3',
  review: {
    interval_days: 4,
    ease_factor: 2.5,
    review_count: 2,
    lapse_count: 0,
    last_reviewed_at: '2026-08-15T00:00:00Z',
    next_review_at: '2026-08-19T00:00:00Z',
  },
};

const publicCard = {
  slug: 'mitigate', headword: 'Mitigate', pronunciation: '/ˈmɪtɪɡeɪt/',
  definition_vi: 'giảm nhẹ', definition_en: 'make less severe',
  example: 'Trees mitigate urban heat.', part_of_speech: 'verb', level: 'B2',
  collocations: ['mitigate risk'], synonyms: ['reduce'], antonyms: ['worsen'],
  memory_hook: 'Think: make it mild.', common_error: 'Do not use with “down”.',
};

describe('flashcard-study stack identity', () => {
  test('recognizes the three canonical modes and rejects ambiguous values', () => {
    assert.deepEqual(parseFlashcardStack('wiki:environment'), {
      raw: 'wiki:environment', mode: 'wiki', key: 'environment',
      storageKey: 'vocabflash:wiki:environment',
    });
    assert.equal(parseFlashcardStack('examlist:awl-1').mode, 'exam');
    assert.equal(parseFlashcardStack('auto:recent').mode, 'personal');
    assert.equal(parseFlashcardStack(V).mode, 'personal');
    assert.equal(parseFlashcardStack('wiki:'), null);
    assert.equal(parseFlashcardStack('../admin'), null);
  });
});

describe('flashcard-study payload boundaries', () => {
  test('normalizes a personal stack and rejects identity/schema drift', () => {
    const value = normalizePersonalStack({ stack_id: 'auto:recent', cards: [personalCard] }, 'auto:recent');
    assert.equal(value.cards[0].review.reviewCount, 2);
    assert.equal(value.cards[0].definitionVi, 'giảm nhẹ');
    assert.equal(normalizePersonalStack({ stack_id: 'auto:all_vocab', cards: [personalCard] }, 'auto:recent'), null);
    assert.equal(normalizePersonalStack({ stack_id: 'auto:recent', cards: [{ ...personalCard, id: '<script>' }] }, 'auto:recent'), null);
    assert.equal(normalizePersonalStack({ stack_id: 'auto:recent', cards: [personalCard, personalCard] }, 'auto:recent'), null);
  });

  test('normalizes public topic/exam cards and requires matching source identity', () => {
    const wiki = parseFlashcardStack('wiki:environment');
    assert.equal(normalizePublicStack({ category: 'environment', cards: [publicCard] }, wiki).cards[0].synonyms[0], 'reduce');
    assert.equal(normalizePublicStack({ category: 'business', cards: [publicCard] }, wiki), null);
    const exam = parseFlashcardStack('examlist:awl-1');
    assert.equal(normalizePublicStack({ list: 'awl-1', title: 'AWL 1', cards: [publicCard] }, exam).title, 'AWL 1');
    assert.equal(normalizePublicStack({ list: 'awl-2', title: 'AWL 2', cards: [publicCard] }, exam), null);
  });

  test('accepts null first-review state but rejects malformed SRS numbers', () => {
    const first = normalizePersonalStack({ stack_id: 'auto:recent', cards: [{ ...personalCard, review: null }] }, 'auto:recent');
    assert.equal(first.cards[0].review, null);
    assert.equal(normalizePersonalStack({ stack_id: 'auto:recent', cards: [{ ...personalCard, review: { ...personalCard.review, review_count: -1 } }] }, 'auto:recent'), null);
  });

  test('slices auto:due to 20 before normalizing and returns total while keeping 1000 cap for other stacks (#460)', () => {
    const makeCard = (idx) => ({
      ...personalCard,
      id: `00000000-0000-4000-8000-${String(idx + 1).padStart(12, '0')}`,
    });
    const due1200 = Array.from({ length: 1200 }, (_, i) => (i < 20 ? makeCard(i) : { broken: true }));
    const normalizedDue = normalizePersonalStack({ stack_id: 'auto:due', cards: due1200 }, 'auto:due');
    assert.equal(normalizedDue.cards.length, 20);
    assert.equal(normalizedDue.total, 1200);

    const other1001 = Array.from({ length: 1001 }, (_, i) => makeCard(i));
    assert.equal(normalizePersonalStack({ stack_id: 'auto:all_vocab', cards: other1001 }, 'auto:all_vocab'), null);
    assert.equal(normalizePersonalStack({ stack_id: 'auto:due', cards: 'not-an-array' }, 'auto:due'), null);
    assert.equal('total' in normalizePersonalStack({ stack_id: 'auto:all_vocab', cards: [makeCard(0)] }, 'auto:all_vocab'), false);
  });
});

describe('flashcard-study canonical review ACK', () => {
  test('requires a server success receipt tied to the exact vocabulary row', () => {
    const receipt = normalizeReviewReceipt({
      vocab_id: V, status: 'success', replayed: false,
      next_review_at: '2026-08-20T00:00:00Z', interval_days: 5,
      ease_factor: 2.5, review_count: 3,
    }, V);
    assert.equal(receipt.reviewCount, 3);
    assert.equal(normalizeReviewReceipt({ ...receipt, vocab_id: V }, V), null);
    assert.equal(normalizeReviewReceipt({
      vocab_id: V, status: 'success', replayed: 'false', next_review_at: 'x',
      interval_days: 5, ease_factor: 2.5, review_count: 3,
    }, V), null);
  });

  test('keeps interval hints deterministic and non-authoritative', () => {
    const normalized = normalizePersonalStack({ stack_id: 'auto:recent', cards: [personalCard] }, 'auto:recent');
    assert.equal(nextIntervalLabel(normalized.cards[0], 'again', '2026-08-19T00:00:00Z'), 'Hôm nay');
    assert.equal(nextIntervalLabel(normalized.cards[0], 'good', '2026-08-19T00:00:00Z'), '10 ngày');
  });

  test('flashcardSourceCopy preserves Speaking copy and uses saved-word copy for manual/null/unknown', () => {
    const speakingCopy = {
      title: 'Câu gốc của bạn',
      note: 'Đây là câu chép lại từ bài nói và có thể còn lỗi ngữ pháp.',
    };
    const savedCopy = {
      title: 'Câu bạn đã lưu',
      note: 'Câu được lưu cùng từ này. Nếu câu đến từ bài nói của bạn, câu có thể còn lỗi ngữ pháp.',
    };
    for (const sourceType of ['used_well', 'needs_review', 'upgrade_suggested']) {
      assert.deepEqual(flashcardSourceCopy(sourceType), speakingCopy);
    }
    assert.deepEqual(flashcardSourceCopy('manual'), savedCopy);
    assert.deepEqual(flashcardSourceCopy(null), savedCopy);
    assert.deepEqual(flashcardSourceCopy('grammar_lab_internal'), savedCopy);
  });
});
