// @vitest-environment jsdom
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

vi.mock('@/components/admin-access-gate', () => ({
  useAdminProfile: () => ({ id: 'admin-1', role: 'admin', permissions: ['all'] }),
}));
vi.mock('@/components/admin/mock-workflow', () => ({ MockWorkflow: () => null }));
vi.mock('@/components/admin/comment-bank', () => ({ CommentBank: () => null }));

import { AdminMockReviews } from '../../app/(authed-admin)/(mock-reviews)/admin/mock-reviews/admin-mock-reviews';

const row = {
  sitting_id: 's1', review_id: 'r1', student_name: 'An', sitting_status: 'all_submitted',
  listening: { score: null, max: null, band: null }, reading: { score: 9, max: 13, band: null },
  writing: { task1_wc: 170, task2_wc: null, task1_essay_id: 'e1', task2_essay_id: null, band: null, band_is_final: false },
  speaking: { count: 0, band: null, band_is_final: false },
  review_status: 'claimed', claimed: true, needs_retest: false, retest_flags: {}, retest_skills: ['writing'],
};
const detail = {
  review: { id: 'r1', sitting_id: 's1', status: 'claimed', claimed_by: 'admin-1', ai_draft: {}, final_bands: {}, per_skill_notes: {}, retest_flags: {}, examiner_comment_vi: '' },
  sitting: { id: 's1', student_name: 'An', status: 'all_submitted', listening_attempt_id: null, reading_attempt_id: null, essay_task1_id: 'e1', essay_task2_id: null, speaking_session_ids: [], writing_submission: {} },
  required_skills: ['writing'], blankable_skills: [],
};

describe('AdminMockReviews — a refused sign-off is brought into view', () => {
  const scrolled: Element[] = [];
  beforeEach(() => {
    scrolled.length = 0;
    Element.prototype.scrollIntoView = function scrollIntoView(this: Element) { scrolled.push(this); };
    (window as unknown as { api: unknown }).api = {
      get: vi.fn(async (path: string) => {
        if (path.endsWith('/roster')) return { roster: [row] };
        if (path.endsWith('/retest-summary')) return { total_sittings: 1, reviewed_sittings: 0, needs_retest_count: 0, per_skill: { listening: 0, reading: 0, writing: 0, speaking: 0 }, students: [] };
        if (path.startsWith('/admin/mock-reviews/')) return detail;
        if (path.endsWith('/status')) return { status: 'graded' };
        return { exams: [] };
      }),
      post: vi.fn(async () => { throw new Error('Kỳ này báo điểm thô.'); }),
    };
  });
  afterEach(() => { cleanup(); delete (Element.prototype as { scrollIntoView?: unknown }).scrollIntoView; });

  it('scrolls to the message each time the save is refused, here or by the server', async () => {
    render(<AdminMockReviews examId="exam-1" embedded={false} />);
    fireEvent.click(await screen.findByRole('button', { name: 'An' }));
    const save = await screen.findByRole('button', { name: 'Lưu & chốt band' });

    fireEvent.click(save);
    expect((await screen.findByRole('alert')).textContent).toContain('Còn thiếu band writing.');
    expect(scrolled.at(-1)?.textContent).toContain('Còn thiếu band writing.');

    // Editing the review afterwards must not pull the page back up.
    const before = scrolled.length;
    fireEvent.change(screen.getByRole('spinbutton', { name: /Writing/ }), { target: { value: '6' } });
    expect(scrolled.length).toBe(before);

    fireEvent.click(save);
    await waitFor(() => expect(scrolled.at(-1)?.textContent).toContain('Kỳ này báo điểm thô.'));
  });
});
