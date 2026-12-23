// CLASS-GIVE-DUP-WARN-1 (#122 · D-473): soft warning when class has an open assignment for the same prompt.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { AdminClassHomework } from '@/app/(authed-admin)/(classes)/admin/classes/[cohortId]/admin-class-homework';

vi.mock('@/components/exercise-book/exercise-book-entry', () => ({ ExerciseBookAdminEntry: () => null }));
afterEach(cleanup);

function mockHomeworkApi(dueAt: string | null) {
  const existing = {
    id: 'a-open-1',
    title: 'Listening đề cũ',
    skill: 'listening',
    kind: 'daily',
    status: 'published',
    due_at: dueAt,
    content_id: 'exam',
    content_config: {},
    recipient_scope: 'class',
    created_at: '2026-12-01T00:00:00Z',
    timed_started_at: null,
    progress: { assigned: 5, submitted: 1, late: 0, missing: 0, no_account: 0, left: 0 },
  };
  Object.assign(window, {
    api: {
      get: vi.fn(async (path: string) => {
        if (path.endsWith('/assignments')) return { assignments: [existing] };
        if (path.includes('speaking-topics')) return { items: [] };
        if (path === '/admin/exam-content?kind=listening') {
          return {
            items: [
              { id: 'exam', title: 'Synthetic paper A', status: 'published', is_public: true, cohort_ids: ['cohort'], ready: true },
              { id: 'other', title: 'Synthetic paper B', status: 'published', is_public: true, cohort_ids: ['cohort'], ready: true },
            ],
          };
        }
        throw new Error(`Unexpected GET ${path}`);
      }),
      post: vi.fn(async () => ({ student_count: 5, unactivated_count: 0 })),
    },
  });
  return existing;
}

describe('AdminClassHomework open duplicate warning (#122)', () => {
  it('shows soft warning with due date, renames submit to "Vẫn giao…", clears on other prompt, and opens old assignment after closing dialog', async () => {
    const existing = mockHomeworkApi('2026-12-30T12:00:00Z');
    const onOpenSubmissions = vi.fn();
    render(
      <AdminClassHomework
        cohortId="cohort"
        members={[]}
        refreshKey={0}
        onMutation={vi.fn()}
        onOpenSubmissions={onOpenSubmissions}
      />,
    );
    await screen.findByText('Listening đề cũ');
    fireEvent.click(screen.getByRole('button', { name: 'Giao bài lớp' }));
    fireEvent.change(screen.getByLabelText('Kỹ năng'), { target: { value: 'listening' } });
    await screen.findByRole('option', { name: /Synthetic paper A/ });

    // Select duplicate prompt -> warning + "Vẫn giao cho cả lớp"
    fireEvent.change(screen.getByLabelText('Đề'), { target: { value: 'exam' } });
    const warning = await screen.findByText(/Lớp đang có bài giao "Listening đề cũ" \(hạn /);
    expect(warning.closest('[role="status"]')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Vẫn giao cho cả lớp' })).toBeTruthy();

    // Select different prompt -> warning disappears
    fireEvent.change(screen.getByLabelText('Đề'), { target: { value: 'other' } });
    expect(screen.queryByText(/Lớp đang có bài giao/)).toBeNull();
    expect(screen.getByRole('button', { name: 'Giao cho cả lớp' })).toBeTruthy();

    // Re-select duplicate and click "Mở bài cũ" -> closes dialog and calls onOpenSubmissions(existing)
    fireEvent.change(screen.getByLabelText('Đề'), { target: { value: 'exam' } });
    fireEvent.click(await screen.findByRole('button', { name: 'Mở bài cũ' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(onOpenSubmissions).toHaveBeenCalledTimes(1);
    expect(onOpenSubmissions.mock.calls[0][0].id).toBe(existing.id);
  });

  it('omits "(hạn …)" when existing open assignment has due_at: null', async () => {
    mockHomeworkApi(null);
    render(<AdminClassHomework cohortId="cohort" members={[]} refreshKey={0} onMutation={vi.fn()} />);
    await screen.findByText('Listening đề cũ');
    fireEvent.click(screen.getByRole('button', { name: 'Giao bài lớp' }));
    fireEvent.change(screen.getByLabelText('Kỹ năng'), { target: { value: 'listening' } });
    await screen.findByRole('option', { name: /Synthetic paper A/ });
    fireEvent.change(screen.getByLabelText('Đề'), { target: { value: 'exam' } });
    const msg = await screen.findByText(/Lớp đang có bài giao "Listening đề cũ" cho đúng đề này, chưa đóng\./);
    expect(msg.textContent).not.toContain('(hạn');
    expect(screen.queryByRole('button', { name: 'Mở bài cũ' })).toBeNull();
  });

  it('updates submit button recipient count for subgroup selection with and without duplicate warning', async () => {
    mockHomeworkApi('2026-12-30T12:00:00Z');
    const members = [
      { student_id: 's1', student_code: 'S01', name: 'An Nguyễn', user_id: 'u1', sessions: 0, sessions_completed: 0, last_active: null, ai_cost_usd: null },
      { student_id: 's2', student_code: 'S02', name: 'Bình Trần', user_id: null, sessions: 0, sessions_completed: 0, last_active: null, ai_cost_usd: null },
    ];
    render(<AdminClassHomework cohortId="cohort" members={members} refreshKey={0} onMutation={vi.fn()} />);
    await screen.findByText('Listening đề cũ');
    fireEvent.click(screen.getByRole('button', { name: 'Giao bài lớp' }));
    fireEvent.change(screen.getByLabelText('Kỹ năng'), { target: { value: 'listening' } });
    await screen.findByRole('option', { name: /Synthetic paper A/ });

    // Without duplicate warning: switching to subgroup counts selected recipients.
    fireEvent.change(screen.getByLabelText('Đề'), { target: { value: 'other' } });
    fireEvent.change(screen.getByLabelText('Giao cho'), { target: { value: 'subset' } });
    expect(screen.getByRole('button', { name: 'Giao cho 0 học viên' })).toBeTruthy();

    fireEvent.click(screen.getByLabelText(/An Nguyễn/));
    expect(screen.getByRole('button', { name: 'Giao cho 1 học viên' })).toBeTruthy();

    fireEvent.click(screen.getByLabelText(/Bình Trần/));
    expect(screen.getByRole('button', { name: 'Giao cho 2 học viên' })).toBeTruthy();

    // With duplicate warning: keeps selected count and adds "Vẫn " prefix.
    fireEvent.change(screen.getByLabelText('Đề'), { target: { value: 'exam' } });
    expect(await screen.findByRole('button', { name: 'Vẫn giao cho 2 học viên' })).toBeTruthy();

    fireEvent.click(screen.getByLabelText(/Bình Trần/));
    expect(screen.getByRole('button', { name: 'Vẫn giao cho 1 học viên' })).toBeTruthy();

    // Switching back to class keeps "Vẫn " prefix while duplicate is selected.
    fireEvent.change(screen.getByLabelText('Giao cho'), { target: { value: 'class' } });
    expect(screen.getByRole('button', { name: 'Vẫn giao cho cả lớp' })).toBeTruthy();
  });
});
