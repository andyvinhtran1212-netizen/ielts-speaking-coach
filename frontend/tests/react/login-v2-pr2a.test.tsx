import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { LoginBehavior } from '@/app/(public-auth)/login/login-behavior';
import { IN_APP_UAS } from '../fixtures/in-app-user-agents.mjs';

const COURSE = {
  slug: 'writing-for-ielts', title: 'Khoá Writing for IELTS', status: 'open', short_title: null, summary: null,
  credits_expire_note: null, level_from: null, level_to: null, expected_open_on: null, tuition_vnd: null,
  access_days: null, credit_valid_days: null, credit_carry_percent: null, credit_carry_valid_days: null,
  lesson_count: null, ai_credits: 0, author: null, features: [], course_code: null, faq: null, chapters: null,
  viewer: { state: 'guest', days_left: null, can_renew: false, open_order_code: null },
};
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
    const getWith = vi.fn(async () => COURSE);
    Object.assign(window.api, { getWith });

    render(<LoginBehavior googleIcon={null} />);
    const banner = await screen.findByTestId('login-enroll-context');
    expect(await within(banner).findByText('Bạn đang đăng ký Khoá Writing for IELTS')).toBeTruthy();
    expect(within(banner).getByText(/Xong sẽ quay về đúng đơn đăng ký\./)).toBeTruthy();
    // The shared transport: request id and session checks, and a stale session never sends the login page to itself.
    expect(getWith).toHaveBeenCalledExactlyOnceWith('/api/courses/writing-for-ielts', undefined, { noRedirect: true });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('keeps the general words when the course cannot be read', async () => {
    window.history.replaceState(null, '', '/login?next=%2Fcourses%2Fwriting-for-ielts%2Fenroll');
    const getWith = vi.fn(async () => { throw new Error('HTTP 500'); });
    Object.assign(window.api, { getWith });
    render(<LoginBehavior googleIcon={null} />);
    await screen.findByRole('button', { name: 'Đăng nhập bằng Google' });
    await waitFor(() => expect(getWith).toHaveBeenCalledTimes(1));
    expect(within(screen.getByTestId('login-enroll-context')).getByText('Bạn đang đăng ký khoá học')).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('shows closed guidance, strips URL, and hides primary Google button on ?error=access_denied', async () => {
    window.history.replaceState(null, '', '/login?error=access_denied&error_description=cancelled');
    render(<LoginBehavior googleIcon={null} />);
    const box = await screen.findByTestId('login-google-error');
    expect(window.location.search).toBe('');
    expect(within(box).getByRole('heading', { name: 'Chưa đăng nhập được bằng Google' })).toBeTruthy();
    expect(within(box).getByText(/Cửa sổ Google đã đóng trước khi xong/)).toBeTruthy();
    expect(within(box).getByRole('button', { name: 'Thử lại với Google' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Đăng nhập bằng Google' })).toBeNull();
    expect(within(box).queryByRole('button', { name: /Nhận mã/i })).toBeNull();

    // Retry clears error card cleanly and restores primary Google button
    signInWithOAuth.mockResolvedValueOnce({ error: null });
    fireEvent.click(within(box).getByRole('button', { name: 'Thử lại với Google' }));
    await waitFor(() => expect(screen.queryByTestId('login-google-error')).toBeNull());
  });

  it('shows neutral Google error guidance on non-cancel OAuth callback errors', async () => {
    window.history.replaceState(null, '', '/login?error=server_error');
    render(<LoginBehavior googleIcon={null} />);
    const box = await screen.findByTestId('login-google-error');
    expect(within(box).getByText(/Chưa hoàn tất đăng nhập với Google/)).toBeTruthy();
    expect(within(box).queryByText(/đã đóng/i)).toBeNull();
  });

  it('does not show Google error card when getSession fails on initial page load', async () => {
    getSession.mockResolvedValueOnce({ data: { session: null }, error: { message: 'session read error' } });
    render(<LoginBehavior googleIcon={null} />);
    expect(await screen.findByRole('alert')).toBeTruthy();
    expect(screen.queryByTestId('login-google-error')).toBeNull();
    expect(screen.getByRole('button', { name: 'Đăng nhập bằng Google' })).toBeTruthy();
  });

  it('omits unapproved legal consent line in PR 2a', async () => {
    render(<LoginBehavior googleIcon={null} />);
    await screen.findByRole('button', { name: 'Đăng nhập bằng Google' });
    expect(screen.queryByText(/Tiếp tục là bạn đồng ý với/)).toBeNull();
  });

  it('shows the in-app warning copy directly under the Google button inside an in-app browser (#3377)', async () => {
    userAgent = IN_APP_UAS.zaloAndroid;
    render(<LoginBehavior googleIcon={null} />);
    const google = await screen.findByRole('button', { name: 'Đăng nhập bằng Google' });
    const hint = await screen.findByText('Có thể không mở được trong ứng dụng này.');
    expect(google.compareDocumentPosition(hint) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('a server that never answers the account check gives the buttons back and says so', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      getSession.mockResolvedValue({ data: { session: { access_token: 'h.e30.s' } }, error: null });
      fetchMock.mockImplementation(() => new Promise(() => {}));
      render(<LoginBehavior googleIcon={null} />);
      await waitFor(() => expect(fetchMock).toHaveBeenCalled());
      expect(screen.queryByRole('button', { name: /Google/ })).toBeNull();
      await vi.advanceTimersByTimeAsync(20_000);
      expect(await screen.findByText(/Máy chủ chưa trả lời/)).toBeTruthy();
      expect(screen.getByRole('button', { name: /Google/ })).toBeTruthy();
      expect(replace).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});
