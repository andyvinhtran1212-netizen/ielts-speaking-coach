import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { LoginBehavior } from '@/app/(public-auth)/login/login-behavior';

// LOGIN-NEXT-INACTIVE-BUYER-1 (D-317): a buyer whose account is not activated
// yet goes straight to the purchase page they came from instead of the class
// code dialog; failed activation keeps its error and never redirects.
const NEXT_KEY = 'av-login-next';
const fetchMock = vi.fn();
const replace = vi.fn();
let profile: { is_active: boolean; onboarding_completed: boolean };

beforeEach(() => {
  fetchMock.mockReset();
  replace.mockReset();
  localStorage.clear();
  sessionStorage.clear();
  window.history.replaceState(null, '', '/login');
  profile = { is_active: false, onboarding_completed: false };
  Object.defineProperty(document, 'referrer', { configurable: true, get: () => '' });
  fetchMock.mockImplementation(async (url: string) => {
    if (url.endsWith('/api/public-stats')) return new Response('{}', { status: 200 });
    if (url.endsWith('/auth/me')) return new Response(JSON.stringify({ id: 'A', ...profile }), { status: 200 });
    if (url.endsWith('/auth/activate')) return new Response(JSON.stringify({ detail: 'Mã không hợp lệ.' }), { status: 400 });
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
    getSupabase: () => ({ auth: {
      getSession: async () => ({ data: { session: { access_token: 'h.e30.s' } }, error: null }),
      exchangeCodeForSession: async () => ({ data: { session: { access_token: 'h.e30.s' } }, error: null }),
      signInWithOAuth: async () => ({ error: null }),
      signOut: async () => ({ error: null }),
    } }),
  });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  delete (document as any).referrer;
});

const renderLogin = () => render(<LoginBehavior googleIcon={null} />);

it('sends a not-activated buyer to the course enrollment page without opening the dialog, and forgets next', async () => {
  window.history.replaceState(null, '', '/login?next=%2Fcourses%2Fx%2Fenroll%3Fref%3D1');
  renderLogin();
  await waitFor(() => expect(replace).toHaveBeenCalledWith('/courses/x/enroll?ref=1'));
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(sessionStorage.getItem(NEXT_KEY)).toBeNull();
});

it.each([
  ['/enroll/AVER-1'],
  ['/account/orders'],
])('also lets a not-activated buyer open %s', async (next) => {
  window.history.replaceState(null, '', `/login?next=${encodeURIComponent(next)}`);
  renderLogin();
  await waitFor(() => expect(replace).toHaveBeenCalledWith(next));
  expect(screen.queryByRole('dialog')).toBeNull();
});

it.each([
  ['/writing/dashboard'],
  ['/coursesX'],
  ['/enroll'],
  ['/account'],
])('keeps the activation dialog for a not-activated account heading to %s', async (next) => {
  window.history.replaceState(null, '', `/login?next=${encodeURIComponent(next)}`);
  renderLogin();
  await screen.findByRole('dialog');
  expect(replace).not.toHaveBeenCalled();
  expect(sessionStorage.getItem(NEXT_KEY)).toBe(next);
});

it('an activated account follows the ordinary destination rules', async () => {
  profile = { is_active: true, onboarding_completed: true };
  window.history.replaceState(null, '', '/login?next=%2Fcourses%2Fx%2Fenroll');
  renderLogin();
  await waitFor(() => expect(replace).toHaveBeenCalledWith('/courses/x/enroll'));
});

it('a failed activation shows its error and never redirects to a remembered purchase page', async () => {
  renderLogin();
  const dialog = await screen.findByRole('dialog');
  sessionStorage.setItem(NEXT_KEY, '/courses/x/enroll');
  fireEvent.change(within(dialog).getByLabelText('Mã kích hoạt'), { target: { value: 'AVER-01' } });
  fireEvent.click(within(dialog).getByRole('button', { name: 'Kích hoạt' }));
  expect((await within(dialog).findByRole('alert')).textContent).toContain('Mã không hợp lệ.');
  expect(replace).not.toHaveBeenCalled();
});

it('the activation dialog links to the online courses when commerce is on, inside the focus trap', async () => {
  vi.stubEnv('AVER_PUBLIC_COMMERCE', '1');
  renderLogin();
  const dialog = await screen.findByRole('dialog');
  const link = within(dialog).getByRole('link', { name: 'Chưa có mã lớp? Xem các khoá học online' });
  expect(link.getAttribute('href')).toBe('/courses');
  // Tab from the last control wraps to the first one, so the link sits in the dialog's own cycle.
  const signOut = within(dialog).getByRole('button', { name: 'Đăng xuất' });
  signOut.focus();
  fireEvent.keyDown(signOut, { key: 'Tab' });
  expect(document.activeElement).toBe(within(dialog).getByLabelText('Mã kích hoạt'));
  link.focus();
  expect(dialog.contains(document.activeElement)).toBe(true);
});

it('the activation dialog has no online courses link when commerce is off', async () => {
  vi.stubEnv('AVER_PUBLIC_COMMERCE', '0');
  renderLogin();
  const dialog = await screen.findByRole('dialog');
  expect(within(dialog).queryByRole('link', { name: /khoá học online/ })).toBeNull();
});
