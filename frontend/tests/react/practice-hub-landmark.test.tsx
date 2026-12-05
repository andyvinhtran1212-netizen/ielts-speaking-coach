// Regression check for K-PRACTICE-MAIN: /practice wrapped in the real
// LearnerFrame / LearnerShell renders exactly one <main> landmark whether
// learner_v2 is enabled or disabled.
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const replace = vi.hoisted(() => vi.fn());
const router = vi.hoisted(() => ({ replace, push: () => {} }));
vi.mock('next/navigation', () => ({
  usePathname: () => '/practice',
  useRouter: () => router,
}));

import PracticePage from '@/app/(authed-v2-practice-hub)/practice/page';
import { LearnerFrame } from '@/components/learner/learner-frame';
import { AuthProvider } from '@/lib/auth/auth-provider';
import { setAuthMeAccount } from '@/lib/auth/auth-me-single-flight.mjs';
import { documentNavigation } from '@/lib/tree-replace';

function authMePayload(learnerV2Enabled: boolean) {
  return {
    id: 'learner-1',
    email: 'bao@example.com',
    display_name: 'Trần Quốc Bảo',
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
    learner_v2_enabled: learnerV2Enabled,
  };
}

let docReplace: ReturnType<typeof vi.spyOn>;

function installEnv(learnerV2Enabled: boolean) {
  const getWith = vi.fn(async (path: string) => {
    if (path === '/auth/me') return authMePayload(learnerV2Enabled);
    if (path === '/api/student/today?view=resume') return { resume: [], degraded: [] };
    throw new Error(`Unexpected GET ${path}`);
  });
  Object.assign(window, {
    api: { getWith, post: vi.fn() },
    aver: { reportError: vi.fn() },
    getSupabase: () => ({
      auth: {
        getSession: async () => ({ data: { session: { user: { id: 'learner-1', email: 'bao@example.com' } } } }),
        onAuthStateChange: () => ({ data: { subscription: { unsubscribe() {} } } }),
      },
    }),
  });
  return getWith;
}

beforeEach(() => {
  docReplace = vi.spyOn(documentNavigation, 'replace').mockImplementation(() => {});
});

afterEach(() => {
  cleanup();
  replace.mockReset();
  docReplace.mockRestore();
  setAuthMeAccount(null);
  delete (globalThis as { __averAuthMeSingleFlight?: unknown }).__averAuthMeSingleFlight;
  delete (window as { getSupabase?: unknown }).getSupabase;
  delete (window as { aver?: unknown }).aver;
  delete (window as { api?: unknown }).api;
});

it('renders exactly one <main> landmark when learner_v2 is enabled', async () => {
  const getWith = installEnv(true);
  const { container } = render(
    <AuthProvider>
      <LearnerFrame>
        <PracticePage />
      </LearnerFrame>
    </AuthProvider>,
  );

  await screen.findByRole('heading', { name: 'Luyện tập' });
  await waitFor(() => expect(getWith).toHaveBeenCalledWith('/api/student/today?view=resume', undefined, expect.anything()));

  const mains = container.querySelectorAll('main');
  expect(mains).toHaveLength(1);
  expect(mains[0].id).toBe('main-content');
  expect(within(mains[0] as HTMLElement).getByRole('heading', { name: 'Luyện tập' })).toBeTruthy();
  expect(docReplace).not.toHaveBeenCalled();
});

it('renders exactly one <main> landmark when learner_v2 is disabled and redirects to /speaking', async () => {
  const getWith = installEnv(false);
  const { container } = render(
    <AuthProvider>
      <LearnerFrame>
        <PracticePage />
      </LearnerFrame>
    </AuthProvider>,
  );

  await waitFor(() => expect(docReplace).toHaveBeenCalledWith('/speaking'));
  expect(getWith).toHaveBeenCalledWith('/auth/me', undefined, expect.anything());
  expect(getWith).not.toHaveBeenCalledWith('/api/student/today?view=resume', undefined, expect.anything());

  const mains = container.querySelectorAll('main');
  expect(mains).toHaveLength(1);
  expect(mains[0].id).toBe('main-content');
});
