// @vitest-environment jsdom
// Mục 1263 · D-1657 — Commit 1 behavioral tests for Writing task labels
// in /admin/mock-pacing and startEssay toast in /admin/mock-reviews.
// Zero source-reading regexes (TESTPOLICY-0057).
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import React from 'react';

const ADMIN_ID = '00000000-0000-4000-8000-000000001263';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace: vi.fn(), push: vi.fn() }),
  useSearchParams: () => new URLSearchParams('mock_exam_id=exam-1263'),
}));

vi.mock('@/components/admin-access-gate', () => ({
  useAdminProfile: () => ({ id: ADMIN_ID, email: 'admin@example.invalid', role: 'admin' }),
}));

function makePacing(writingLabels: Record<string, string> | undefined, tasks: Array<{ task: string; word_count: number | null; last_saved_at: string | null }>) {
  return {
    sitting_id: 'sit-1263',
    exam_id: 'exam-1263',
    student_name: 'Học viên 1263',
    exam_code: 'M1263',
    status: 'all_submitted',
    caveats: { answered_at_is_last_touch: true, gap_is_time_since_previous_answer: true },
    sections: {
      writing: {
        started_at: '2026-12-28T02:00:00Z',
        ended_at: '2026-12-28T03:00:00Z',
        tasks,
      },
    },
    ...(writingLabels !== undefined ? { writing_labels: writingLabels } : {}),
  };
}

describe('1263 Commit 1 — AdminMockPacing Writing task labels', () => {
  beforeEach(() => { sessionStorage.clear(); });
  afterEach(() => { cleanup(); vi.restoreAllMocks(); });

  it.each([
    {
      name: 'full two tasks (Task 1, Task 2)',
      labels: { task1: 'Task 1', task2: 'Task 2' },
      tasks: [
        { task: 'task1', word_count: 170, last_saved_at: '2026-12-28T02:20:00Z' },
        { task: 'task2', word_count: 260, last_saved_at: '2026-12-28T02:55:00Z' },
      ],
      present: ['Task 1 · số từ', 'Task 2 · số từ'],
      absent: [],
    },
    {
      name: 'Task 2 only in slot 1 (hides unused 0-word slot 2)',
      labels: { task1: 'Task 2' },
      tasks: [
        { task: 'task1', word_count: 265, last_saved_at: '2026-12-28T02:40:00Z' },
        { task: 'task2', word_count: 0, last_saved_at: null },
      ],
      present: ['Task 2 · số từ'],
      absent: ['Task 1 · số từ'],
    },
    {
      name: 'two Task 1s (Task 1A, Task 1B)',
      labels: { task1: 'Task 1A', task2: 'Task 1B' },
      tasks: [
        { task: 'task1', word_count: 160, last_saved_at: '2026-12-28T02:20:00Z' },
        { task: 'task2', word_count: 175, last_saved_at: '2026-12-28T02:45:00Z' },
      ],
      present: ['Task 1A · số từ', 'Task 1B · số từ'],
      absent: ['Task 1 · số từ', 'Task 2 · số từ'],
    },
    {
      name: 'swapped Task 2 (slot 1) then Task 1 (slot 2)',
      labels: { task1: 'Task 2', task2: 'Task 1' },
      tasks: [
        { task: 'task1', word_count: 255, last_saved_at: '2026-12-28T02:35:00Z' },
        { task: 'task2', word_count: 165, last_saved_at: '2026-12-28T02:55:00Z' },
      ],
      present: ['Task 2 · số từ', 'Task 1 · số từ'],
      absent: [],
    },
    {
      name: 'legacy server without writing_labels falls back to slot names',
      labels: undefined,
      tasks: [
        { task: 'task1', word_count: 180, last_saved_at: '2026-12-28T02:20:00Z' },
        { task: 'task2', word_count: 240, last_saved_at: '2026-12-28T02:55:00Z' },
      ],
      present: ['Task 1 · số từ', 'Task 2 · số từ'],
      absent: [],
    },
  ])('$name', async ({ labels, tasks, present, absent }) => {
    (window as unknown as { api: Record<string, unknown> }).api = {
      get: vi.fn(async () => makePacing(labels, tasks)),
    };
    const { AdminMockPacing } = await import('@/app/(authed-admin)/(mock-live)/admin/mock-pacing/admin-mock-pacing');
    render(React.createElement(AdminMockPacing, { sittingId: 'sit-1263' }));
    await screen.findByText('Học viên 1263');
    for (const label of present) {
      expect(screen.getByText(label)).toBeTruthy();
    }
    for (const label of absent) {
      expect(screen.queryByText(label)).toBeNull();
    }
  });

  it('swapped Task 2 (slot 1) + Task 1 (slot 2) renders in slot order with swapped labels', async () => {
    (window as unknown as { api: Record<string, unknown> }).api = {
      get: vi.fn(async () => makePacing(
        { task1: 'Task 2', task2: 'Task 1' },
        [
          { task: 'task1', word_count: 255, last_saved_at: '2026-12-28T02:35:00Z' },
          { task: 'task2', word_count: 165, last_saved_at: '2026-12-28T02:55:00Z' },
        ],
      )),
    };
    const { AdminMockPacing } = await import('@/app/(authed-admin)/(mock-live)/admin/mock-pacing/admin-mock-pacing');
    render(React.createElement(AdminMockPacing, { sittingId: 'sit-1263' }));
    await screen.findByText('Học viên 1263');
    const t2 = screen.getByText('Task 2 · số từ');
    const t1 = screen.getByText('Task 1 · số từ');
    expect(t2.compareDocumentPosition(t1) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });
});

describe('1263 Commit 1 — AdminMockReviews startEssay toast uses writing_labels', () => {
  beforeEach(() => { sessionStorage.clear(); });
  afterEach(() => { cleanup(); vi.restoreAllMocks(); });

  it.each([
    { name: 'full two tasks', labels: { task1: 'Task 1', task2: 'Task 2' }, expected: 'Đã đưa Task 1 vào hàng chấm.' },
    { name: 'Task 2 only in slot 1', labels: { task1: 'Task 2' }, expected: 'Đã đưa Task 2 vào hàng chấm.' },
    { name: 'two Task 1s (Task 1A)', labels: { task1: 'Task 1A', task2: 'Task 1B' }, expected: 'Đã đưa Task 1A vào hàng chấm.' },
    { name: 'swapped Task 2 in slot 1', labels: { task1: 'Task 2', task2: 'Task 1' }, expected: 'Đã đưa Task 2 vào hàng chấm.' },
    { name: 'legacy server without writing_labels', labels: undefined, expected: 'Đã đưa Task 1 vào hàng chấm.' },
  ])('$name', async ({ labels, expected }) => {
    let status = 'pending';
    (window as unknown as { api: Record<string, unknown> }).api = {
      get: vi.fn(async (url: string) => {
        if (url === '/admin/mock-exams') {
          return { exams: [{ id: 'exam-1263', code: 'M1263', title: 'Mock 1263', status: 'published', exam_mode: 'sequential', is_open: false, active_section: 'done' }] };
        }
        if (url === '/admin/mock-exams/exam-1263/roster') {
          return {
            ...(labels ? { writing_labels: labels } : {}),
            roster: [{
              sitting_id: 'sit-1263', review_id: 'rev-1263', student_name: 'Học viên 1263', sitting_status: 'all_submitted',
              listening: { score: null, max: null, band: null },
              reading: { score: null, max: null, band: null },
              writing: { task1_wc: 180, task2_wc: null, task1_essay_id: 'es-1263-1', task2_essay_id: null, band: null, band_is_final: false },
              speaking: { count: 0, band: null, band_is_final: false },
              review_status: 'claimed', claimed: true, needs_retest: false, retest_flags: {},
            }],
          };
        }
        if (url === '/admin/mock-exams/exam-1263/retest-summary') {
          return { total_sittings: 1, reviewed_sittings: 0, needs_retest_count: 0, per_skill: { listening: 0, reading: 0, writing: 0, speaking: 0 }, students: [] };
        }
        if (url === '/admin/mock-reviews/rev-1263') {
          return {
            review: { id: 'rev-1263', sitting_id: 'sit-1263', status: 'claimed', claimed_by: ADMIN_ID, ai_draft: {}, final_bands: {}, per_skill_notes: {}, retest_flags: {}, examiner_comment_vi: '' },
            sitting: { id: 'sit-1263', student_name: 'Học viên 1263', status: 'all_submitted', listening_attempt_id: null, reading_attempt_id: null, essay_task1_id: 'es-1263-1', essay_task2_id: null, speaking_session_ids: [], writing_submission: {} },
            required_skills: ['writing'],
            blankable_skills: ['writing'],
            ...(labels ? { writing_labels: labels } : {}),
          };
        }
        if (url === '/admin/writing/essays/es-1263-1/status') return { status };
        return {};
      }),
      post: vi.fn(async (url: string) => {
        if (url === '/admin/writing/essays/es-1263-1/start-grading') {
          status = 'grading';
          return { ok: true };
        }
        return {};
      }),
    };

    const { AdminMockReviews } = await import('@/app/(authed-admin)/(mock-reviews)/admin/mock-reviews/admin-mock-reviews');
    render(React.createElement(AdminMockReviews, { examId: 'exam-1263' }));
    await screen.findByRole('button', { name: 'Học viên 1263' });
    fireEvent.click(screen.getByRole('button', { name: 'Học viên 1263' }));
    await screen.findByRole('button', { name: 'Writing' });
    fireEvent.click(screen.getByRole('button', { name: 'Writing' }));
    const startBtn = await screen.findByRole('button', { name: 'Bắt đầu chấm' });
    fireEvent.click(startBtn);
    await waitFor(() => expect(screen.getByText(expected)).toBeTruthy());
  });
});
