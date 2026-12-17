import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReactNode } from 'react';

vi.mock('@/components/admin-access-gate', () => ({
  useAdminProfile: () => ({ id: 'admin-acd-1', email: 'admin@test.local', role: 'admin' }),
}));

vi.mock('next/link', () => ({
  default: ({ href, children, ...rest }: { href: string; children: ReactNode }) => (
    <a href={href} {...rest}>{children}</a>
  ),
}));

vi.mock('@/lib/admin-courses-api', () => ({
  getAdminCourses: vi.fn(async () => ({ courses: [] })),
}));

import { AdminClassDetail } from '@/app/(authed-admin)/(classes)/admin/classes/[cohortId]/admin-class-detail';

beforeEach(() => {
  window.history.replaceState(null, '', '/admin/classes/cohort-s076');
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  delete (window as { api?: unknown }).api;
  window.history.replaceState(null, '', '/');
});

describe('K-D52-S076-CLASS-DETAIL-LABELS — localized AdminClassDetail copy', () => {
  it('renders localized roster mismatch warning and workspace launcher hint without backend/native jargon', async () => {
    Object.defineProperty(window, 'api', {
      configurable: true,
      value: {
        get: vi.fn(async (path: string) => {
          if (path.endsWith('/members')) {
            return {
              cohort: { id: 'cohort-s076', name: 'Lớp IELTS 6.5', code_prefix: 'I65', description: null, course_id: null, is_active: true },
              member_count: 3,
              members: [
                { student_id: 'st-1', student_code: 'HV01', name: 'Trần Văn An', user_id: 'u-1', sessions: 2, last_active: '2026-12-05T10:00:00Z', ai_cost_usd: 0.2 },
              ],
            };
          }
          if (path.endsWith('/lessons')) return { lessons: [] };
          if (path.endsWith('/progress')) return { students: [], degraded: [] };
          if (path.endsWith('/repeat-errors')) return { cohort_id: 'cohort-s076', window_days: 30, items: [] };
          return {};
        }),
      },
    });

    render(<AdminClassDetail cohortId="cohort-s076" />);

    expect(await screen.findByText('Sĩ số máy chủ báo 3 nhưng chỉ đọc được 1 hồ sơ hợp lệ. Bảng và KPI có thể thiếu học viên.')).toBeTruthy();
    const markingButton = screen.getByRole('button', { name: /Nhận bài & Chấm bài/ });
    expect(markingButton.textContent).toContain('Chọn một bài trong khu vực làm việc trực tiếp');
    expect(screen.queryByText(/Sĩ số backend|workspace native/)).toBeNull();
  });
});
