import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace: vi.fn(), push: vi.fn() }),
  useSearchParams: () => new URLSearchParams(''),
}));

vi.mock('@/components/admin-access-gate', () => ({
  useAdminProfile: () => ({ id: 'admin-awa-1', email: 'admin@local', role: 'admin' }),
}));

import { AdminWritingAssignments } from '@/app/(authed-admin-writing-assignments)/admin/writing/assignments/admin-writing-assignments';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  delete (window as { api?: unknown }).api;
});

describe('K-D52-S076-WRITING-ASSIGNMENTS-LABELS — localized assignment options', () => {
  it('renders localized Vietnamese labels for spell-check and timed options without raw English', async () => {
    const get = vi.fn(async (path: string) => {
      if (path.startsWith('/admin/writing/assignments')) return { assignments: [], capped: false };
      if (path.startsWith('/admin/writing/prompts')) return { prompts: [{ id: 'p1', title: 'Prompt 1', task_type: 'task2', difficulty: 'medium', tags: [] }] };
      if (path.startsWith('/admin/students')) return [{ id: 's1', full_name: 'Học viên Một', student_code: 'AV-001', cohort_id: null }];
      if (path.startsWith('/admin/writing/cohorts')) return { cohorts: [] };
      return {};
    });
    const post = vi.fn(async () => ({ student_count: 1, duplicate_student_ids: [] }));
    Object.defineProperty(window, 'api', { configurable: true, value: { get, post, delete: vi.fn() } });

    render(<AdminWritingAssignments />);

    fireEvent.click(await screen.findByRole('button', { name: 'Giao bài mới' }));
    const dialog = await screen.findByRole('dialog');

    expect(within(dialog).getByText('Cho phép kiểm tra chính tả')).toBeTruthy();
    expect(within(dialog).getByText('Học viên có thể kiểm tra chính tả trước khi nộp')).toBeTruthy();
    expect(within(dialog).getByText('Chế độ bấm giờ thi thử')).toBeTruthy();
    expect(within(dialog).getByText('Đếm ngược và tự nộp khi hết giờ')).toBeTruthy();
    expect(within(dialog).queryByText(/soft-check|IELTS-mode|Feedback AI/)).toBeNull();

    fireEvent.click(await within(dialog).findByRole('checkbox', { name: /Học viên Một/ }));
    fireEvent.click(within(dialog).getByRole('checkbox', { name: /Prompt 1/ }));
    const timedCheckbox = within(dialog).getByRole('checkbox', { name: /Chế độ bấm giờ thi thử/ });
    fireEvent.click(timedCheckbox);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Rà lại trước khi giao' }));
    expect(within(dialog).getByText('Thời gian bấm giờ thi thử phải từ 1 đến 180 phút.')).toBeTruthy();

    const minutesInput = within(dialog).getByLabelText('Thời gian (phút)');
    fireEvent.change(minutesInput, { target: { value: '45' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Rà lại trước khi giao' }));

    expect(await within(dialog).findByText('Chế độ bấm giờ thi thử · 45 phút')).toBeTruthy();
    expect(within(dialog).getByText('Phản hồi AI')).toBeTruthy();
    expect(within(dialog).queryByText(/soft-check|IELTS-mode|Feedback AI/)).toBeNull();
  });
});
