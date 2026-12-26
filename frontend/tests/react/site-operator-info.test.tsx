// SITE-OPERATOR-INFO-1 (D-321): behavioral checks for the server-only footer
// slot and `/contact` operator block.
import { cleanup, render, screen, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

const siteInfoMock = vi.hoisted(() => ({ fn: vi.fn() }));
vi.mock('server-only', () => ({}));
vi.mock('next/server', () => ({ connection: async () => undefined }));
vi.mock('@/lib/site-info', () => ({ getSiteInfo: siteInfoMock.fn }));

import { ContactOperatorSection } from '@/app/(public-v2)/contact/contact-operator-section';
import { SiteOperatorFooterSlot } from '@/components/ui/shell/site-operator-footer-slot';
import { emptySiteInfo } from '@/lib/site-info-model.mjs';

afterEach(() => {
  cleanup();
  siteInfoMock.fn.mockReset();
});

it('SiteOperatorFooterSlot returns null on empty operator or read failure, and renders one line when configured', async () => {
  siteInfoMock.fn.mockResolvedValueOnce(emptySiteInfo());
  const emptyView = await SiteOperatorFooterSlot();
  expect(emptyView).toBeNull();

  siteInfoMock.fn.mockRejectedValueOnce(new Error('backend down'));
  const failedView = await SiteOperatorFooterSlot();
  expect(failedView).toBeNull();

  siteInfoMock.fn.mockResolvedValueOnce({
    ...emptySiteInfo(),
    operator: {
      name: 'Aver Example',
      address: '123 Đường Mẫu',
      reg_label: 'Số ĐKKD',
      reg_no: '0312345678',
      phone: null,
      email: 'hello@example.com',
    },
  });
  const node = await SiteOperatorFooterSlot();
  render(<>{node}</>);
  expect(screen.getByText('Aver Example · 123 Đường Mẫu · Số ĐKKD: 0312345678 · hello@example.com')).toBeTruthy();
});

it('ContactOperatorSection hides when name is missing or read fails, and renders labeled rows when set', async () => {
  siteInfoMock.fn.mockResolvedValueOnce({
    ...emptySiteInfo(),
    operator: { name: null, address: '123 Đường Mẫu', reg_label: 'MST', reg_no: '0312345678', phone: null, email: null },
  });
  const missingName = render(await ContactOperatorSection());
  expect(missingName.container.innerHTML).toBe('');
  missingName.unmount();

  siteInfoMock.fn.mockRejectedValueOnce(new Error('backend down'));
  const failed = render(await ContactOperatorSection());
  expect(failed.container.innerHTML).toBe('');
  failed.unmount();

  siteInfoMock.fn.mockResolvedValueOnce({
    ...emptySiteInfo(),
    operator: {
      name: 'Aver Example',
      address: '123 Đường Mẫu',
      reg_label: 'MST',
      reg_no: '0312345678',
      phone: '0901234567',
      email: 'hello@example.com',
    },
  });
  const node = await ContactOperatorSection();
  render(<>{node}</>);
  const region = within(screen.getByRole('region', { name: 'Thông tin đơn vị cung cấp' }));
  expect(region.getByText('Aver Example')).toBeTruthy();
  expect(region.getByText('123 Đường Mẫu')).toBeTruthy();
  expect(region.getByText('MST')).toBeTruthy();
  expect(region.getByText('0312345678')).toBeTruthy();
  expect(region.getByText('0901234567')).toBeTruthy();
  expect(region.getByText('hello@example.com')).toBeTruthy();
});
