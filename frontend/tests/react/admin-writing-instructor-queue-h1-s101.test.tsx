import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace: vi.fn(), push: vi.fn() }),
  useSearchParams: () => new URLSearchParams(''),
}));

vi.mock('@/components/admin-access-gate', () => ({
  AdminAccessGate: ({ children }: { children: unknown }) => children,
  useAdminProfile: () => ({ id: 'admin-1', email: 'admin@local', role: 'admin' }),
}));

vi.mock('@/lib/admin-frame-redirect', () => ({
  redirectUnderAdminFrameV2: vi.fn(),
}));

import { AdminWritingInstructorQueue } from '@/app/(authed-admin-writing-instructor-queue)/admin/writing/instructor-queue/admin-writing-instructor-queue';
import { metadata } from '@/app/(authed-admin-writing-instructor-queue)/admin/writing/instructor-queue/page';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  delete (window as { api?: unknown }).api;
});

describe('K-D52-S101-INSTRUCTOR-QUEUE-H1 — destination page title & h1 sync', () => {
  it('renders "Hàng chờ giáo viên" as h1 and metadata.title while keeping action copy intact', async () => {
    expect(metadata.title).toBe('Hàng chờ giáo viên · Admin');

    const now = '2026-08-13T00:00:00Z';
    (window as unknown as { api: { get: ReturnType<typeof vi.fn> } }).api = {
      get: vi.fn().mockResolvedValue([
        {
          review: {
            id: 'r1',
            essay_id: 'e1',
            status: 'queued',
            claimed_by: null,
            claimed_at: null,
            delivered_at: null,
            instructor_note: null,
            created_at: now,
            updated_at: now,
          },
          essay_id: 'e1',
          student_email: 'hv1@local',
          student_level: 3,
          task_type: 'task2',
          submitted_at: now,
          age_hours: 10,
          is_overdue: false,
        },
        {
          review: {
            id: 'r2',
            essay_id: 'e2',
            status: 'claimed',
            claimed_by: 'admin-1',
            claimed_at: now,
            delivered_at: null,
            instructor_note: null,
            created_at: now,
            updated_at: now,
          },
          essay_id: 'e2',
          student_email: 'hv2@local',
          student_level: 4,
          task_type: 'task1_academic',
          submitted_at: now,
          age_hours: 4,
          is_overdue: false,
        },
      ]),
    };

    render(<AdminWritingInstructorQueue />);

    const h1 = screen.getByRole('heading', { level: 1 });
    expect(h1.textContent).toBe('Hàng chờ giáo viên');
    expect(screen.queryByText(/Hàng đợi Instructor/i)).toBeNull();

    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Claim & mở bài' })).toBeTruthy();
      expect(screen.getByRole('button', { name: 'Thả bài' })).toBeTruthy();
    });
    expect(screen.getByRole('button', { name: 'Làm mới canonical' })).toBeTruthy();
  });
});
