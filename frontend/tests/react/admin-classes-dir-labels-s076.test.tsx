import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { AdminClassesDirectory } from '@/app/(authed-admin)/(classes)/admin/classes/admin-classes-directory';

vi.mock('@/components/admin-access-gate', () => ({ useAdminProfile: () => ({ id: 'admin-a' }) }));

afterEach(() => {
  cleanup();
  delete (window as { api?: unknown }).api;
  vi.restoreAllMocks();
});

it('shows Vietnamese KPI and course-lookup warning without active/Backend jargon while preserving rollup warning', async () => {
  Object.defineProperty(window, 'api', {
    configurable: true,
    value: {
      getWith: vi.fn(async (path: string) => {
        if (path.startsWith('/admin/cohorts')) {
          return {
            cohorts: [
              {
                id: 'co-1',
                name: 'Lớp Nền Tảng',
                description: null,
                code_prefix: 'NT1',
                course_id: 'course-1',
                course: null,
                is_active: true,
                member_count: null,
                unactivated_count: null,
                created_at: '2026-08-01T00:00:00Z',
              },
            ],
            rollup_failed: true,
            course_lookup_failed: true,
          };
        }
        if (path.startsWith('/admin/courses')) {
          return { courses: [] };
        }
        throw new Error(`Unexpected GET ${path}`);
      }),
    },
  });

  render(<AdminClassesDirectory />);
  expect(screen.getByText('Học viên trong lớp đang hoạt động')).toBeTruthy();
  expect(screen.queryByText(/Học viên trong lớp active/)).toBeNull();

  expect(await screen.findByText('Máy chủ không đối chiếu được khóa học của lớp. Các liên kết khóa hiện tại được giữ nguyên.')).toBeTruthy();
  expect(screen.queryByText(/Backend không đối chiếu/)).toBeNull();
  expect(screen.getByText('Không đọc được sĩ số các lớp. Các ô sĩ số được giữ ở trạng thái “không đọc được”, không thay bằng 0.')).toBeTruthy();
  expect(screen.getByText('Không đọc được khoá')).toBeTruthy();
});
