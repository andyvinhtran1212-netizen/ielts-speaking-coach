import { afterEach, describe, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import React from 'react';

vi.mock('@/components/admin-access-gate', () => ({
  useAdminProfile: () => ({ id: 'admin-1', role: 'admin', email: 'admin@example.com' }),
}));

vi.mock('next/link', () => ({
  default: ({ href, children, ...props }: { href: string; children: React.ReactNode }) => (
    <a href={href} {...props}>{children}</a>
  ),
}));

vi.mock('@/components/exercise-book/exercise-book-entry', () => ({
  ExerciseBookAdminEntry: () => null,
}));

import { AdminClassDetail } from '@/app/(authed-admin)/(classes)/admin/classes/[cohortId]/admin-class-detail';
import { AdminClassHomework } from '@/app/(authed-admin)/(classes)/admin/classes/[cohortId]/admin-class-homework';
import { AdminClassSubmissions } from '@/app/(authed-admin)/(classes)/admin/classes/[cohortId]/admin-class-submissions';

const COHORT_ID = 'cohort-1';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('672 PR 1 confirm dialogs keep write errors inline', () => {
  test('remove member failure stays inside the open confirm dialog', async () => {
    const api = {
      get: vi.fn(async (url: string) => {
        if (url.endsWith('/members')) {
          return {
            cohort: { id: COHORT_ID, name: 'IELTS A', code_prefix: 'IA', description: null, course_id: null, is_active: true },
            member_count: 1,
            members: [{ student_id: 's1', name: 'Nguyễn An', student_code: 'HS01', user_id: 'u1', sessions: 2, sessions_completed: 1, last_active: null, ai_cost_usd: 0 }],
          };
        }
        if (url.endsWith('/repeat-errors')) return { cohort_id: COHORT_ID, errors: [] };
        if (url.includes('/admin/courses')) return { courses: [] };
        return { cohort_id: COHORT_ID, counts: { to_convert: 0, already_metered: 0, no_account: 0 }, members: [], products: [] };
      }),
      delete: vi.fn(async () => {
        throw new Error('Không gỡ được học viên do lỗi máy chủ.');
      }),
      getWith: vi.fn((url: string) => api.get(url)),
    };
    (window as unknown as { api: typeof api }).api = api;

    render(<AdminClassDetail cohortId={COHORT_ID} />);
    await screen.findByText('Nguyễn An');
    fireEvent.click(screen.getByRole('button', { name: 'Gỡ khỏi lớp' }));
    const dialog = await screen.findByRole('dialog');
    expect(api.delete).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Gỡ khỏi lớp' }));

    expect((await within(dialog).findByRole('alert')).textContent).toContain('Không gỡ được học viên do lỗi máy chủ.');
    expect(api.delete).toHaveBeenCalledTimes(1);
    expect(document.querySelector('main')?.classList.contains('av2-root')).toBe(true);
  });

  test('remove member confirms in dialog, sends DELETE, then refetches roster', async () => {
    const calls: string[] = [];
    const api = {
      get: vi.fn(async (url: string) => {
        calls.push(`GET ${url}`);
        if (url.endsWith('/members')) {
          return {
            cohort: { id: COHORT_ID, name: 'IELTS A', code_prefix: 'IA', description: null, course_id: null, is_active: true },
            member_count: 1,
            members: [{ student_id: 's1', name: 'Nguyễn An', student_code: 'HS01', user_id: 'u1', sessions: 2, sessions_completed: 1, last_active: null, ai_cost_usd: 0 }],
          };
        }
        if (url.endsWith('/repeat-errors')) return { cohort_id: COHORT_ID, errors: [] };
        if (url.includes('/admin/courses')) return { courses: [] };
        return { cohort_id: COHORT_ID, counts: { to_convert: 0, already_metered: 0, no_account: 0 }, members: [], products: [] };
      }),
      delete: vi.fn(async (url: string) => {
        calls.push(`DELETE ${url}`);
      }),
      getWith: vi.fn((url: string) => api.get(url)),
    };
    (window as unknown as { api: typeof api }).api = api;

    render(<AdminClassDetail cohortId={COHORT_ID} />);
    await screen.findByText('Nguyễn An');
    const membersBefore = calls.filter((entry) => entry === `GET /admin/cohorts/${COHORT_ID}/members`).length;
    fireEvent.click(screen.getByRole('button', { name: 'Gỡ khỏi lớp' }));
    const dialog = await screen.findByRole('dialog');
    expect(api.delete).not.toHaveBeenCalled();

    fireEvent.click(within(dialog).getByRole('button', { name: 'Gỡ khỏi lớp' }));
    await screen.findByText(/Đã gỡ/);
    expect(api.delete).toHaveBeenCalledWith(`/admin/cohorts/${COHORT_ID}/students/s1`);
    expect(calls.filter((entry) => entry === `GET /admin/cohorts/${COHORT_ID}/members`).length).toBeGreaterThan(membersBefore);
  });

  test('delete assignment failure stays inside the open confirm dialog', async () => {
    const api = {
      get: vi.fn(async (url: string) => {
        if (url.includes('/assignments')) {
          return {
            assignments: [{
              id: 'a1',
              title: 'Reading Test 1',
              skill: 'reading',
              status: 'published',
              due_at: null,
              recipient_scope: 'class',
              progress: { assigned: 1, submitted: 0, late: 0, missing: 0, no_account: 0, left: 0 },
              content_id: 'c1',
              content_config: {},
            }],
          };
        }
        return { items: [] };
      }),
      delete: vi.fn(async () => {
        throw new Error('Không xoá được bài giao.');
      }),
    };
    (window as unknown as { api: typeof api }).api = api;

    render(
      <AdminClassHomework
        cohortId={COHORT_ID}
        courseId={null}
        members={[]}
        refreshKey={0}
        onMutation={() => {}}
      />,
    );
    await screen.findByText('Reading Test 1');
    fireEvent.click(screen.getByRole('button', { name: 'Xóa' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Xóa bài giao' }));

    expect((await within(dialog).findByRole('alert')).textContent).toContain('Không xoá được bài giao.');
  });

  test('return work failure stays inside the open confirm dialog', async () => {
    const api = {
      get: vi.fn(async () => ({
        assignment: { id: 'a1', title: 'Writing 1', skill: 'course', status: 'published', due_at: null },
        sealed: false,
        counts: { total: 1, submitted: 1, missing: 0, pending: 0, late: 0, no_account: 0, left: 0, passed: 1, timed_out: 0, near_pass: 0, retry_full: 0, in_progress: 0, untouched: 0, completed: 1, flagged: 0 },
        students: [{
          student_id: 's1',
          user_id: 'u1',
          name: 'Trần Bình',
          student_code: 'HS02',
          status: 'submitted',
          has_writing: true,
          writing_expected: true,
          score: 80,
          submitted_at: '2026-12-20T00:00:00Z',
          flags: [],
          missing_sections: [],
          sections_done: 1,
          sections_total: 1,
        }],
        homework_stale: false,
        sections_shape_unknown: false,
      })),
      post: vi.fn(async () => {
        throw new Error('Không trả được bài do lỗi mạng.');
      }),
    };
    (window as unknown as { api: typeof api }).api = api;

    render(
      <AdminClassSubmissions
        cohortId={COHORT_ID}
        assignment={{ id: 'a1', title: 'Writing 1', skill: 'course', status: 'published', due_at: null, content_id: 'b1', content_config: {} }}
        memberNames={{ s1: 'Trần Bình' }}
        memberUserIds={{ s1: 'u1' }}
        memberNamesAvailable
        onBack={() => {}}
        onMutation={async () => {}}
      />,
    );
    await screen.findByText('Trần Bình');
    fireEvent.click(screen.getByRole('button', { name: 'Trả bài' }));
    const dialog = await screen.findByRole('dialog');
    expect(api.post).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Trả bài' }));

    expect((await within(dialog).findByRole('alert')).textContent).toContain('Không trả được bài do lỗi mạng.');
    expect(screen.queryByText(/Đã trả bài/)).toBeNull();
  });
});
