// SITE-OPERATOR-INFO-1 (#293, PR #3511): behavioral React rendering replacements
// for the retired JSX source-regex assertions in landing-links-u09.test.mjs and
// library-shelves.test.mjs (TESTPOLICY-0057, docs/TEST_INVARIANT_LEDGER.md).
import { cleanup, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('server-only', () => ({}));
vi.mock('next/server', () => ({ connection: async () => undefined }));
vi.mock('next/navigation', () => ({ usePathname: () => '/library' }));
vi.mock('@/styles/av2/fonts', () => ({ av2FontClass: 'av2-fonts' }));
vi.mock('@/lib/commerce-api', () => ({ getCatalog: vi.fn(async () => ({ items: [] })) }));
vi.mock('@/lib/home-data', () => ({ getLibrarySummary: vi.fn(async () => null) }));
vi.mock('@/lib/site-info', () => ({
  getSiteInfo: vi.fn(async () => ({
    contact: { email: null, phone: null, zalo: null, reply_hours: null },
    enroll: { office_hours: null, confirm_sla: null, escalate_after: null },
    operator: { name: null, address: null, reg_label: null, reg_no: null, phone: null, email: null },
    login_code_enabled: false,
    enroll_prelearn_chapter1: false,
    orders_open: null,
  })),
}));
vi.mock('@/app/(marketing)/home-sample', () => ({ getHomeSample: vi.fn(async () => null) }));
vi.mock('@/app/(marketing)/home-faq', () => ({ HomeFaq: () => null }));
vi.mock('@/app/(marketing)/home-band-picker', () => ({ HomeBandPicker: () => null }));
vi.mock('@/components/ui/shell/site-operator-footer-slot', () => ({
  SiteOperatorFooterSlot: () => <p data-testid="operator-slot">Đơn vị mẫu</p>,
}));

import HomePage from '@/app/(marketing)/page';
import { HomeFrame } from '@/app/(marketing)/home-frame';
import { CommerceFrame } from '@/app/(public-commerce)/commerce-frame';
import PublicLibraryLayout from '@/app/(public-library)/layout';
import { LibraryFrame } from '@/app/(public-library)/library-frame';
import { PublicV2Frame } from '@/app/(public-v2)/public-frame';
import type { SiteOperator } from '@/lib/site-info-model.mjs';

afterEach(cleanup);

const OPERATOR: SiteOperator = {
  name: 'Hộ kinh doanh Aver Example',
  address: '123 Đường Mẫu, TP.HCM',
  reg_label: 'MST',
  reg_no: '0312345678',
  phone: '0901234567',
  email: 'hello@example.com',
};

const EXPECTED_FOOTER_LABELS = ['Giới thiệu', 'Khoá học', 'Thư viện', 'Điều khoản', 'Quyền riêng tư', 'Liên hệ'];
const EXPECTED_FOOTER_HREFS = ['/about', '/', '/library', '/terms', '/privacy', '/contact'];

describe('SITE-OPERATOR-INFO-1: guest shell & operator forwarding (behavioral)', () => {
  it('HomePage renders inside guest PublicShell with logo -> /, 6 public footer links, and operatorSlot', () => {
    render(<HomePage />);
    const banner = screen.getByRole('banner');
    expect(within(banner).getByRole('link', { name: /Aver Learning/ }).getAttribute('href')).toBe('/');

    const footerNav = screen.getByRole('navigation', { name: 'Chân trang' });
    const footerLinks = within(footerNav).getAllByRole('link');
    expect(footerLinks.map((a) => a.textContent)).toEqual(EXPECTED_FOOTER_LABELS);
    expect(footerLinks.map((a) => a.getAttribute('href'))).toEqual(EXPECTED_FOOTER_HREFS);
    expect(within(footerNav).queryByRole('link', { name: 'Trang chủ' })).toBeNull();

    const footer = screen.getByRole('contentinfo');
    expect(footer.textContent).toContain('© 2026 Aver Learning');
    expect(within(footer).getByTestId('operator-slot').textContent).toBe('Đơn vị mẫu');
  });

  it('PublicLibraryLayout wraps children in LibraryFrame -> PublicShell(active="library") with operatorSlot', () => {
    render(<PublicLibraryLayout><p>Kệ sách</p></PublicLibraryLayout>);
    expect(screen.getAllByRole('main')).toHaveLength(1);
    expect(screen.getByText('Kệ sách')).toBeTruthy();

    const nav = screen.getByRole('navigation', { name: 'Khu công khai' });
    expect(within(nav).getByRole('link', { name: 'Thư viện' }).getAttribute('aria-current')).toBe('page');
    expect(within(nav).getByRole('link', { name: 'Khoá học' }).hasAttribute('aria-current')).toBe(false);

    const footer = screen.getByRole('contentinfo');
    expect(within(footer).getByTestId('operator-slot').textContent).toBe('Đơn vị mẫu');
  });

  it.each([
    { name: 'HomeFrame', Frame: HomeFrame },
    { name: 'CommerceFrame', Frame: CommerceFrame },
    { name: 'LibraryFrame', Frame: LibraryFrame },
    { name: 'PublicV2Frame', Frame: PublicV2Frame },
  ])('$name forwards operator and operatorSlot to PublicFooter for guests and hides when null', ({ Frame }) => {
    const withOp = render(<Frame operator={OPERATOR}><p>Nội dung</p></Frame>);
    const footer = within(withOp.getByRole('contentinfo'));
    expect(footer.getByText('Hộ kinh doanh Aver Example · 123 Đường Mẫu, TP.HCM · MST: 0312345678 · 0901234567 · hello@example.com')).toBeTruthy();
    withOp.unmount();

    const withNull = render(<Frame operator={null}><p>Nội dung</p></Frame>);
    expect(withNull.container.querySelectorAll('footer p')).toHaveLength(1);
    withNull.unmount();

    render(<Frame operatorSlot={<p data-testid="forwarded-slot">Từ slot</p>}><p>Nội dung</p></Frame>);
    expect(within(screen.getByRole('contentinfo')).getByTestId('forwarded-slot').textContent).toBe('Từ slot');
  });
});
