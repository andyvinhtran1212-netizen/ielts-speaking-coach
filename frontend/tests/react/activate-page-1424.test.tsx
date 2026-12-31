import { StrictMode } from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ActivateBehavior } from '@/app/(public-auth)/activate/activate-behavior';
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

function installSupabase(session: { access_token: string; user?: { email?: string; id?: string } } | null) {
  const signOut = vi.fn(async () => ({ error: null }));
  Object.defineProperty(window, 'getSupabase', {
    configurable: true,
    value: () => ({
      auth: {
        getSession: vi.fn(async () => ({ data: { session }, error: null })),
        signOut,
      },
    }),
  });
  return { signOut };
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
  delete (window as unknown as Record<string, unknown>).__averPendingActivateHashCode;
  Object.defineProperty(window, 'api', {
    configurable: true,
    writable: true,
    value: { base: 'https://api.test', clearAuthCache: vi.fn() },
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

  it('prevents double-click confirm, refreshes /auth/me, remembers active, and reveals continue link', async () => {
    installSupabase({ access_token: 'tok-1', user: { email: 'a@test.vn', id: 'u-1' } });
    let meCalls = 0;
    let activateCalls = 0;
    const actDeferred = deferred<Response>();
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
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
        return jsonResponse(200, { ok: true, grants: { kind: 'course', course_label: 'IELTS Core' } });
      }
      if (String(url).includes('/auth/activate')) {
        activateCalls += 1;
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
});
