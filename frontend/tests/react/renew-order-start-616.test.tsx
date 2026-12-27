// RENEW-ORDER-START-DATE-1 (#616 · D-731)
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({
  getAt: vi.fn(),
  get: vi.fn(),
  postAtWith: vi.fn(),
}));

vi.mock('@/lib/browser-api', () => ({
  getBrowserJson: api.get,
  getBrowserJsonAt: api.getAt,
  postBrowserJsonAtWith: api.postAtWith,
}));

vi.mock('@/lib/auth/auth-provider', () => ({
  useAuth: () => ({ status: 'signed-in', user: { id: 'u1', email: 'lan@example.com' }, signOut: vi.fn() }),
}));

vi.mock('@/lib/when-global-ready.mjs', () => ({
  whenGlobalReady: async () => true,
}));

import { EnrollOrderPage } from '@/app/(authed-v2-enroll)/enroll/[orderCode]/enroll-order-page';
import { EnrollPage } from '@/app/(public-commerce)/courses/[slug]/enroll/enroll-page';
import type { CourseDetail } from '@/lib/commerce-types';

const NEXT_EXP = '2027-05-06T16:59:59Z';
const NEXT_START_2359 = '2027-02-05T23:59:59.999999+07:00';

const confirmedOrder = (over: Record<string, unknown> = {}) => ({
  order: {
    order_code: 'AVER-R616',
    status: 'confirmed',
    product: { slug: 'writing-65', title: 'Writing 6.5', short_title: 'W6.5' },
    tuition_vnd: 1200000,
    access_days: 90,
    ai_credits: 40,
    credit_valid_days: 90,
    pay_by: '2027-01-12T03:00:00Z',
    created_at: '2027-01-10T02:00:00Z',
    confirmed_at: '2027-01-10T03:00:00Z',
    entitlement_starts_at: '2027-01-10T03:00:00Z',
    entitlement_expires_at: NEXT_EXP,
    credits_granted: 40,
    received_vnd: 1200000,
    overpaid_vnd: null,
    transfer: null,
    ...over,
  },
});

const courseDetail = (over: Partial<CourseDetail> = {}): CourseDetail => ({
  slug: 'writing-65',
  course_code: 'W-65',
  title: 'Writing 6.5',
  short_title: 'W6.5',
  summary: 'Khoá Writing',
  status: 'open',
  tuition_vnd: 1200000,
  access_days: 90,
  ai_credits: 40,
  credit_valid_days: 90,
  credits_expire_note: null,
  credit_carry_percent: 50,
  credit_carry_valid_days: 30,
  level_from: '5.5',
  level_to: '6.5',
  lesson_count: 12,
  author: null,
  features: ['writing'],
  expected_open_on: null,
  faq: null,
  chapters: null,
  viewer: { state: 'enrolled', days_left: 5, can_renew: true, open_order_code: null },
  ...over,
});

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  vi.setSystemTime(new Date('2027-01-10T04:00:00Z'));
  api.getAt.mockReset();
  api.get.mockReset();
  api.postAtWith.mockReset();
  api.get.mockResolvedValue({ items: [] });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe('RENEW-ORDER-START-DATE-1 (#616 · D-731)', () => {
  it('UnlockedScreen keeps normal copy for first-time purchase', async () => {
    api.getAt.mockResolvedValue(confirmedOrder());
    render(<EnrollOrderPage orderCode="AVER-R616" siteContact={null} siteEnroll={null} />);
    expect(await screen.findByText('Writing 6.5 đã mở')).toBeTruthy();
    expect(document.body.textContent).toContain('từ bây giờ');
    expect(document.body.textContent).toContain('cộng vào số lượt bạn đang có');
    expect(screen.getByText('Bắt đầu học')).toBeTruthy();
  });

  it('UnlockedScreen shows next-term date (23:59:59.999999+07:00 -> 06/02/2027) and overpaid copy for early renewal', async () => {
    api.getAt.mockResolvedValue(confirmedOrder({
      entitlement_starts_at: NEXT_START_2359,
      received_vnd: 1500000,
      overpaid_vnd: 300000,
    }));
    render(<EnrollOrderPage orderCode="AVER-R616" siteContact={null} siteEnroll={null} />);
    expect(await screen.findByText('Writing 6.5: đã đăng ký kỳ mới')).toBeTruthy();
    expect(document.body.textContent).toContain('Kỳ mới bắt đầu ngày 06/02/2027, nối tiếp kỳ đang học.');
    expect(document.body.textContent).toContain('40 lượt · dùng được từ 06/02/2027; dùng cho kỹ năng có trong khoá này, trong 90 ngày kể từ ngày đó');
    expect(document.body.textContent).toContain('Thừa tiền · đơn đã xác nhận');
    expect(document.body.textContent).toContain('Đơn đã được xác nhận bình thường.');
    expect(screen.getByText('Tiếp tục học')).toBeTruthy();
    expect(document.body.textContent).not.toContain('từ bây giờ');
    expect(document.body.textContent).not.toContain('cộng vào số lượt bạn đang có');
  });

  it('UnlockedScreen matches carried 7 credits even when the old expired row comes first', async () => {
    api.getAt.mockResolvedValue(confirmedOrder());
    api.get.mockResolvedValue({
      items: [
        { product_slug: 'writing-65', source: 'enrollment_order', expires_at: '2026-12-01T00:00:00Z', credits: { carry_balance: 0 } },
        { product_slug: 'writing-65', source: 'enrollment_order', expires_at: NEXT_EXP, credits: { carry_balance: 7, carry_expires_at: '2027-02-09T16:59:59Z' } },
      ],
    });
    render(<EnrollOrderPage orderCode="AVER-R616" siteContact={null} siteEnroll={null} />);
    expect(await screen.findByText(/Chuyển từ kỳ trước: 7 lượt/)).toBeTruthy();
  });

  it('EnrollPage shows sequential-start notice only when enrolled and renewing, keeping consent line untouched', async () => {
    api.getAt.mockResolvedValue(courseDetail());
    const { container } = render(<EnrollPage course={courseDetail()} />);
    expect(await screen.findByText(/Đơn được xác nhận trước khi kỳ hiện tại hết hạn thì kỳ mới mở nối tiếp/)).toBeTruthy();
    expect(container.textContent).toContain('Lượt chấm AI của kỳ mới dùng được từ ngày kỳ mới mở.');
    expect(container.textContent).toContain('Khoá có thời hạn 90 ngày kể từ ngày mở');

    cleanup();
    const expiredDetail = courseDetail({
      viewer: { state: 'expired', days_left: 0, can_renew: true, open_order_code: null },
    });
    api.getAt.mockResolvedValue(expiredDetail);
    const expired = render(<EnrollPage course={expiredDetail} />);
    await screen.findByText('Bạn đang đăng ký');
    expect(expired.container.textContent).not.toContain('kỳ mới mở nối tiếp');
  });
});
