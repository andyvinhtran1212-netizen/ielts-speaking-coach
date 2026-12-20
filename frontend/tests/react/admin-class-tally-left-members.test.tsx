import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { AdminClassHomework } from '@/app/(authed-admin)/(classes)/admin/classes/[cohortId]/admin-class-homework';
import { AdminClassSubmissions } from '@/app/(authed-admin)/(classes)/admin/classes/[cohortId]/admin-class-submissions';
import { formatLeftChip } from '@/lib/admin-class-submissions-model.mjs';

vi.mock('@/components/admin/exercise-book-admin-entry', () => ({
  ExerciseBookAdminEntry: () => null,
}));

afterEach(() => {
  cleanup();
  delete (window as { api?: unknown }).api;
  vi.restoreAllMocks();
});

const ASSIGNMENT = {
  id: 'asg-1',
  title: 'Speaking Part 2',
  skill: 'speaking' as const,
  status: 'published' as const,
  due_at: '2026-12-10T12:00:00+00:00',
  content_id: 'topic-1',
  content_config: {},
};

describe('CLASS-TALLY-LEFT-MEMBERS-1 (D-315)', () => {
  it('formats left_at date as VN dd/mm chip with graceful fallback', () => {
    // 2026-12-05T18:00:00Z is 01:00 on 06/12 in Asia/Ho_Chi_Minh.
    expect(formatLeftChip('2026-12-05T18:00:00Z')).toBe('Đã rời lớp 06/12');
    expect(formatLeftChip(null)).toBe('Đã rời lớp');
    expect(formatLeftChip('bad-date')).toBe('Đã rời lớp');
  });

  it('renders gray left chip with no remind/action buttons and excludes left from total', async () => {
    const get = vi.fn(async (path: string) => {
      if (path.endsWith('/tally')) {
        return {
          assignment: {
            id: 'asg-1',
            title: 'Speaking Part 2',
            skill: 'speaking',
            due_at: '2026-12-10T12:00:00+00:00',
          },
          sealed: true,
          homework_stale: false,
          sections_shape_unknown: false,
          writing_total: 0,
          students: [
            {
              student_id: 's-miss',
              name: 'Bình Chưa Nộp',
              student_code: 'HV02',
              status: 'missing',
              submitted_at: null,
              score: null,
              flags: [],
              flag_level: null,
            },
            {
              student_id: 's-sub',
              name: 'An Đã Nộp',
              student_code: 'HV01',
              status: 'submitted',
              submitted_at: '2026-12-09T10:00:00+00:00',
              score: 7.0,
              flags: [],
              flag_level: null,
            },
            {
              student_id: 's-left',
              name: 'Chi Rời Lớp',
              student_code: 'HV03',
              status: 'left',
              left_at: '2026-12-05T18:00:00Z',
              submitted_at: null,
              score: null,
              flags: [],
              flag_level: null,
              writing_expected: true,
              has_writing: false,
            },
          ],
          counts: {
            total: 2,
            submitted: 1,
            late: 0,
            missing: 1,
            no_account: 0,
            left: 1,
            flagged: 0,
          },
        };
      }
      throw new Error(`Unexpected GET ${path}`);
    });
    Object.defineProperty(window, 'api', { configurable: true, value: { get, post: vi.fn() } });

    const { container } = render(
      <AdminClassSubmissions
        cohortId="co-1"
        assignment={ASSIGNMENT}
        memberNames={{}}
        memberUserIds={{}}
        memberNamesAvailable={false}
        onBack={vi.fn()}
        onMutation={vi.fn(async () => {})}
      />,
    );

    const rows = await waitFor(() => {
      const list = container.querySelectorAll('.acs-tally-list > article');
      expect(list.length).toBe(3);
      return list;
    });

    const leftRow = rows[2] as HTMLElement;
    expect(leftRow.getAttribute('data-status')).toBe('left');
    expect(within(leftRow).getByText('Chi Rời Lớp')).toBeTruthy();
    expect(within(leftRow).getByText('Đã rời lớp 06/12')).toBeTruthy();
    expect(within(leftRow).queryAllByRole('button')).toHaveLength(0);
    expect(within(leftRow).queryAllByRole('link')).toHaveLength(0);
    expect(within(leftRow).queryByText(/Chưa nộp tự luận/)).toBeNull();
    expect(container.querySelector('.acs-summary')?.textContent).toContain('1/ 2 đã nộp');
    expect(screen.getByText(/1 học viên đã rời lớp\./)).toBeTruthy();
  });

  it('shows degraded membership warning on tally when degraded includes membership', async () => {
    const get = vi.fn(async () => ({
      assignment: {
        id: 'asg-1',
        title: 'Speaking Part 2',
        skill: 'speaking',
        due_at: '2026-12-10T12:00:00+00:00',
      },
      sealed: true,
      degraded: ['membership'],
      students: [],
      counts: { total: 0, submitted: 0, late: 0, missing: 0, no_account: 0, left: 0, flagged: 0 },
    }));
    Object.defineProperty(window, 'api', { configurable: true, value: { get, post: vi.fn() } });

    render(
      <AdminClassSubmissions
        cohortId="co-1"
        assignment={ASSIGNMENT}
        memberNames={{}}
        memberUserIds={{}}
        memberNamesAvailable={false}
        onBack={vi.fn()}
        onMutation={vi.fn(async () => {})}
      />,
    );

    expect(await screen.findByText(/Chưa đọc được trạng thái rời lớp/)).toBeTruthy();
  });

  it('shows left count on homework list progress and degraded membership warning', async () => {
    const get = vi.fn(async (path: string) => {
      if (path.endsWith('/assignments')) {
        return {
          assignments: [
            {
              id: 'asg-1',
              title: 'Bài 1',
              skill: 'speaking',
              kind: 'daily',
              status: 'published',
              due_at: '2026-12-10T12:00:00+00:00',
              recipient_scope: 'class',
              progress: {
                assigned: 3,
                submitted: 2,
                late: 0,
                missing: 1,
                no_account: 0,
                left: 1,
              },
            },
          ],
          reconcile_failed: false,
          degraded: ['membership'],
        };
      }
      return [];
    });
    Object.defineProperty(window, 'api', { configurable: true, value: { get, post: vi.fn() } });

    render(
      <AdminClassHomework
        cohortId="co-1"
        refreshKey={0}
        members={[]}
        onMutation={vi.fn()}
      />,
    );

    expect(await screen.findByText('2/3 đã nộp')).toBeTruthy();
    expect(screen.getByText('1 đã rời lớp')).toBeTruthy();
    expect(screen.getByText(/Chưa đọc được trạng thái rời lớp/)).toBeTruthy();
  });
});
