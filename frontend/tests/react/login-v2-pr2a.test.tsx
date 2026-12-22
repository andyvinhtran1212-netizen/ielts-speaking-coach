import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { LoginBehavior } from '@/app/(public-auth)/login/login-behavior';
import { IN_APP_UAS } from '../fixtures/in-app-user-agents.mjs';

const fetchMock = vi.fn();
const replace = vi.fn();
const getSession = vi.fn();
const signInWithOAuth = vi.fn();
let userAgent = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) AppleWebKit/605.1.15';

beforeEach(() => {
  fetchMock.mockReset();
  replace.mockReset();
  getSession.mockReset();
  signInWithOAuth.mockReset();
  localStorage.clear();
  sessionStorage.clear();
  window.history.replaceState(null, '', '/login');
  userAgent = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) AppleWebKit/605.1.15';

  getSession.mockResolvedValue({ data: { session: null }, error: null });
  signInWithOAuth.mockResolvedValue({ error: null });
  fetchMock.mockImplementation(async () => new Response('{}', { status: 200 }));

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
  vi.spyOn(window.navigator, 'userAgent', 'get').mockImplementation(() => userAgent);
  Object.assign(realWindow, {
    api: { base: 'https://api.test' },
    getSupabase: () => ({
      auth: {
        getSession,
        exchangeCodeForSession: async () => ({ data: { session: null }, error: null }),
        signInWithOAuth,
        signOut: async () => ({ error: null }),
      },
    }),
  });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('LOGIN-UI-V2 PR 2a (#277, #511, D-598)', () => {
  it('keeps the activation code dialog working for unactivated accounts on /login (D-598)', async () => {
    let activated = false;
    getSession.mockResolvedValue({ data: { session: { access_token: 'h.e30.s' } }, error: null });
    fetchMock.mockImplementation(async (url: string) => {
      if (url.endsWith('/auth/me')) {
        return new Response(JSON.stringify({
          id: 'u-inactive',
          is_active: activated,
          onboarding_completed: true,
          suspended: false,
        }), { status: 200 });
      }
      if (url.endsWith('/auth/activate')) {
        activated = true;
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      return new Response('{}', { status: 200 });
    });

    render(<LoginBehavior googleIcon={null} />);
    const dialog = await screen.findByRole('dialog', { name: 'Kích hoạt tài khoản' });
    const input = within(dialog).getByLabelText('Mã kích hoạt') as HTMLInputElement;
    fireEvent.change(input, { target: { value: 'k7qm-24rt-9xwd' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Kích hoạt' }));

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        'https://api.test/auth/activate',
        expect.objectContaining({
          method: 'POST',
          body: JSON.stringify({ access_code: 'K7QM-24RT-9XWD' }),
        }),
      );
    });
    expect(await within(dialog).findByText('Tài khoản đã được kích hoạt! Đang chuyển tiếp…')).toBeTruthy();
  });

  it('omits email/OTP/password controls in PR 2a', async () => {
    render(<LoginBehavior googleIcon={null} />);
    await screen.findByRole('button', { name: 'Đăng nhập bằng Google' });
    expect(screen.queryByRole('button', { name: /Nhận mã/i })).toBeNull();
    expect(screen.queryByRole('button', { name: /Gửi mã/i })).toBeNull();
    expect(document.querySelector('input[type="email"]')).toBeNull();
    expect(document.querySelector('input[type="password"]')).toBeNull();
  });

  it('shows course enrollment context when next is /courses/<slug>/enroll', async () => {
    window.history.replaceState(null, '', '/login?next=%2Fcourses%2Fwriting-for-ielts%2Fenroll');
    fetchMock.mockImplementation(async (url: string) => {
      if (url.endsWith('/api/courses/writing-for-ielts')) {
        return new Response(JSON.stringify({ title: 'Khoá Writing for IELTS' }), { status: 200 });
      }
      return new Response('{}', { status: 200 });
    });

    render(<LoginBehavior googleIcon={null} />);
    const banner = await screen.findByTestId('login-enroll-context');
    expect(await within(banner).findByText('Bạn đang đăng ký Khoá Writing for IELTS')).toBeTruthy();
    expect(within(banner).getByText(/Xong sẽ quay về đúng đơn đăng ký\./)).toBeTruthy();
  });

  it('renders screen 9 Google error causes with retry button and no email-code button', async () => {
    signInWithOAuth.mockResolvedValueOnce({ error: { message: 'User cancelled popup' } });
    render(<LoginBehavior googleIcon={null} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Đăng nhập bằng Google' }));
    const box = await screen.findByTestId('login-google-error');
    expect(within(box).getByRole('heading', { name: 'Chưa đăng nhập được bằng Google' })).toBeTruthy();
    expect(within(box).getByText(/Trình duyệt chặn cửa sổ Google/)).toBeTruthy();
    expect(within(box).getByRole('button', { name: 'Thử lại với Google' })).toBeTruthy();
    expect(within(box).queryByRole('button', { name: /Nhận mã/i })).toBeNull();

    // Retry clears error card cleanly
    signInWithOAuth.mockResolvedValueOnce({ error: null });
    fireEvent.click(within(box).getByRole('button', { name: 'Thử lại với Google' }));
    await waitFor(() => expect(screen.queryByTestId('login-google-error')).toBeNull());
  });

  it('shows the in-app warning copy directly under the Google button inside an in-app browser (#3377)', async () => {
    userAgent = IN_APP_UAS.zaloAndroid;
    render(<LoginBehavior googleIcon={null} />);
    const google = await screen.findByRole('button', { name: 'Đăng nhập bằng Google' });
    const hint = await screen.findByText('có thể không mở được trong ứng dụng này');
    expect(google.compareDocumentPosition(hint) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });
});
