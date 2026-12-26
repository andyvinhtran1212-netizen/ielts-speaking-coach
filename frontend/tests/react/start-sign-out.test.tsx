// START-SIGN-OUT-1: /start names the account and signs it out. Real StartFlow,
// AuthProvider and signOutFromShell; only Supabase, the API and the address bar are synthetic.
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('client-only', () => ({}));

import { StartFlow } from '@/app/(authed-v2-start)/start/start-flow';
import { AuthProvider } from '@/lib/auth/auth-provider';

const WAITING = 'Đang đăng xuất…';
const session = (id: string, email: string | null) => ({ access_token: 'synthetic', user: { id, email } });

let stored: any;
let notify: (event: string, next: any) => void;
/** Answers the server's part of the sign-out. */
let answerRevoke: (result: { error: { message: string } | null }) => void;
let revoke: ReturnType<typeof vi.fn>;
let patch: ReturnType<typeof vi.fn>;
let meFails: boolean;
let went: string[];

beforeEach(() => {
  stored = session('A', 'a@x.test');
  meFails = false;
  went = [];
  revoke = vi.fn(() => new Promise((resolve) => {
    answerRevoke = (result) => { stored = null; notify('SIGNED_OUT', null); resolve(result); };
  }));
  patch = vi.fn(async () => ({}));
  const location = {
    pathname: '/start', search: '', hash: '', origin: 'http://localhost',
    assign: (to: string) => { went.push(to); },
    replace: (to: string) => { went.push(to); },
    set href(to: string) { went.push(to); },
  };
  Object.defineProperty(window, 'location', { configurable: true, value: location });
  Object.assign(window, {
    getSupabase: () => ({ auth: {
      getSession: async () => ({ data: { session: stored } }),
      onAuthStateChange: (fn: any) => { notify = fn; return { data: { subscription: { unsubscribe() {} } } }; },
      signOut: revoke,
    } }),
    api: {
      patch,
      clearAuthCache: vi.fn(),
      getWith: async (path: string) => {
        if (path === '/auth/me') {
          if (meFails) throw Object.assign(new Error('HTTP 503'), { status: 503 });
          return {
            id: stored.user.id, email: 'profile@x.test', display_name: 'Minh Anh', avatar_url: null, role: 'student',
            is_active: true, suspended: false, onboarding_completed: false, target_band: null, exam_date: null,
            self_level: null, preferred_topics: [], permissions: [], vocab_bank_enabled: false, d1_enabled: false,
            d3_enabled: false, flashcard_enabled: false, vocab_curated_enabled: false, learner_v2_enabled: true,
          };
        }
        if (path.startsWith('/api/class/me')) return { has_class: false };
        throw Object.assign(new Error('HTTP 404'), { status: 404 });
      },
    },
  });
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  delete (window as any).api;
  delete (window as any).getSupabase;
});

const open = () => render(<AuthProvider><StartFlow /></AuthProvider>);
const button = (name: string) => screen.getByRole('button', { name }) as HTMLButtonElement;

describe('"Đăng xuất" on /start', () => {
  it.each([
    ['the server agrees', null],
    ['the server fails', { message: 'Failed to fetch' }],
  ])('step 1, %s: one sign-out, then "/" and never /login, nothing written', async (_name, error) => {
    open();
    await screen.findByText('Bước 1 trên 3');
    expect(screen.getByText(/Bạn đang dùng tài khoản a@x\.test\./)).toBeTruthy();
    const signOut = button('Đăng xuất');
    fireEvent.click(signOut);
    fireEvent.click(signOut);

    for (const name of [WAITING, 'Bỏ qua, vào trang chính', 'Bắt đầu']) expect(button(name).disabled).toBe(true);
    fireEvent.click(button('Bỏ qua, vào trang chính'));
    await waitFor(() => expect(revoke).toHaveBeenCalledTimes(1));
    expect(went).toEqual([]);

    await act(async () => { answerRevoke({ error }); });
    await waitFor(() => expect(went).toEqual(['/']));
    expect(screen.getByRole('status').textContent).toContain(WAITING);
    expect(screen.queryByText('Đang mở trang bắt đầu…')).toBeNull();
    expect(revoke).toHaveBeenCalledTimes(1);
    expect(patch).not.toHaveBeenCalled();
  });

  it('the error screen: same line, and its two ways on are locked meanwhile', async () => {
    meFails = true;
    open();
    await screen.findByText('Chưa mở được trang bắt đầu.');
    expect(screen.getByText(/Bạn đang dùng tài khoản a@x\.test\./)).toBeTruthy();
    fireEvent.click(button('Đăng xuất'));

    expect(button('Thử lại').disabled).toBe(true);
    const home = screen.getByRole('link', { name: 'Vào trang chính' });
    expect(home.getAttribute('aria-disabled')).toBe('true');
    expect(home.hasAttribute('href')).toBe(false);

    await waitFor(() => expect(revoke).toHaveBeenCalledTimes(1));
    await act(async () => { answerRevoke({ error: null }); });
    await waitFor(() => expect(went).toEqual(['/']));
    expect(patch).not.toHaveBeenCalled();
  });

  it('an account without an email still has the button', async () => {
    stored = session('A', null);
    open();
    await screen.findByRole('button', { name: 'Đăng xuất' });
    expect(screen.queryByText(/Bạn đang dùng tài khoản/)).toBeNull();
  });

  it('locked while "Bỏ qua" is saving; not on step 2', async () => {
    patch.mockReturnValue(new Promise(() => {}));
    open();
    await screen.findByText('Bước 1 trên 3');
    fireEvent.click(button('Bắt đầu'));
    expect(screen.queryByRole('button', { name: 'Đăng xuất' })).toBeNull();
    fireEvent.click(button('Quay lại'));
    fireEvent.click(button('Bỏ qua, vào trang chính'));
    expect(button('Đăng xuất').disabled).toBe(true);
  });

  it('Back to the page kept by the browser, signed in again elsewhere: everything works again', async () => {
    open();
    fireEvent.click(await screen.findByRole('button', { name: 'Đăng xuất' }));
    await waitFor(() => expect(revoke).toHaveBeenCalledTimes(1));
    await act(async () => { answerRevoke({ error: null }); });
    await waitFor(() => expect(went).toEqual(['/']));

    stored = session('B', 'b@x.test');
    act(() => { window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })); });
    await screen.findByText(/Bạn đang dùng tài khoản b@x\.test\./);
    for (const name of ['Đăng xuất', 'Bỏ qua, vào trang chính', 'Bắt đầu']) expect(button(name).disabled).toBe(false);
    expect(went).toEqual(['/']);
  });
});
