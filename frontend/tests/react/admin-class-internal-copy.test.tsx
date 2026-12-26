// ADMIN-CLASS-INTERNAL-COPY-1 (#128 · D-473): plain Vietnamese copy on class homework states & dialog.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { AdminClassHomework } from '@/app/(authed-admin)/(classes)/admin/classes/[cohortId]/admin-class-homework';

vi.mock('@/components/exercise-book/exercise-book-entry', () => ({ ExerciseBookAdminEntry: () => null }));
afterEach(cleanup);

describe('AdminClassHomework plain Vietnamese copy (#128)', () => {
  it('replaces internal terms across loading, empty state, and Reading explanation warnings', async () => {
    let resolveAssignments!: (v: unknown) => void;
    Object.assign(window, {
      api: {
        get: vi.fn((path: string) => {
          if (path.endsWith('/assignments')) {
            return new Promise((resolve) => { resolveAssignments = resolve; });
          }
          if (path.includes('speaking-topics')) return Promise.resolve({ items: [] });
          if (path === '/admin/exam-content?kind=reading') {
            return Promise.resolve({
              items: [{
                id: 'rt-1',
                title: 'Cam 18 Test 1',
                status: 'published',
                is_public: true,
                cohort_ids: ['cohort'],
                ready: true,
                explanation_state: 'pending',
                explanation_ready_count: 10,
                explanation_count: 40,
              }],
            });
          }
          return Promise.resolve({ items: [] });
        }),
        post: vi.fn(),
      },
    });

    render(<AdminClassHomework cohortId="cohort" members={[]} refreshKey={0} onMutation={vi.fn()} />);
    expect(screen.getByText('Đang tải bài giao…')).toBeTruthy();
    expect(document.body.textContent).not.toMatch(/sổ cái|Đang đối chiếu bài giao/i);

    resolveAssignments({ assignments: [] });
    expect(await screen.findByText(/Lớp của tôi/)).toBeTruthy();
    expect(document.body.textContent).not.toMatch(/My Class|sổ cái/i);

    fireEvent.click(screen.getByRole('button', { name: 'Giao bài lớp' }));
    fireEvent.change(screen.getByLabelText('Kỹ năng'), { target: { value: 'reading' } });
    await screen.findByRole('option', { name: /Cam 18 Test 1/ });
    expect(screen.getByText(/phần lời giải chi tiết không được mở/)).toBeTruthy();

    fireEvent.change(screen.getByLabelText('Đề'), { target: { value: 'rt-1' } });
    fireEvent.click(screen.getByRole('radio', { name: /Tự mở sau tự đánh giá ngắn/ }));
    expect(screen.getByText(/đề thiếu lời giải hoặc còn lỗi chưa xử lý vẫn bị chặn/)).toBeTruthy();

    const dialogText = screen.getByRole('dialog').textContent || '';
    expect(dialogText).not.toMatch(/web explanation object|matcher|serving blocker|\bobject\b|\bdraft\b|\bpublish\b|\bnative\b/i);
  });
});
