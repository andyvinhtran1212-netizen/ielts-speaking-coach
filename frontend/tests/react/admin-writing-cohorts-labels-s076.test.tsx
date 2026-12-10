import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

const nav = vi.hoisted(() => ({
  replace: vi.fn(),
  searchParams: new URLSearchParams(),
}));

vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace: nav.replace, push: vi.fn(), prefetch: vi.fn() }),
  useSearchParams: () => nav.searchParams,
}));

vi.mock('@/components/admin-access-gate', () => ({
  useAdminProfile: () => ({ id: 'admin-cohorts-1', email: 'admin@test.local', role: 'admin' }),
}));

import { AdminWritingCohorts } from '@/app/(authed-admin-writing-cohorts)/admin/writing/cohorts/admin-writing-cohorts';

const COHORT_LIST_PAYLOAD = {
  cohorts: [
    {
      id: 'c1',
      name: 'Lớp IELTS 01',
      description: 'Khoá buổi tối',
      student_count: 1,
      active_assignments: 1,
      essays_pending: 1,
      essays_delivered: 0,
    },
  ],
};

const COHORT_DETAIL_PAYLOAD = {
  cohort: {
    id: 'c1',
    name: 'Lớp IELTS 01',
    description: 'Khoá buổi tối',
    student_count: 1,
  },
  students: [{ id: 's1', full_name: 'Lan', student_code: 'S001' }],
  assignments: [
    {
      id: 'group:legacy:prompt:p1',
      prompt_id: 'p1',
      group_id: null,
      name: null,
      title: 'Urban housing',
      task_type: 'task2',
      assigned_at: '2026-08-01T00:00:00Z',
    },
  ],
  matrix: {
    s1: {
      'group:legacy:prompt:p1': {
        assignment_id: 'a1',
        status: 'submitted',
        essay_id: 'e1',
        deadline: '2026-08-10T00:00:00Z',
        updated_at: null,
        band: 7.0,
        is_late: true,
      },
    },
  },
  stats: {
    students: 1,
    assignments: 1,
    essays_pending: 1,
    essays_delivered: 0,
    overdue: 1,
  },
};

afterEach(() => {
  cleanup();
  nav.replace.mockClear();
  nav.searchParams = new URLSearchParams();
  delete (window as unknown as { api?: unknown }).api;
  vi.restoreAllMocks();
});

describe('AdminWritingCohorts S-076 localized labels', () => {
  it('renders localized hero, workflow steps, and class register labels while keeping pinned contracts', async () => {
    window.api = {
      get: vi.fn().mockResolvedValue(COHORT_LIST_PAYLOAD),
    } as unknown as typeof window.api;

    render(<AdminWritingCohorts />);

    await screen.findByText('Lớp IELTS 01');

    expect(screen.getByText('Writing · Theo dõi theo lớp')).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'Tiến độ theo lớp', level: 1 })).toBeTruthy();

    const hubLink = screen.getByRole('link', { name: 'Không gian Writing' });
    expect(hubLink.getAttribute('href')).toBe('/admin/writing');

    expect(screen.getByText('Giao đồng loạt có biên nhận')).toBeTruthy();
    expect(screen.getByText('Không gộp theo đề bài')).toBeTruthy();
    expect(screen.getByText('Mở đúng bài làm đã lưu')).toBeTruthy();
    expect(screen.getByText('Danh mục lớp')).toBeTruthy();

    expect(screen.queryByText('Writing · Cohort control')).toBeNull();
    expect(screen.queryByText('Writing workspace')).toBeNull();
    expect(screen.queryByText('Fan-out có biên nhận')).toBeNull();
    expect(screen.queryByText('Không gộp theo prompt')).toBeNull();
    expect(screen.queryByText('Mở đúng essay canonical')).toBeNull();
    expect(screen.queryByText('Class register')).toBeNull();
  });

  it('localizes detail loading state, cohort snapshot eyebrow, and legacy column label while preserving pinned controls and stale alert', async () => {
    nav.searchParams = new URLSearchParams('cohort=c1');

    let resolveDetail!: (value: unknown) => void;
    let detailCalls = 0;
    window.api = {
      get: vi.fn((path: string) => {
        if (path === '/admin/writing/cohorts') return Promise.resolve(COHORT_LIST_PAYLOAD);
        if (path === '/admin/writing/cohorts/c1') {
          detailCalls += 1;
          if (detailCalls === 1) {
            return new Promise((resolve) => {
              resolveDetail = resolve;
            });
          }
          return Promise.reject(new Error('503 backend offline'));
        }
        return Promise.reject(new Error(`Unexpected GET ${path}`));
      }),
    } as unknown as typeof window.api;

    render(<AdminWritingCohorts />);

    expect(await screen.findByText('Đang tải tiến độ mới nhất…')).toBeTruthy();
    expect(screen.queryByText('Đang đọc tiến độ canonical…')).toBeNull();

    resolveDetail(COHORT_DETAIL_PAYLOAD);

    expect(await screen.findByText('Tổng quan tiến độ lớp')).toBeTruthy();
    expect(screen.getByText('Lượt giao cũ')).toBeTruthy();
    expect(screen.getByText('Nộp trễ')).toBeTruthy();
    expect(screen.getByLabelText('Lọc trạng thái ô')).toBeTruthy();

    const gradeLink = screen.getByRole('link', { name: /mở bài Writing/i });
    expect(gradeLink.getAttribute('href')).toBe('/admin/writing/grade?essay_id=e1');

    expect(screen.queryByText('Canonical cohort snapshot')).toBeNull();
    expect(screen.queryByText('Lượt giao legacy')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Làm mới canonical' }));
    expect(await screen.findByText('Ma trận đang là snapshot cũ')).toBeTruthy();
  });
});
