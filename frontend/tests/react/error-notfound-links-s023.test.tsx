import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import RouteError from '@/app/error';
import GlobalError from '@/app/global-error';
import NotFoundCard from '@/app/not-found-card';
import { SIGNED_OUT_SESSION_KEY } from '@/lib/auth/sign-out-state.mjs';

const STORE_KEY = 'sb-huwsmtubwulikhlmcirx-auth-token';
const jwt = (claims: object) => `h.${btoa(JSON.stringify(claims)).replace(/=+$/, '')}.s`;

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  delete (window as any).getSupabase;
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  cleanup();
  document.querySelectorAll('iframe').forEach((frame) => frame.remove());
  localStorage.clear();
  sessionStorage.clear();
  delete (window as any).getSupabase;
  vi.restoreAllMocks();
});

describe('K-D52-S023: /404 and /error session-aware home links + /help link', () => {
  it('NotFoundCard routes signed-out visitors to / and keeps Grammar Wiki link', async () => {
    render(<NotFoundCard />);
    await act(async () => {});
    expect(screen.getByRole('link', { name: 'Về trang chủ' }).getAttribute('href')).toBe('/');
    expect(screen.getByRole('link', { name: 'Mở Grammar Wiki' }).getAttribute('href')).toBe('/grammar');
  });

  it('NotFoundCard routes signed-in learners to /home from persisted Supabase token when getSupabase is absent', async () => {
    localStorage.setItem(STORE_KEY, JSON.stringify({
      access_token: jwt({ session_id: 'sid-active' }),
      expires_at: Math.floor(Date.now() / 1000) + 3600,
    }));

    render(<NotFoundCard />);
    await waitFor(() => {
      expect(screen.getByRole('link', { name: 'Về trang chủ' }).getAttribute('href')).toBe('/home');
    });

    act(() => {
      document.dispatchEvent(new CustomEvent('av-chrome-signed-out'));
    });
    expect(screen.getByRole('link', { name: 'Về trang chủ' }).getAttribute('href')).toBe('/');
  });

  it('NotFoundCard ignores expired tokens and signed-out tab sessions', async () => {
    localStorage.setItem(STORE_KEY, JSON.stringify({
      access_token: jwt({ session_id: 'sid-ended' }),
      expires_at: Math.floor(Date.now() / 1000) + 3600,
    }));
    sessionStorage.setItem(SIGNED_OUT_SESSION_KEY, 'sid-ended');

    const first = render(<NotFoundCard />);
    await act(async () => {});
    expect(screen.getByRole('link', { name: 'Về trang chủ' }).getAttribute('href')).toBe('/');
    first.unmount();

    sessionStorage.clear();
    localStorage.setItem(STORE_KEY, JSON.stringify({
      access_token: jwt({ session_id: 'sid-old', exp: Math.floor(Date.now() / 1000) - 60 }),
    }));
    render(<NotFoundCard />);
    await act(async () => {});
    expect(screen.getByRole('link', { name: 'Về trang chủ' }).getAttribute('href')).toBe('/');
  });

  it('RouteError exposes "Báo lỗi này" -> /help and routes "Về trang chủ" by active Supabase session', async () => {
    const reset = vi.fn();
    let authChangeListener: ((event: string, session: unknown) => void) | null = null;
    (window as any).getSupabase = () => ({
      auth: {
        getSession: async () => ({ data: { session: { access_token: jwt({ session_id: 'sid-live' }) } } }),
        onAuthStateChange: (cb: (event: string, session: unknown) => void) => {
          authChangeListener = cb;
          return { data: { subscription: { unsubscribe: vi.fn() } } };
        },
      },
    });

    const error = Object.assign(new Error('boom'), { digest: 'err-42' });
    render(<RouteError error={error} reset={reset} />);

    await waitFor(() => {
      expect(screen.getByRole('link', { name: 'Về trang chủ' }).getAttribute('href')).toBe('/home');
    });
    expect(screen.getByRole('link', { name: 'Báo lỗi này' }).getAttribute('href')).toBe('/help');
    expect(screen.getByText(/Báo lỗi này\./)).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Thử lại' }));
    expect(reset).toHaveBeenCalledTimes(1);

    act(() => {
      authChangeListener?.('SIGNED_OUT', null);
    });
    expect(screen.getByRole('link', { name: 'Về trang chủ' }).getAttribute('href')).toBe('/');
  });

  it('GlobalError routes signed-in learners to /home while keeping / for guests', async () => {
    localStorage.setItem(STORE_KEY, JSON.stringify({
      access_token: jwt({ session_id: 'sid-global' }),
      expires_at: Math.floor(Date.now() / 1000) + 3600,
    }));
    const frame = document.body.appendChild(document.createElement('iframe'));
    const container = frame.contentDocument!;
    const view = render(<GlobalError error={new Error('root')} reset={() => {}} />, { container });

    await waitFor(() => {
      expect(view.getByRole('link', { name: 'Về trang chủ' }).getAttribute('href')).toBe('/home');
    });
  });
});
