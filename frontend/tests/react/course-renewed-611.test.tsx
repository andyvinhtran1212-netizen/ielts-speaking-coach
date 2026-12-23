// COURSE-RENEWED-TWO-ROWS-1 (#611 · D-722)
import { cleanup, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { CreditsEmptyNotice } from '@/components/ui/result/credits-empty-notice';
import { normalizeCourse, onlineMeta, onlineNextTermLine } from '@/lib/course-hub-model.mjs';
import { courseCreditsLine, courseTimeLine, normalizeMyCourses } from '@/lib/account-model.mjs';

const NOW_MS = Date.parse('2027-02-01T03:00:00Z');
const NEXT_START_2359 = '2027-02-05T23:59:59.999999+07:00';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('COURSE-RENEWED-TWO-ROWS-1 (#611 · D-722)', () => {
  it('/course model renders one row, running credits only, and next-term line after +1s VN midnight', () => {
    const hub = normalizeCourse({
      online: [{
        course_code: 'W-65',
        product_slug: 'writing-65',
        title: 'Writing 6.5',
        state: 'active',
        starts_at: null,
        days_left: 95,
        expires_at: '2027-05-06T00:00:00Z',
        can_renew: false,
        renew_order_code: null,
        progress: { done: 3, total: 10 },
        credits_left: 2,
        next_starts_at: NEXT_START_2359,
        next_credits: 40,
      }],
      other_products: [],
      class: null,
      assigned_open: 0,
      has_class: false,
      selected: 'W-65',
      degraded: [],
    });
    expect(hub).not.toBeNull();
    expect(hub!.online).toHaveLength(1);
    expect(onlineMeta(hub!.online[0], NOW_MS)).toBe('còn 95 ngày · 3/10 bài · Còn 2 lượt chấm AI');
    expect(onlineNextTermLine(hub!.online[0], NOW_MS)).toBe('Đã đăng ký kỳ sau, từ 06/02: thêm 40 lượt chấm AI.');

    const noCreditsRow = { ...hub!.online[0], nextCredits: 0 };
    expect(onlineNextTermLine(noCreditsRow, NOW_MS)).toBe('Đã đăng ký kỳ sau, từ 06/02.');

    const futureOnlyRow = { ...hub!.online[0], startsAt: NEXT_START_2359, daysLeft: null, creditsLeft: null, nextStartsAt: null, nextCredits: null };
    expect(onlineMeta(futureOnlyRow, NOW_MS)).toBe('Mở từ 06/02');
    expect(onlineNextTermLine(futureOnlyRow, NOW_MS)).toBeNull();
  });

  it('/account model hides covered expired row even with two products and avoids closed renewal copy', () => {
    const courses = normalizeMyCourses({
      items: [
        {
          course_code: 'W-65', product_slug: 'writing-v1', title: 'Writing v1',
          kind: 'online', state: 'expired', starts_at: '2026-08-01T00:00:00Z', expires_at: '2026-11-01T00:00:00Z',
          can_renew: false, credits: { balance: 0 },
        },
        {
          course_code: 'W-65', product_slug: 'writing-v2', title: 'Writing v2',
          kind: 'online', state: 'active', starts_at: '2026-11-01T00:00:00Z', expires_at: '2027-02-05T23:59:59.999999+07:00',
          days_left: 5, can_renew: false, credits: { balance: 4 },
        },
        {
          course_code: 'W-65', product_slug: 'writing-v2', title: 'Writing v2 kỳ sau',
          kind: 'online', state: 'active', starts_at: NEXT_START_2359, expires_at: '2027-05-06T00:00:00Z',
          days_left: 95, can_renew: false, credits: { balance: 40, usable_from: NEXT_START_2359 },
        },
      ],
    }, NOW_MS);
    expect(courses!.online.map((r) => r.title)).toEqual(['Writing v2', 'Writing v2 kỳ sau']);
    expect(courseTimeLine(courses!.online[1], NOW_MS)).toBe('Bắt đầu 06/02/2027');
    expect(courseCreditsLine(courses!.online[1], NOW_MS)).toBe('40 lượt chấm AI · dùng được từ 06/02');
    expect(courses!.online.every((r) => r.canRenew === false)).toBe(true);
  });

  it('/account model keeps only the latest expired term when all terms are expired (same product and two products)', () => {
    const sameProduct = normalizeMyCourses({
      items: [
        {
          course_code: 'W-65', product_slug: 'writing-65', title: 'Writing 6.5 kỳ 1',
          kind: 'online', state: 'expired', starts_at: '2026-06-14T00:00:00Z', expires_at: '2026-09-14T00:00:00Z',
          can_renew: false, credits: { balance: 0 },
        },
        {
          course_code: 'W-65', product_slug: 'writing-65', title: 'Writing 6.5 kỳ 2',
          kind: 'online', state: 'expired', starts_at: '2026-09-18T00:00:00Z', expires_at: '2026-12-18T00:00:00Z',
          can_renew: true, credits: { balance: 0 },
        },
      ],
    }, NOW_MS);
    expect(sameProduct!.online).toHaveLength(1);
    expect(sameProduct!.online[0].title).toBe('Writing 6.5 kỳ 2');
    expect(sameProduct!.online[0].canRenew).toBe(true);

    const twoProducts = normalizeMyCourses({
      items: [
        {
          course_code: 'W-65', product_slug: 'writing-v1', title: 'Writing v1 cũ',
          kind: 'online', state: 'expired', starts_at: '2026-06-14T00:00:00Z', expires_at: '2026-09-14T00:00:00Z',
          can_renew: false, credits: { balance: 0 },
        },
        {
          course_code: 'W-65', product_slug: 'writing-v2', title: 'Writing v2 mới',
          kind: 'online', state: 'expired', starts_at: '2026-09-18T00:00:00Z', expires_at: '2026-12-18T00:00:00Z',
          can_renew: true, credits: { balance: 0 },
        },
      ],
    }, NOW_MS);
    expect(twoProducts!.online).toHaveLength(1);
    expect(twoProducts!.online[0].title).toBe('Writing v2 mới');
    expect(twoProducts!.online[0].canRenew).toBe(true);
  });

  it('CreditsEmptyNotice shows next-term date with no buy button or Contact Aver when future credits exist', () => {
    const { container } = render(
      <CreditsEmptyNotice
        source="online"
        canRenew={false}
        renewHref="/courses/writing/enroll"
        nextStartsAt={NEXT_START_2359}
        nextCredits={40}
        accountHref="/account"
      />,
    );
    expect(container.textContent).toContain('Lượt của kỳ sau dùng được từ 06/02.');
    expect(container.textContent).not.toContain('Liên hệ Aver');
    expect(within(container).queryByRole('link', { name: /Đăng ký lại/ })).toBeNull();

    cleanup();
    const zeroNext = render(
      <CreditsEmptyNotice
        source="online"
        canRenew={false}
        nextStartsAt={NEXT_START_2359}
        nextCredits={0}
      />,
    );
    expect(zeroNext.container.textContent).toContain('Liên hệ Aver để được cấp thêm lượt.');
    expect(zeroNext.container.textContent).not.toContain('Lượt của kỳ sau');
  });

  it('CreditsEmptyNotice handles non-midnight VN time cleanly', () => {
    render(
      <CreditsEmptyNotice
        source="online"
        canRenew={false}
        nextStartsAt="2027-02-04T15:30:00+07:00"
        nextCredits={25}
      />,
    );
    expect(screen.getByText(/Lượt của kỳ sau dùng được từ 15:30, ngày 04\/02\./)).toBeTruthy();
  });
});
