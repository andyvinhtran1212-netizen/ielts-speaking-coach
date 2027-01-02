import { StrictMode } from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ActivateBehavior } from '@/app/(public-auth)/activate/activate-behavior';
import { OnboardingHeader } from '@/app/(authed-onboarding)/onboarding/onboarding-behavior';
import {
  ACTIVATE_MESSAGES,
  PENDING_ACTIVATE_CODE_KEY,
  savePendingActivateCode,
} from '@/lib/activate-code-model.mjs';
import { isRememberedActive } from '@/lib/auth/activation-gate.mjs';

const loc = {
  pathname: '/activate',
  search: '',
  hash: '',
  replace: vi.fn(),
};
const historyReplaceState = vi.fn((_s: unknown, _t: string, url: string) => {
  const hashIdx = url.indexOf('#');
  loc.hash = hashIdx >= 0 ? url.slice(hashIdx) : '';
});

function installWindow() {
  const actual = window;
  vi.stubGlobal('window', new Proxy(actual, {
    get(target, key) {
      if (key === 'location') return loc;
      if (key === 'history') return { replaceState: historyReplaceState };
      return Reflect.get(target, key, target);
    },
  }));
}

type ApiCallOpts = {
  noRedirect?: boolean;
  timeoutMs?: number;
  signal?: AbortSignal;
  onStatus?: (status: number) => void;
};

let recordedApiCalls: Array<{ method: string; path: string; headers?: Record<string, string>; opts?: ApiCallOpts }> = [];

function createTestWindowApi() {
  const send = async (
    method: 'GET' | 'POST',
    path: string,
    body?: unknown,
    extraHeaders?: Record<string, string>,
    rawOpts?: unknown,
  ) => {
    const opts = (rawOpts || {}) as ApiCallOpts;
    recordedApiCalls.push({ method, path, headers: extraHeaders, opts });
    const requestId = `req-${recordedApiCalls.length}`;
    const controller = new AbortController();
    const headers: Record<string, string> = { 'X-Request-ID': requestId };
    if (method === 'POST') headers['Content-Type'] = 'application/json';
    if (extraHeaders) Object.assign(headers, extraHeaders);
    const deadlineMs = typeof opts.timeoutMs === 'number' && opts.timeoutMs > 0 ? opts.timeoutMs : 60_000;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeoutPromise = new Promise<never>((_res, rej) => {
      timer = setTimeout(() => {
        const err = new TypeError('Failed to fetch') as TypeError & { timeout?: boolean; request_id?: string };
        err.timeout = true;
        err.request_id = requestId;
        controller.abort(err);
        rej(err);
      }, deadlineMs);
    });
    const work = (async () => {
      const res = await fetch(`https://api.test${path}`, {
        method,
        headers,
        body: method === 'POST' ? JSON.stringify(body ?? {}) : undefined,
        signal: controller.signal,
      });
      if (!res.ok) {
        let errBody: { detail?: unknown; code?: string; message?: string; ref?: string } = {};
        try { errBody = await res.json(); } catch { errBody = {}; }
        const thrown = new Error(
          typeof errBody.detail === 'string'
            ? errBody.detail
            : (errBody.message || `HTTP ${res.status}`),
        ) as Error & { status?: number; detail?: unknown; code?: string | null; request_id?: string; ref?: string | null };
        thrown.status = res.status;
        thrown.detail = errBody.detail ?? null;
        thrown.code = typeof errBody.code === 'string' ? errBody.code : null;
        thrown.request_id = requestId;
        thrown.ref = errBody.ref ?? null;
        throw thrown;
      }
      if (typeof opts.onStatus === 'function') opts.onStatus(res.status);
      if (res.status === 204) return null;
      const txt = await res.text();
      return txt ? JSON.parse(txt) : null;
    })();
    try {
      return await Promise.race([work, timeoutPromise]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  };
  return {
    base: 'https://api.test',
    clearAuthCache: vi.fn(),
    getWith: vi.fn((path: string, hdrs?: Record<string, string>, opts?: unknown) => send('GET', path, undefined, hdrs, opts)),
    postWith: vi.fn((path: string, body?: unknown, hdrs?: Record<string, string>, opts?: unknown) => send('POST', path, body, hdrs, opts)),
  };
}

function installSupabase(session: { access_token: string; user?: { email?: string; id?: string } } | null) {
  const signOut = vi.fn(async () => ({ error: null }));
  const getSession = vi.fn(async () => ({ data: { session }, error: null }));
  Object.defineProperty(window, 'getSupabase', {
    configurable: true,
    value: () => ({
      auth: {
        getSession,
        signOut,
      },
    }),
  });
  return { signOut, getSession };
}

function jsonResponse(status: number, body: unknown) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

beforeEach(() => {
  window.sessionStorage.clear();
  window.localStorage.clear();
  loc.pathname = '/activate';
  loc.search = '';
  loc.hash = '';
  loc.replace = vi.fn();
  historyReplaceState.mockClear();
  recordedApiCalls = [];
  delete (window as unknown as Record<string, unknown>).__averPendingActivateHashCode;
  Object.defineProperty(window, 'api', {
    configurable: true,
    writable: true,
    value: createTestWindowApi(),
  });
  installWindow();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  Reflect.deleteProperty(window, 'getSupabase');
  Reflect.deleteProperty(window, 'api');
  window.sessionStorage.clear();
  window.localStorage.clear();
});

describe('ActivateBehavior (1424 / D-1902)', () => {
  it('signed-out submit saves pending code in sessionStorage and redirects to /login?next=/activate without code in URL', async () => {
    installSupabase(null);
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    render(<ActivateBehavior />);
    const input = await screen.findByLabelText('Mã kích hoạt');
    fireEvent.change(input, { target: { value: 'abcd efgh ijkl' } });
    fireEvent.click(screen.getByRole('button', { name: 'Đăng nhập để kiểm tra mã' }));

    await waitFor(() => expect(loc.replace).toHaveBeenCalledWith('/login?next=/activate'));
    expect(fetchMock).not.toHaveBeenCalled();
    const saved = JSON.parse(window.sessionStorage.getItem(PENDING_ACTIVATE_CODE_KEY) || '{}');
    expect(saved.code).toBe('ABCD-EFGH-IJKL');
    expect(loc.replace.mock.calls[0][0]).not.toContain('ABCD');
  });

  it('signed-out submit still redirects when sessionStorage throws', async () => {
    installSupabase(null);
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('blocked'); });
    render(<ActivateBehavior />);
    const input = await screen.findByLabelText('Mã kích hoạt');
    fireEvent.change(input, { target: { value: 'ABCD-EFGH-IJKL' } });
    fireEvent.click(screen.getByRole('button', { name: 'Đăng nhập để kiểm tra mã' }));
    await waitFor(() => expect(loc.replace).toHaveBeenCalledWith('/login?next=/activate'));
  });

  it('consumes and strips #code= from URL without auto-previewing', async () => {
    loc.hash = '#code=ab12-cd34-ef56&keep=1';
    installSupabase({ access_token: 'tok-1', user: { email: 'a@test.vn', id: 'u-1' } });
    const fetchMock = vi.fn(async (url: string) => {
      if (String(url).includes('/auth/me')) {
        return jsonResponse(200, { id: 'u-1', email: 'a@test.vn', is_active: false, onboarding_completed: false });
      }
      throw new Error(`unexpected ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    render(<ActivateBehavior />);
    const input = (await screen.findByLabelText('Mã kích hoạt')) as HTMLInputElement;
    expect(input.value).toBe('AB12-CD34-EF56');
    expect(historyReplaceState).toHaveBeenCalledWith(null, '', '/activate#keep=1');
    expect(loc.hash).toBe('#keep=1');
    expect(fetchMock.mock.calls.some(([u]) => String(u).includes('/preview'))).toBe(false);
  });

  it('keeps pending code under React StrictMode double-effect and deletes it from sessionStorage', async () => {
    savePendingActivateCode('WXYZ-1234-5678', window.sessionStorage);
    installSupabase({ access_token: 'tok-1', user: { email: 'a@test.vn', id: 'u-1' } });
    vi.stubGlobal('fetch', vi.fn(async () =>
      jsonResponse(200, { id: 'u-1', email: 'a@test.vn', is_active: false, onboarding_completed: false })));

    render(
      <StrictMode>
        <ActivateBehavior />
      </StrictMode>,
    );
    const input = (await screen.findByLabelText('Mã kích hoạt')) as HTMLInputElement;
    expect(input.value).toBe('WXYZ-1234-5678');
    expect(window.sessionStorage.getItem(PENDING_ACTIVATE_CODE_KEY)).toBeNull();
  });

  it('keeps suspended accounts on the suspended alert with sign-out', async () => {
    installSupabase({ access_token: 'tok-s', user: { email: 's@test.vn', id: 'u-s' } });
    vi.stubGlobal('fetch', vi.fn(async () =>
      jsonResponse(200, { id: 'u-s', email: 's@test.vn', suspended: true, is_active: false, onboarding_completed: false })));

    render(<ActivateBehavior />);
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('tạm khóa');
    expect(screen.queryByLabelText('Mã kích hoạt')).toBeNull();
    expect(screen.getByRole('button', { name: 'Đăng xuất' })).toBeTruthy();
  });

  it('validates locally with 0 preview calls and reuses preview for the exact same code', async () => {
    installSupabase({ access_token: 'tok-1', user: { email: 'a@test.vn', id: 'u-1' } });
    let previewCalls = 0;
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (String(url).includes('/auth/me')) {
        return jsonResponse(200, { id: 'u-1', email: 'a@test.vn', is_active: false, onboarding_completed: false });
      }
      if (String(url).includes('/auth/activate/preview')) {
        previewCalls += 1;
        return jsonResponse(200, { ok: true, grants: { kind: 'course', course_label: 'IELTS 6.5', ai_credits: null } });
      }
      throw new Error(`unexpected ${url}`);
    }));

    render(<ActivateBehavior />);
    const input = await screen.findByLabelText('Mã kích hoạt');
    const submit = screen.getByRole('button', { name: 'Kiểm tra mã' });

    fireEvent.click(submit);
    expect((await screen.findByRole('alert')).textContent).toContain(ACTIVATE_MESSAGES.empty);

    fireEvent.change(input, { target: { value: '123456' } });
    fireEvent.click(submit);
    expect((await screen.findByRole('alert')).textContent).toContain(ACTIVATE_MESSAGES.sixDigits);
    expect(previewCalls).toBe(0);

    fireEvent.change(input, { target: { value: 'abcd efgh ijkl' } });
    fireEvent.click(submit);
    expect(await screen.findByText('IELTS 6.5')).toBeTruthy();
    expect(screen.getByText('mã này không kèm lượt')).toBeTruthy();
    expect(previewCalls).toBe(1);

    // Same code again -> zero extra preview call
    fireEvent.click(screen.getByRole('button', { name: 'Kiểm tra mã' }));
    expect(previewCalls).toBe(1);
  });

  it('ignores stale late preview reply after user edits code and recovers submit button', async () => {
    installSupabase({ access_token: 'tok-1', user: { email: 'a@test.vn', id: 'u-1' } });
    const first = deferred<Response>();
    let previewCall = 0;
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (String(url).includes('/auth/me')) {
        return jsonResponse(200, { id: 'u-1', email: 'a@test.vn', is_active: false, onboarding_completed: false });
      }
      if (String(url).includes('/auth/activate/preview')) {
        previewCall += 1;
        if (previewCall === 1) return first.promise;
        return jsonResponse(200, { ok: true, grants: { course_label: 'NEW-COURSE' } });
      }
      throw new Error(`unexpected ${url}`);
    }));

    render(<ActivateBehavior />);
    const input = await screen.findByLabelText('Mã kích hoạt');
    fireEvent.change(input, { target: { value: 'AAAA-BBBB-CCCC' } });
    fireEvent.click(screen.getByRole('button', { name: 'Kiểm tra mã' }));
    await waitFor(() => expect(previewCall).toBe(1));

    // Edit while preview #1 is still in flight
    fireEvent.change(input, { target: { value: 'DDDD-EEEE-FFFF' } });
    expect((screen.getByRole('button', { name: 'Kiểm tra mã' }) as HTMLButtonElement).disabled).toBe(false);

    first.resolve(jsonResponse(200, { ok: true, grants: { course_label: 'STALE-COURSE' } }));
    await Promise.resolve();
    expect(screen.queryByText('STALE-COURSE')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Kiểm tra mã' }));
    expect(await screen.findByText('NEW-COURSE')).toBeTruthy();
  });

  it('renders neutral copy with no table and no teacher-code mention when all grant fields are empty', async () => {
    installSupabase({ access_token: 'tok-1', user: { email: 'a@test.vn', id: 'u-1' } });
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (String(url).includes('/auth/me')) {
        return jsonResponse(200, { id: 'u-1', email: 'a@test.vn', is_active: false, onboarding_completed: false });
      }
      return jsonResponse(200, { ok: true, grants: {} });
    }));

    render(<ActivateBehavior />);
    fireEvent.change(await screen.findByLabelText('Mã kích hoạt'), { target: { value: 'CODE-1111-2222' } });
    fireEvent.click(screen.getByRole('button', { name: 'Kiểm tra mã' }));
    const note = await screen.findByText(ACTIVATE_MESSAGES.emptyGrants);
    expect(note.textContent).not.toMatch(/giáo viên/i);
    expect(screen.queryByRole('definition')).toBeNull();
  });

  it('prevents double-click confirm, sends { access_code }, refreshes /auth/me, remembers active, and reveals continue link', async () => {
    installSupabase({ access_token: 'tok-1', user: { email: 'a@test.vn', id: 'u-1' } });
    let meCalls = 0;
    let activateCalls = 0;
    const sentBodies: Array<{ url: string; body: unknown }> = [];
    const actDeferred = deferred<Response>();
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (String(url).includes('/auth/me')) {
        meCalls += 1;
        return jsonResponse(200, {
          id: 'u-1',
          email: 'a@test.vn',
          is_active: meCalls >= 2,
          onboarding_completed: true,
        });
      }
      if (String(url).includes('/auth/activate/preview')) {
        sentBodies.push({ url: String(url), body: JSON.parse(String(init?.body || '{}')) });
        return jsonResponse(200, { ok: true, grants: { kind: 'course', course_label: 'IELTS Core' } });
      }
      if (String(url).includes('/auth/activate')) {
        activateCalls += 1;
        sentBodies.push({ url: String(url), body: JSON.parse(String(init?.body || '{}')) });
        return actDeferred.promise;
      }
      throw new Error(`unexpected ${url}`);
    }));

    render(<ActivateBehavior />);
    fireEvent.change(await screen.findByLabelText('Mã kích hoạt'), { target: { value: 'AAAA-1111-2222' } });
    fireEvent.click(screen.getByRole('button', { name: 'Kiểm tra mã' }));
    const confirmBtn = await screen.findByRole('button', { name: 'Xác nhận mở khoá' });

    fireEvent.click(confirmBtn);
    fireEvent.click(confirmBtn);
    await waitFor(() => expect(activateCalls).toBe(1));

    actDeferred.resolve(jsonResponse(200, { ok: true }));
    const cta = await screen.findByRole('link', { name: 'Vào khoá học' });
    expect(cta.getAttribute('href')).toBe('/course');
    expect(meCalls).toBe(2);
    expect(isRememberedActive(window.sessionStorage, 'u-1')).toBe(true);
    expect(sentBodies).toEqual([
      { url: 'https://api.test/auth/activate/preview', body: { access_code: 'AAAA-1111-2222' } },
      { url: 'https://api.test/auth/activate', body: { access_code: 'AAAA-1111-2222' } },
    ]);
  });

  it('reconciles lost confirm reply with ONE preview call (never retries /auth/activate) -> already_used_by_you refreshes /auth/me', async () => {
    installSupabase({ access_token: 'tok-1', user: { email: 'a@test.vn', id: 'u-1' } });
    let previewCalls = 0;
    let activateCalls = 0;
    let meCalls = 0;
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (String(url).includes('/auth/me')) {
        meCalls += 1;
        return jsonResponse(200, { id: 'u-1', email: 'a@test.vn', is_active: meCalls >= 2, onboarding_completed: true });
      }
      if (String(url).includes('/auth/activate/preview')) {
        previewCalls += 1;
        if (previewCalls === 1) return jsonResponse(200, { ok: true, grants: { course_label: 'C1' } });
        return jsonResponse(400, { detail: { error_code: 'already_used_by_you', message: 'already used' } });
      }
      if (String(url).includes('/auth/activate')) {
        activateCalls += 1;
        throw new TypeError('network lost');
      }
      throw new Error(`unexpected ${url}`);
    }));

    render(<ActivateBehavior />);
    fireEvent.change(await screen.findByLabelText('Mã kích hoạt'), { target: { value: 'LOST-1111-2222' } });
    fireEvent.click(screen.getByRole('button', { name: 'Kiểm tra mã' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Xác nhận mở khoá' }));

    const cta = await screen.findByRole('link', { name: 'Vào khoá học' });
    expect(cta.getAttribute('href')).toBe('/course');
    expect(activateCalls).toBe(1);
    expect(previewCalls).toBe(2);
    expect(meCalls).toBe(2);
  });

  it('reconciles 400 without error_code via preview error_code (429/503 shows uncertain message with /account link)', async () => {
    installSupabase({ access_token: 'tok-1', user: { email: 'a@test.vn', id: 'u-1' } });
    let previewCalls = 0;
    let activateCalls = 0;
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (String(url).includes('/auth/me')) {
        return jsonResponse(200, { id: 'u-1', email: 'a@test.vn', is_active: false, onboarding_completed: false });
      }
      if (String(url).includes('/auth/activate/preview')) {
        previewCalls += 1;
        if (previewCalls === 1) return jsonResponse(200, { ok: true, grants: { course_label: 'C1' } });
        return jsonResponse(429, { detail: { error_code: 'activate_rate_limited', message: 'Đợi 15 phút' } });
      }
      if (String(url).includes('/auth/activate')) {
        activateCalls += 1;
        return jsonResponse(400, { detail: 'Bạn đã kích hoạt mã này rồi.' });
      }
      throw new Error(`unexpected ${url}`);
    }));

    render(<ActivateBehavior />);
    fireEvent.change(await screen.findByLabelText('Mã kích hoạt'), { target: { value: 'NOEC-1111-2222' } });
    fireEvent.click(screen.getByRole('button', { name: 'Kiểm tra mã' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Xác nhận mở khoá' }));

    const status = await screen.findByRole('status');
    expect(status.textContent).toContain(ACTIVATE_MESSAGES.uncertain);
    expect(screen.getByRole('link', { name: 'Xem trang Tài khoản' }).getAttribute('href')).toBe('/account');
    expect(activateCalls).toBe(1);
    expect(previewCalls).toBe(2);
  });

  it('reconciles 500 confirm returning preview 200 -> keeps preview for manual re-confirm', async () => {
    installSupabase({ access_token: 'tok-1', user: { email: 'a@test.vn', id: 'u-1' } });
    let previewCalls = 0;
    let activateCalls = 0;
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (String(url).includes('/auth/me')) {
        return jsonResponse(200, { id: 'u-1', email: 'a@test.vn', is_active: false, onboarding_completed: false });
      }
      if (String(url).includes('/auth/activate/preview')) {
        previewCalls += 1;
        return jsonResponse(200, { ok: true, grants: { course_label: 'Retry Course' } });
      }
      if (String(url).includes('/auth/activate')) {
        activateCalls += 1;
        return jsonResponse(500, { detail: 'boom' });
      }
      throw new Error(`unexpected ${url}`);
    }));

    render(<ActivateBehavior />);
    fireEvent.change(await screen.findByLabelText('Mã kích hoạt'), { target: { value: 'RTRY-1111-2222' } });
    fireEvent.click(screen.getByRole('button', { name: 'Kiểm tra mã' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Xác nhận mở khoá' }));

    expect(await screen.findByText('Mã vẫn còn dùng được. Bạn bấm xác nhận lại nhé.')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Xác nhận mở khoá' })).toBeTruthy();
    expect(activateCalls).toBe(1);
    expect(previewCalls).toBe(2);
  });

  it('sign-out clears pending code and dispatches av-chrome-signed-out', async () => {
    const { signOut } = installSupabase({ access_token: 'tok-1', user: { email: 'a@test.vn', id: 'u-1' } });
    vi.stubGlobal('fetch', vi.fn(async () =>
      jsonResponse(200, { id: 'u-1', email: 'a@test.vn', is_active: false, onboarding_completed: false })));
    const events: string[] = [];
    document.addEventListener('av-chrome-signed-out', () => events.push('signed-out'));

    render(<ActivateBehavior />);
    const signOutBtn = await screen.findByRole('button', { name: 'Đăng xuất' });
    savePendingActivateCode('SIGN-1111-2222', window.sessionStorage);
    fireEvent.click(signOutBtn);

    await waitFor(() => expect(loc.replace).toHaveBeenCalledWith('/login'));
    expect(signOut).toHaveBeenCalledTimes(1);
    expect(window.sessionStorage.getItem(PENDING_ACTIVATE_CODE_KEY)).toBeNull();
    expect(events).toEqual(['signed-out']);
  });

  it('handles 503 activation_incomplete and bare 503 via reconcile (never claims unused) and promote_incomplete as consumed', async () => {
    for (const [label, body] of [
      ['activation_incomplete', { detail: { error_code: 'activation_incomplete', message: 'unconfirmed' } }],
      ['empty-503', null],
    ] as const) {
      installSupabase({ access_token: 'tok-1', user: { email: 'a@test.vn', id: 'u-1' } });
      let previewCalls = 0;
      let activateCalls = 0;
      vi.stubGlobal('fetch', vi.fn(async (url: string) => {
        if (String(url).includes('/auth/me')) {
          return jsonResponse(200, { id: 'u-1', email: 'a@test.vn', is_active: false, onboarding_completed: false });
        }
        if (String(url).includes('/auth/activate/preview')) {
          previewCalls += 1;
          if (previewCalls === 1) return jsonResponse(200, { ok: true, grants: { course_label: 'C1' } });
          return jsonResponse(503, { detail: { error_code: 'activation_unavailable' } });
        }
        if (String(url).includes('/auth/activate')) {
          activateCalls += 1;
          return body === null ? new Response('', { status: 503 }) : jsonResponse(503, body);
        }
        throw new Error(`unexpected ${url}`);
      }));

      render(<ActivateBehavior />);
      fireEvent.change(await screen.findByLabelText('Mã kích hoạt'), { target: { value: 'FIVE-0303-1111' } });
      fireEvent.click(screen.getByRole('button', { name: 'Kiểm tra mã' }));
      fireEvent.click(await screen.findByRole('button', { name: 'Xác nhận mở khoá' }));

      const status = await screen.findByRole('status');
      expect(status.textContent, label).toContain(ACTIVATE_MESSAGES.uncertain);
      expect(status.textContent, label).not.toContain('CHƯA được sử dụng');
      expect(activateCalls).toBe(1);
      expect(previewCalls).toBe(2);
      cleanup();
    }

    // promote_incomplete -> consumed with support ref, preview cleared, NO reconcile preview call
    installSupabase({ access_token: 'tok-1', user: { email: 'a@test.vn', id: 'u-1' } });
    let previewCalls = 0;
    let activateCalls = 0;
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (String(url).includes('/auth/me')) {
        return jsonResponse(200, { id: 'u-1', email: 'a@test.vn', is_active: false, onboarding_completed: false });
      }
      if (String(url).includes('/auth/activate/preview')) {
        previewCalls += 1;
        return jsonResponse(200, { ok: true, grants: { course_label: 'Teacher' } });
      }
      if (String(url).includes('/auth/activate')) {
        activateCalls += 1;
        return jsonResponse(503, {
          detail: {
            error_code: 'promote_incomplete',
            ref: 'SUP-42',
            message: 'Mã đã được kích hoạt nhưng chưa cấp quyền giảng viên.',
          },
        });
      }
      throw new Error(`unexpected ${url}`);
    }));

    render(<ActivateBehavior />);
    fireEvent.change(await screen.findByLabelText('Mã kích hoạt'), { target: { value: 'PROM-1111-2222' } });
    fireEvent.click(screen.getByRole('button', { name: 'Kiểm tra mã' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Xác nhận mở khoá' }));

    expect((await screen.findByRole('status')).textContent).toContain('SUP-42');
    expect(screen.queryByRole('button', { name: 'Xác nhận mở khoá' })).toBeNull();
    expect(activateCalls).toBe(1);
    expect(previewCalls).toBe(1);
  });

  it('clears preview immediately on confirm success and offers profile-refresh retry on /auth/me 503 (never re-shows confirm)', async () => {
    installSupabase({ access_token: 'tok-1', user: { email: 'a@test.vn', id: 'u-1' } });
    let meCalls = 0;
    let activateCalls = 0;
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (String(url).includes('/auth/me')) {
        meCalls += 1;
        if (meCalls === 2) return jsonResponse(503, { detail: 'down' });
        return jsonResponse(200, { id: 'u-1', email: 'a@test.vn', is_active: meCalls >= 3, onboarding_completed: true });
      }
      if (String(url).includes('/auth/activate/preview')) {
        return jsonResponse(200, { ok: true, grants: { course_label: 'C1' } });
      }
      if (String(url).includes('/auth/activate')) {
        activateCalls += 1;
        return jsonResponse(200, { ok: true });
      }
      throw new Error(`unexpected ${url}`);
    }));

    render(<ActivateBehavior />);
    fireEvent.change(await screen.findByLabelText('Mã kích hoạt'), { target: { value: 'MEER-1111-2222' } });
    fireEvent.click(screen.getByRole('button', { name: 'Kiểm tra mã' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Xác nhận mở khoá' }));

    const retryBtn = await screen.findByRole('button', { name: 'Thử lại làm mới hồ sơ' });
    expect(screen.queryByRole('button', { name: 'Xác nhận mở khoá' })).toBeNull();
    fireEvent.click(retryBtn);

    expect((await screen.findByRole('link', { name: 'Vào khoá học' })).getAttribute('href')).toBe('/course');
    expect(activateCalls).toBe(1);
    expect(meCalls).toBe(3);
  });

  it('redirects to login without saving consumed code when /auth/me returns 401 after activation', async () => {
    installSupabase({ access_token: 'tok-1', user: { email: 'a@test.vn', id: 'u-1' } });
    let meCalls = 0;
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (String(url).includes('/auth/me')) {
        meCalls += 1;
        if (meCalls >= 2) return jsonResponse(401, { detail: 'expired' });
        return jsonResponse(200, { id: 'u-1', email: 'a@test.vn', is_active: false, onboarding_completed: false });
      }
      if (String(url).includes('/auth/activate/preview')) {
        return jsonResponse(200, { ok: true, grants: { course_label: 'C1' } });
      }
      if (String(url).includes('/auth/activate')) {
        return jsonResponse(200, { ok: true });
      }
      throw new Error(`unexpected ${url}`);
    }));

    render(<ActivateBehavior />);
    fireEvent.change(await screen.findByLabelText('Mã kích hoạt'), { target: { value: 'GONE-1111-2222' } });
    fireEvent.click(screen.getByRole('button', { name: 'Kiểm tra mã' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Xác nhận mở khoá' }));

    await waitFor(() => expect(loc.replace).toHaveBeenCalledWith('/login?next=/activate'));
    expect(window.sessionStorage.getItem(PENDING_ACTIVATE_CODE_KEY)).toBeNull();
  });

  it('does not insert hyphens while typing; formats 12-char unhyphenated code only on blur', async () => {
    installSupabase({ access_token: 'tok-1', user: { email: 'a@test.vn', id: 'u-1' } });
    vi.stubGlobal('fetch', vi.fn(async () =>
      jsonResponse(200, { id: 'u-1', email: 'a@test.vn', is_active: false, onboarding_completed: false })));

    render(<ActivateBehavior />);
    const input = (await screen.findByLabelText('Mã kích hoạt')) as HTMLInputElement;

    fireEvent.change(input, { target: { value: 'legacycode12345' } });
    expect(input.value).toBe('LEGACYCODE12345');
    fireEvent.blur(input);
    expect(input.value).toBe('LEGACYCODE12345');

    fireEvent.change(input, { target: { value: 'class-2026-abc' } });
    expect(input.value).toBe('CLASS-2026-ABC');
    fireEvent.blur(input);
    expect(input.value).toBe('CLASS-2026-ABC');

    fireEvent.change(input, { target: { value: 'abcd1234ef56' } });
    expect(input.value).toBe('ABCD1234EF56');
    fireEvent.blur(input);
    expect(input.value).toBe('ABCD-1234-EF56');
  });

  it('uses neutral preview error copy (never "CHƯA được sử dụng") after confirm 200 + /auth/me 503', async () => {
    installSupabase({ access_token: 'tok-1', user: { email: 'a@test.vn', id: 'u-1' } });
    let meCalls = 0;
    let previewCalls = 0;
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (String(url).includes('/auth/me')) {
        meCalls += 1;
        if (meCalls === 2) return jsonResponse(503, { detail: 'down' });
        return jsonResponse(200, { id: 'u-1', email: 'a@test.vn', is_active: false, onboarding_completed: false });
      }
      if (String(url).includes('/auth/activate/preview')) {
        previewCalls += 1;
        if (previewCalls === 1) return jsonResponse(200, { ok: true, grants: { course_label: 'C1' } });
        return jsonResponse(503, { detail: { error_code: 'activation_unavailable', message: 'down' } });
      }
      if (String(url).includes('/auth/activate')) {
        return jsonResponse(200, { ok: true });
      }
      throw new Error(`unexpected ${url}`);
    }));

    render(<ActivateBehavior />);
    fireEvent.change(await screen.findByLabelText('Mã kích hoạt'), { target: { value: 'PV53-1111-2222' } });
    fireEvent.click(screen.getByRole('button', { name: 'Kiểm tra mã' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Xác nhận mở khoá' }));
    await screen.findByRole('button', { name: 'Thử lại làm mới hồ sơ' });

    fireEvent.click(screen.getByRole('button', { name: 'Kiểm tra mã' }));
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain(ACTIVATE_MESSAGES.previewUnavailable);
    expect(alert.textContent).not.toContain('CHƯA được sử dụng');
  });

  it('uses neutral preview error copy (never "CHƯA được sử dụng") after lost confirm reply + reconcile failure', async () => {
    installSupabase({ access_token: 'tok-1', user: { email: 'a@test.vn', id: 'u-1' } });
    let previewCalls = 0;
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (String(url).includes('/auth/me')) {
        return jsonResponse(200, { id: 'u-1', email: 'a@test.vn', is_active: false, onboarding_completed: false });
      }
      if (String(url).includes('/auth/activate/preview')) {
        previewCalls += 1;
        if (previewCalls === 1) return jsonResponse(200, { ok: true, grants: { course_label: 'C1' } });
        throw new TypeError('network down');
      }
      if (String(url).includes('/auth/activate')) {
        throw new TypeError('network lost');
      }
      throw new Error(`unexpected ${url}`);
    }));

    render(<ActivateBehavior />);
    fireEvent.change(await screen.findByLabelText('Mã kích hoạt'), { target: { value: 'PVNW-1111-2222' } });
    fireEvent.click(screen.getByRole('button', { name: 'Kiểm tra mã' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Xác nhận mở khoá' }));
    await screen.findByText(ACTIVATE_MESSAGES.uncertain);

    fireEvent.click(screen.getByRole('button', { name: 'Kiểm tra mã' }));
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain(ACTIVATE_MESSAGES.previewUnavailable);
    expect(alert.textContent).not.toContain('CHƯA được sử dụng');
  });

  it('OnboardingHeader sign-out clears pending activation code', async () => {
    const { signOut } = installSupabase({ access_token: 'tok-1', user: { email: 'a@test.vn', id: 'u-1' } });
    savePendingActivateCode('ONBD-1111-2222', window.sessionStorage);
    render(<OnboardingHeader />);
    fireEvent.click(screen.getByRole('button', { name: 'Đăng xuất' }));

    await waitFor(() => expect(loc.replace).toHaveBeenCalledWith('/login'));
    expect(signOut).toHaveBeenCalledTimes(1);
    expect(window.sessionStorage.getItem(PENDING_ACTIVATE_CODE_KEY)).toBeNull();
  });

  it('refuses confirm and preview when session userId changed, sends 0 POST /auth/activate, drops preview, and updates displayed account', async () => {
    let currentSession = { access_token: 'tok-u1', user: { email: 'user1@test.vn', id: 'u-1' } };
    const { getSession } = installSupabase(currentSession);
    getSession.mockImplementation(async () => ({ data: { session: currentSession }, error: null }));

    let activateCalls = 0;
    let previewCalls = 0;
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (String(url).includes('/auth/me')) {
        return jsonResponse(200, { id: 'u-1', email: 'user1@test.vn', is_active: false, onboarding_completed: false });
      }
      if (String(url).includes('/auth/activate/preview')) {
        previewCalls += 1;
        return jsonResponse(200, { ok: true, grants: { course_label: 'IELTS Course' } });
      }
      if (String(url).includes('/auth/activate')) {
        activateCalls += 1;
        return jsonResponse(200, { ok: true });
      }
      throw new Error(`unexpected ${url}`);
    }));

    render(<ActivateBehavior />);
    expect(await screen.findByText(/user1@test\.vn/)).toBeTruthy();

    fireEvent.change(screen.getByLabelText('Mã kích hoạt'), { target: { value: 'SWAP-1111-2222' } });
    fireEvent.click(screen.getByRole('button', { name: 'Kiểm tra mã' }));
    const confirmBtn = await screen.findByRole('button', { name: 'Xác nhận mở khoá' });
    expect(previewCalls).toBe(1);

    // Switch account in another tab before confirming.
    currentSession = { access_token: 'tok-u2', user: { email: 'user2@test.vn', id: 'u-2' } };
    fireEvent.click(confirmBtn);

    expect(await screen.findByText(/user2@test\.vn/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Xác nhận mở khoá' })).toBeNull();
    expect(screen.getByRole('status').textContent).toContain('Tài khoản đăng nhập vừa đổi');
    expect(activateCalls).toBe(0);
    expect(previewCalls).toBe(1);

    // Switch again to u-3 before previewing -> 0 extra preview call and account updated.
    currentSession = { access_token: 'tok-u3', user: { email: 'user3@test.vn', id: 'u-3' } };
    fireEvent.click(screen.getByRole('button', { name: 'Kiểm tra mã' }));
    expect(await screen.findByText(/user3@test\.vn/)).toBeTruthy();
    expect(previewCalls).toBe(1);
    expect(activateCalls).toBe(0);
  });

  it('still activates when the same userId receives a refreshed access token between preview and confirm', async () => {
    let currentSession = { access_token: 'tok-old', user: { email: 'same@test.vn', id: 'u-same' } };
    const { getSession } = installSupabase(currentSession);
    getSession.mockImplementation(async () => ({ data: { session: currentSession }, error: null }));

    const authHeadersByPath: Array<{ path: string; auth?: string }> = [];
    let meCalls = 0;
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      const hdrs = (init?.headers || {}) as Record<string, string>;
      authHeadersByPath.push({ path: new URL(String(url)).pathname, auth: hdrs.Authorization });
      if (String(url).includes('/auth/me')) {
        meCalls += 1;
        return jsonResponse(200, {
          id: 'u-same', email: 'same@test.vn', is_active: meCalls >= 2, onboarding_completed: true,
        });
      }
      if (String(url).includes('/auth/activate/preview')) {
        return jsonResponse(200, { ok: true, grants: { course_label: 'Same User Course' } });
      }
      if (String(url).includes('/auth/activate')) {
        return jsonResponse(200, { ok: true });
      }
      throw new Error(`unexpected ${url}`);
    }));

    render(<ActivateBehavior />);
    fireEvent.change(await screen.findByLabelText('Mã kích hoạt'), { target: { value: 'SAME-1111-2222' } });
    fireEvent.click(screen.getByRole('button', { name: 'Kiểm tra mã' }));
    const confirmBtn = await screen.findByRole('button', { name: 'Xác nhận mở khoá' });

    // Token rotates for the same userId.
    currentSession = { access_token: 'tok-refreshed', user: { email: 'same@test.vn', id: 'u-same' } };
    fireEvent.click(confirmBtn);

    const cta = await screen.findByRole('link', { name: 'Vào khoá học' });
    expect(cta.getAttribute('href')).toBe('/course');
    expect(authHeadersByPath).toContainEqual({ path: '/auth/activate', auth: 'Bearer tok-refreshed' });
    // Every transport call carries noRedirect: true, explicit timeoutMs, and
    // only CORS-allowlisted headers (never Cache-Control).
    const allowedHeaders = new Set([
      'authorization', 'content-type', 'x-reading-password', 'x-reading-anon',
      'x-request-id', 'x-show-test-data',
    ]);
    expect(recordedApiCalls.length).toBeGreaterThanOrEqual(4);
    for (const call of recordedApiCalls) {
      expect(call.opts?.noRedirect).toBe(true);
      expect(typeof call.opts?.timeoutMs).toBe('number');
      expect(call.opts?.timeoutMs).toBeGreaterThan(0);
      for (const name of Object.keys(call.headers || {})) {
        expect(name.toLowerCase()).not.toBe('cache-control');
        expect(allowedHeaders.has(name.toLowerCase())).toBe(true);
      }
    }
  });

  it('reconciles a hanging POST /auth/activate timeout with exactly 1 preview call and 0 second activate call', async () => {
    installSupabase({ access_token: 'tok-t', user: { email: 'a@test.vn', id: 'u-1' } });
    let previewCalls = 0;
    let activateCalls = 0;
    let meCalls = 0;
    const hanging = deferred<Response>();

    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (String(url).includes('/auth/me')) {
        meCalls += 1;
        return jsonResponse(200, { id: 'u-1', email: 'a@test.vn', is_active: meCalls >= 2, onboarding_completed: true });
      }
      if (String(url).includes('/auth/activate/preview')) {
        previewCalls += 1;
        if (previewCalls === 1) return jsonResponse(200, { ok: true, grants: { course_label: 'Timeout Course' } });
        return jsonResponse(400, { detail: { error_code: 'already_used_by_you', message: 'already used' } });
      }
      if (String(url).includes('/auth/activate')) {
        activateCalls += 1;
        return hanging.promise;
      }
      throw new Error(`unexpected ${url}`);
    }));

    render(<ActivateBehavior />);
    fireEvent.change(await screen.findByLabelText('Mã kích hoạt'), { target: { value: 'TIME-1111-2222' } });
    fireEvent.click(screen.getByRole('button', { name: 'Kiểm tra mã' }));
    const confirmBtn = await screen.findByRole('button', { name: 'Xác nhận mở khoá' });

    vi.useFakeTimers();
    try {
      fireEvent.click(confirmBtn);
      await vi.advanceTimersByTimeAsync(20_500);
    } finally {
      vi.useRealTimers();
    }

    const cta = await screen.findByRole('link', { name: 'Vào khoá học' });
    expect(cta.getAttribute('href')).toBe('/course');
    expect(activateCalls).toBe(1);
    expect(previewCalls).toBe(2);
    const confirmCall = recordedApiCalls.find((c) => c.path === '/auth/activate');
    expect(confirmCall?.opts?.noRedirect).toBe(true);
    expect(confirmCall?.opts?.timeoutMs).toBe(20_000);
  });
});
