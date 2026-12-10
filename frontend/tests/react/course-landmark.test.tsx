// Regression checks for K-COURSE-MAIN: /course and /course/learn/[courseCode]/[lessonCode]
// wrapped in the real LearnerFrame / LearnerShell render strictly one <main> landmark
// (#main-content) whether learner_v2 is enabled or disabled.
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const nav = vi.hoisted(() => ({ pathname: '/course' }));
const replace = vi.hoisted(() => vi.fn());
const router = vi.hoisted(() => ({ replace, push: () => {} }));
const searchParams = vi.hoisted(() => new URLSearchParams(''));
const params = vi.hoisted(() => ({ courseCode: 'G1', lessonCode: 'B02' }));
vi.mock('next/navigation', () => ({
  usePathname: () => nav.pathname,
  useRouter: () => router,
  useSearchParams: () => searchParams,
  useParams: () => params,
}));

import CoursePage from '@/app/(authed-v2-course)/course/page';
import LessonRoute from '@/app/(authed-v2-course)/course/learn/[courseCode]/[lessonCode]/page';
import { LearnerFrame } from '@/components/learner/learner-frame';
import { setAuthMeAccount } from '@/lib/auth/auth-me-single-flight.mjs';
import { AuthProvider } from '@/lib/auth/auth-provider';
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

const COURSE_PAYLOAD = {
  online: [
    {
      course_code: 'G1',
      product_slug: 'g1',
      title: 'Khoá G1',
      state: 'active',
      days_left: 12,
      expires_at: null,
      can_renew: false,
      progress: null,
      credits_left: 18,
    },
  ],
  other_products: [],
  class: null,
  assigned_open: 0,
  has_online: true,
  has_class: false,
  selected: null,
  degraded: [],
};

const OUTLINE = {
  course: { code: 'G1', title: 'Grammar nền tảng', access: { expires_at: null, can_renew: false } },
  coming_soon: false,
  stages: [
    {
      stage_no: 1,
      title: 'Câu đơn',
      lessons: [
        { lesson_id: 'l1', lesson_code: 'B01', lesson_no: 1, title: 'Thì hiện tại', kind: 'video', video_seconds: 300, has_practice: false, state: 'done' },
        { lesson_id: 'l2', lesson_code: 'B02', lesson_no: 2, title: 'Thì quá khứ', kind: 'video', video_seconds: 300, has_practice: false, state: 'next' },
      ],
    },
  ],
};

const LESSON = {
  lesson_id: 'l2',
  lesson_code: 'B02',
  title: 'Thì quá khứ',
  stage: { stage_no: 2, title: 'Câu đơn' },
  body_md: '## Mở đầu\nĐoạn một.',
  video: null,
  practice: null,
  progress: { video_position_seconds: 0, completed: false },
  prev: { lesson_code: 'B01', title: 'Thì hiện tại' },
  next: null,
};

let docReplace: ReturnType<typeof vi.spyOn>;

function installEnv(learnerV2Enabled: boolean) {
  const getWith = vi.fn(async (path: string) => {
    if (path === '/auth/me') return authMePayload(learnerV2Enabled);
    if (path === '/api/student/course') return COURSE_PAYLOAD;
    if (path.endsWith('/lessons')) return OUTLINE;
    if (path.includes('/lessons/')) return LESSON;
    throw new Error(`Unexpected GET ${path}`);
  });
  const patchWith = vi.fn(async () => ({
    video_position_seconds: 0,
    max_position_seconds: 0,
    epoch: 1,
    completed: false,
  }));
  Object.assign(window, {
    api: { getWith, patchWith, patch: patchWith, post: vi.fn() },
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
  nav.pathname = '/course';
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

it('/course renders exactly one <main> landmark when learner_v2 is enabled', async () => {
  const getWith = installEnv(true);
  const { container } = render(
    <AuthProvider>
      <LearnerFrame>
        <CoursePage />
      </LearnerFrame>
    </AuthProvider>,
  );

  await screen.findByRole('heading', { name: 'Lộ trình' });
  await waitFor(() => expect(getWith).toHaveBeenCalledWith('/api/student/course', undefined, expect.anything()));

  const mains = container.querySelectorAll('main');
  expect(mains).toHaveLength(1);
  expect(mains[0].id).toBe('main-content');
  expect(within(mains[0] as HTMLElement).getByRole('heading', { name: 'Lộ trình' })).toBeTruthy();
  expect(docReplace).not.toHaveBeenCalled();
  expect(replace).not.toHaveBeenCalled();
});

it('/course renders exactly one <main> landmark when learner_v2 is disabled and replaces to /course/assigned', async () => {
  const getWith = installEnv(false);
  const { container } = render(
    <AuthProvider>
      <LearnerFrame>
        <CoursePage />
      </LearnerFrame>
    </AuthProvider>,
  );

  await waitFor(() => expect(docReplace).toHaveBeenCalledWith('/course/assigned'));
  expect(replace).not.toHaveBeenCalled();
  expect(getWith).toHaveBeenCalledWith('/auth/me', undefined, expect.anything());
  expect(getWith).not.toHaveBeenCalledWith('/api/student/course', undefined, expect.anything());

  const mains = container.querySelectorAll('main');
  expect(mains).toHaveLength(1);
  expect(mains[0].id).toBe('main-content');
});

it('/course/learn/[courseCode]/[lessonCode] renders exactly one <main> landmark when learner_v2 is enabled', async () => {
  nav.pathname = '/course/learn/G1/B02';
  const getWith = installEnv(true);
  const { container } = render(
    <AuthProvider>
      <LearnerFrame>
        <LessonRoute />
      </LearnerFrame>
    </AuthProvider>,
  );

  await screen.findByRole('heading', { name: 'Thì quá khứ', level: 1 });
  await waitFor(() => expect(getWith.mock.calls.some(([p]) => typeof p === 'string' && p.includes('/lessons/B02'))).toBe(true));

  const mains = container.querySelectorAll('main');
  expect(mains).toHaveLength(1);
  expect(mains[0].id).toBe('main-content');
  expect(within(mains[0] as HTMLElement).getByRole('heading', { name: 'Thì quá khứ', level: 1 })).toBeTruthy();
  expect(docReplace).not.toHaveBeenCalled();
  expect(replace).not.toHaveBeenCalled();
});

it('/course/learn/[courseCode]/[lessonCode] renders exactly one <main> landmark when learner_v2 is disabled', async () => {
  nav.pathname = '/course/learn/G1/B02';
  const getWith = installEnv(false);
  const { container } = render(
    <AuthProvider>
      <LearnerFrame>
        <LessonRoute />
      </LearnerFrame>
    </AuthProvider>,
  );

  await waitFor(() => expect(docReplace).toHaveBeenCalledWith('/course/assigned'));
  expect(replace).not.toHaveBeenCalled();
  expect(getWith).toHaveBeenCalledWith('/auth/me', undefined, expect.anything());
  expect(getWith.mock.calls.some(([p]) => typeof p === 'string' && p.includes('/lessons/'))).toBe(false);

  const mains = container.querySelectorAll('main');
  expect(mains).toHaveLength(1);
  expect(mains[0].id).toBe('main-content');
});
