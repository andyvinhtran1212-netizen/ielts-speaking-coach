// @vitest-environment jsdom
// Mục 1263 · D-1657 — Commit 2 behavioral tests for printable report blank-band reasons.
// Zero source-reading regexes (TESTPOLICY-0057).
import { describe, expect, it, vi, afterEach } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import React from 'react';

vi.mock('@/components/admin-access-gate', () => ({
  useAdminProfile: () => ({ id: '00000000-0000-4000-8000-000000001263', email: 'admin@example.invalid', role: 'admin' }),
}));

function makeDetail({
  finalBands = {},
  requiredSkills = ['listening', 'reading', 'writing', 'speaking'],
  blankableSkills = ['listening', 'reading', 'writing', 'speaking'],
  blankableReasons,
}: {
  finalBands?: Record<string, number>;
  requiredSkills?: string[];
  blankableSkills?: string[];
  blankableReasons?: Record<string, string>;
}) {
  return {
    review: {
      id: 'rev-1263',
      sitting_id: 'sit-1263',
      status: 'reviewed',
      claimed_by: '00000000-0000-4000-8000-000000001263',
      ai_draft: {},
      final_bands: finalBands,
      per_skill_notes: {},
      retest_flags: {},
      examiner_comment_vi: 'Nhận xét giả.',
    },
    sitting: {
      id: 'sit-1263',
      student_name: 'Học viên Phiếu In',
      status: 'all_submitted',
      listening_attempt_id: null,
      reading_attempt_id: null,
      essay_task1_id: null,
      essay_task2_id: null,
      speaking_session_ids: [],
      writing_submission: {},
    },
    required_skills: requiredSkills,
    blankable_skills: blankableSkills,
    ...(blankableReasons !== undefined ? { blankable_reasons: blankableReasons } : {}),
  };
}

describe('1263 Commit 2 — AdminMockReviewReport blank-band reasons', () => {
  afterEach(() => { cleanup(); vi.restoreAllMocks(); });

  it('prints all four student-facing reasons and never prints "để trống" or empty Overall', async () => {
    (window as unknown as { api: Record<string, unknown> }).api = {
      get: vi.fn(async () => makeDetail({
        finalBands: {},
        blankableReasons: {
          listening: 'short_paper',
          reading: 'below_table',
          writing: 'custom_writing',
          speaking: 'incomplete_writing',
        },
      })),
    };
    const { AdminMockReviewReport } = await import('@/app/(authed-admin)/(mock-reviews)/admin/mock-reviews/report/admin-mock-review-report');
    const { container } = render(React.createElement(AdminMockReviewReport, { reviewId: 'rev-1263', examId: 'exam-1263' }));
    await screen.findByText('Học viên Phiếu In');
    expect(screen.getByText('Đề ngắn, không quy đổi band.')).toBeTruthy();
    expect(screen.getByText('Điểm thô không có trong bảng quy đổi band.')).toBeTruthy();
    expect(screen.getByText('Kỳ này không tính band Writing.')).toBeTruthy();
    expect(screen.getByText('Chưa đủ hai bài Writing đã chấm.')).toBeTruthy();
    expect(screen.queryByText('Overall')).toBeNull();
    expect(container.textContent).not.toMatch(/để trống/i);
  });

  it('hides reason when a band is present even if blankable_reasons carries a code', async () => {
    (window as unknown as { api: Record<string, unknown> }).api = {
      get: vi.fn(async () => makeDetail({
        finalBands: { listening: 7.0, writing: 6.5 },
        requiredSkills: ['listening', 'writing'],
        blankableSkills: ['listening', 'writing'],
        blankableReasons: { listening: 'short_paper', writing: 'custom_writing' },
      })),
    };
    const { AdminMockReviewReport } = await import('@/app/(authed-admin)/(mock-reviews)/admin/mock-reviews/report/admin-mock-review-report');
    const { container } = render(React.createElement(AdminMockReviewReport, { reviewId: 'rev-1263', examId: 'exam-1263' }));
    await screen.findByText('7.0');
    expect(screen.getByText('6.5')).toBeTruthy();
    expect(screen.queryByText('Đề ngắn, không quy đổi band.')).toBeNull();
    expect(screen.queryByText('Kỳ này không tính band Writing.')).toBeNull();
    expect(screen.queryByText('Overall')).toBeNull();
    expect(container.textContent).not.toMatch(/để trống/i);
  });

  it('keeps plain dash when reason is missing (legacy server) or unknown code', async () => {
    (window as unknown as { api: Record<string, unknown> }).api = {
      get: vi.fn(async () => makeDetail({
        finalBands: {},
        requiredSkills: ['listening', 'reading'],
        blankableSkills: ['listening', 'reading'],
        blankableReasons: { listening: 'some_future_unknown_code' },
      })),
    };
    const { AdminMockReviewReport } = await import('@/app/(authed-admin)/(mock-reviews)/admin/mock-reviews/report/admin-mock-review-report');
    const { container } = render(React.createElement(AdminMockReviewReport, { reviewId: 'rev-1263', examId: 'exam-1263' }));
    await screen.findByText('Học viên Phiếu In');
    expect(screen.getAllByText('—')).toHaveLength(2);
    expect(container.querySelectorAll('.mrr-report-reason')).toHaveLength(0);
    expect(container.textContent).not.toContain('some_future_unknown_code');
    expect(container.textContent).not.toMatch(/để trống/i);
  });
});
