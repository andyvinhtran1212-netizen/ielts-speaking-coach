import { describe, test } from 'node:test';
import assert from 'node:assert/strict';

import {
  formatMetric,
  normalizeFlashcardStatsPayload,
} from '../lib/admin-vocab-stats-model.mjs';

function makePayload(overrides = {}) {
  return {
    stats: {
      activity: {
        total_manual_stacks: 5,
        total_cards_in_manual_stacks: 42,
        total_active_users: 11,
        total_reviews_all_time: 230,
      },
      srs_health: {
        rating_distribution_percent: { again: 5, hard: 15, good: 50, easy: 30 },
        rating_total_count: 55,
        avg_ease_factor: 2.5,
        cards_mastered_30plus_days: 14,
        cards_with_lapses: 3,
      },
      engagement: {
        avg_reviews_per_user_last_7_days: 6,
        avg_dau_last_30_days: 4,
        top_reviewed_words: [{ headword: 'mitigate', review_count: 9 }],
      },
      timeseries: [{ date: '2026-12-20', reviews: 4 }],
    },
    period_days: 30,
    computed_at: '2026-12-22T00:00:00Z',
    ...overrides,
  };
}

describe('Admin Flashcards stats per-source partial payloads (155)', () => {
  test('accepts null only for fields sourced from reviews when partial contains reviews', () => {
    const payload = makePayload({ partial: ['reviews'] });
    payload.stats.activity.total_active_users = null;
    payload.stats.activity.total_reviews_all_time = null;
    payload.stats.srs_health.avg_ease_factor = null;
    payload.stats.srs_health.cards_mastered_30plus_days = null;
    payload.stats.srs_health.cards_with_lapses = null;

    const normalized = normalizeFlashcardStatsPayload(payload);
    assert.ok(normalized);
    assert.deepEqual(normalized.partial, ['reviews']);
    assert.equal(normalized.activity.total_manual_stacks, 5);
    assert.equal(normalized.activity.total_cards_in_manual_stacks, 42);
    assert.equal(normalized.activity.total_active_users, null);
    assert.equal(normalized.activity.total_reviews_all_time, null);
    assert.equal(normalized.srsHealth.rating_total_count, 55);
    assert.equal(normalized.srsHealth.avg_ease_factor, null);
    assert.equal(normalized.srsHealth.cards_mastered_30plus_days, null);
    assert.equal(normalized.srsHealth.cards_with_lapses, null);
    assert.equal(formatMetric(normalized.srsHealth.avg_ease_factor), '—');
  });

  test('accepts null only for review_log fields when partial contains review_log', () => {
    const payload = makePayload({ partial: ['review_log'] });
    payload.stats.srs_health.rating_total_count = null;
    payload.stats.srs_health.rating_distribution_percent = null;
    payload.stats.engagement.avg_reviews_per_user_last_7_days = null;
    payload.stats.engagement.avg_dau_last_30_days = null;
    payload.stats.engagement.top_reviewed_words = null;
    payload.stats.timeseries = null;

    const normalized = normalizeFlashcardStatsPayload(payload);
    assert.ok(normalized);
    assert.deepEqual(normalized.partial, ['review_log']);
    assert.equal(normalized.activity.total_active_users, 11);
    assert.equal(normalized.srsHealth.avg_ease_factor, 2.5);
    assert.equal(normalized.srsHealth.rating_total_count, null);
    assert.equal(normalized.srsHealth.ratingDistributionPercent, null);
    assert.equal(normalized.engagement.topReviewedWords, null);
    assert.equal(normalized.timeseries, null);
  });

  test('rejects null field whose source is not listed in partial', () => {
    const payload = makePayload({ partial: ['reviews'] });
    payload.stats.srs_health.rating_total_count = null;
    assert.equal(normalizeFlashcardStatsPayload(payload), null);
  });

  test('stays strict when partial is omitted and a metric is null or missing', () => {
    const withNull = makePayload();
    withNull.stats.srs_health.avg_ease_factor = null;
    assert.equal(normalizeFlashcardStatsPayload(withNull), null);

    const missing = makePayload();
    delete missing.stats.activity.total_manual_stacks;
    assert.equal(normalizeFlashcardStatsPayload(missing), null);
  });

  test('rejects non-array partial payload', () => {
    assert.equal(normalizeFlashcardStatsPayload(makePayload({ partial: 'reviews' })), null);
  });
});
