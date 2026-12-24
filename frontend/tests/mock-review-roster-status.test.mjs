/**
 * mock-review-roster-status.test.mjs — the roster's "Trạng thái" column reflects
 * the whole review lifecycle (queued → claimed → reviewed → released), not just
 * whether the row was claimed.
 *
 * Why: claimed_by is set at claim and cleared only by unclaim, so it stays true
 * through 'reviewed' and 'released'. A cell keyed off that flag showed "đã nhận"
 * for all three, and an admin who had just published a result saw no sign of it.
 *
 * LEGACYJS-0075 W2 retired `admin-mock-reviews.js`; this file pins the model.
 * The rendered column: tests/react/admin-mock-reviews-v2.test.tsx.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import { normalizeReviewRoster } from '../lib/admin-mock-reviews-model.mjs';

const rosterRow = (over) => ({
  sitting_id: 's1', review_id: 'r1', student_name: 'An', sitting_status: 'submitted', claimed: true,
  listening: {}, reading: {}, writing: {}, speaking: { count: 0 }, ...over,
});

describe('admin-mock-reviews — roster status column tracks the lifecycle', () => {
  // An unknown status must never render an empty pill. The Next model goes one
  // step further than the legacy claim-flag fallback: such a row is malformed.
  test('an unknown status is refused by the model, never rendered blank', () => {
    const ok = normalizeReviewRoster({ roster: [rosterRow({ review_status: 'released' })] });
    assert.equal(ok.rows[0].reviewStatus, 'released');
    const bad = normalizeReviewRoster({ roster: [rosterRow({ review_status: 'archived' })] });
    assert.equal(bad.rows.length, 0);
    assert.equal(bad.malformedCount, 1);
  });
});
