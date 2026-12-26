// SRS-STUCK-ONE-DAY-1 (mục 767 · D-952): JS sequence & monotonicity grid tests.
import assert from 'node:assert/strict';
import test from 'node:test';

import { computeNextSrsState } from '../lib/flashcard-study-model.mjs';

test('767: Again x3 then on-time Good advances 1, 2, 3, 5, 9, 17, 32', () => {
  let now = Date.parse('2026-12-22T10:00:00+07:00');
  let review = {
    intervalDays: 1,
    easeFactor: 2.5,
    reviewCount: 0,
    lapseCount: 0,
    lastReviewedAt: null,
    nextReviewAt: null,
  };

  for (let i = 0; i < 3; i += 1) {
    const out = computeNextSrsState(review, 'again', { now: new Date(now), floor: 0 });
    const nextAt = new Date(now + out.intervalDays * 86_400_000).toISOString();
    review = { ...out, lastReviewedAt: new Date(now).toISOString(), nextReviewAt: nextAt };
    now += 10 * 60_000;
  }

  assert.ok(Math.abs(review.easeFactor - 1.9) < 1e-9);
  const intervals = [];
  for (let i = 0; i < 7; i += 1) {
    const out = computeNextSrsState(review, 'good', { now: new Date(now), floor: 0 });
    intervals.push(out.intervalDays);
    const nextAt = new Date(now + out.intervalDays * 86_400_000).toISOString();
    review = { ...out, lastReviewedAt: new Date(now).toISOString(), nextReviewAt: nextAt };
    now += out.intervalDays * 86_400_000;
  }
  assert.deepEqual(intervals, [1, 2, 3, 5, 9, 17, 32]);
});

test('767: on-time grid (I=1..200, e=1.3..3.0, floor=0) keeps Good > I, Easy > Good, Again <= Hard <= Good <= Easy', () => {
  const now = new Date('2026-12-22T10:00:00+07:00');
  for (let interval = 1; interval <= 200; interval += 1) {
    const lastReviewedAt = new Date(now.getTime() - interval * 86_400_000).toISOString();
    const nextReviewAt = now.toISOString();
    for (let easeTenths = 13; easeTenths <= 30; easeTenths += 1) {
      const easeFactor = easeTenths / 10;
      const review = {
        intervalDays: interval,
        easeFactor,
        reviewCount: 4,
        lapseCount: 1,
        lastReviewedAt,
        nextReviewAt,
      };
      const again = computeNextSrsState(review, 'again', { now, floor: 0 }).intervalDays;
      const hard = computeNextSrsState(review, 'hard', { now, floor: 0 }).intervalDays;
      const good = computeNextSrsState(review, 'good', { now, floor: 0 }).intervalDays;
      const easy = computeNextSrsState(review, 'easy', { now, floor: 0 }).intervalDays;
      assert.ok(good > interval, `I=${interval} e=${easeFactor} good=${good}`);
      assert.ok(easy > good, `I=${interval} e=${easeFactor} good=${good} easy=${easy}`);
      assert.ok(again <= hard && hard <= good && good <= easy, `I=${interval} e=${easeFactor}`);
    }
  }
});
