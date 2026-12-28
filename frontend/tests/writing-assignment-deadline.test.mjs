import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  buildAssignmentDeadlineHtml,
  formatWritingDeadline,
} from '../lib/writing-assignment-deadline.mjs';

const HOUR_MS = 3600 * 1000;

describe('WR-OVERDUE-1: Writing assignment card deadline rendering', () => {
  test('overdue by 25 hours shows "Quá hạn 1 ngày · hạn HH:mm, dd/mm" in red', () => {
    const deadline = '2026-10-27T12:00:00Z';
    const now = Date.parse(deadline) + 25 * HOUR_MS;
    const html = buildAssignmentDeadlineHtml(deadline, now);

    assert.equal(formatWritingDeadline(deadline, now)?.urgency, 'overdue');
    assert.ok(html.includes('text-red-400'), html);
    assert.ok(html.includes('Quá hạn 1 ngày · hạn 19:00, 27/10'), html);
  });

  test('overdue by 2 hours shows "Quá hạn hôm nay · hạn HH:mm, dd/mm" in red', () => {
    const deadline = '2026-10-27T12:00:00Z';
    const now = Date.parse(deadline) + 2 * HOUR_MS;
    const html = buildAssignmentDeadlineHtml(deadline, now);

    assert.equal(formatWritingDeadline(deadline, now)?.urgency, 'overdue');
    assert.ok(html.includes('text-red-400'), html);
    assert.ok(html.includes('Quá hạn hôm nay · hạn 19:00, 27/10'), html);
  });

  test('overdue by > 1 day (3 days) shows "Quá hạn 3 ngày · hạn HH:mm, dd/mm" in red', () => {
    const deadline = '2026-10-27T12:00:00Z';
    const now = Date.parse(deadline) + 73 * HOUR_MS;
    const html = buildAssignmentDeadlineHtml(deadline, now);

    assert.ok(html.includes('text-red-400'), html);
    assert.ok(html.includes('Quá hạn 3 ngày · hạn 19:00, 27/10'), html);
  });

  test('non-overdue deadline keeps amber "Hạn: HH:mm, dd/mm"', () => {
    const deadline = '2026-10-27T12:00:00Z';
    const now = Date.parse(deadline) - 10 * HOUR_MS;
    const html = buildAssignmentDeadlineHtml(deadline, now);

    assert.equal(formatWritingDeadline(deadline, now)?.urgency, 'urgent');
    assert.ok(html.includes('text-amber-300'), html);
    assert.ok(html.includes('Hạn: 19:00, 27/10<'), html);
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

const text = (deadline, now) => buildAssignmentDeadlineHtml(deadline, Date.parse(now)).replace(/<[^>]*>/g, '');

describe('WRITING-DEADLINE-HOUR-1: due hour and overdue days follow the Vietnam clock', () => {
  for (const [name, deadline, now, expected] of [
    ['the morning of the due day', '2026-12-23T17:00:00+07:00', '2026-12-23T08:00:00+07:00', 'Hạn: 17:00, 23/12'],
    ['the same evening', '2026-12-23T17:00:00+07:00', '2026-12-23T21:00:00+07:00', 'Quá hạn hôm nay · hạn 17:00, 23/12'],
    ['the next morning, under 24 hours', '2026-12-23T17:00:00+07:00', '2026-12-24T08:00:00+07:00', 'Quá hạn 1 ngày · hạn 17:00, 23/12'],
    ['two mornings later', '2026-12-23T17:00:00+07:00', '2026-12-25T08:00:00+07:00', 'Quá hạn 2 ngày · hạn 17:00, 23/12'],
    ['due 23:59, seen at 00:01', '2026-12-23T23:59:00+07:00', '2026-12-24T00:01:00+07:00', 'Quá hạn 1 ngày · hạn 23:59, 23/12'],
    ['due at midnight', '2026-12-24T00:00:00+07:00', '2026-12-23T20:00:00+07:00', 'Hạn: 00:00, 24/12'],
    ['midnight deadline, later that day', '2026-12-24T00:00:00+07:00', '2026-12-24T09:00:00+07:00', 'Quá hạn hôm nay · hạn 00:00, 24/12'],
    ['a deadline in the next year', '2027-01-05T17:00:00+07:00', '2026-12-23T08:00:00+07:00', 'Hạn: 17:00, 05/01/2027'],
    ['last minute of the year, before it', '2026-12-31T23:59:00+07:00', '2026-12-31T23:00:00+07:00', 'Hạn: 23:59, 31/12'],
    ['last minute of the year, seen in the new year', '2026-12-31T23:59:00+07:00', '2027-01-01T00:01:00+07:00', 'Quá hạn 1 ngày · hạn 23:59, 31/12/2026'],
    ['first minute of the year, same day', '2027-01-01T00:01:00+07:00', '2027-01-01T00:02:00+07:00', 'Quá hạn hôm nay · hạn 00:01, 01/01'],
  ]) {
    test(name, () => assert.equal(text(deadline, now), expected));
  }

  test('time left still counts hours, not calendar days', () => {
    const now = Date.parse('2026-12-23T20:00:00+07:00');
    assert.equal(formatWritingDeadline('2026-12-24T01:00:00+07:00', now)?.label, 'Còn 5 giờ');
    assert.equal(formatWritingDeadline('2026-12-25T10:00:00+07:00', now)?.label, 'Còn 2 ngày');
  });

  test('every case above holds on a device set to Los Angeles', { skip: process.env.DEADLINE_TZ_CHILD === '1' }, () => {
    const env = { ...process.env, TZ: 'America/Los_Angeles', DEADLINE_TZ_CHILD: '1' };
    delete env.NODE_TEST_CONTEXT;
    const run = spawnSync(process.execPath, ['--test', fileURLToPath(import.meta.url)], { env, encoding: 'utf8' });
    assert.equal(run.status, 0, run.stdout);
  });
});
