// LIBRARY-FRAME-REMOUNT-1 (mục 661 / D-796): behavioral verification that
// LibraryFrame uses a single SessionShell so initial session hydration never
// remounts content (preserving focus, input drafts, and mount-once requests),
// while real session boundaries (sign-out, A -> B, settled guest -> signed-in,
// leaving an account back to initial-loading) remount content immediately.
import { useEffect, useState } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const nav = vi.hoisted(() => ({ pathname: '/grammar/tenses/present-simple', calls: 0 }));
vi.mock('next/navigation', () => ({
  usePathname: () => {
    nav.calls += 1;
    return nav.pathname;
  },
}));

import { LibraryFrame, nextEpochState, type EpochState } from '@/app/(public-library)/library-frame';
import { LearnerShell } from '@/components/ui/shell/learner-shell';
import { PublicShell } from '@/components/ui/shell/public-shell';
import { SessionShell } from '@/components/ui/shell/session-shell';

const meBody = (id: string, name: string, over: object = {}) => ({
  id,
  email: `${id.toLowerCase()}@example.test`,
  display_name: name,
  avatar_url: null,
  role: 'student',
  is_active: true,
  onboarding_completed: true,
  target_band: null,
  exam_date: null,
  self_level: null,
  preferred_topics: [],
  permissions: [],
  vocab_bank_enabled: false,
  d1_enabled: false,
  d3_enabled: false,
  flashcard_enabled: false,
  vocab_curated_enabled: false,
  ...over,
});

type AuthListener = (event: string, session: any) => void;

let authListener: AuthListener | null = null;
let resolveInitialSession: ((value: any) => void) | null = null;
let getWithImpl: (path: string, hdrs?: unknown, opts?: any) => Promise<any>;

function DraftAndCounter({ onMount }: { onMount: () => void }) {
  const [value, setValue] = useState('');
  useEffect(() => {
    onMount();
  }, [onMount]);
  return (
    <label>
      Tìm kiếm
      <input
        aria-label="Tìm kiếm"
        value={value}
        onChange={(event) => setValue(event.target.value)}
      />
    </label>
  );
}

beforeEach(() => {
  nav.calls = 0;
  authListener = null;
  resolveInitialSession = null;
  getWithImpl = async () => meBody('A', 'Nguyễn An');
  Object.assign(window, {
    api: { getWith: vi.fn((path: string, hdrs?: unknown, opts?: any) => getWithImpl(path, hdrs, opts)) },
    aver: { reportError: vi.fn() },
    getSupabase: () => ({
      auth: {
        getSession: () => new Promise((resolve) => { resolveInitialSession = resolve; }),
        onAuthStateChange: (cb: AuthListener) => {
          authListener = cb;
          return { data: { subscription: { unsubscribe() { authListener = null; } } } };
        },
      },
    }),
  });
});

afterEach(() => {
  cleanup();
  delete (window as any).getSupabase;
  delete (window as any).aver;
  delete (window as any).api;
});

async function flush() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

describe('LIBRARY-FRAME-REMOUNT-1 (mục 661)', () => {
  it('preserves input node, typed text, focus, <main>, and mount count across initial hydration and same-user refresh', async () => {
    let mounts = 0;
    const onMount = vi.fn(() => { mounts += 1; });

    render(<LibraryFrame><DraftAndCounter onMount={onMount} /></LibraryFrame>);
    const mainBefore = screen.getByRole('main');
    const inputBefore = screen.getByLabelText('Tìm kiếm') as HTMLInputElement;
    inputBefore.focus();
    fireEvent.change(inputBefore, { target: { value: 'present perfect' } });
    expect(document.activeElement).toBe(inputBefore);
    expect(mounts).toBe(1);

    await waitFor(() => expect(resolveInitialSession).not.toBeNull());
    await act(async () => {
      resolveInitialSession?.({ data: { session: { user: { id: 'A', email: 'a@example.test' } } } });
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await flush();

    // Chrome switched to signed-in learner nav without remounting content.
    expect(screen.getByRole('navigation', { name: 'Mục chính' })).toBeTruthy();
    expect(screen.getByRole('main')).toBe(mainBefore);
    expect(screen.getByLabelText('Tìm kiếm')).toBe(inputBefore);
    expect(inputBefore.value).toBe('present perfect');
    expect(document.activeElement).toBe(inputBefore);
    expect(mounts).toBe(1);

    // Token refresh for the same account A keeps content mounted too.
    await act(async () => {
      authListener?.('TOKEN_REFRESHED', { user: { id: 'A', email: 'a@example.test' } });
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(screen.getByLabelText('Tìm kiếm')).toBe(inputBefore);
    expect(inputBefore.value).toBe('present perfect');
    expect(mounts).toBe(1);
  });

  it('keeps content mounted when /auth/me returns 401 and switches chrome back to guest', async () => {
    let mounts = 0;
    getWithImpl = async () => {
      throw Object.assign(new Error('HTTP 401'), { status: 401 });
    };

    render(<LibraryFrame><DraftAndCounter onMount={() => { mounts += 1; }} /></LibraryFrame>);
    const mainBefore = screen.getByRole('main');
    const inputBefore = screen.getByLabelText('Tìm kiếm') as HTMLInputElement;
    fireEvent.change(inputBefore, { target: { value: 'passive voice' } });

    await waitFor(() => expect(resolveInitialSession).not.toBeNull());
    await act(async () => {
      resolveInitialSession?.({ data: { session: { user: { id: 'A', email: 'a@example.test' } } } });
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await flush();

    expect(screen.getByRole('navigation', { name: 'Khu công khai' })).toBeTruthy();
    expect(screen.getByRole('main')).toBe(mainBefore);
    expect(screen.getByLabelText('Tìm kiếm')).toBe(inputBefore);
    expect(inputBefore.value).toBe('passive voice');
    expect(mounts).toBe(1);
  });

  it('remounts children (while keeping <main>) on sign-out and on account switch A -> B', async () => {
    let mounts = 0;
    render(<LibraryFrame><DraftAndCounter onMount={() => { mounts += 1; }} /></LibraryFrame>);
    const mainBefore = screen.getByRole('main');

    await waitFor(() => expect(resolveInitialSession).not.toBeNull());
    await act(async () => {
      resolveInitialSession?.({ data: { session: { user: { id: 'A', email: 'a@example.test' } } } });
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await flush();
    expect(screen.getByRole('navigation', { name: 'Mục chính' })).toBeTruthy();

    const inputA = screen.getByLabelText('Tìm kiếm') as HTMLInputElement;
    fireEvent.change(inputA, { target: { value: 'ghi chú của A' } });
    expect(mounts).toBe(1);

    // Switch A -> B: previous user's text must be cleared immediately.
    getWithImpl = async () => meBody('B', 'Trần Bình');
    await act(async () => {
      authListener?.('SIGNED_IN', { user: { id: 'B', email: 'b@example.test' } });
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await flush();

    const inputB = screen.getByLabelText('Tìm kiếm') as HTMLInputElement;
    expect(screen.getByRole('main')).toBe(mainBefore);
    expect(inputB).not.toBe(inputA);
    expect(inputB.value).toBe('');
    expect(mounts).toBe(2);

    // Sign out from B: must remount again and drop B's draft.
    fireEvent.change(inputB, { target: { value: 'ghi chú của B' } });
    await act(async () => {
      authListener?.('SIGNED_OUT', null);
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await flush();

    const inputGuest = screen.getByLabelText('Tìm kiếm') as HTMLInputElement;
    expect(screen.getByRole('navigation', { name: 'Khu công khai' })).toBeTruthy();
    expect(screen.getByRole('main')).toBe(mainBefore);
    expect(inputGuest).not.toBe(inputB);
    expect(inputGuest.value).toBe('');
    expect(mounts).toBe(3);
  });

  it('remounts children when a settled guest signs in from another tab', async () => {
    let mounts = 0;
    render(<LibraryFrame><DraftAndCounter onMount={() => { mounts += 1; }} /></LibraryFrame>);
    const mainBefore = screen.getByRole('main');

    await waitFor(() => expect(resolveInitialSession).not.toBeNull());
    await act(async () => {
      resolveInitialSession?.({ data: { session: null } });
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await flush();

    const guestInput = screen.getByLabelText('Tìm kiếm') as HTMLInputElement;
    fireEvent.change(guestInput, { target: { value: 'khách' } });
    expect(screen.getByRole('navigation', { name: 'Khu công khai' })).toBeTruthy();
    expect(mounts).toBe(1);

    await act(async () => {
      authListener?.('SIGNED_IN', { user: { id: 'A', email: 'a@example.test' } });
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await flush();

    const learnerInput = screen.getByLabelText('Tìm kiếm') as HTMLInputElement;
    expect(screen.getByRole('navigation', { name: 'Mục chính' })).toBeTruthy();
    expect(screen.getByRole('main')).toBe(mainBefore);
    expect(learnerInput).not.toBe(guestInput);
    expect(learnerInput.value).toBe('');
    expect(mounts).toBe(2);
  });

  it('nextEpochState bumps immediately when leaving an account to initial-loading and remembers settled guest', () => {
    const start: EpochState = { epoch: 0, settled: 'none', accountId: null };
    expect(nextEpochState(start, 'initial-loading', null)).toBe(start);

    // Initial loading -> guest -> initial-loading -> signed-in (must remount!)
    const settledGuest = nextEpochState(start, 'signed-out', null);
    expect(settledGuest).toEqual({ epoch: 0, settled: 'guest', accountId: null });
    const guestBackLoading = nextEpochState(settledGuest, 'initial-loading', null);
    expect(guestBackLoading).toBe(settledGuest);
    const guestSignedIn = nextEpochState(guestBackLoading, 'signed-in', 'A');
    expect(guestSignedIn).toEqual({ epoch: 1, settled: 'account', accountId: 'A' });

    // Leaving account A -> initial-loading must bump immediately (fail closed)
    const leftA = nextEpochState(guestSignedIn, 'initial-loading', null);
    expect(leftA).toEqual({ epoch: 2, settled: 'guest', accountId: null });
    // Signing out afterward does not double-bump
    expect(nextEpochState(leftA, 'signed-out', null)).toBe(leftA);
  });

  it('renders identical SSR HTML to PublicShell (guest) and LearnerShell (learner) with one <main>', () => {
    const content = <article><h1>Thì hiện tại đơn</h1><p>Nội dung công khai.</p></article>;

    nav.calls = 0;
    const publicExpected = renderToStaticMarkup(
      <PublicShell active="library">{content}</PublicShell>,
    );
    const sessionGuest = renderToStaticMarkup(
      <SessionShell publicProps={{ active: 'library' }} learner={null}>{content}</SessionShell>,
    );
    // Guest SSR (e.g. /grammar/[category]/[slug]) must never call usePathname().
    expect(nav.calls).toBe(0);
    expect(sessionGuest).toBe(publicExpected);
    const guestDoc = new DOMParser().parseFromString(sessionGuest, 'text/html');
    expect(guestDoc.querySelectorAll('main#main-content')).toHaveLength(1);
    expect(guestDoc.querySelector('h1')?.textContent).toBe('Thì hiện tại đơn');

    const learnerProps = {
      user: { name: 'Nguyễn An', email: 'a@example.test', initials: 'NA' },
      canSwitchToAdmin: true,
      canSwitchToInstructor: true,
    };
    const learnerExpected = renderToStaticMarkup(
      <LearnerShell {...learnerProps}>{content}</LearnerShell>,
    );
    const sessionLearner = renderToStaticMarkup(
      <SessionShell publicProps={{ active: 'library' }} learner={learnerProps}>{content}</SessionShell>,
    );
    expect(sessionLearner).toBe(learnerExpected);
    const learnerDoc = new DOMParser().parseFromString(sessionLearner, 'text/html');
    expect(learnerDoc.querySelectorAll('main#main-content')).toHaveLength(1);
  });
});
