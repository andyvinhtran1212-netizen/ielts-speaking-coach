import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/components/admin-access-gate', () => ({
  useAdminProfile: () => ({ id: 'admin-mrr-1', email: 'admin@test.local', role: 'admin' }),
}));

import { AdminMockReviews } from '@/app/(authed-admin)/(mock-reviews)/admin/mock-reviews/admin-mock-reviews';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  delete (window as { api?: unknown }).api;
});

async function openSpeakingTab(
  speakingMachineBands: Record<string, unknown> | null,
  reviewStatus = 'claimed',
  sessionIds = ['sp1', 'sp2', 'sp3'],
) {
  const get = vi.fn(async (path: string) => {
    if (path === '/admin/mock-exams') {
      return { exams: [{ id: 'exam-1', code: 'M1', title: 'Mock 1', status: 'published' }] };
    }
    if (path.endsWith('/roster')) {
      return {
        roster: [{
          sitting_id: 'sit-1',
          review_id: 'rev-1',
          student_name: 'Học viên A',
          sitting_status: 'all_submitted',
          listening: { score: 30, max: 40, band: 7 },
          reading: { score: 28, max: 40, band: 6.5 },
          writing: { task1_wc: 160, task2_wc: 260, task1_essay_id: null, task2_essay_id: null, band: 6.5, band_is_final: false },
          speaking: { count: sessionIds.length, band: null, band_is_final: false },
          review_status: reviewStatus,
          claimed: true,
          needs_retest: false,
          retest_flags: {},
        }],
      };
    }
    if (path.endsWith('/retest-summary')) {
      return { total_sittings: 1, reviewed_sittings: 0, needs_retest_count: 0, per_skill: { listening: 0, reading: 0, writing: 0, speaking: 0 }, students: [] };
    }
    if (path === '/admin/mock-reviews/rev-1') {
      return {
        review: {
          id: 'rev-1',
          sitting_id: 'sit-1',
          status: reviewStatus,
          claimed_by: 'admin-mrr-1',
          ai_draft: {},
          final_bands: reviewStatus === 'released' ? { listening: 7, reading: 6.5, writing: 6.5, speaking: 7, overall: 7 } : {},
          per_skill_notes: {},
          retest_flags: {},
          examiner_comment_vi: '',
        },
        sitting: {
          id: 'sit-1',
          student_name: 'Học viên A',
          status: 'all_submitted',
          listening_attempt_id: null,
          reading_attempt_id: null,
          essay_task1_id: null,
          essay_task2_id: null,
          speaking_session_ids: sessionIds,
          writing_submission: {},
        },
        required_skills: ['listening', 'reading', 'writing', 'speaking'],
        blankable_skills: [],
        speaking_machine_bands: speakingMachineBands,
      };
    }
    return {};
  });
  Object.defineProperty(window, 'api', { configurable: true, value: { get, post: vi.fn() } });
  render(<AdminMockReviews examId="exam-1" embedded={false} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Học viên A' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Speaking' }));
  await screen.findByRole('button', { name: 'Lưu bài chấm Speaking' });
}

describe('MOCK-SPK-MACHINE-BANDS-1 AdminMockReviews Speaking tab', () => {
  it('shows the reference AI line without any fill button when all criteria exist', async () => {
    await openSpeakingTab({ fc: 7, lr: 6.5, gra: 6.5, p: 7, overall: 7, session_count: 3 });
    expect(
      screen.getByText('Điểm máy (tham khảo, AI chấm): FC 7.0 · LR 6.5 · GRA 6.5 · P 7.0 · từ 3 session'),
    ).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Điền band/i })).toBeNull();
  });

  it('hides the line when any criterion is null (2/3 sessions) or when speaking_machine_bands is null', async () => {
    await openSpeakingTab({ fc: 7, lr: 6.5, gra: 6.5, p: null, overall: null, session_count: 3 });
    expect(screen.queryByText(/Điểm máy \(tham khảo, AI chấm\)/)).toBeNull();
    cleanup();

    await openSpeakingTab(null, 'claimed', []);
    expect(screen.queryByText(/Điểm máy \(tham khảo, AI chấm\)/)).toBeNull();
  });

  it('still shows the reference line on a released review', async () => {
    await openSpeakingTab({ fc: 6.5, lr: 6.5, gra: 6.5, p: 6.5, overall: 6.5, session_count: 3 }, 'released');
    expect(
      screen.getByText('Điểm máy (tham khảo, AI chấm): FC 6.5 · LR 6.5 · GRA 6.5 · P 6.5 · từ 3 session'),
    ).toBeTruthy();
  });
});
