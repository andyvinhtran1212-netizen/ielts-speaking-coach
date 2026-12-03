import { readFileSync } from 'node:fs';
import path from 'node:path';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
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
  getCurrentUser: vi.fn(async () => ({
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
vi.mock('@/lib/auth-api', () => ({
  getCurrentUser: mocks.getCurrentUser,
}));
vi.mock('@/lib/when-global-ready.mjs', () => ({
  whenGlobalReady: async () => true,
}));
vi.mock('@/lib/auth/auth-me-single-flight.mjs', () => ({
  sharedAuthMe: mocks.sharedAuthMe,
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
  mocks.getCurrentUser.mockClear();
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
  (window as any).api = { base: 'https://api.test' };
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
  it('ExerciseBookV2Switch preserves classic children when flag is off, pending, or ?view=all is set', async () => {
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

    cleanup();
    mocks.v2State = 'pending';
    mocks.search = '';
    render(
      <ExerciseBookV2Switch kind="assignments">
        <main className="programme-runner" data-testid="classic-pending">classic</main>
      </ExerciseBookV2Switch>,
    );
    expect(screen.getByTestId('classic-pending')).toBeTruthy();
    await waitFor(() => expect(mocks.sharedAuthMe).toHaveBeenCalledTimes(1));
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
    expect(await screen.findByText('Đã nộp 1/6 activity')).toBeTruthy();
    expect(document.querySelectorAll('main').length).toBe(1);
    expect(document.querySelectorAll('aver-chrome').length).toBe(0);
    expect(document.querySelectorAll('.av2-root').length).toBe(1);
    const root = document.querySelector('.av2-root');
    const nav = document.querySelector('header nav');
    expect(root && nav && root.contains(nav)).toBe(true);
    expect(screen.getByRole('link', { name: 'Giao diện cũ' }).getAttribute('href')).toBe('/listening/exercise-book?view=all');
    expect(screen.getByRole('link', { name: 'Lớp học' }).getAttribute('href')).toBe('/course/assigned');
    const resumeLink = screen.getByRole('link', { name: 'Làm tiếp' });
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
    await screen.findByText('Đã lưu', {}, { timeout: 2000 });
    expect(api.saveAnswer).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: 'Nộp bài' }));
    const dialog = await screen.findByRole('dialog');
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
    expect(await screen.findByText('Câu 01 · table · r1 · c2 · Tự đối chiếu')).toBeTruthy();
    expect(document.querySelectorAll('main').length).toBe(1);
    expect(document.querySelectorAll('aver-chrome').length).toBe(0);
    expect(screen.getByRole('link', { name: 'Giao diện cũ' }).getAttribute('href')).toBe(
      '/listening/exercise-book/attempts/00000000-0000-4000-8000-000000000061/review?view=all',
    );
  });

  it('v2 CSS module has zero raw hex and uses only defined --av2-* tokens', () => {
    const cssPath = path.resolve(__dirname, '../../components/exercise-book/exercise-book-v2.module.css');
    const tokensPath = path.resolve(__dirname, '../../styles/av2/tokens.css');
    const css = readFileSync(cssPath, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
    const tokensCss = readFileSync(tokensPath, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
    expect(css.match(/#[0-9a-fA-F]{3,8}\b/g)).toBeNull();
    const defined = new Set(['av2-font-serif', 'av2-font-sans']);
    for (const m of tokensCss.matchAll(/--(av2-[a-z0-9-]+)\s*:/g)) defined.add(m[1]);
    for (const m of css.matchAll(/var\(\s*--(av2-[a-z0-9-]+)\s*[),]/g)) {
      expect(defined.has(m[1]), `Undefined token --${m[1]}`).toBe(true);
    }
  });
});
