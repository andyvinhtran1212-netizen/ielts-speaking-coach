import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const siteInfoMock = vi.hoisted(() => ({ fn: vi.fn() }));
vi.mock('server-only', () => ({}));
vi.mock('next/navigation', () => ({ usePathname: () => '/contact' }));
vi.mock('@/lib/site-info', async () => {
  const { AVER_FALLBACK_CONTACT_EMAIL, resolveContactEmail } = await import('@/lib/site-info-model.mjs');
  return {
    getSiteInfo: siteInfoMock.fn,
    getFallbackContactEmail: async () => {
      try {
        return resolveContactEmail(await siteInfoMock.fn());
      } catch {
        return AVER_FALLBACK_CONTACT_EMAIL;
      }
    },
  };
});
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));
vi.mock('@/components/ui/shell/site-operator-footer-slot', () => ({ SiteOperatorFooterSlot: () => null }));
vi.mock('@/app/(public-v2)/contact/contact-operator-section', () => ({ ContactOperatorSection: () => null }));

import ContactPage from '@/app/(public-v2)/contact/page';
import HelpRoutePage from '@/app/(authed-v2-help)/help/page';
import { AVER_FALLBACK_CONTACT_EMAIL, emptySiteInfo } from '@/lib/site-info-model.mjs';

beforeEach(() => {
  siteInfoMock.fn.mockReset();
  Object.assign(window, {
    api: {
      postWith: async () => {
        throw Object.assign(new Error('503'), { status: 503, detail: {} });
      },
    },
  });
});

afterEach(() => {
  cleanup();
});

function fillMessage(text: string) {
  fireEvent.change(screen.getByLabelText('Họ tên'), { target: { value: 'Minh Anh' } });
  fireEvent.change(screen.getByLabelText('Email'), { target: { value: 'khach@example.test' } });
  fireEvent.change(screen.getByLabelText('Chủ đề'), { target: { value: 'enrollment' } });
  fireEvent.change(screen.getByLabelText('Nội dung'), { target: { value: text } });
}

describe('CONTACT-FALLBACK-1 routes (/contact and /help) preserve typed draft across delayed site-info', () => {
  it('/contact keeps typed input while delayed siteInfo resolves and updates 503 fallback email in-place', async () => {
    let resolveSiteInfo!: (v: unknown) => void;
    siteInfoMock.fn.mockImplementationOnce(() => new Promise((resolve) => { resolveSiteInfo = resolve; }));

    render(<ContactPage />);
    fillMessage('Em đang gõ dở câu hỏi trước khi site-info về.');
    const bodyInput = screen.getByLabelText('Nội dung') as HTMLTextAreaElement;

    await act(async () => {
      resolveSiteInfo({
        ...emptySiteInfo(),
        contact: { ...emptySiteInfo().contact, email: 'team@averlearning.com' },
      });
    });

    expect((screen.getByLabelText('Nội dung') as HTMLTextAreaElement)).toBe(bodyInput);
    expect(bodyInput.value).toBe('Em đang gõ dở câu hỏi trước khi site-info về.');

    fireEvent.click(screen.getByRole('button', { name: 'Gửi' }));
    await waitFor(() => expect(screen.getByRole('link', { name: 'Mở email' }).getAttribute('href')).toBe('mailto:team@averlearning.com'));
  });

  it('/help keeps typed search + form draft while delayed siteInfo rejects and falls back to hello@averlearning.com', async () => {
    let rejectSiteInfo!: (err: Error) => void;
    siteInfoMock.fn.mockImplementationOnce(() => new Promise((_res, rej) => { rejectSiteInfo = rej; }));

    render(<HelpRoutePage />);
    fireEvent.change(screen.getByLabelText('Tìm trong Trợ giúp'), { target: { value: 'hoc phi' } });
    fillMessage('Nội dung hỏi sau khi tìm kiếm.');

    await act(async () => {
      rejectSiteInfo(new Error('site-info unavailable'));
    });

    expect((screen.getByLabelText('Tìm trong Trợ giúp') as HTMLInputElement).value).toBe('hoc phi');
    expect((screen.getByLabelText('Nội dung') as HTMLTextAreaElement).value).toBe('Nội dung hỏi sau khi tìm kiếm.');

    fireEvent.click(screen.getByRole('button', { name: 'Gửi' }));
    await waitFor(() => expect(screen.getByRole('link', { name: 'Mở email' }).getAttribute('href')).toBe(`mailto:${AVER_FALLBACK_CONTACT_EMAIL}`));
  });
});
