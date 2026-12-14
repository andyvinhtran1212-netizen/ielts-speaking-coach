import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { AdminClassHomework } from '@/app/(authed-admin)/(classes)/admin/classes/[cohortId]/admin-class-homework';

vi.mock('@/components/exercise-book/exercise-book-entry', () => ({ ExerciseBookAdminEntry: () => null }));

afterEach(() => {
  cleanup();
  delete (window as { api?: unknown }).api;
  vi.restoreAllMocks();
});

it('shows Vietnamese draft/publish help copy on Reading & Listening assignment tabs without draft/publish jargon', async () => {
  Object.defineProperty(window, 'api', {
    configurable: true,
    value: {
      get: vi.fn(async (path: string) => {
        if (path.endsWith('/assignments')) return { assignments: [] };
        if (path.includes('speaking-topics')) return { items: [] };
        if (path.startsWith('/admin/exam-content')) return { items: [] };
        throw new Error(`Unexpected GET ${path}`);
      }),
    },
  });

  render(<AdminClassHomework cohortId="cohort-1" members={[]} refreshKey={0} onMutation={vi.fn()} />);
  await screen.findByText('Chưa giao bài nào');
  fireEvent.click(screen.getByRole('button', { name: 'Giao bài lớp' }));

  for (const skill of ['reading', 'listening'] as const) {
    fireEvent.change(screen.getByLabelText('Kỹ năng'), { target: { value: skill } });
    expect(await screen.findByText(/Đề nháp hoặc chưa sẵn sàng được giữ khóa tại đây\./)).toBeTruthy();
    const link = screen.getByRole('link', { name: 'Mở kho đề tập trung để xem lý do, thi thử, xuất bản và giao bài' });
    expect(link.getAttribute('href')).toBe('/admin/mock-exams#test-library');
    expect(screen.queryByText(/Đề draft/i)).toBeNull();
    expect(screen.queryByText(/\bpublish\b/i)).toBeNull();
  }
});
