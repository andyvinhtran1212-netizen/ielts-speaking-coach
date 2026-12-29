// Item 838 (D-1064) Commit 2: /admin/mock-tests/[examId]/setup blocks double-clicks
// on uncheck student, refresh cohorts, and add student while PATCH /audience is in flight.
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const patchMock = vi.fn();
const getMock = vi.fn();

vi.mock('@/lib/browser-api', () => ({
  getBrowserJsonAt: (...args: unknown[]) => getMock(...args),
  patchBrowserJsonAt: (...args: unknown[]) => patchMock(...args),
  postBrowserJsonAt: vi.fn(),
}));

import { MockExamSetup } from '@/app/(authed-admin)/(mock-tests)/admin/mock-tests/mock-exam-setup';

beforeAll(() => {
  const proto = HTMLDialogElement.prototype as HTMLDialogElement & { showModal: () => void; close: () => void };
  proto.showModal = vi.fn(function (this: HTMLDialogElement) { this.setAttribute('open', ''); });
  proto.close = vi.fn(function (this: HTMLDialogElement) { this.removeAttribute('open'); });
});

beforeEach(() => {
  window.history.replaceState(null, '', '/admin/mock-tests/exam-1/setup?step=audience');
  const winGet = vi.fn(async (path: string) => {
    if (path.startsWith('/admin/students')) {
      return [{ id: 'stu-2', full_name: 'Học viên B', student_code: 'S002' }];
    }
    if (path === '/admin/mock-exams') {
      return {
        exams: [{
          id: 'exam-1',
          code: 'M1',
          title: 'Mock 1',
          status: 'draft',
          exam_mode: 'sequential',
          exam_mode_v2: 'live',
          is_open: false,
          active_section: 'not_started',
          created_at: '2026-11-20T01:00:00Z',
          review_eligible: false,
          display_state: 'draft',
          audience_count: 1,
          skills: ['listening', 'reading', 'writing', 'speaking'],
          has_speaking_paper: true,
        }],
      };
    }
    if (path === '/admin/mock-exams/exam-1/audience') {
      return {
        items: [{
          student_id: 'stu-1',
          user_id: 'u-1',
          name: 'Học viên A',
          cohort: 'Lớp A',
          source: { kind: 'cohort', label: 'Lớp A' },
          selected: true,
          skills: ['listening', 'reading', 'writing', 'speaking'],
          excluded_reason: null,
        }],
        mirror_failed: false,
      };
    }
    return {};
  });
  window.api = { get: winGet, getWith: winGet, post: vi.fn(), patch: patchMock } as unknown as typeof window.api;
  getMock.mockImplementation(async (_tpl: string, path: string) => {
    if (path === '/admin/mock-exams/exam-1/audience') {
      return {
        items: [{
          student_id: 'stu-1',
          user_id: 'u-1',
          name: 'Học viên A',
          cohort: 'Lớp A',
          source: { kind: 'cohort', label: 'Lớp A' },
          selected: true,
          skills: ['listening', 'reading', 'writing', 'speaking'],
          excluded_reason: null,
        }],
        mirror_failed: false,
      };
    }
    return { exams: [] };
  });
});

afterEach(() => {
  cleanup();
  getMock.mockReset();
  patchMock.mockReset();
});

describe('item 838 Commit 2: setup audience double-click guard', () => {
  it('sends only 1 PATCH when double-clicking uncheck, refresh cohorts, or add student', async () => {
    let release!: () => void;
    patchMock.mockImplementation(() => new Promise((resolve) => {
      release = () => resolve({ items: [], mirror_failed: false });
    }));

    render(<MockExamSetup examId="exam-1" />);
    const checkbox = await screen.findByRole('checkbox', { name: 'Chọn Học viên A' });
    fireEvent.click(checkbox);
    fireEvent.click(checkbox);
    fireEvent.click(checkbox);
    expect(patchMock).toHaveBeenCalledTimes(1);
    release();
    await waitFor(() => expect(checkbox.hasAttribute('disabled')).toBe(false));

    patchMock.mockClear();
    const refreshBtn = screen.getByRole('button', { name: 'Cập nhật theo lớp' });
    fireEvent.click(refreshBtn);
    fireEvent.click(refreshBtn);
    fireEvent.click(refreshBtn);
    expect(patchMock).toHaveBeenCalledTimes(1);
    release();
    await waitFor(() => expect(refreshBtn.hasAttribute('disabled')).toBe(false));

    patchMock.mockClear();
    fireEvent.click(screen.getByRole('button', { name: '+ Thêm học viên' }));
    fireEvent.change(screen.getByLabelText('Tìm học viên'), { target: { value: 'Hoc' } });
    const addBtn = await screen.findByRole('button', { name: 'Thêm' });
    fireEvent.click(addBtn);
    fireEvent.click(addBtn);
    fireEvent.click(addBtn);
    expect(patchMock).toHaveBeenCalledTimes(1);
    release();
  });
});
