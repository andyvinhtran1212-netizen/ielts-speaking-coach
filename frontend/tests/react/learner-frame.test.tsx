// LEARNERCORE-0063 FR-090: LearnerShell with the real profile for v2 learner pages.
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('next/navigation', () => ({ usePathname: () => '/help' }));

let reply: { status: number; body?: unknown };
const calls: string[] = [];
let credits: unknown;
let held: Promise<unknown> | null = null;
const getWith = vi.fn(async (path: string) => {
  // Item 691: the bar's own read, counted apart from the profile reads.
  if (path === '/api/me/credits/summary') return credits;
  calls.push(path);
  if (held) return held;
  if (reply.status !== 200) throw Object.assign(new Error(`HTTP ${reply.status}`), { status: reply.status });
  return reply.body;
});

import { LearnerFrame, PROFILE_WAIT_MS, useLearnerMe } from '@/components/learner/learner-frame';
import { setAuthMeAccount, sharedAuthMe } from '@/lib/auth/auth-me-single-flight.mjs';
import { AuthProvider } from '@/lib/auth/auth-provider';

const reportError = vi.fn();
const me = (over: object) => ({
  id: 'A', email: 'bao@example.com', display_name: 'Trần Quốc Bảo', avatar_url: null, role: 'student',
  is_active: true, onboarding_completed: true, target_band: null, exam_date: null, self_level: null,
  preferred_topics: [], permissions: [], vocab_bank_enabled: false, d1_enabled: false, d3_enabled: false,
  flashcard_enabled: false, vocab_curated_enabled: false, ...over,
});

function Probe() {
  const { status, me: profile } = useLearnerMe();
  return <p>{status}:{profile?.display_name ?? '-'}</p>;
}

async function mount() {
  render(<AuthProvider><LearnerFrame><Probe /></LearnerFrame></AuthProvider>);
  await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
}

beforeEach(() => {
  calls.length = 0;
  reportError.mockReset();
  held = null;
  credits = { status: 'not_metered', remaining: null };
  reply = { status: 200, body: me({}) };
  Object.assign(window, {
    api: { getWith },
    aver: { reportError },
    getSupabase: () => ({ auth: {
      getSession: async () => ({ data: { session: { user: { id: 'A', email: 'bao@example.com' } } } }),
      onAuthStateChange: () => ({ data: { subscription: { unsubscribe() {} } } }),
    } }),
  });
});
afterEach(() => {
  cleanup();
  setAuthMeAccount(null);
  delete (globalThis as any).__averAuthMeSingleFlight;
  delete (window as any).getSupabase;
  delete (window as any).aver;
  delete (window as any).api;
});

describe('LearnerFrame', () => {
  it('a profile that never answers becomes an error, and a late answer still replaces it', async () => {
    let answer!: (value: unknown) => void;
    held = new Promise((resolve) => { answer = resolve; });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      render(<AuthProvider><LearnerFrame><Probe /></LearnerFrame></AuthProvider>);
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      await act(async () => { await vi.advanceTimersByTimeAsync(PROFILE_WAIT_MS - 100); });
      expect(screen.getByText('loading:-')).toBeTruthy();
      await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
      expect(screen.getByText('error:-')).toBeTruthy();
      await act(async () => { answer(me({})); await vi.advanceTimersByTimeAsync(0); });
      expect(screen.getByText('ready:Trần Quốc Bảo')).toBeTruthy();
    } finally { vi.useRealTimers(); }
  });

  it('two readers mounting together send one /auth/me', async () => {
    const session = { access_token: 'tok-1', user: { id: 'A', email: 'bao@example.com' } };
    (window as any).getSupabase = () => ({ auth: {
      getSession: async () => ({ data: { session } }),
      onAuthStateChange: () => ({ data: { subscription: { unsubscribe() {} } } }),
    } });
    render(<AuthProvider><LearnerFrame><Probe /></LearnerFrame><LearnerFrame><Probe /></LearnerFrame></AuthProvider>);
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
    expect(calls).toEqual(['/auth/me']);
    expect(screen.getAllByText('ready:Trần Quốc Bảo')).toHaveLength(2);
  });

  it('after a failed read, a profile another reader gets later is used', async () => {
    reply = { status: 500, body: null };
    await mount();
    expect(screen.getByText('error:-')).toBeTruthy();
    await act(async () => {
      await sharedAuthMe('tok-1', async () => new Response(JSON.stringify(me({})), { status: 200 }));
    });
    expect(screen.getByText('ready:Trần Quốc Bảo')).toBeTruthy();
  });

  it('reads /auth/me once, names the learner and hands the profile to the page', async () => {
    await mount();
    expect(calls).toEqual(['/auth/me']);
    expect(screen.getByText('ready:Trần Quốc Bảo')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Tài khoản: Trần Quốc Bảo' }));
    expect(screen.queryByRole('link', { name: 'Đổi vai trò: sang Quản trị' })).toBeNull();
    expect(screen.queryByRole('link', { name: 'Đổi vai trò: sang Giáo viên' })).toBeNull();
  });

  it('puts the AI grading credits on the bar when the account is metered', async () => {
    credits = { status: 'metered', remaining: 12 };
    await mount();
    expect((await screen.findByText('12')).closest('a')?.getAttribute('href')).toBe('/account');
  });

  it('admin switch and instructor switch come from the server role', async () => {
    reply = { status: 200, body: me({ role: 'admin' }) };
    await mount();
    fireEvent.click(screen.getByRole('button', { name: 'Tài khoản: Trần Quốc Bảo' }));
    expect(screen.getByRole('link', { name: 'Đổi vai trò: sang Quản trị' })).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Đổi vai trò: sang Giáo viên' })).toBeTruthy();
  });

  it('instructor role exposes only the instructor switch, never admin', async () => {
    reply = { status: 200, body: me({ role: 'instructor' }) };
    await mount();
    fireEvent.click(screen.getByRole('button', { name: 'Tài khoản: Trần Quốc Bảo' }));
    expect(screen.getByRole('link', { name: 'Đổi vai trò: sang Giáo viên' })).toBeTruthy();
    expect(screen.queryByRole('link', { name: 'Đổi vai trò: sang Quản trị' })).toBeNull();
  });

  it('/auth/me fails: frame kept with the email, no role switches, failure reported', async () => {
    reply = { status: 500 };
    await mount();
    expect(screen.getByText('error:-')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Tài khoản: bao@example.com' }));
    expect(screen.queryByRole('link', { name: 'Đổi vai trò: sang Quản trị' })).toBeNull();
    expect(screen.queryByRole('link', { name: 'Đổi vai trò: sang Giáo viên' })).toBeNull();
    expect(reportError).toHaveBeenCalledWith('learner frame: /auth/me failed', expect.objectContaining({ type: 'learner_frame_profile_failed' }));
  });

  it('reuses settled or in-flight auth-me-single-flight profile for the same account without duplicate /auth/me', async () => {
    setAuthMeAccount('A');
    let resolveFlight!: (response: Response) => void;
    const inflightResponse = new Promise<Response>((resolve) => { resolveFlight = resolve; });
    const sharedPromise = sharedAuthMe('tok-a', () => inflightResponse);

    render(<AuthProvider><LearnerFrame><Probe /></LearnerFrame></AuthProvider>);
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
    expect(calls).toEqual([]);

    await act(async () => {
      resolveFlight(new Response(JSON.stringify(me({ role: 'admin', display_name: 'Từ Single Flight' })), { status: 200 }));
      await sharedPromise;
    });
    expect(calls).toEqual([]);
    expect(screen.getByText('ready:Từ Single Flight')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Tài khoản: Từ Single Flight' }));
    expect(screen.getByRole('link', { name: 'Đổi vai trò: sang Quản trị' })).toBeTruthy();

    // A second mount for the same account reuses the already-published profile immediately.
    cleanup();
    await mount();
    expect(calls).toEqual([]);
    expect(screen.getByText('ready:Từ Single Flight')).toBeTruthy();

    // A different account does not reuse A's cached profile.
    cleanup();
    Object.assign(window, {
      getSupabase: () => ({ auth: {
        getSession: async () => ({ data: { session: { user: { id: 'B', email: 'b@example.com' } } } }),
        onAuthStateChange: () => ({ data: { subscription: { unsubscribe() {} } } }),
      } }),
    });
    reply = { status: 200, body: me({ id: 'B', email: 'b@example.com', display_name: 'Tài khoản B' }) };
    await mount();
    expect(calls).toEqual(['/auth/me']);
    expect(screen.getByText('ready:Tài khoản B')).toBeTruthy();
  });

  it('does not hang LearnerFrame when an older single-flight send ignores AbortSignal and gets aborted on account sign-in', async () => {
    setAuthMeAccount('OLD');
    const oldFlight = sharedAuthMe('tok-old', () => new Promise<Response>(() => {}), { timeoutMs: 60_000 });
    const guarded = oldFlight.catch((err) => err);

    await mount();
    const abortErr = await guarded;
    expect((abortErr as Error).name).toBe('AbortError');
    expect(calls).toEqual(['/auth/me']);
    expect(screen.getByText('ready:Trần Quốc Bảo')).toBeTruthy();
  });
});
