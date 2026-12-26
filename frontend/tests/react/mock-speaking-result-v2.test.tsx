import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { MockResultBehavior } from '@/app/(authed-mock-result)/tests/mock/result/mock-result-behavior';
import { SpeakingResultBehavior } from '@/app/(authed-speaking-result)/tests/mock/speaking-report/speaking-result-behavior';

// RESULTSHEET-0065 T22: the shared frame on the mock-exam sheets, only under learner_v2.
const flag = vi.hoisted(() => ({ state: 'off' as 'off' | 'on' | 'pending' }));
vi.mock('@/lib/auth/auth-provider', () => ({ useAuth: () => ({ status: 'signed-in', user: { id: 'learner-a' } }) }));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));
vi.mock('next/navigation', () => ({ useSearchParams: () => new URLSearchParams('sitting=sitting-a') }));
vi.mock('@/components/learner/skill-hub/use-learner-v2', () => ({
  useLearnerV2: () => ({ state: flag.state, accountId: 'learner-a' }),
}));

let payload: Record<string, unknown>;
let todayPayload: unknown = {};
let failWith: unknown = null;
let calls: string[] = [];
beforeEach(() => {
  failWith = null;
  todayPayload = {};
  calls = [];
  Object.defineProperty(window, 'api', {
    configurable: true,
    value: {
      getWith: vi.fn(async (path: string) => {
        calls.push(path);
        if (path === '/api/student/today') {
          if (todayPayload instanceof Error) throw todayPayload;
          return todayPayload;
        }
        if (failWith) throw failWith;
        return payload;
      }),
    },
  });
});
afterEach(() => { cleanup(); flag.state = 'off'; });

const ALL = ['listening', 'reading', 'writing', 'speaking'];
const FULL = {
  final_bands: { listening: 6, reading: 7, writing: 6, speaking: 6.5, overall: 6.5 },
  overall_min_skills: 4, banded_skill_count: 4, sitting_skills: ALL,
  per_skill_notes: { speaking: { bands: { fluency: 6 }, intro: 'Tốt', sections: [] } },
};

it('flag off: the mock result has no source line, no next steps and the old Overall rule', async () => {
  payload = { ...FULL };
  render(<MockResultBehavior />);
  expect(await screen.findByRole('img', { name: 'Overall 6.5' })).toBeTruthy();
  expect(screen.queryByText('Giáo viên chấm')).toBeNull();
  expect(screen.queryByText('Làm gì tiếp')).toBeNull();
});

it('flag on: assigned four-skill sitting shows the Overall, the examiner source and weakest-skill next exits', async () => {
  flag.state = 'on';
  payload = { ...FULL, is_assigned: true, assigned_skills: ALL };
  render(<MockResultBehavior />);
  expect(await screen.findByRole('img', { name: 'Overall 6.5' })).toBeTruthy();
  expect(await screen.findByText('Giáo viên chấm')).toBeTruthy();
  const next = await screen.findByRole('link', { name: 'Luyện Listening →' });
  expect(next.getAttribute('href')).toBe('/listening');
  const listLink = await screen.findByRole('link', { name: 'Danh sách thi thử' });
  expect(listLink.getAttribute('href')).toBe('/tests');
  expect(screen.queryByRole('link', { name: 'Làm lại' })).toBeNull();
});

it('flag on: an unassigned or unknown sitting draws no Overall line at all', async () => {
  flag.state = 'on';
  for (const extra of [{ is_assigned: false, assigned_skills: ALL }, {}]) {
    payload = { ...FULL, ...extra };
    const view = render(<MockResultBehavior />);
    await screen.findByText('Giáo viên chấm');
    expect(screen.queryByRole('img', { name: /Overall/ })).toBeNull();
    expect(screen.queryByText(/Chưa có Overall/)).toBeNull();
    view.unmount();
  }
});

it('flag on: a released sitting never says a skill is still being graded', async () => {
  flag.state = 'on';
  // Real released state: Writing was held (not_graded) so it has no band, the
  // other three do. The endpoint only answers after release, so nothing is pending.
  payload = {
    ...FULL,
    final_bands: { listening: 6, reading: 7, speaking: 6.5 },
    banded_skill_count: 3, is_assigned: true, assigned_skills: ALL,
    writing_tasks: [{ task: 'task2', state: 'not_graded' }],
  };
  render(<MockResultBehavior />);
  await screen.findByText('Giáo viên chấm');
  expect(screen.queryByText('Đang chấm')).toBeNull();
  expect(screen.queryByText(/còn chờ chấm/)).toBeNull();
  expect(screen.queryByText(/Chưa có Overall/)).toBeNull();
  expect(screen.queryByRole('img', { name: /Overall/ })).toBeNull();
  expect(document.querySelectorAll('.trf-sk')).toHaveLength(3);
});

it('flag on: a skill with a terminal no-band outcome is not "Đang chấm" and no Overall is drawn', async () => {
  flag.state = 'on';
  payload = {
    ...FULL,
    final_bands: { reading: 7, writing: 6, speaking: 6.5 },
    banded_skill_count: 3, is_assigned: true, assigned_skills: ALL,
    lr_skills: [{ skill: 'listening', state: 'below_table', score: 3, max: 40 }],
  };
  render(<MockResultBehavior />);
  await screen.findByText('Giáo viên chấm');
  expect(screen.queryByText('Đang chấm')).toBeNull();
  expect(screen.queryByText(/còn chờ chấm/)).toBeNull();
  expect(screen.queryByRole('img', { name: /Overall/ })).toBeNull();
});

it('flag on: a partial sitting (two skills) never shows an Overall', async () => {
  flag.state = 'on';
  payload = {
    final_bands: { listening: 6, reading: 7, overall: 6.5 },
    overall_min_skills: 4, banded_skill_count: 2,
    sitting_skills: ['listening', 'reading'], is_assigned: true, assigned_skills: ['listening', 'reading'],
  };
  render(<MockResultBehavior />);
  await screen.findByText('Giáo viên chấm');
  expect(screen.queryByRole('img', { name: /Overall/ })).toBeNull();
  expect(screen.queryByText(/Chưa có Overall/)).toBeNull();
});

it('flag on: the waiting-for-examiner state is unchanged', async () => {
  flag.state = 'on';
  failWith = Object.assign(new Error('Kết quả đang chờ giám khảo duyệt.'), { status: 403 });
  render(<MockResultBehavior />);
  await waitFor(() => expect(document.body.textContent).toMatch(/Đang chờ giám khảo duyệt|Không tải được kết quả/));
  expect(screen.queryByText('Giáo viên chấm')).toBeNull();
});

it('flag off: the Speaking report has no source line, no next steps and no today request', async () => {
  payload = FULL;
  render(<SpeakingResultBehavior />);
  expect(await screen.findByText('Lời nhắn từ giáo viên')).toBeTruthy();
  expect(screen.queryByText('Giáo viên chấm')).toBeNull();
  expect(screen.queryByText('Làm gì tiếp')).toBeNull();
  expect(calls.includes('/api/student/today')).toBe(false);
});

it('flag on: the Speaking report names the examiner, offers next_lesson from today or the Speaking hub, and no retry or fix link', async () => {
  flag.state = 'on';
  payload = FULL;
  todayPayload = { state: 'learning', next_lesson: { title: 'Speaking Part 2 Fluency', href: '/course/lesson?id=sp-2' } };
  const view = render(<SpeakingResultBehavior />);
  expect(await screen.findByText('Giáo viên chấm')).toBeTruthy();
  expect(screen.queryByText(/ước lượng/)).toBeNull();
  await waitFor(() => {
    expect(screen.getByRole('link', { name: 'Bài tiếp' }).getAttribute('href')).toBe('/course/lesson?id=sp-2');
    expect(screen.getByText('Speaking Part 2 Fluency')).toBeTruthy();
  });
  expect(screen.queryByRole('link', { name: 'Làm lại' })).toBeNull();
  expect(screen.queryByText(/lượt/)).toBeNull();
  expect(document.querySelector('.top-fixes__learn')).toBeNull();
  view.unmount();

  todayPayload = { state: 'learning', next_lesson: null };
  render(<SpeakingResultBehavior />);
  await waitFor(() => {
    expect(screen.getByRole('link', { name: 'Luyện tiếp' }).getAttribute('href')).toBe('/speaking');
  });
});
