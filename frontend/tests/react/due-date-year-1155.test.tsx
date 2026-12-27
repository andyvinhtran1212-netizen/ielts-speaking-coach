import { describe, expect, it } from 'vitest';

import {
  DUE_YEAR_MIN,
  SHORT_YEAR_ERROR,
  checkDueDateYear,
  currentVietnamYear,
} from '@/lib/due-date-year';

describe('checkDueDateYear (1155, D-1512)', () => {
  const now = new Date('2026-12-26T10:00:00Z');

  it('computes the current year in Vietnam timezone', () => {
    expect(currentVietnamYear(new Date('2026-12-31T17:30:00Z'))).toBe(2027);
  });

  it('rejects short and extreme years for date and datetime-local values', () => {
    for (const bad of [
      '0001-01-01',
      '0026-12-30',
      '0202-05-01',
      '2019-12-31',
      '2032-01-01',
      '9999-12-31',
      '0026-12-30T19:00',
      '9999-12-31T23:59',
    ]) {
      expect(checkDueDateYear(bad, now)).toBe(SHORT_YEAR_ERROR);
    }
  });

  it('allows empty, yesterday, today, next year, and inclusive bounds', () => {
    expect(checkDueDateYear('', now)).toBeNull();
    expect(checkDueDateYear(null, now)).toBeNull();
    expect(checkDueDateYear(undefined, now)).toBeNull();
    expect(checkDueDateYear(`${DUE_YEAR_MIN}-01-01`, now)).toBeNull();
    expect(checkDueDateYear('2026-12-25', now)).toBeNull();
    expect(checkDueDateYear('2026-12-26', now)).toBeNull();
    expect(checkDueDateYear('2027-12-26', now)).toBeNull();
    expect(checkDueDateYear('2031-12-31T23:59', now)).toBeNull();
  });

  it('ignores non-ISO strings so format validation handles them', () => {
    expect(checkDueDateYear('30/12/2026', now)).toBeNull();
    expect(checkDueDateYear('not-a-date', now)).toBeNull();
  });

  it('supports a custom +10 year bound for access code expiry (1158, D-1516)', () => {
    expect(checkDueDateYear('2036-12-31', now, 10)).toBeNull();
    expect(checkDueDateYear('2037-01-01', now, 10)).toBe(SHORT_YEAR_ERROR);
    expect(checkDueDateYear('0026-12-30', now, 10)).toBe(SHORT_YEAR_ERROR);
    expect(checkDueDateYear('0001-01-01', now, 10)).toBe(SHORT_YEAR_ERROR);
  });
});
