import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';

import { CreditsEmptyNotice } from '@/components/ui/result/credits-empty-notice';

afterEach(cleanup);

// "mua" and "giá" as whole words (the substring "giá" also sits inside "giáo viên").
const SELLING = /(^|[\s.,·])(mua|giá)([\s.,·]|$)/i;

describe('CreditsEmptyNotice', () => {
  it('class: tells the learner to contact the teacher, no renew button', () => {
    const { container } = render(<CreditsEmptyNotice source="class" canRenew renewHref="/courses/x/enroll" />);
    expect(screen.getByText(/Liên hệ giáo viên để được cấp thêm/)).toBeTruthy();
    expect(screen.queryByRole('link')).toBeNull();
    expect(container.textContent).not.toMatch(SELLING);
  });

  it('online + can_renew: a renew button with the credit count', () => {
    const { container } = render(<CreditsEmptyNotice source="online" canRenew renewHref="/courses/x/enroll" renewCredits={20} />);
    const link = screen.getByRole('link', { name: 'Đăng ký lại khoá · kèm 20 lượt' });
    expect(link.getAttribute('href')).toBe('/courses/x/enroll');
    expect(container.textContent).not.toMatch(SELLING);
  });

  it('online + can_renew without ai_credits: the button stays, the count goes', () => {
    render(<CreditsEmptyNotice source="online" canRenew renewHref="/courses/x/enroll" />);
    expect(screen.getByRole('link', { name: 'Đăng ký lại khoá' })).toBeTruthy();
  });

  it('online + cannot renew: contact Aver with the shared contact block', () => {
    const { container } = render(
      <CreditsEmptyNotice source="online" canRenew={false} renewHref="/courses/x/enroll" contact={{ email: 'hello@example.com' }} />,
    );
    expect(screen.getByText(/Liên hệ Aver để được cấp thêm lượt/)).toBeTruthy();
    expect(screen.getByRole('link', { name: 'hello@example.com' })).toBeTruthy();
    expect(screen.queryByText(/Đăng ký lại khoá/)).toBeNull();
    expect(container.textContent).not.toMatch(SELLING);
  });

  it.each([
    ['no credit_source', { canRenew: true }],
    ['courses lookup not known', { source: 'online' as const, canRenew: null }],
    ['courses lookup not loaded', { source: 'online' as const }],
  ])('%s: generic line, no renew button and no Aver contact line', (_name, props) => {
    const { container } = render(<CreditsEmptyNotice renewHref="/courses/x/enroll" {...props} />);
    expect(screen.getByText('Bạn đã hết lượt chấm AI.')).toBeTruthy();
    expect(screen.queryByRole('link')).toBeNull();
    expect(container.textContent).not.toMatch(/Liên hệ Aver/);
  });

  it('says drafts are kept and not charged', () => {
    render(<CreditsEmptyNotice source="class" />);
    expect(screen.getByText(/được lưu nháp và không trừ lượt/)).toBeTruthy();
  });
});
