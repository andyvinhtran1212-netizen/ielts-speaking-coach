import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LoginBehavior } from '@/app/(public-auth)/login/login-behavior';
import { CLIENT_ERROR_COPY, NETWORK_ERROR_COPY } from '@/lib/learner-error-message.mjs';

const fetchMock = vi.fn();
const replace = vi.fn();
const getSession = vi.fn();
const exchangeCodeForSession = vi.fn();
const signInWithOAuth = vi.fn();

beforeEach(() => {
  fetchMock.mockReset();
  replace.mockReset();
  getSession.mockReset();
  exchangeCodeForSession.mockReset();
  signInWithOAuth.mockReset();

  localStorage.clear();
  sessionStorage.clear();
  window.history.replaceState(null, '', '/login');

  fetchMock.mockImplementation(async (url: string) => {
    if (url.endsWith('/api/public-stats')) return new Response('{}', { status: 200 });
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
        getSession,
        exchangeCodeForSession,
        signInWithOAuth,
        signOut: async () => ({ error: null }),
      },
    }),
  });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('ERR-VI-COPY-1 (/login Vietnamese error copy)', () => {
  it('translates bootstrap TypeError("Failed to fetch") into Vietnamese network copy', async () => {
    getSession.mockRejectedValueOnce(new TypeError('Failed to fetch'));

    render(<LoginBehavior googleIcon={<span aria-hidden="true">G</span>} />);

    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toBe(NETWORK_ERROR_COPY);
  });

  it('uses caller Vietnamese fallback when signInWithOAuth returns an English status-less error (never raw English or 4xx copy)', async () => {
    getSession.mockResolvedValueOnce({ data: { session: null }, error: null });
    signInWithOAuth.mockResolvedValueOnce({
      error: { message: 'Unsupported provider: provider is not enabled' },
    });

    render(<LoginBehavior googleIcon={<span aria-hidden="true">G</span>} />);

    const btn = await screen.findByRole('button', { name: 'Đăng nhập bằng Google' });
    fireEvent.click(btn);

    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toBe('Không thể mở Google Login. Vui lòng thử lại.');
    expect(alert.textContent).not.toBe(CLIENT_ERROR_COPY);
  });

  it('translates signInWithOAuth TypeError("Failed to fetch") into Vietnamese network copy and preserves Vietnamese Supabase messages', async () => {
    getSession.mockResolvedValueOnce({ data: { session: null }, error: null });
    signInWithOAuth.mockRejectedValueOnce(new TypeError('Failed to fetch'));

    const first = render(<LoginBehavior googleIcon={<span aria-hidden="true">G</span>} />);
    const btn1 = await screen.findByRole('button', { name: 'Đăng nhập bằng Google' });
    fireEvent.click(btn1);
    expect((await screen.findByRole('alert')).textContent).toBe(NETWORK_ERROR_COPY);
    first.unmount();

    getSession.mockResolvedValueOnce({ data: { session: null }, error: null });
    signInWithOAuth.mockResolvedValueOnce({
      error: { message: 'Tài khoản tạm bị khóa bởi nhà cung cấp.' },
    });

    render(<LoginBehavior googleIcon={<span aria-hidden="true">G</span>} />);
    const btn2 = await screen.findByRole('button', { name: 'Đăng nhập bằng Google' });
    fireEvent.click(btn2);
    expect((await screen.findByRole('alert')).textContent).toBe('Tài khoản tạm bị khóa bởi nhà cung cấp.');
  });
});
