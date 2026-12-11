import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

vi.mock('client-only', () => ({}));
vi.mock('next/font/google', () => ({
  Source_Sans_3: () => ({ variable: '--font-sans', className: 'font-sans' }),
  Source_Serif_4: () => ({ variable: '--font-serif', className: 'font-serif' }),
}));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace: vi.fn(), push: vi.fn() }),
  usePathname: () => '/speaking',
}));
vi.mock('@/lib/auth/auth-provider', () => ({
  useAuth: () => ({ status: 'signed-in', user: { id: 'learner-1', email: 'a@example.test' } }),
}));

import { SkillHub } from '@/components/learner/skill-hub/skill-hub';
import { SkillHubSwitch } from '@/components/learner/skill-hub/skill-hub-switch';
import {
  setAuthMeAccount,
  sharedAuthMe,
} from '@/lib/auth/auth-me-single-flight.mjs';

const ME_PAYLOAD = {
  id: 'learner-1',
  email: 'a@example.test',
  display_name: 'Minh Anh',
  avatar_url: null,
  role: 'student',
  is_active: true,
  onboarding_completed: true,
  target_band: null,
  exam_date: null,
  self_level: null,
  preferred_topics: [],
  permissions: [],
  vocab_bank_enabled: true,
  d1_enabled: true,
  d3_enabled: true,
  flashcard_enabled: true,
  vocab_curated_enabled: true,
  learner_v2_enabled: true,
  flags: { learner_v2: true },
};

beforeEach(() => {
  setAuthMeAccount(null);
  delete (globalThis as { __averAuthMeSingleFlight?: unknown }).__averAuthMeSingleFlight;
});

afterEach(() => {
  cleanup();
  setAuthMeAccount(null);
  delete (globalThis as { __averAuthMeSingleFlight?: unknown }).__averAuthMeSingleFlight;
  vi.restoreAllMocks();
});

it('HUB-V2-FRAME-1: mounting /speaking with learner_v2 on fetches /auth/me once across aver-chrome boot and LearnerFrame', async () => {
  const fetchSpy = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.endsWith('/auth/me')) {
      return new Response(JSON.stringify(ME_PAYLOAD), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    return new Response(JSON.stringify({}), { status: 200 });
  });
  vi.stubGlobal('fetch', fetchSpy);

  const apiGet = vi.fn(async (path: string) => {
    if (path === '/auth/me') return ME_PAYLOAD;
    return {
      skill: 'speaking',
      credits: null,
      resume: [],
      starter: null,
      suggestions: [],
      catalog: [],
      catalog_href: '/speaking?view=all',
      history: [],
      history_href: '/speaking?view=all',
      access: { blocked: false },
      degraded: [],
    };
  });
  const apiGetWith = vi.fn(async (path: string) => {
    if (path === '/auth/me') return ME_PAYLOAD;
    return {};
  });
  Object.defineProperty(window, 'api', { configurable: true, value: { get: apiGet, getWith: apiGetWith } });

  // Pending phase: <aver-chrome> renders and triggers the single shared /auth/me read.
  const view = render(
    <SkillHubSwitch skill="speaking">
      {/* @ts-ignore */}
      <aver-chrome active="speaking" role-source="page" />
      <p>old speaking</p>
    </SkillHubSwitch>,
  );
  expect(view.container.querySelector('aver-chrome[active="speaking"]')).toBeTruthy();

  await sharedAuthMe('tok-1', (_signal: AbortSignal, requestId: string) =>
    fetch('/api/auth/me', { headers: { 'X-Request-ID': requestId } }),
  );

  // Switch unmounts <aver-chrome> and mounts SkillHub -> LearnerFrame.
  expect(view.container.querySelector('aver-chrome')).toBeNull();
  view.unmount();

  const hubView = render(<SkillHub skill="speaking" accountId="learner-1" />);
  await screen.findByRole('region', { name: 'Lịch sử và kết quả gần đây' });
  expect(hubView.container.querySelector('.av2-root')).toBeTruthy();
  expect(hubView.container.querySelector('aver-chrome')).toBeNull();

  const authMeFetchCalls = fetchSpy.mock.calls.filter(([u]) => String(u).endsWith('/auth/me'));
  const authMeApiGetCalls = apiGet.mock.calls.filter(([p]) => p === '/auth/me');
  const authMeApiGetWithCalls = apiGetWith.mock.calls.filter(([p]) => p === '/auth/me');
  expect(authMeFetchCalls.length + authMeApiGetCalls.length + authMeApiGetWithCalls.length).toBe(1);
});
