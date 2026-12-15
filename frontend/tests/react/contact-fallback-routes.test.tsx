import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const siteInfoMock = vi.hoisted(() => ({ fn: vi.fn() }));
vi.mock('server-only', () => ({}));
vi.mock('next/server', () => ({ connection: async () => {} }));
vi.mock('@/lib/site-info', () => ({ getSiteInfo: siteInfoMock.fn }));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));

import { SiteContactForm } from '@/app/(public-v2)/contact/site-contact-form';
import { SiteHelpPage } from '@/app/(authed-v2-help)/help/site-help-page';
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

function fillAndSend() {
  fireEvent.change(screen.getByLabelText('Họ tên'), { target: { value: 'Minh Anh' } });
  fireEvent.change(screen.getByLabelText('Email'), { target: { value: 'khach@example.test' } });
  fireEvent.change(screen.getByLabelText('Chủ đề'), { target: { value: 'enrollment' } });
  fireEvent.change(screen.getByLabelText('Nội dung'), { target: { value: 'Em cần hỗ trợ đăng ký khoá.' } });
  fireEvent.click(screen.getByRole('button', { name: 'Gửi' }));
}

describe('CONTACT-FALLBACK-1 server routes wiring (/contact and /help)', () => {
  it('/contact passes site-info contact.email when non-empty and falls back when empty', async () => {
    siteInfoMock.fn.mockResolvedValueOnce({
      ...emptySiteInfo(),
      contact: { ...emptySiteInfo().contact, email: 'team@averlearning.com' },
    });
    render(await SiteContactForm());
    fillAndSend();
    await waitFor(() => expect(screen.getByRole('link', { name: 'Mở email' }).getAttribute('href')).toBe('mailto:team@averlearning.com'));

    cleanup();
    siteInfoMock.fn.mockResolvedValueOnce(emptySiteInfo());
    render(await SiteContactForm());
    fillAndSend();
    await waitFor(() => expect(screen.getByRole('link', { name: 'Mở email' }).getAttribute('href')).toBe(`mailto:${AVER_FALLBACK_CONTACT_EMAIL}`));
  });

  it('/help passes site-info contact.email when non-empty and falls back when getSiteInfo fails', async () => {
    siteInfoMock.fn.mockResolvedValueOnce({
      ...emptySiteInfo(),
      contact: { ...emptySiteInfo().contact, email: 'care@averlearning.com' },
    });
    render(await SiteHelpPage());
    fillAndSend();
    await waitFor(() => expect(screen.getByRole('link', { name: 'Mở email' }).getAttribute('href')).toBe('mailto:care@averlearning.com'));

    cleanup();
    siteInfoMock.fn.mockRejectedValueOnce(new Error('site-info failed'));
    render(await SiteHelpPage());
    fillAndSend();
    await waitFor(() => expect(screen.getByRole('link', { name: 'Mở email' }).getAttribute('href')).toBe(`mailto:${AVER_FALLBACK_CONTACT_EMAIL}`));
  });
});
