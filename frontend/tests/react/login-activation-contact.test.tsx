import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const siteInfoMock = vi.hoisted(() => ({ fn: vi.fn() }));
vi.mock('@/lib/site-info', () => ({ getSiteInfo: siteInfoMock.fn }));
vi.mock('@/components/ui/shell/site-operator-footer-slot', () => ({ SiteOperatorFooterSlot: () => null }));
vi.mock('next/server', () => ({ connection: async () => {} }));

import LoginPage from '@/app/(public-auth)/login/page';
import { SiteContactChannels } from '@/app/(public-auth)/login/site-contact-channels';
import { LoginBehavior } from '@/app/(public-auth)/login/login-behavior';
import { emptySiteInfo } from '@/lib/site-info-model.mjs';

const STORE_KEY = 'sb-proj-auth-token';
const jwt = (claims: object) => `h.${btoa(JSON.stringify(claims)).replace(/=+$/, '')}.s`;
const fetchMock = vi.fn();
const replace = vi.fn();
const signOut = vi.fn();

beforeEach(() => {
  siteInfoMock.fn.mockReset();
  fetchMock.mockReset();
  replace.mockReset();
  signOut.mockReset();
  localStorage.clear();
  sessionStorage.clear();
  window.history.replaceState(null, '', '/login');
  const session = { access_token: jwt({ session_id: 'sid-inactive' }) };
  localStorage.setItem(STORE_KEY, JSON.stringify(session));
  fetchMock.mockImplementation(async (url: string) => {
    if (url.endsWith('/api/public-stats')) return new Response('{}', { status: 200 });
    if (url.endsWith('/auth/me')) {
      return new Response(JSON.stringify({ id: 'u-1', is_active: false, onboarding_completed: false }), { status: 200 });
    }
    if (url.endsWith('/auth/activate')) {
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }
    throw new Error(`unexpected ${url}`);
  });
  const realWindow = window;
  const location = {
    get search() { return realWindow.location.search; },
    get hash() { return realWindow.location.hash; },
    get origin() { return realWindow.location.origin; },
    replace,
  };
  vi.stubGlobal('window', new Proxy(realWindow, {
    get: (target, key) => (key === 'location' ? location : Reflect.get(target, key, target)),
  }));
  vi.stubGlobal('fetch', fetchMock);
  Object.assign(realWindow, {
    api: { base: 'https://api.test' },
    getSupabase: () => ({
      auth: {
        getSession: async () => ({ data: { session }, error: null }),
        exchangeCodeForSession: async () => ({ data: { session: null }, error: null }),
        signInWithOAuth: async () => ({ error: null }),
        signOut,
      },
    }),
  });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it('ACTIVATE-CONTACT-1: renders configured Zalo/email channels inside activation dialog while keeping Activate and Sign out actions', async () => {
  render(
    <LoginBehavior
      googleIcon={null}
      contact={{
        email: 'support@averlearning.com',
        phone: null,
        zalo: 'https://zalo.me/averlearning',
        reply_hours: null,
      }}
    />,
  );

  const dialog = await screen.findByRole('dialog', { name: 'Kích hoạt tài khoản' });
  expect(within(dialog).getByText('Chưa có mã? Liên hệ để nhận mã kích hoạt:')).toBeTruthy();
  expect(within(dialog).queryByText('Liên hệ giáo viên để nhận mã kích hoạt')).toBeNull();
  const zaloLink = within(dialog).getByRole('link', { name: 'https://zalo.me/averlearning' });
  expect(zaloLink.getAttribute('href')).toBe('https://zalo.me/averlearning');
  expect(within(dialog).getByRole('link', { name: 'support@averlearning.com' }).getAttribute('href')).toBe('mailto:support@averlearning.com');

  const signOutBtn = within(dialog).getByRole('button', { name: 'Đăng xuất' });
  expect(signOutBtn).toBeTruthy();

  fireEvent.change(within(dialog).getByLabelText('Mã kích hoạt'), { target: { value: 'AVER-01' } });
  fireEvent.click(within(dialog).getByRole('button', { name: 'Kích hoạt' }));
  await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(
    'https://api.test/auth/activate',
    expect.objectContaining({ method: 'POST' }),
  ));
});

it('ACTIVATE-CONTACT-1: renders /contact fallback link when site-info contact is empty', async () => {
  render(<LoginBehavior googleIcon={null} contact={emptySiteInfo().contact} />);

  const dialog = await screen.findByRole('dialog', { name: 'Kích hoạt tài khoản' });
  expect(within(dialog).getByText('Chưa có mã? Liên hệ để nhận mã kích hoạt:')).toBeTruthy();
  const link = within(dialog).getByRole('link', { name: 'Gửi lời nhắn qua trang Liên hệ' });
  expect(link.getAttribute('href')).toBe('/contact');
});

it('ACTIVATE-CONTACT-1: LoginPage renders immediately via Suspense fallback while getSiteInfo is pending', async () => {
  siteInfoMock.fn.mockImplementationOnce(() => new Promise(() => {}));
  render(<LoginPage />);

  const dialog = await screen.findByRole('dialog', { name: 'Kích hoạt tài khoản' });
  expect(within(dialog).getByRole('link', { name: 'Gửi lời nhắn qua trang Liên hệ' }).getAttribute('href')).toBe('/contact');
});

it('ACTIVATE-CONTACT-1: SiteContactChannels resolves real site-info contact and degrades to emptySiteInfo when getSiteInfo throws', async () => {
  siteInfoMock.fn.mockResolvedValueOnce({
    contact: {
      email: 'support@averlearning.com',
      phone: null,
      zalo: 'https://zalo.me/averlearning',
      reply_hours: null,
    },
  });
  render(await SiteContactChannels());
  expect(screen.getByRole('link', { name: 'https://zalo.me/averlearning' }).getAttribute('href')).toBe('https://zalo.me/averlearning');
  expect(screen.getByRole('link', { name: 'support@averlearning.com' }).getAttribute('href')).toBe('mailto:support@averlearning.com');

  cleanup();
  siteInfoMock.fn.mockRejectedValueOnce(new Error('backend down'));
  render(await SiteContactChannels());
  expect(screen.getByRole('link', { name: 'Gửi lời nhắn qua trang Liên hệ' }).getAttribute('href')).toBe('/contact');
});
