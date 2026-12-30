// ASSIGNED-DICTATION-PART-LEFT-1 (item 1022, D-1324): Bài được giao and
// ClassSessionsV2 show when a listening drill still owes its required dictation.
import type { ReactNode } from 'react';
import { cleanup, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { AssignedV2 } from '@/app/(authed-my-class)/course/assigned/assigned-v2';
import { ClassSessionsV2 } from '@/app/(authed-my-class)/course/class/class-sessions-v2';
import { normalizeAssigned, statusCopy } from '@/app/(authed-my-class)/course/assigned/assigned-v2-model';

const router = vi.hoisted(() => ({ push: () => {} }));
vi.mock('@/styles/av2/fonts', () => ({ av2FontClass: 'av2-fonts' }));
vi.mock('@/components/learner/learner-frame', () => ({
  LearnerFrame: ({ children }: { children: ReactNode }) => <main>{children}</main>,
}));
vi.mock('next/navigation', () => ({ useRouter: () => router }));

function listeningItem(id: string, over: Record<string, unknown> = {}) {
  return {
    item_id: id, state: 'opened', submitted_at: null, score: null, passed_at: null,
    course_action: null, is_late: false, is_missing: false, writing_expected: null,
    group: 'todo', action: 'resume', accepting: true, self_practice_available: false, lesson_id: null,
    ...over,
    assignment: {
      id: `a-${id}`, cohort_id: 'c1', cohort_name: 'Lớp tối', title: `Bài ${id}`, skill: 'listening',
      due_at: '2099-11-25T10:00:00Z', instructions: null, content_config: {},
    },
  };
}

function serve(answers: Record<string, unknown>) {
  const get = vi.fn(async (path: string) => answers[path.split('?')[0]]);
  Object.defineProperty(window, 'api', { configurable: true, value: { get, getWith: get, post: vi.fn() } });
}

const assigned = (items: unknown[]) => ({
  has_class: true, items, repractice: [], homework_stale: false, degraded: [],
});

const rowOf = (id: string) => screen.getByText(`Bài ${id}`).closest('li')!;

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('dictation_left parsing and copy (item 1022)', () => {
  it('accepts only strict boolean true from the server payload', () => {
    const parsed = normalizeAssigned(assigned([
      listeningItem('yes', { dictation_left: true }),
      listeningItem('no', { dictation_left: false }),
      listeningItem('missing'),
      listeningItem('str', { dictation_left: 'true' }),
      listeningItem('num', { dictation_left: 1 }),
    ]))!;
    expect(parsed.items.map((entry) => [entry.row.itemId, entry.dictationLeft])).toEqual([
      ['yes', true],
      ['no', false],
      ['missing', false],
      ['str', false],
      ['num', false],
    ]);
    expect(statusCopy(parsed.items[0])).toBe('Đã nộp phần nghe · còn phần chép chính tả');
    expect(statusCopy(parsed.items[1])).toBe('Đang làm');
    expect(statusCopy(parsed.items[2])).toBe('Đang làm');
    expect(statusCopy(parsed.items[3])).toBe('Đang làm');
    expect(statusCopy(parsed.items[4])).toBe('Đang làm');
  });

  it('shows open and overdue dictation-left copy on Bài được giao while leaving regular listening unchanged', async () => {
    serve({
      '/api/student/assigned': assigned([
        listeningItem('open-left', { dictation_left: true }),
        listeningItem('overdue-closed-left', {
          group: 'overdue', accepting: false, is_missing: true, action: 'none', dictation_left: true,
        }),
        listeningItem('overdue-open-left', {
          group: 'overdue', accepting: true, is_missing: true, action: 'resume', dictation_left: true,
        }),
        listeningItem('plain', { dictation_left: false }),
        listeningItem('old-server'),
      ]),
    });
    window.history.replaceState(null, '', '/course/assigned');
    render(<AssignedV2 accountId="learner-1" />);
    await screen.findAllByRole('listitem');

    expect(within(rowOf('open-left')).getByText('Đã nộp phần nghe · còn phần chép chính tả')).toBeTruthy();
    expect(within(rowOf('overdue-closed-left'))
      .getByText('Không còn nhận bài · chưa hoàn tất · còn phần chép chính tả')).toBeTruthy();
    expect(within(rowOf('overdue-open-left'))
      .getByText('Quá hạn · chưa hoàn tất · còn phần chép chính tả')).toBeTruthy();
    expect(within(rowOf('plain')).getByText('Đang làm')).toBeTruthy();
    expect(within(rowOf('old-server')).getByText('Đang làm')).toBeTruthy();
  });

  it('shows dictation-left copy on the class sessions page', async () => {
    serve({
      '/api/class/me': {
        has_class: true,
        class: { id: 'c1', name: 'Lớp tối', description: null, course: null },
        classes: [{ id: 'c1', name: 'Lớp tối', description: null, course: null, instructor: null, weekly_schedule: [] }],
        class_count: 1,
        assignments: [],
        lessons: [{
          id: 'L1', cohort_id: 'c1', cohort_name: 'Lớp tối', title: 'Chủ đề',
          lesson_no: 1, lesson_date: '2026-01-05', body_md: '', attachments: [], created_at: 'x',
        }],
        progress: { total: 0, submitted: 0, todo: 0, missing: 0, late: 0, on_time_pct: null },
      },
      '/api/student/assigned': assigned([
        listeningItem('cls-open', { lesson_id: 'L1', dictation_left: true }),
        listeningItem('cls-overdue', {
          lesson_id: 'L1', group: 'overdue', accepting: false, is_missing: true, action: 'none', dictation_left: true,
        }),
      ]),
    });
    window.history.replaceState(null, '', '/course/class');
    render(<ClassSessionsV2 accountId="learner-1" />);

    expect(await screen.findByText('Đã nộp phần nghe · còn phần chép chính tả')).toBeTruthy();
    expect(within(rowOf('cls-overdue'))
      .getByText('Không còn nhận bài · chưa hoàn tất · còn phần chép chính tả')).toBeTruthy();
  });
});
