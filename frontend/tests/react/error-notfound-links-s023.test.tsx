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

  it('NotFoundCard routes signed-in learners to /home from persisted Supabase token and reverts on cross-tab sign-out', async () => {
    const tokenPayload = JSON.stringify({
      access_token: jwt({ session_id: 'sid-active' }),
      expires_at: Math.floor(Date.now() / 1000) + 3600,
    });
    localStorage.setItem(STORE_KEY, tokenPayload);

    render(<NotFoundCard />);
    await waitFor(() => {
      expect(screen.getByRole('link', { name: 'Về trang chủ' }).getAttribute('href')).toBe('/home');
    });

    // Cross-tab sign-out deletes the Supabase storage entry and dispatches `storage`.
    localStorage.removeItem(STORE_KEY);
    act(() => {
      window.dispatchEvent(new StorageEvent('storage', {
        key: STORE_KEY,
        oldValue: tokenPayload,
        newValue: null,
        storageArea: window.localStorage,
      }));
    });
    await waitFor(() => {
      expect(screen.getByRole('link', { name: 'Về trang chủ' }).getAttribute('href')).toBe('/');
    });

    // Storage event back to /home, then explicit sign-out event resets to /.
    localStorage.setItem(STORE_KEY, tokenPayload);
    act(() => {
      window.dispatchEvent(new StorageEvent('storage', { key: STORE_KEY, newValue: tokenPayload, storageArea: window.localStorage }));
    });
    await waitFor(() => {
      expect(screen.getByRole('link', { name: 'Về trang chủ' }).getAttribute('href')).toBe('/home');
    });
    act(() => {
      document.dispatchEvent(new CustomEvent('av-chrome-signed-out'));
    });
    expect(screen.getByRole('link', { name: 'Về trang chủ' }).getAttribute('href')).toBe('/');
  });

  it('NotFoundCard ignores user-only payloads, tokens missing expiry, expired tokens, and signed-out tab sessions', async () => {
    localStorage.setItem(STORE_KEY, JSON.stringify({ user: { id: 'u-without-token' } }));
    const userOnlyView = render(<NotFoundCard />);
    await act(async () => {});
    expect(screen.getByRole('link', { name: 'Về trang chủ' }).getAttribute('href')).toBe('/');
    userOnlyView.unmount();

    localStorage.setItem(STORE_KEY, JSON.stringify({ access_token: jwt({ session_id: 'sid-no-exp' }) }));
    const noExpiryView = render(<NotFoundCard />);
    await act(async () => {});
    expect(screen.getByRole('link', { name: 'Về trang chủ' }).getAttribute('href')).toBe('/');
    noExpiryView.unmount();

    localStorage.setItem(STORE_KEY, JSON.stringify({
      access_token: jwt({ session_id: 'sid-ended' }),
      expires_at: Math.floor(Date.now() / 1000) + 3600,
    }));
    sessionStorage.setItem(SIGNED_OUT_SESSION_KEY, 'sid-ended');

    const signedOutView = render(<NotFoundCard />);
    await act(async () => {});
    expect(screen.getByRole('link', { name: 'Về trang chủ' }).getAttribute('href')).toBe('/');
    signedOutView.unmount();

    sessionStorage.clear();
    localStorage.setItem(STORE_KEY, JSON.stringify({
      access_token: jwt({ session_id: 'sid-old', exp: Math.floor(Date.now() / 1000) - 60 }),
    }));
    render(<NotFoundCard />);
    await act(async () => {});
    expect(screen.getByRole('link', { name: 'Về trang chủ' }).getAttribute('href')).toBe('/');
  });

  it('RouteError routes "Báo lỗi này" to /contact for guests and /help when signed in', async () => {
    const guestError = Object.assign(new Error('guest-boom'), { digest: 'err-guest' });
    const guestView = render(<RouteError error={guestError} reset={() => {}} />);
    await act(async () => {});
    expect(guestView.getByRole('link', { name: 'Về trang chủ' }).getAttribute('href')).toBe('/');
    expect(guestView.getByRole('link', { name: 'Báo lỗi này' }).getAttribute('href')).toBe('/contact?ref=err-guest&from=%2F');
    guestView.unmount();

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
    expect(screen.getByRole('link', { name: 'Báo lỗi này' }).getAttribute('href')).toBe('/help?ref=err-42&from=%2F');
    expect(screen.getByText(/Báo lỗi này\./)).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Thử lại' }));
    expect(reset).toHaveBeenCalledTimes(1);

    act(() => {
      authChangeListener?.('SIGNED_OUT', null);
    });
    expect(screen.getByRole('link', { name: 'Về trang chủ' }).getAttribute('href')).toBe('/');
    expect(screen.getByRole('link', { name: 'Báo lỗi này' }).getAttribute('href')).toBe('/contact?ref=err-42&from=%2F');
  });

  it('RouteError keeps plain /contact and /help href when the error has no reference code', async () => {
    const plainGuest = render(<RouteError error={new Error('plain-guest')} reset={() => {}} />);
    await act(async () => {});
    expect(plainGuest.getByRole('link', { name: 'Báo lỗi này' }).getAttribute('href')).toBe('/contact');
    plainGuest.unmount();

    localStorage.setItem(STORE_KEY, JSON.stringify({
      access_token: jwt({ session_id: 'sid-plain' }),
      expires_at: Math.floor(Date.now() / 1000) + 3600,
    }));
    render(<RouteError error={new Error('plain-authed')} reset={() => {}} />);
    await waitFor(() => {
      expect(screen.getByRole('link', { name: 'Về trang chủ' }).getAttribute('href')).toBe('/home');
    });
    expect(screen.getByRole('link', { name: 'Báo lỗi này' }).getAttribute('href')).toBe('/help');
  });

  it('GlobalError routes signed-in learners to /home while keeping / for guests', async () => {
    const guestFrame = document.body.appendChild(document.createElement('iframe'));
    const guestView = render(<GlobalError error={new Error('root-guest')} reset={() => {}} />, {
      container: guestFrame.contentDocument!,
    });
    await act(async () => {});
    expect(guestView.getByRole('link', { name: 'Về trang chủ' }).getAttribute('href')).toBe('/');
    guestView.unmount();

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
