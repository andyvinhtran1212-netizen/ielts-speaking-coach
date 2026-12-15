import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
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

it('renders Hết hạn KPI card between Sắp đến hạn and Đã đóng and filters overdue assignments', async () => {
  const pastDue = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
  const soonDue = new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString();
  Object.defineProperty(window, 'api', {
    configurable: true,
    value: {
      get: vi.fn(async (path: string) => {
        if (path.endsWith('/assignments')) {
          return {
            assignments: [
              { id: 'asg-overdue', title: 'Bài quá hạn', skill: 'reading', kind: 'daily', status: 'published', due_at: pastDue, content_id: 'r1', content_config: {}, recipient_scope: 'class', created_at: null, timed_started_at: null, progress: { assigned: 2, submitted: 0, late: 0, missing: 2, no_account: 0 } },
              { id: 'asg-soon', title: 'Bài sắp hạn', skill: 'speaking', kind: 'daily', status: 'published', due_at: soonDue, content_id: 's1', content_config: {}, recipient_scope: 'class', created_at: null, timed_started_at: null, progress: { assigned: 2, submitted: 1, late: 0, missing: 0, no_account: 0 } },
              { id: 'asg-closed', title: 'Bài đã đóng', skill: 'listening', kind: 'daily', status: 'archived', due_at: pastDue, content_id: 'l1', content_config: {}, recipient_scope: 'class', created_at: null, timed_started_at: null, progress: { assigned: 2, submitted: 2, late: 0, missing: 0, no_account: 0 } },
            ],
          };
        }
        if (path.includes('speaking-topics')) return { items: [] };
        if (path.startsWith('/admin/exam-content')) return { items: [] };
        throw new Error(`Unexpected GET ${path}`);
      }),
    },
  });

  render(<AdminClassHomework cohortId="cohort-1" members={[]} refreshKey={0} onMutation={vi.fn()} />);
  await screen.findByText('Bài quá hạn');

  const kpiRegion = screen.getByLabelText('Tóm tắt bài tập');
  const kpiLabels = Array.from(kpiRegion.querySelectorAll('.acd-kpi > span'), (el) => el.textContent);
  const kpiCounts = Array.from(kpiRegion.querySelectorAll('.acd-kpi > strong'), (el) => el.textContent);
  expect(kpiLabels).toEqual(['Đang mở', 'Sắp đến hạn', 'Hết hạn', 'Đã đóng']);
  expect(kpiCounts).toEqual(['1', '1', '1', '1']);

  const statusSelect = screen.getByLabelText('Trạng thái') as HTMLSelectElement;
  const overdueOption = within(statusSelect).getByRole('option', { name: 'Hết hạn' }) as HTMLOptionElement;
  expect(overdueOption.value).toBe('overdue');

  fireEvent.change(statusSelect, { target: { value: 'overdue' } });
  expect(screen.getByText('Bài quá hạn')).toBeTruthy();
  expect(screen.queryByText('Bài sắp hạn')).toBeNull();
  expect(screen.queryByText('Bài đã đóng')).toBeNull();
});
