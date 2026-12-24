// An API that never answers must not leave a v2 learner page on "Đang tải" for good.
import type { ReactNode } from 'react';
import { act, cleanup, render, renderHook, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

vi.mock('client-only', () => ({}));
vi.mock('next/font/google', () => ({
  Inter: () => ({ variable: 'f' }), Be_Vietnam_Pro: () => ({ variable: 'f' }), Source_Serif_4: () => ({ variable: 'f' }),
}));
vi.mock('@/styles/av2/fonts', () => ({ av2FontClass: 'av2-fonts' }));
const router = vi.hoisted(() => ({ push: vi.fn(), replace: vi.fn() }));
const search = vi.hoisted(() => new URLSearchParams());
vi.mock('next/navigation', () => ({
  useRouter: () => router, usePathname: () => '/home', useSearchParams: () => search,
}));
vi.mock('@/components/learner/learner-frame', () => ({
  useLearnerMe: () => ({ status: 'loading', me: null }), LearnerFrame: ({ children }: { children: ReactNode }) => <>{children}</>,
}));

import { TestsHubV2 } from '@/app/(authed-full-test)/tests/tests-hub-v2';
import { TodayV2 } from '@/app/(authed-home)/home/today-v2';
import { AssignedV2 } from '@/app/(authed-my-class)/course/assigned/assigned-v2';
import { ClassSessionsV2 } from '@/app/(authed-my-class)/course/class/class-sessions-v2';
import { CourseHubPage } from '@/app/(authed-v2-course)/course/course-hub';
import { useListLoad } from '@/components/learner/practice-list/use-list-load';
import { SkillHub } from '@/components/learner/skill-hub/skill-hub';
import { DEFAULT_REQUEST_TIMEOUT_MS } from '@/lib/request-with-timeout.mjs';

const hang = () => new Promise(() => {});
const pass = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

beforeEach(() => {
  vi.useFakeTimers();
  Object.assign(window, { api: { get: vi.fn(hang), getWith: vi.fn(hang) } });
});
afterEach(() => { cleanup(); vi.useRealTimers(); delete (window as { api?: unknown }).api; });

it.each([
  ['Hôm nay', <TodayV2 key="p" accountId="a" />],
  ['Bài được giao', <AssignedV2 key="p" accountId="a" />],
  ['Lớp', <ClassSessionsV2 key="p" accountId="a" />],
  ['Lộ trình', <CourseHubPage key="p" accountId="a" />],
  ['Thi thử', <TestsHubV2 key="p" />],
  ['Speaking', <SkillHub key="p" skill="speaking" accountId="a" />],
])('%s: a read that hangs ends in an error with a retry button', async (_name, page) => {
  render(page);
  await pass(DEFAULT_REQUEST_TIMEOUT_MS - 1_000);
  expect(screen.queryByRole('button', { name: /Thử (tải )?lại/ })).toBeNull();
  await pass(2_000);
  expect(screen.getAllByRole('button', { name: /Thử (tải )?lại/ }).length).toBeGreaterThan(0);
});

it('a shared list read that hangs ends in an error, and a retry can still succeed', async () => {
  let answer: () => Promise<unknown> = hang;
  const { result } = renderHook(() => useListLoad('k', () => answer()));
  await pass(DEFAULT_REQUEST_TIMEOUT_MS + 1_000);
  expect(result.current.state.status).toBe('error');
  answer = async () => 'ok';
  act(() => result.current.retry());
  await pass(0);
  expect(result.current.state).toEqual({ status: 'ready', data: 'ok' });
});
