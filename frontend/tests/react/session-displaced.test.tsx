// ENROLL-0060 G05-T20 (FR-052): a device whose session another device took
// keeps its drafts, signs out locally and lands on screen 8c of /login.
import { act, cleanup, render, screen } from '@testing-library/react';
import { StrictMode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { GoTrueClient } from '@supabase/auth-js';
import { AuthProvider, useAuth } from '@/lib/auth/auth-provider';
import { registerDraftSaver, resetDraftSavers } from '@/lib/auth/draft-savers.mjs';
import { rememberDisplaced, SESSION_DISPLACED_EVENT } from '@/lib/auth/session-claim.mjs';
import { LoginBehavior } from '@/app/(public-auth)/login/login-behavior';

const order: string[] = [];
const replace = vi.fn((path: string) => { order.push(`replace:${path}`); });
const signOut = vi.fn(async (opts?: unknown) => { order.push(`signOut:${JSON.stringify(opts)}`); return { error: null }; });
const getSession = vi.fn();

function View() { const a = useAuth(); return <span>{a.status}:{a.user?.id || ''}</span>; }

function stubLocation() {
  const realWindow = window;
  const location = {
    get search() { return realWindow.location.search; },
    get hash() { return realWindow.location.hash; },
    get origin() { return realWindow.location.origin; },
    get pathname() { return realWindow.location.pathname; },
    replace,
  };
  vi.stubGlobal('window', new Proxy(realWindow, {
    get: (target, key) => (key === 'location' ? location : Reflect.get(target, key, target)),
  }));
}

beforeEach(() => {
  order.length = 0;
  replace.mockClear();
  signOut.mockClear();
  sessionStorage.clear();
  localStorage.clear();
  resetDraftSavers();
  getSession.mockImplementation(async () => ({ data: { session: { user: { id: 'A', email: 'minhanh@example.com' } } } }));
  Object.defineProperty(window, 'getSupabase', {
    configurable: true,
    writable: true,
    value: () => ({ auth: { getSession, signOut, onAuthStateChange: () => ({ data: { subscription: { unsubscribe: vi.fn() } } }) } }),
  });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  resetDraftSavers();
  sessionStorage.clear();
  localStorage.clear();
  delete (window as any).api;
});

describe('AuthProvider on session_displaced', () => {
  it('claims the event; drafts are saved before the local sign-out and before navigating to 8c', async () => {
    stubLocation();
    registerDraftSaver(async () => { order.push('draft'); });
    render(<AuthProvider><View /></AuthProvider>);
    await screen.findByText('signed-in:A');
    let notPrevented = true;
    await act(async () => {
      notPrevented = window.dispatchEvent(new CustomEvent(SESSION_DISPLACED_EVENT, {
        cancelable: true, detail: { displacedAt: '2026-11-23T02:05:00Z' },
      }));
      for (let i = 0; i < 4; i += 1) await new Promise((r) => setTimeout(r, 0));
    });
    expect(notPrevented).toBe(false);
    expect(order).toEqual(['draft', 'signOut:{"scope":"local"}', 'replace:/login?notice=displaced']);
    expect(JSON.parse(sessionStorage.getItem('aver:session-displaced:v1')!)).toEqual({
      email: 'minhanh@example.com', at: '2026-11-23T02:05:00Z', draftsSaved: true,
    });
  });

  it('a second refusal does not run the sign-out twice', async () => {
    stubLocation();
    render(<AuthProvider><View /></AuthProvider>);
    await screen.findByText('signed-in:A');
    await act(async () => {
      window.dispatchEvent(new CustomEvent(SESSION_DISPLACED_EVENT, { cancelable: true }));
      window.dispatchEvent(new CustomEvent(SESSION_DISPLACED_EVENT, { cancelable: true }));
      for (let i = 0; i < 4; i += 1) await new Promise((r) => setTimeout(r, 0));
    });
    expect(signOut).toHaveBeenCalledTimes(1);
    expect(replace).toHaveBeenCalledTimes(1);
  });

  it('ignores stale-session session_displaced notifications while still honoring the new account notification', async () => {
    stubLocation();
    let authListener: ((event: string, session: unknown) => void) | null = null;
    Object.defineProperty(window, 'getSupabase', {
      configurable: true,
      value: () => ({
        auth: {
          getSession,
          signOut,
          onAuthStateChange: (cb: (event: string, session: unknown) => void) => {
            authListener = cb;
            return { data: { subscription: { unsubscribe: vi.fn() } } };
          },
        },
      }),
    });
    render(<AuthProvider><View /></AuthProvider>);
    await screen.findByText('signed-in:A');
    const staleEpoch = (window as any).__averAuthSessionState.epoch;
    await act(async () => {
      getSession.mockImplementation(async () => ({ data: { session: { user: { id: 'B', email: 'b@example.com' } } } }));
      authListener?.('SIGNED_IN', { user: { id: 'B', email: 'b@example.com' } });
      window.dispatchEvent(new CustomEvent(SESSION_DISPLACED_EVENT, {
        cancelable: true,
        detail: { displacedAt: '2026-11-23T02:05:00Z', authEpoch: staleEpoch, accountId: 'A' },
      }));
      for (let i = 0; i < 4; i += 1) await new Promise((r) => setTimeout(r, 0));
    });
    await screen.findByText('signed-in:B');
    expect(signOut).not.toHaveBeenCalled();

    const currentEpoch = (window as any).__averAuthSessionState.epoch;
    await act(async () => {
      window.dispatchEvent(new CustomEvent(SESSION_DISPLACED_EVENT, {
        cancelable: true,
        detail: { displacedAt: '2026-11-23T02:06:00Z', authEpoch: currentEpoch, accountId: 'B' },
      }));
      for (let i = 0; i < 4; i += 1) await new Promise((r) => setTimeout(r, 0));
    });
    expect(signOut).toHaveBeenCalledTimes(1);
    expect(replace).toHaveBeenCalledWith('/login?notice=displaced');
  });

  it('aborts async signOutDisplaced when session switches mid-draft-flush without logging out the new session', async () => {
    stubLocation();
    let authListener: ((event: string, session: unknown) => void) | null = null;
    const clearAuthCache = vi.fn();
    (window as any).api = { clearAuthCache };
    localStorage.setItem('sb-test-auth-token', '{"access_token":"account-b-token"}');
    Object.defineProperty(window, 'getSupabase', {
      configurable: true,
      value: () => ({
        auth: {
          getSession,
          signOut,
          onAuthStateChange: (cb: (event: string, session: unknown) => void) => {
            authListener = cb;
            return { data: { subscription: { unsubscribe: vi.fn() } } };
          },
        },
      }),
    });

    let resolveDraft!: () => void;
    registerDraftSaver(() => new Promise<void>((resolve) => {
      resolveDraft = resolve;
    }));

    render(<AuthProvider><View /></AuthProvider>);
    await screen.findByText('signed-in:A');
    const epochA = (window as any).__averAuthSessionState.epoch;

    await act(async () => {
      window.dispatchEvent(new CustomEvent(SESSION_DISPLACED_EVENT, {
        cancelable: true,
        detail: { displacedAt: '2026-11-23T02:05:00Z', authEpoch: epochA, accountId: 'A' },
      }));
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(signOut).not.toHaveBeenCalled();

    // Session switches to Account B before Account A's draft flush settles.
    getSession.mockImplementation(async () => ({ data: { session: { user: { id: 'B', email: 'b@example.com' } } } }));
    await act(async () => {
      authListener?.('SIGNED_IN', { user: { id: 'B', email: 'b@example.com' } });
      await new Promise((r) => setTimeout(r, 0));
    });
    await screen.findByText('signed-in:B');

    await act(async () => {
      resolveDraft();
      for (let i = 0; i < 6; i += 1) await new Promise((r) => setTimeout(r, 0));
    });

    expect(signOut).not.toHaveBeenCalled();
    expect(replace).not.toHaveBeenCalled();
    expect(clearAuthCache).not.toHaveBeenCalled();
    expect(sessionStorage.getItem('aver:session-displaced:v1')).toBeNull();
    expect(localStorage.getItem('sb-test-auth-token')).toBe('{"access_token":"account-b-token"}');
    await screen.findByText('signed-in:B');

    // A genuine displacement on Account B still runs normally.
    resetDraftSavers();
    const epochB = (window as any).__averAuthSessionState.epoch;
    await act(async () => {
      window.dispatchEvent(new CustomEvent(SESSION_DISPLACED_EVENT, {
        cancelable: true,
        detail: { displacedAt: '2026-11-23T02:07:00Z', authEpoch: epochB, accountId: 'B' },
      }));
      for (let i = 0; i < 6; i += 1) await new Promise((r) => setTimeout(r, 0));
    });
    expect(signOut).toHaveBeenCalledTimes(1);
    expect(clearAuthCache).toHaveBeenCalledTimes(1);
    expect(localStorage.getItem('sb-test-auth-token')).toBeNull();
    expect(replace).toHaveBeenCalledWith('/login?notice=displaced');
    expect(JSON.parse(sessionStorage.getItem('aver:session-displaced:v1')!)).toEqual({
      email: 'b@example.com',
      at: '2026-11-23T02:07:00Z',
      draftsSaved: false,
    });
  });

  it('aborts cleanup and navigation if session switches while client.auth.signOut is awaiting, yet completes unchanged sign-out even if signOut emits SIGNED_OUT', async () => {
    stubLocation();
    let authListener: ((event: string, session: unknown) => void) | null = null;
    const clearAuthCache = vi.fn();
    (window as any).api = { clearAuthCache };
    localStorage.setItem('sb-test-auth-token', '{"access_token":"account-b-token"}');
    let resolveSignOut!: () => void;
    const delayedSignOut = vi.fn(async () => new Promise<{ error: null }>((resolve) => {
      resolveSignOut = () => resolve({ error: null });
    }));
    Object.defineProperty(window, 'getSupabase', {
      configurable: true,
      value: () => ({
        auth: {
          getSession,
          signOut: delayedSignOut,
          onAuthStateChange: (cb: (event: string, session: unknown) => void) => {
            authListener = cb;
            return { data: { subscription: { unsubscribe: vi.fn() } } };
          },
        },
      }),
    });

    render(<AuthProvider><View /></AuthProvider>);
    await screen.findByText('signed-in:A');
    const epochA = (window as any).__averAuthSessionState.epoch;

    await act(async () => {
      window.dispatchEvent(new CustomEvent(SESSION_DISPLACED_EVENT, {
        cancelable: true,
        detail: { displacedAt: '2026-11-23T02:05:00Z', authEpoch: epochA, accountId: 'A' },
      }));
      for (let i = 0; i < 4; i += 1) await new Promise((r) => setTimeout(r, 0));
    });
    expect(delayedSignOut).toHaveBeenCalledTimes(1);

    await act(async () => {
      getSession.mockImplementation(async () => ({ data: { session: { user: { id: 'B', email: 'b@example.com' } } } }));
      authListener?.('SIGNED_IN', { user: { id: 'B', email: 'b@example.com' } });
      resolveSignOut();
      for (let i = 0; i < 6; i += 1) await new Promise((r) => setTimeout(r, 0));
    });

    expect(clearAuthCache).not.toHaveBeenCalled();
    expect(replace).not.toHaveBeenCalled();
    expect(sessionStorage.getItem('aver:session-displaced:v1')).toBeNull();
    expect(localStorage.getItem('sb-test-auth-token')).toBe('{"access_token":"account-b-token"}');

    // Unchanged session whose local signOut emits SIGNED_OUT(null) still completes cleanup + 8c redirect.
    delayedSignOut.mockImplementationOnce(async () => {
      getSession.mockImplementation(async () => ({ data: { session: null } }));
      authListener?.('SIGNED_OUT', null);
      return { error: null };
    });
    const epochB = (window as any).__averAuthSessionState.epoch;
    await act(async () => {
      window.dispatchEvent(new CustomEvent(SESSION_DISPLACED_EVENT, {
        cancelable: true,
        detail: { displacedAt: '2026-11-23T02:08:00Z', authEpoch: epochB, accountId: 'B' },
      }));
      for (let i = 0; i < 6; i += 1) await new Promise((r) => setTimeout(r, 0));
    });
    expect(clearAuthCache).toHaveBeenCalledTimes(1);
    expect(localStorage.getItem('sb-test-auth-token')).toBeNull();
    expect(replace).toHaveBeenCalledWith('/login?notice=displaced');
  });

  it('M1+M3: preserves real GoTrueClient B persisted session when A revoke suspends, and still announces B displacement afterwards', async () => {
    stubLocation();
    vi.resetModules();
    delete (window as any).api;
    (window as any).__AVER_RUNTIME_CONFIG__ = { apiBase: 'https://api.test' };
    await import('@/public/js/api.js');

    const b64 = (obj: Record<string, unknown>) =>
      btoa(JSON.stringify(obj)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    const makeJwt = (sub: string, sessionId: string) =>
      `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64({ sub, session_id: sessionId, exp: Math.floor(Date.now() / 1000) + 3600 })}.sig`;

    const tokenA = makeJwt('user-A', 'sid-A');
    const tokenB = makeJwt('user-B', 'sid-B');
    let resolveLogoutA!: () => void;
    let logoutCalled = 0;

    const customFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes('/auth/v1/logout')) {
        logoutCalled += 1;
        await new Promise<void>((resolve) => { resolveLogoutA = resolve; });
        return new Response(null, { status: 204 });
      }
      if (url.includes('/auth/v1/user')) {
        const auth = String((init?.headers as Record<string, string>)?.Authorization || '');
        const id = auth.includes(tokenB) ? 'user-B' : 'user-A';
        return new Response(JSON.stringify({ id, email: `${id}@example.com` }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      // API calls return 401 session_displaced
      return new Response(
        JSON.stringify({ detail: { error_code: 'session_displaced', displaced_at: '2026-12-03T10:00:00Z' } }),
        { status: 401, headers: { 'content-type': 'application/json' } },
      );
    });
    vi.stubGlobal('fetch', customFetch);

    const realClient = new GoTrueClient({
      url: 'https://example.supabase.co/auth/v1',
      storageKey: 'sb-real-displaced-auth-token',
      storage: window.localStorage,
      autoRefreshToken: false,
      persistSession: true,
      detectSessionInUrl: false,
      fetch: customFetch as any,
    });
    await realClient.setSession({ access_token: tokenA, refresh_token: 'ref-A' });

    const navReplace = vi.fn();
    Object.defineProperty(window, 'getSupabase', {
      configurable: true,
      writable: true,
      value: () => ({ auth: realClient }),
    });
    const realWin = window;
    vi.stubGlobal('window', new Proxy(realWin, {
      get: (target, key) => (key === 'location'
        ? {
            get pathname() { return realWin.location.pathname; },
            get search() { return realWin.location.search; },
            get hash() { return realWin.location.hash; },
            get origin() { return realWin.location.origin; },
            replace: navReplace,
          }
        : Reflect.get(target, key, target)),
      set: (target, key, value) => Reflect.set(target, key, value, target),
    }));

    render(<AuthProvider><View /></AuthProvider>);
    await screen.findByText('signed-in:user-A');

    // A hits 401 session_displaced via real api.js -> GoTrueClient.admin.signOut(/logout) hangs.
    await act(async () => {
      await (window as any).api.get('/api/me');
      for (let i = 0; i < 4; i += 1) await new Promise((r) => setTimeout(r, 0));
    });
    expect(logoutCalled).toBe(1);

    // While A's /logout is suspended, B signs in via real GoTrueClient.setSession.
    await act(async () => {
      await realClient.setSession({ access_token: tokenB, refresh_token: 'ref-B' });
      for (let i = 0; i < 4; i += 1) await new Promise((r) => setTimeout(r, 0));
    });
    await screen.findByText('signed-in:user-B');

    // Now A's /logout settles: GoTrueClient's B persisted session MUST survive intact!
    await act(async () => {
      resolveLogoutA();
      for (let i = 0; i < 6; i += 1) await new Promise((r) => setTimeout(r, 0));
    });

    const afterA = await realClient.getSession();
    expect(afterA.data.session?.user?.id).toBe('user-B');
    expect(afterA.data.session?.access_token).toBe(tokenB);
    expect(localStorage.getItem('sb-real-displaced-auth-token')).toContain(tokenB);
    expect(navReplace).not.toHaveBeenCalled();

    // Now B genuinely receives 401 session_displaced (M1): api.js STILL announces B cleanly and logs out B!
    await act(async () => {
      const apiPromise = (window as any).api.get('/api/me');
      for (let i = 0; i < 6; i += 1) await new Promise((r) => setTimeout(r, 0));
      resolveLogoutA?.();
      await apiPromise;
      for (let i = 0; i < 6; i += 1) await new Promise((r) => setTimeout(r, 0));
    });

    expect(navReplace).toHaveBeenCalledWith('/login?notice=displaced');
    expect(localStorage.getItem('sb-real-displaced-auth-token')).toBeNull();
    delete (window as any).__AVER_RUNTIME_CONFIG__;
    delete (window as any).api;
  });

  it('does not invoke shared GoTrueClient.signOut and preserves new session in client and storage if switch occurs during final storage cleanup', async () => {
    stubLocation();
    vi.resetModules();
    delete (window as any).api;
    (window as any).__AVER_RUNTIME_CONFIG__ = { apiBase: 'https://api.test' };
    await import('@/public/js/api.js');

    const b64 = (obj: Record<string, unknown>) =>
      btoa(JSON.stringify(obj)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    const makeJwt = (sub: string, sessionId: string) =>
      `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64({ sub, session_id: sessionId, exp: Math.floor(Date.now() / 1000) + 3600 })}.sig`;

    const tokenA = makeJwt('user-A', 'sid-A');
    const tokenB = makeJwt('user-B', 'sid-B');
    const storageKey = 'sb-real-cleanup-auth-token';

    let resolveVerifierRemove!: () => void;
    let armCleanupPause = false;
    let verifierRemovePaused = false;
    const wrappedStorage = {
      getItem: (key: string) => window.localStorage.getItem(key),
      setItem: (key: string, value: string) => { window.localStorage.setItem(key, value); },
      removeItem: async (key: string) => {
        window.localStorage.removeItem(key);
        if (armCleanupPause && key === `${storageKey}-code-verifier` && !verifierRemovePaused) {
          verifierRemovePaused = true;
          await new Promise<void>((resolve) => { resolveVerifierRemove = resolve; });
        }
      },
    };

    const customFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes('/auth/v1/logout')) {
        return new Response(null, { status: 204 });
      }
      if (url.includes('/auth/v1/user')) {
        const auth = String((init?.headers as Record<string, string>)?.Authorization || '');
        const id = auth.includes(tokenB) ? 'user-B' : 'user-A';
        return new Response(JSON.stringify({ id, email: `${id}@example.com` }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(
        JSON.stringify({ detail: { error_code: 'session_displaced', displaced_at: '2026-12-04T00:10:00Z' } }),
        { status: 401, headers: { 'content-type': 'application/json' } },
      );
    });
    vi.stubGlobal('fetch', customFetch);

    const realClient = new GoTrueClient({
      url: 'https://example.supabase.co/auth/v1',
      storageKey,
      storage: wrappedStorage as any,
      autoRefreshToken: false,
      persistSession: true,
      detectSessionInUrl: false,
      fetch: customFetch as any,
    });
    const sharedSignOutSpy = vi.spyOn(realClient, 'signOut');
    await realClient.setSession({ access_token: tokenA, refresh_token: 'ref-A' });

    const navReplace = vi.fn();
    Object.defineProperty(window, 'getSupabase', {
      configurable: true,
      writable: true,
      value: () => ({ auth: realClient }),
    });
    const realWin = window;
    vi.stubGlobal('window', new Proxy(realWin, {
      get: (target, key) => (key === 'location'
        ? {
            get pathname() { return realWin.location.pathname; },
            get search() { return realWin.location.search; },
            get hash() { return realWin.location.hash; },
            get origin() { return realWin.location.origin; },
            replace: navReplace,
          }
        : Reflect.get(target, key, target)),
      set: (target, key, value) => Reflect.set(target, key, value, target),
    }));

    render(<AuthProvider><View /></AuthProvider>);
    await screen.findByText('signed-in:user-A');

    // Trigger A's displacement: token revoke finishes, then cleanup suspends on storage removal.
    armCleanupPause = true;
    await act(async () => {
      await (window as any).api.get('/api/me');
      for (let i = 0; i < 6; i += 1) await new Promise((r) => setTimeout(r, 0));
    });
    expect(verifierRemovePaused).toBe(true);
    expect(sharedSignOutSpy).not.toHaveBeenCalled();

    // While A's old task is in storage cleanup, B signs in on the shared GoTrueClient.
    await act(async () => {
      await realClient.setSession({ access_token: tokenB, refresh_token: 'ref-B' });
      for (let i = 0; i < 4; i += 1) await new Promise((r) => setTimeout(r, 0));
    });
    await screen.findByText('signed-in:user-B');

    // Old cleanup resumes: must abort without calling shared client.signOut or wiping B in client/storage.
    await act(async () => {
      resolveVerifierRemove();
      for (let i = 0; i < 6; i += 1) await new Promise((r) => setTimeout(r, 0));
    });

    expect(sharedSignOutSpy).not.toHaveBeenCalled();
    const afterCleanup = await realClient.getSession();
    expect(afterCleanup.data.session?.user?.id).toBe('user-B');
    expect(afterCleanup.data.session?.access_token).toBe(tokenB);
    expect(localStorage.getItem(storageKey)).toContain(tokenB);
    expect(sessionStorage.getItem('aver:session-displaced:v1')).toBeNull();
    expect(navReplace).not.toHaveBeenCalled();
    await screen.findByText('signed-in:user-B');

    // Now B itself is displaced (no subsequent switch): cleanup completes without shared signOut().
    const chromeSignedOut = vi.fn();
    document.addEventListener('av-chrome-signed-out', chromeSignedOut);
    await act(async () => {
      await (window as any).api.get('/api/me');
      for (let i = 0; i < 8; i += 1) await new Promise((r) => setTimeout(r, 0));
    });
    document.removeEventListener('av-chrome-signed-out', chromeSignedOut);

    expect(sharedSignOutSpy).not.toHaveBeenCalled();
    expect(chromeSignedOut).toHaveBeenCalledTimes(1);
    expect((await realClient.getSession()).data.session).toBeNull();
    expect(localStorage.getItem(storageKey)).toBeNull();
    expect(navReplace).toHaveBeenCalledWith('/login?notice=displaced');
    delete (window as any).__AVER_RUNTIME_CONFIG__;
    delete (window as any).api;
  });
});

describe('/login screen 8c', () => {
  function loginWindow() {
    stubLocation();
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 200 })));
    getSession.mockImplementation(async () => ({ data: { session: null }, error: null }));
    Object.assign(window, { api: { base: 'https://api.test' } });
  }

  it('?notice=displaced shows who, when and that drafts were kept, once (Strict Mode)', async () => {
    loginWindow();
    rememberDisplaced({ email: 'minhanh@example.com', at: '2026-11-23T02:05:00Z', draftsSaved: true });
    window.history.replaceState(null, '', '/login?notice=displaced');
    render(<StrictMode><LoginBehavior googleIcon={null} /></StrictMode>);
    const block = await screen.findByTestId('login-displaced');
    expect(block.textContent).toContain('Bạn đã được đăng xuất trên thiết bị này');
    expect(block.textContent).toContain('Tài khoản minhanh@example.com vừa được chọn “Tiếp tục ở đây” trên thiết bị khác lúc 09:05, 23/11/2026.');
    expect(block.textContent).toContain('Bài bạn đang viết dở đã được lưu nháp.');
    expect(sessionStorage.getItem('aver:session-displaced:v1')).toBeNull();
    expect(await screen.findByRole('button', { name: 'Đăng nhập bằng Google' })).toBeTruthy();
  });

  it('no saved draft → no draft sentence; nothing remembered → still the notice, without details', async () => {
    loginWindow();
    window.history.replaceState(null, '', '/login?notice=displaced');
    render(<LoginBehavior googleIcon={null} />);
    const block = await screen.findByTestId('login-displaced');
    expect(block.textContent).toContain('Tài khoản của bạn vừa được chọn “Tiếp tục ở đây” trên thiết bị khác.');
    expect(block.textContent).not.toContain('lưu nháp');
  });

  it('any other notice value, or none, shows nothing', async () => {
    loginWindow();
    window.history.replaceState(null, '', '/login?notice=hacked');
    render(<LoginBehavior googleIcon={null} />);
    await screen.findByRole('button', { name: 'Đăng nhập bằng Google' });
    expect(screen.queryByTestId('login-displaced')).toBeNull();
  });
});
