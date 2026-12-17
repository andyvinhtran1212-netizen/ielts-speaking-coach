import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  buildAssignmentDeadlineHtml,
  formatDeadlineDate,
  formatWritingDeadline,
} from '../lib/writing-assignment-deadline.mjs';

const HOUR_MS = 3600 * 1000;

describe('WR-OVERDUE-1: Writing assignment card deadline rendering', () => {
  test('overdue by 25 hours shows "Quá hạn 1 ngày · hạn dd/mm/yyyy" in red', () => {
    const deadline = '2026-10-27T12:00:00Z';
    const now = Date.parse(deadline) + 25 * HOUR_MS;
    const html = buildAssignmentDeadlineHtml(deadline, now);

    assert.equal(formatWritingDeadline(deadline, now)?.urgency, 'overdue');
    assert.ok(html.includes('text-red-400'), html);
    assert.ok(html.includes('Quá hạn 1 ngày · hạn 27/10/2026'), html);
  });

  test('overdue by 2 hours shows "Quá hạn hôm nay · hạn dd/mm/yyyy" in red', () => {
    const deadline = '2026-10-27T12:00:00Z';
    const now = Date.parse(deadline) + 2 * HOUR_MS;
    const html = buildAssignmentDeadlineHtml(deadline, now);

    assert.equal(formatWritingDeadline(deadline, now)?.urgency, 'overdue');
    assert.ok(html.includes('text-red-400'), html);
    assert.ok(html.includes('Quá hạn hôm nay · hạn 27/10/2026'), html);
  });

  test('overdue by > 1 day (3 days) shows "Quá hạn 3 ngày · hạn dd/mm/yyyy" in red', () => {
    const deadline = '2026-10-27T12:00:00Z';
    const now = Date.parse(deadline) + 73 * HOUR_MS;
    const html = buildAssignmentDeadlineHtml(deadline, now);

    assert.ok(html.includes('text-red-400'), html);
    assert.ok(html.includes('Quá hạn 3 ngày · hạn 27/10/2026'), html);
  });

  test('non-overdue deadline keeps amber "Hạn: dd/mm/yyyy"', () => {
    const deadline = '2026-10-27T12:00:00Z';
    const now = Date.parse(deadline) - 10 * HOUR_MS;
    const html = buildAssignmentDeadlineHtml(deadline, now);

    assert.equal(formatWritingDeadline(deadline, now)?.urgency, 'urgent');
    assert.ok(html.includes('text-amber-300'), html);
    assert.ok(html.includes(`Hạn: ${formatDeadlineDate(deadline)}`), html);
    assert.ok(!html.includes('Quá hạn'), html);
  });

  test('missing deadline omits the deadline line', () => {
    assert.equal(buildAssignmentDeadlineHtml(null, 0), '');
    assert.equal(buildAssignmentDeadlineHtml(undefined, 0), '');
    assert.equal(buildAssignmentDeadlineHtml('', 0), '');
  });

  test('malformed deadline does not throw or break the card', () => {
    const html = buildAssignmentDeadlineHtml('not-a-valid-date', Date.UTC(2026, 9, 30));
    assert.equal(formatWritingDeadline('not-a-valid-date'), null);
    assert.ok(html.includes('text-amber-300'), html);
    assert.ok(html.includes('Hạn: '), html);
  });
});
