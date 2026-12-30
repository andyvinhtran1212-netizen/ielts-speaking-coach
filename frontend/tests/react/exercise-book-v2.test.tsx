import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { useEffect } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('client-only', () => ({}));
vi.mock('next/font/google', () => ({
  Source_Sans_3: () => ({ variable: '--font-sans', className: 'font-sans' }),
  Source_Serif_4: () => ({ variable: '--font-serif', className: 'font-serif' }),
}));

const mocks = vi.hoisted(() => ({
  v2State: 'on' as 'pending' | 'on' | 'off',
  accountId: '00000000-0000-4000-8000-000000000011' as string | null,
  search: '',
  pathname: '/listening/exercise-book',
  searchParams: new URLSearchParams(),
  getWith: vi.fn(async (..._args: any[]) => ({
    id: '00000000-0000-4000-8000-000000000011',
    email: 'a@example.test',
    display_name: 'Minh Anh',
    role: 'student',
    flags: { learner_v2: true },
  })),
  sharedAuthMe: vi.fn(async () => ({
    ok: true,
    status: 200,
    payload: { id: '00000000-0000-4000-8000-000000000011', learner_v2_enabled: true },
    requestId: 'req-1',
  })),
}));

vi.mock('next/navigation', () => ({
  usePathname: () => mocks.pathname,
  useSearchParams: () => mocks.searchParams,
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
}));
vi.mock('@/lib/auth/auth-provider', () => ({
  useAuth: () => ({
    status: mocks.accountId ? 'signed-in' : 'signed-out',
    user: mocks.accountId ? { id: mocks.accountId, email: 'a@example.test' } : null,
  }),
}));
vi.mock('@/lib/when-global-ready.mjs', () => ({
  whenGlobalReady: async () => true,
}));
vi.mock('@/lib/auth/auth-me-single-flight.mjs', () => ({
  sharedAuthMe: mocks.sharedAuthMe,
  getAuthMeProfile: () => null,
  subscribeAuthMeProfile: () => () => {},
}));
vi.mock('@/components/learner/skill-hub/use-learner-v2', () => ({
  useLearnerV2: () => ({ state: mocks.v2State, accountId: mocks.accountId }),
  useLocationSearch: () => mocks.search,
}));

import { ExerciseBookV2 } from '@/components/exercise-book/exercise-book-v2';
import { ExerciseBookV2Switch } from '@/components/exercise-book/exercise-book-v2-switch';
import { ExerciseBookApiProvider } from '@/lib/exercise-book/api-context';
import type { ExerciseBookApi } from '@/lib/exercise-book/contract';
import { MOCK_IDS, createMockExerciseBookApi } from '@/lib/exercise-book/mock-api';

const RESUME_TEST = '00000000-0000-4000-8000-000000000032';
const ITEM = MOCK_IDS.learner_item;

function makeApi(): ExerciseBookApi & { submitAttempt: ReturnType<typeof vi.fn>; saveAnswer: ReturnType<typeof vi.fn> } {
  const base = createMockExerciseBookApi({ now: () => new Date('2026-11-12T09:00:00+07:00') });
  return {
    ...base,
    saveAnswer: vi.fn(base.saveAnswer),
    submitAttempt: vi.fn(base.submitAttempt),
  };
}

beforeEach(() => {
  mocks.v2State = 'on';
  mocks.accountId = '00000000-0000-4000-8000-000000000011';
  mocks.search = '';
  mocks.pathname = '/listening/exercise-book';
  mocks.searchParams = new URLSearchParams();
  mocks.getWith.mockClear();
  mocks.sharedAuthMe.mockClear();
  Object.defineProperty(HTMLDialogElement.prototype, 'showModal', {
    configurable: true,
    value: vi.fn(function (this: HTMLDialogElement) { this.open = true; }),
  });
  Object.defineProperty(HTMLDialogElement.prototype, 'close', {
    configurable: true,
    value: vi.fn(function (this: HTMLDialogElement) { this.open = false; }),
  });
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    value: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
  });
  (window as any).api = { base: 'https://api.test', getWith: mocks.getWith };
  (window as any).getSupabase = () => ({
    auth: { getSession: async () => ({ data: { session: { access_token: 'tok-1' } } }) },
  });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  delete (window as any).api;
  delete (window as any).getSupabase;
});

describe('SachBaiTap v2 (G08-T26 PR 2)', () => {
  it('ExerciseBookV2Switch gates slow profiles via api.js inside sharedAuthMe and latches mounted classic runner', async () => {
    mocks.v2State = 'off';
    render(
      <ExerciseBookV2Switch kind="assignments">
        <main className="programme-runner" data-testid="classic-tree">classic</main>
      </ExerciseBookV2Switch>,
    );
    expect(screen.getByTestId('classic-tree')).toBeTruthy();
    expect(mocks.sharedAuthMe).not.toHaveBeenCalled();

    cleanup();
    mocks.v2State = 'on';
    mocks.search = '?view=all';
    render(
      <ExerciseBookV2Switch kind="runner" testId={RESUME_TEST} classItem={ITEM}>
        <main className="programme-runner" data-testid="classic-runner">classic runner</main>
      </ExerciseBookV2Switch>,
    );
    expect(screen.getByTestId('classic-runner')).toBeTruthy();

    // Slow /auth/me while state === 'pending': gate before mounting classic audio/runner,
    // use api.js inside sharedAuthMe (never raw fetch), and avoid tearing down active runner.
    cleanup();
    const classicMount = vi.fn();
    const classicUnmount = vi.fn();
    function ClassicProbe() {
      useEffect(() => {
        classicMount();
        return () => { classicUnmount(); };
      }, []);
      return <main className="programme-runner" data-testid="classic-probe">classic</main>;
    }
    mocks.v2State = 'pending';
    mocks.search = '';
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    mocks.sharedAuthMe.mockImplementationOnce(async (_token: string, send: (sig: AbortSignal, reqId: string) => Promise<Response>) => {
      const res = await send(new AbortController().signal, 'req-slow');
      const payload = JSON.parse(await res.text());
      return { ok: res.ok, status: res.status, payload, requestId: 'req-slow' };
    });

    const view = render(
      <ExerciseBookV2Switch kind="assignments">
        <ClassicProbe />
      </ExerciseBookV2Switch>,
    );
    expect(screen.getByTestId('exercise-book-switch-loading')).toBeTruthy();
    expect(screen.queryByTestId('classic-probe')).toBeNull();
    expect(classicMount).not.toHaveBeenCalled();
    await waitFor(() => expect(mocks.getWith).toHaveBeenCalledTimes(1));
    expect(mocks.getWith).toHaveBeenCalledWith('/auth/me', undefined, { signal: expect.any(AbortSignal), noRedirect: true });
    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();

    // 401 / 403 rejection keeps switch gated on loading (never unblocks classic runner).
    cleanup();
    mocks.v2State = 'pending';
    for (const requestId of ['req-403', 'req-403-again']) {
      mocks.getWith.mockRejectedValueOnce(Object.assign(new Error('forbidden'), { status: 403 }));
      mocks.sharedAuthMe.mockImplementationOnce(async (_token: string, send: (sig: AbortSignal, reqId: string) => Promise<Response>) => {
        const res = await send(new AbortController().signal, requestId);
        return { ok: res.ok, status: res.status, payload: null, requestId };
      });
    }
    render(
      <ExerciseBookV2Switch kind="runner" testId={RESUME_TEST} classItem={ITEM}>
        <ClassicProbe />
      </ExerciseBookV2Switch>,
    );
    // Asked once more with the current token; only that one lets api.js show its notice.
    await waitFor(() => expect(mocks.getWith).toHaveBeenCalledTimes(3));
    expect(mocks.getWith).toHaveBeenLastCalledWith('/auth/me', undefined, { signal: expect.any(AbortSignal) });
    expect(screen.getByTestId('exercise-book-switch-loading')).toBeTruthy();
    expect(classicMount).not.toHaveBeenCalled();

    // When /auth/me settles to transient non-auth error, latch falls back to classic and ignores late v2 flips for active runner.
    cleanup();
    mocks.v2State = 'pending';
    mocks.sharedAuthMe.mockRejectedValueOnce(new Error('network timeout'));
    const lateView = render(
      <ExerciseBookV2Switch kind="runner" testId={RESUME_TEST} classItem={ITEM}>
        <ClassicProbe />
      </ExerciseBookV2Switch>,
    );
    // The probe's mount effect is passive: React can commit the DOM before it
    // flushes effects, so the DOM check alone can pass while classicMount has
    // not run yet (item 369). Wait for both.
    await waitFor(() => {
      expect(screen.getByTestId('classic-probe')).toBeTruthy();
      expect(classicMount).toHaveBeenCalledTimes(1);
    });

    mocks.v2State = 'on';
    lateView.rerender(
      <ExerciseBookV2Switch kind="runner" testId={RESUME_TEST} classItem={ITEM}>
        <ClassicProbe />
      </ExerciseBookV2Switch>,
    );
    expect(screen.getByTestId('classic-probe')).toBeTruthy();
    expect(classicMount).toHaveBeenCalledTimes(1);
    expect(classicUnmount).not.toHaveBeenCalled();
    view.unmount();
  });

  it('assignments v2 renders inside LearnerFrame with one <main>, zero <aver-chrome>, breadcrumbs and ?view=all link', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-11-12T09:00:00+07:00'));
    const api = makeApi();
    await act(async () => {
      render(
        <ExerciseBookApiProvider api={api}>
          <ExerciseBookV2 kind="assignments" />
        </ExerciseBookApiProvider>,
      );
    });
    expect(await screen.findByText(/^Đã nộp 1 trên 6 bài/)).toBeTruthy();
    expect(document.querySelectorAll('main').length).toBe(1);
    expect(document.querySelectorAll('aver-chrome').length).toBe(0);
    expect(document.querySelectorAll('.av2-root').length).toBe(1);
    const root = document.querySelector('.av2-root');
    const nav = document.querySelector('header nav');
    expect(root && nav && root.contains(nav)).toBe(true);
    expect(screen.getByRole('link', { name: 'Giao diện cũ' }).getAttribute('href')).toBe('/listening/exercise-book?view=all');
    expect(screen.getByRole('link', { name: 'Lớp học' }).getAttribute('href')).toBe('/course/assigned');
    const resumeLink = screen.getByRole('link', { name: 'Làm tiếp Bài 2' });
    expect(resumeLink.className).not.toContain('programme-submit');
  });

  it('runner v2 preserves class_item in classic link, mounts one <main>, saves and submits cleanly', async () => {
    mocks.pathname = `/listening/exercise-book/tests/${RESUME_TEST}`;
    mocks.search = `?class_item=${ITEM}`;
    const api = makeApi();
    await act(async () => {
      render(
        <ExerciseBookApiProvider api={api}>
          <ExerciseBookV2 kind="runner" testId={RESUME_TEST} classItem={ITEM} />
        </ExerciseBookApiProvider>,
      );
    });
    const box = await screen.findByDisplayValue('Monday');
    expect(document.querySelectorAll('main').length).toBe(1);
    expect(document.querySelectorAll('aver-chrome').length).toBe(0);
    expect(screen.getByRole('link', { name: 'Giao diện cũ' }).getAttribute('href')).toBe(
      `/listening/exercise-book/tests/${RESUME_TEST}?class_item=${ITEM}&view=all`,
    );

    fireEvent.change(box, { target: { value: 'Tuesday' } });
    await screen.findByText(/^Đã lưu lúc \d\d:\d\d$/, {}, { timeout: 2000 });
    expect(api.saveAnswer).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: 'Nộp bài' }));
    const dialog = await screen.findByRole('alertdialog');
    expect(within(dialog).getByText(/Các câu còn trống: 02, 03/)).toBeTruthy();
  });

  it('review v2 renders self-check review inside LearnerFrame with one <main> and zero verdicts', async () => {
    mocks.pathname = '/listening/exercise-book/attempts/00000000-0000-4000-8000-000000000061/review';
    const api = makeApi();
    await act(async () => {
      render(
        <ExerciseBookApiProvider api={api}>
          <ExerciseBookV2 kind="review" attemptId="00000000-0000-4000-8000-000000000061" />
        </ExerciseBookApiProvider>,
      );
    });
    expect(await screen.findByText(/^Câu 01/)).toBeTruthy();
    expect(document.querySelectorAll('main').length).toBe(1);
    expect(document.querySelectorAll('aver-chrome').length).toBe(0);
    expect(screen.getByRole('link', { name: 'Giao diện cũ' }).getAttribute('href')).toBe(
      '/listening/exercise-book/attempts/00000000-0000-4000-8000-000000000061/review?view=all',
    );
  });

  it('assignments v2 wraps LearnerFrame chrome inside outer .av2-root font container', async () => {
    const api = makeApi();
    const { container } = render(
      <ExerciseBookApiProvider api={api}>
        <ExerciseBookV2 kind="assignments" />
      </ExerciseBookApiProvider>,
    );
    expect(await screen.findByRole('link', { name: 'Giao diện cũ' })).toBeTruthy();
    const av2Root = container.querySelector('.av2-root');
    const nav = container.querySelector('header nav');
    expect(av2Root).toBeTruthy();
    expect(nav).toBeTruthy();
    expect(av2Root!.contains(nav)).toBe(true);
    expect(av2Root!.className).toContain('--font-sans');
    expect(av2Root!.className).toContain('--font-serif');
  });
});
