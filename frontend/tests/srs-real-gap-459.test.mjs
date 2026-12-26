import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

import {
  applyReviewReceipt,
  computeNextSrsState,
  nextIntervalLabel,
} from '../lib/flashcard-study-model.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const cases = JSON.parse(
  readFileSync(path.join(__dirname, 'fixtures', 'srs-real-gap-cases.json'), 'utf8'),
);

describe('SRS-REAL-GAP-1 shared parity fixture (#459, D-521)', () => {
  for (const c of cases) {
    test(c.name, () => {
      const review = {
        intervalDays: c.interval_days,
        easeFactor: c.ease_factor,
        reviewCount: c.review_count,
        lapseCount: c.lapse_count,
        lastReviewedAt: c.last_reviewed_at ?? '',
        nextReviewAt: c.next_review_at ?? '',
      };
      const out = computeNextSrsState(review, c.rating, { now: c.now, floor: c.floor });
      assert.equal(out.intervalDays, c.expected_interval);
      assert.ok(Math.abs(out.easeFactor - c.expected_ease) < 1e-9);
      assert.equal(out.lapseCount, c.expected_lapse);
    });
  }

  test('applyReviewReceipt turns null review into full object and infers lastReviewedAt + lapseCount (C2)', () => {
    const first = applyReviewReceipt(null, 'good', {
      replayed: false,
      intervalDays: 2,
      easeFactor: 2.5,
      reviewCount: 1,
      nextReviewAt: '2026-12-24T05:00:00.000Z',
    });
    assert.deepEqual(first, {
      intervalDays: 2,
      easeFactor: 2.5,
      reviewCount: 1,
      lapseCount: 0,
      lastReviewedAt: '2026-12-22T05:00:00.000Z',
      nextReviewAt: '2026-12-24T05:00:00.000Z',
    });
    assert.equal(nextIntervalLabel({ review: first }, 'good', '2026-12-22T06:00:00.000Z'), '2 ngày');

    const lapsed = applyReviewReceipt(first, 'again', {
      replayed: false,
      intervalDays: 0,
      easeFactor: 2.3,
      reviewCount: 2,
      nextReviewAt: '2026-12-22T06:00:00.000Z',
    });
    assert.equal(lapsed.lapseCount, 1);
    assert.equal(lapsed.lastReviewedAt, '2026-12-22T06:00:00.000Z');

    const replayed = applyReviewReceipt(lapsed, 'again', {
      replayed: true,
      intervalDays: 0,
      easeFactor: 2.3,
      reviewCount: 2,
      nextReviewAt: '2026-12-22T06:00:00.000Z',
    });
    assert.equal(replayed.lapseCount, 1);
  });
});
