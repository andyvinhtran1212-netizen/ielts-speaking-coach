import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { LoginBehavior } from '@/app/(public-auth)/login/login-behavior';
import { IN_APP_UAS, NORMAL_UAS } from '../fixtures/in-app-user-agents.mjs';

// LOGIN-IN-APP-BROWSER-1 (D-329): /login inside a social app's browser shows
// "Mở bằng trình duyệt" above the Google button. User agents come from
// tests/fixtures/in-app-user-agents.mjs, where each one names its public source and
// the date it was looked up.
const fetchMock = vi.fn();
const getSession = vi.fn();
const writeText = vi.fn();
let userAgent = '';

beforeEach(() => {
  fetchMock.mockReset();
  getSession.mockReset();
  writeText.mockReset();
  localStorage.clear();
  sessionStorage.clear();
  window.history.replaceState(null, '', '/login');
  getSession.mockImplementation(async () => ({ data: { session: null }, error: null }));
  fetchMock.mockImplementation(async (url: string) => {
    if (url.endsWith('/api/public-stats')) return new Response('{}', { status: 200 });
    throw new Error(`unexpected ${url}`);
  });
  vi.stubGlobal('fetch', fetchMock);
  vi.spyOn(window.navigator, 'userAgent', 'get').mockImplementation(() => userAgent);
  Object.defineProperty(window.navigator, 'clipboard', { configurable: true, value: { writeText } });
  Object.assign(window, {
    api: { base: 'https://api.test' },
    getSupabase: () => ({ auth: {
      getSession,
      exchangeCodeForSession: vi.fn(),
      signInWithOAuth: async () => ({ error: null }),
      signOut: async () => ({ error: null }),
    } }),
  });
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  delete (window.navigator as any).clipboard;
});

const renderLogin = () => render(<LoginBehavior googleIcon={null} />);
const googleButton = () => screen.findByRole('button', { name: 'Đăng nhập bằng Google' });

it('shows the box above the Google button inside the Zalo browser on Android', async () => {
  userAgent = IN_APP_UAS.zaloAndroid;
  renderLogin();
  const google = await googleButton();
  const box = await screen.findByTestId('login-in-app-browser');
  expect(screen.getByRole('heading', { name: 'Mở bằng trình duyệt' })).toBeTruthy();
  // DOCUMENT_POSITION_FOLLOWING: the Google button comes after the box.
  expect(box.compareDocumentPosition(google) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  const open = screen.getByRole('link', { name: 'Mở bằng Chrome' });
  expect(open.getAttribute('href')).toMatch(/^intent:\/\/.+\/login#Intent;scheme=http;package=com\.android\.chrome;/);
  expect(screen.queryByText('Mở trong trình duyệt')).toBeNull();
});

it('tells iPhone users to use the ⋯ menu in Facebook, without an Android link', async () => {
  userAgent = IN_APP_UAS.facebookIos;
  renderLogin();
  await googleButton();
  await screen.findByTestId('login-in-app-browser');
  expect(screen.getByText('Mở trong trình duyệt')).toBeTruthy();
  expect(screen.queryByRole('link', { name: 'Mở bằng Chrome' })).toBeNull();
  expect(screen.getByRole('button', { name: 'Chép link' })).toBeTruthy();
});

it.each(Object.entries(NORMAL_UAS))('shows no box in a normal browser (%s)', async (_name, ua) => {
  userAgent = ua;
  renderLogin();
  await googleButton();
  expect(screen.queryByTestId('login-in-app-browser')).toBeNull();
});

it('shows no box for an unknown user agent', async () => {
  userAgent = 'SomeNewApp/1.0';
  renderLogin();
  await googleButton();
  expect(screen.queryByTestId('login-in-app-browser')).toBeNull();
});

it('copies the /login link with next, never the OAuth address', async () => {
  userAgent = IN_APP_UAS.messengerIos;
  window.history.replaceState(null, '', '/login?next=%2Fcourses%2Fielts-6&utm_source=fb');
  writeText.mockResolvedValue(undefined);
  renderLogin();
  await googleButton();
  fireEvent.click(await screen.findByRole('button', { name: 'Chép link' }));
  expect(await screen.findByText('Đã chép link. Dán vào trình duyệt để mở.')).toBeTruthy();
  expect(writeText).toHaveBeenCalledWith(`${window.location.origin}/login?next=%2Fcourses%2Fielts-6`);
});

it('shows the link to copy by hand when the clipboard refuses', async () => {
  userAgent = IN_APP_UAS.instagramAndroid;
  window.history.replaceState(null, '', '/login?next=%2Fhome');
  writeText.mockRejectedValue(new Error('denied'));
  renderLogin();
  await googleButton();
  fireEvent.click(await screen.findByRole('button', { name: 'Chép link' }));
  const field = await screen.findByLabelText('Không chép được. Hãy tự chép link này:');
  expect((field as HTMLInputElement).value).toBe(`${window.location.origin}/login?next=%2Fhome`);
});
