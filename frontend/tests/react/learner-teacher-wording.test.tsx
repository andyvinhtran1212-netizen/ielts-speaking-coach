// G02-T03 (H90): learner-facing screens say "giáo viên", not "giảng viên".
// These replace the old regexes that read the TSX source; they render the
// screens and check what the learner actually sees.
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { MyClassWorkspace } from '@/app/(authed-my-class)/course/assigned/my-class-workspace';
import { WritingShell } from '@/app/(authed-writing)/writing/dashboard/page-shell';

const auth = vi.hoisted(() => ({ status: 'signed-in', user: { id: 'learner-1' } }));
vi.mock('@/lib/auth/auth-provider', () => ({ useAuth: () => auth }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }));

const CLASS = { id: 'c1', name: 'Lớp 1', description: null, course: null };

function mount(assignments: unknown[], progress: Record<string, unknown>) {
  const body = { has_class: true, class: CLASS, classes: [CLASS], assignments, lessons: [], progress, degraded: [] };
  const get = vi.fn(async () => body);
  Object.defineProperty(window, 'api', { configurable: true, value: { get, getWith: get } });
  return render(<MyClassWorkspace />);
}

beforeEach(() => {
  Object.defineProperty(window, 'showToast', { configurable: true, value: vi.fn() });
});
afterEach(() => cleanup());

it('overdue task with no action tells the learner to contact their "giáo viên"', async () => {
  const overdue = {
    item_id: 'i1', state: 'assigned', submitted_at: null, score: null, passed_at: null,
    course_action: null, is_late: false, is_missing: true, writing_expected: null,
    assignment: { id: 'a1', cohort_id: 'c1', cohort_name: 'Lớp 1', title: 'Bài quá hạn',
      skill: 'speaking', due_at: '2020-01-01T00:00:00Z', instructions: null, content_config: {} },
  };
  mount([overdue], { total: 1, submitted: 0, todo: 0, missing: 1, late: 0, on_time_pct: null });
  const note = await screen.findByText(/Hạn nộp đã đóng\./);
  expect(note.textContent).toBe('Hạn nộp đã đóng. Liên hệ giáo viên nếu bạn cần được mở lại bài.');
});

it('class with no tasks yet says "giáo viên" will assign them', async () => {
  mount([], { total: 0, submitted: 0, todo: 0, missing: 0, late: 0, on_time_pct: null });
  await waitFor(() => expect(screen.getByText(/Chưa có bài tập nào/)).toBeTruthy());
  expect(screen.getByText('Chưa có bài tập nào. Khi giáo viên giao bài, bài sẽ hiện ở đây.')).toBeTruthy();
  expect(document.body.textContent).not.toMatch(/giảng viên/i);
});

it('Writing assignments inbox empty hint says "giáo viên"', () => {
  render(<WritingShell />);
  expect(screen.getByText('Khi giáo viên giao đề, bạn sẽ thấy ở đây.')).toBeTruthy();
});
