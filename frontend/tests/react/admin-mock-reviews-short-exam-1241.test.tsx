// @vitest-environment jsdom
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';

import {
  bandCaption,
  buildFinalBandsPayload,
  formatWritingText,
  normalizeReviewDetail,
  normalizeReviewRoster,
} from '../../lib/admin-mock-reviews-model.mjs';

vi.mock('@/components/admin-access-gate', () => ({
  useAdminProfile: () => ({ id: 'admin-1', role: 'admin', permissions: ['all'] }),
}));
vi.mock('@/components/admin/mock-workflow', () => ({ MockWorkflow: () => null }));
vi.mock('@/components/admin/comment-bank', () => ({ CommentBank: () => null }));

import { AdminMockReviews } from '../../app/(authed-admin)/(mock-reviews)/admin/mock-reviews/admin-mock-reviews';

const baseRow = {
  sitting_id: 's1',
  review_id: 'r1',
  student_name: 'An',
  sitting_status: 'all_submitted',
  listening: { score: null, max: null, band: null },
  reading: { score: 9, max: 13, band: null },
  writing: { task1_wc: 270, task2_wc: null, task1_essay_id: 'e1', task2_essay_id: null, band: null, band_is_final: false },
  speaking: { count: 0, band: null, band_is_final: false },
  review_status: 'claimed',
  claimed: true,
  needs_retest: false,
  retest_flags: {},
  retest_skills: ['reading', 'writing'],
};

const baseDetail = {
  review: {
    id: 'r1', sitting_id: 's1', status: 'claimed', claimed_by: 'admin-1',
    ai_draft: {}, final_bands: {}, per_skill_notes: {}, retest_flags: {}, examiner_comment_vi: '',
  },
  sitting: {
    id: 's1', student_name: 'An', status: 'all_submitted',
    listening_attempt_id: null, reading_attempt_id: 'ra1',
    essay_task1_id: 'e1', essay_task2_id: null, speaking_session_ids: [], writing_submission: {},
  },
  required_skills: ['reading', 'writing'],
  blankable_skills: ['reading', 'writing'],
};

const retestSummary = {
  total_sittings: 1,
  reviewed_sittings: 0,
  needs_retest_count: 0,
  per_skill: { listening: 0, reading: 0, writing: 0, speaking: 0 },
  students: [],
};

describe('AdminMockReviews — mục 1241 short/custom exams', () => {
  beforeEach(() => {
    (window as unknown as { api: unknown }).api = {
      get: vi.fn(),
      post: vi.fn(),
    };
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('formats writingText for full, Task 2 only, two Task 1s, and legacy backend fallback', () => {
    const full = { task1Wc: 160, task2Wc: 270, band: null, bandIsFinal: false };
    expect(formatWritingText(full, { task1: 'Task 1', task2: 'Task 2' })).toBe('T1 160 · T2 270 từ');
    expect(formatWritingText(full, null)).toBe('T1 160 · T2 270 từ');

    const t2Only = { task1Wc: 270, task2Wc: null, band: null, bandIsFinal: false };
    expect(formatWritingText(t2Only, { task1: 'Task 2' })).toBe('T2 270 từ');
    expect(formatWritingText(t2Only, null)).toBe('T1 270 · T2 — từ');

    const twoT1 = { task1Wc: 160, task2Wc: 180, band: null, bandIsFinal: false };
    expect(formatWritingText(twoT1, { task1: 'Task 1A', task2: 'Task 1B' })).toBe('T1A 160 · T1B 180 từ');
  });

  it('renders exact captions for short L/R, custom Writing, full Writing, and legacy fallback', () => {
    const custom = normalizeReviewDetail({
      ...baseDetail,
      blankable_reasons: { reading: 'short_paper', writing: 'custom_writing' },
    });
    expect(bandCaption(custom, 'reading')).toBe('Kỳ này báo điểm thô, không có band. Bạn có thể để trống (overall sẽ để trống theo).');
    expect(bandCaption(custom, 'writing')).toBe('Kỳ này không tự tính band Writing. Bạn nhập, hoặc để trống (overall sẽ để trống theo).');

    const full = normalizeReviewDetail({
      ...baseDetail,
      blankable_reasons: { reading: 'below_table', writing: 'incomplete_writing' },
    });
    expect(bandCaption(full, 'reading')).toBe('Điểm thô không có band trong bảng IELTS — có thể để trống (overall sẽ để trống theo).');
    expect(bandCaption(full, 'writing')).toBe('Chưa chấm đủ 2 bài nên không tính được band — có thể để trống (overall sẽ để trống theo).');

    const legacy = normalizeReviewDetail(baseDetail);
    expect(bandCaption(legacy, 'reading')).toBe('Điểm thô không có band trong bảng IELTS — có thể để trống (overall sẽ để trống theo).');
    expect(bandCaption(legacy, 'writing')).toBe('Chưa chấm đủ 2 bài nên không tính được band — có thể để trống (overall sẽ để trống theo).');
  });

  it('signs off a raw-score exam from the Writing band alone', () => {
    const detail = normalizeReviewDetail({
      ...baseDetail,
      required_skills: ['listening', 'reading', 'writing'],
      blankable_skills: ['listening', 'reading', 'writing'],
      blankable_reasons: { listening: 'short_paper', reading: 'short_paper', writing: 'custom_writing' },
    });
    expect(buildFinalBandsPayload(detail, { listening: '', reading: '', writing: '6.5' }, {}, '')).toMatchObject({
      ok: true, value: { final_bands: { writing: 6.5 } },
    });
    const full = normalizeReviewDetail({ ...baseDetail, required_skills: ['listening', 'reading', 'writing'] });
    expect(buildFinalBandsPayload(full, { listening: '', reading: '', writing: '6.5' }, {}, '')).toEqual({
      ok: false, error: 'Còn thiếu band listening.',
    });
  });

  it('renders roster writing_labels once per exam and falls back to T1/T2 when absent', async () => {
    const api = (window as unknown as { api: { get: ReturnType<typeof vi.fn> } }).api;
    api.get.mockImplementation(async (url: string) => {
      if (url.endsWith('/roster')) {
        return { roster: [baseRow], writing_labels: { task1: 'Task 2' } };
      }
      if (url.endsWith('/retest-summary')) return retestSummary;
      if (url === '/admin/mock-exams') return { exams: [{ id: 'ex-1', code: 'M1', title: 'Mini', status: 'published' }] };
      return {};
    });

    const normalized = normalizeReviewRoster({ roster: [baseRow], writing_labels: { task1: 'Task 2' } });
    expect(normalized?.writingLabels).toEqual({ task1: 'Task 2' });

    render(<AdminMockReviews examId="ex-1" embedded={false} />);
    expect(await screen.findByText('T2 270 từ')).toBeTruthy();

    cleanup();
    api.get.mockImplementation(async (url: string) => {
      if (url.endsWith('/roster')) return { roster: [baseRow] };
      if (url.endsWith('/retest-summary')) return retestSummary;
      if (url === '/admin/mock-exams') return { exams: [{ id: 'ex-1', code: 'M1', title: 'Legacy', status: 'published' }] };
      return {};
    });

    render(<AdminMockReviews examId="ex-1" embedded={false} />);
    expect(await screen.findByText('T1 270 · T2 — từ')).toBeTruthy();
  });

  // The save route always stores both slots; the unused one arrives as an empty text with word_count 0.
  it('leaves out the unused slot saved with word_count 0, in either position', () => {
    const slot1 = { task1Wc: 270, task2Wc: 0, band: null, bandIsFinal: false };
    expect(formatWritingText(slot1, { task1: 'Task 2' })).toBe('T2 270 từ');
    const slot2 = { task1Wc: 0, task2Wc: 160, band: null, bandIsFinal: false };
    expect(formatWritingText(slot2, { task2: 'Task 1' })).toBe('T1 160 từ');
    // A blank paper still shows the slot the exam uses, and written words never disappear.
    const blank = { task1Wc: 0, task2Wc: 0, band: null, bandIsFinal: false };
    expect(formatWritingText(blank, { task1: 'Task 2' })).toBe('T2 0 từ');
    expect(formatWritingText({ ...slot1, task2Wc: 12 }, { task1: 'Task 2' })).toBe('T2 270 · T2 12 từ');
  });

  it('shows one Writing panel for a one-task exam whose unused slot was saved empty', async () => {
    const api = (window as unknown as { api: { get: ReturnType<typeof vi.fn> } }).api;
    api.get.mockImplementation(async (url: string) => {
      if (url.endsWith('/roster')) return { roster: [baseRow], writing_labels: { task1: 'Task 2' } };
      if (url.endsWith('/retest-summary')) return retestSummary;
      if (url === '/admin/mock-exams') return { exams: [{ id: 'ex-1', code: 'M1', title: 'Mini', status: 'published' }] };
      if (url === '/admin/mock-reviews/r1') {
        return {
          ...baseDetail,
          writing_labels: { task1: 'Task 2' },
          sitting: {
            ...baseDetail.sitting,
            reading_attempt_id: null,
            essay_task1_id: null,
            writing_submission: {
              task1: { text: 'Bài thử', word_count: 270 },
              task2: { text: '', word_count: 0 },
            },
          },
        };
      }
      return {};
    });

    render(<AdminMockReviews examId="ex-1" embedded={false} />);
    fireEvent.click(await screen.findByRole('button', { name: 'An' }));
    fireEvent.click(await screen.findByRole('button', { name: /^Writing/ }));
    expect((await screen.findAllByRole('heading', { level: 3 })).map((node) => node.textContent)
      .filter((text) => /^Task/.test(text || ''))).toEqual(['Task 2']);
    expect(screen.getByText(/^270 từ/)).toBeTruthy();
  });

  it('shows "Không áp dụng" instead of word counts when Writing does not apply', async () => {
    const api = (window as unknown as { api: { get: ReturnType<typeof vi.fn> } }).api;
    api.get.mockImplementation(async (url: string) => {
      if (url.endsWith('/roster')) {
        return { roster: [{ ...baseRow, writing_not_applicable: true }], writing_labels: { task1: 'Task 2' } };
      }
      if (url.endsWith('/retest-summary')) return retestSummary;
      if (url === '/admin/mock-exams') return { exams: [{ id: 'ex-1', code: 'M1', title: 'Mini', status: 'published' }] };
      return {};
    });

    render(<AdminMockReviews examId="ex-1" embedded={false} />);
    expect(await screen.findByText('Không áp dụng')).toBeTruthy();
    expect(screen.queryByText(/270/)).toBeNull();
  });
});
