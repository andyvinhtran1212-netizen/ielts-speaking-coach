// Cold-open integration regression: ExerciseBookV2Switch -> ExerciseBookV2 -> LearnerFrame
// across all 3 SachBaiTap v2 routes issues exactly one GET /auth/me and renders real LearnerShell data.
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('client-only', () => ({}));
vi.mock('next/font/google', () => ({
  Source_Sans_3: () => ({ variable: '--font-sans', className: 'font-sans' }),
  Source_Serif_4: () => ({ variable: '--font-serif', className: 'font-serif' }),
}));
vi.mock('next/navigation', () => ({
  usePathname: () => '/listening/exercise-book',
  useSearchParams: () => new URLSearchParams(),
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
}));
vi.mock('@/lib/when-global-ready.mjs', () => ({
  whenGlobalReady: async () => true,
}));

import { AuthProvider } from '@/lib/auth/auth-provider';
import { ExerciseBookApiProvider } from '@/lib/exercise-book/api-context';
import { ExerciseBookV2Switch, type ExerciseBookV2SwitchProps } from '@/components/exercise-book/exercise-book-v2-switch';

beforeAll(async () => {
  await import('@/public/js/api.js');
});

const PROFILE = {
  id: '00000000-0000-4000-8000-000000000099',
  email: 'minhanh@example.com',
  display_name: 'Học viên Minh Anh',
  avatar_url: null,
  role: 'admin',
  is_active: true,
  onboarding_completed: true,
  target_band: null,
  exam_date: null,
  self_level: null,
  preferred_topics: [],
  permissions: [],
  vocab_bank_enabled: false,
  d1_enabled: true,
  d3_enabled: false,
  flashcard_enabled: false,
  vocab_curated_enabled: false,
  learner_v2_enabled: true,
};

describe('ExerciseBookV2Switch + LearnerFrame cold open single /auth/me', () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    delete (window as any).__averAuthMeSingleFlight;
    (window as any).__AVER_RUNTIME_CONFIG__ = { apiBase: 'https://api.test' };
    (window as any).getSupabase = () => ({
      auth: {
        getSession: async () => ({
          data: {
            session: {
              access_token: 'tok-cold',
              user: { id: PROFILE.id, email: PROFILE.email },
            },
          },
        }),
        onAuthStateChange: () => ({ data: { subscription: { unsubscribe() {} } } }),
      },
    });
    fetchMock = vi.fn(async (url: string) => {
      const path = new URL(url).pathname;
      if (path === '/auth/me') {
        return new Response(JSON.stringify(PROFILE), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (path === '/listening/exercise-book/assignments') {
        return new Response(JSON.stringify({ assignments: [], total: 0 }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (path === '/listening/exercise-book/tests/t1') {
        return new Response(JSON.stringify({
          id: 't1',
          title: 'Test 1',
          audio_url: null,
          questions: [],
          total_questions: 0,
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (path === '/listening/exercise-book/attempts/a1') {
        return new Response(JSON.stringify({
          attempt_id: 'a1',
          test_id: 't1',
          title: 'Test 1',
          questions: [],
          answers: {},
          submitted_at: '2026-12-01T00:00:00Z',
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return new Response(JSON.stringify({}), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    delete (window as any).__averAuthMeSingleFlight;
    delete (window as any).__AVER_RUNTIME_CONFIG__;
    delete (window as any).getSupabase;
  });

  it.each<Omit<ExerciseBookV2SwitchProps, 'children'>>([
    { kind: 'assignments' },
    { kind: 'runner', testId: 't1', classItem: null },
    { kind: 'review', attemptId: 'a1' },
  ])('issues exactly one GET /auth/me on cold v2 open (%s) and renders real LearnerShell profile', async (props) => {
    render(
      <AuthProvider>
        <ExerciseBookApiProvider>
          <ExerciseBookV2Switch {...props}>
            <main data-testid="classic">classic</main>
          </ExerciseBookV2Switch>
        </ExerciseBookApiProvider>
      </AuthProvider>,
    );

    const accountBtn = await screen.findByRole('button', { name: 'Tài khoản: Học viên Minh Anh' });
    fireEvent.click(accountBtn);
    expect(screen.getByRole('link', { name: 'Đổi vai trò: sang Quản trị' })).toBeTruthy();

    await waitFor(() => {
      const authMeCalls = fetchMock.mock.calls.filter(([u]) => new URL(String(u)).pathname === '/auth/me');
      expect(authMeCalls).toHaveLength(1);
    });
    expect(screen.queryByTestId('classic')).toBeNull();
  });
});
