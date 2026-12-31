// Mục 1252 (D-1648): behavioral tests for inline "Bỏ qua chấm" inside BOTH
// the skipped list after "Chốt band" and the Release dialog, bulk confirm,
// sequential calls, 409 error retention, lost-response reconciliation,
// double-click guard, focus retention, and no auto-finalize/auto-release.
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/components/admin-access-gate', () => ({
  useAdminProfile: () => ({ id: 'admin-1', email: 'admin@example.test', role: 'admin' }),
}));

import { AdminMockReviews } from '@/app/(authed-admin)/(mock-reviews)/admin/mock-reviews/admin-mock-reviews';

const EXAM_ID = 'exam-1252';

beforeAll(() => {
  const proto = HTMLDialogElement.prototype as HTMLDialogElement & { showModal: () => void; close: () => void };
  proto.showModal = vi.fn(function (this: HTMLDialogElement) { this.setAttribute('open', ''); });
  proto.close = vi.fn(function (this: HTMLDialogElement) { this.removeAttribute('open'); });
});

type PendingItem = { label: string; essay_id: string | null; can_skip: boolean };

function rosterRow(overrides: Record<string, unknown> = {}) {
  const sid = String(overrides.sitting_id ?? '11111111-0000-0000-0000-000000000001');
  return {
    sitting_id: sid,
    review_id: `rev-${sid.slice(0, 8)}`,
    student_name: 'Học viên',
    sitting_status: 'all_submitted',
    listening: { score: 30, max: 40, band: 7.0 },
    reading: { score: 30, max: 40, band: 7.0 },
    writing: {
      task1_wc: null,
      task2_wc: 45,
      task1_essay_id: null,
      task2_essay_id: `essay-${sid.slice(0, 4)}`,
      band: null,
      band_is_final: false,
    },
    speaking: { count: 0, band: null, band_is_final: false },
    review_status: 'claimed',
    claimed: true,
    needs_retest: false,
    writing_not_applicable: false,
    writing_na_eligible: false,
    writing_pending: [] as PendingItem[],
    retest_flags: {},
    retest_skills: ['listening', 'reading', 'writing'],
    ...overrides,
  };
}

function setupWindowApi({
  get,
  post,
}: {
  get: (path: string) => Promise<unknown>;
  post?: (path: string, body: unknown) => Promise<unknown>;
}) {
  const getMock = vi.fn(get);
  const postMock = vi.fn(post ?? (async () => ({ ok: true })));
  Object.defineProperty(window, 'api', {
    configurable: true,
    value: { get: getMock, post: postMock },
  });
  return { getMock, postMock };
}

beforeEach(() => {
  cleanup();
});

afterEach(() => {
  cleanup();
  delete (window as { api?: unknown }).api;
  vi.restoreAllMocks();
});

describe('AdminMockReviews inline skip-grading (1252 / D-1648)', () => {
  it('supports single inline skip in .mrr-skips, keeps non-skippable without button, does not auto-finalize, and retains focus', async () => {
    const sidShort = 'aaaa1111-0000-0000-0000-000000000001';
    const sidLong = 'bbbb2222-0000-0000-0000-000000000002';
    let skippedShort = false;

    const { postMock } = setupWindowApi({
      get: async (path) => {
        if (path.endsWith('/roster')) {
          return {
            roster: [
              rosterRow({
                sitting_id: sidShort,
                student_name: 'Nguyễn An',
                writing_pending: skippedShort
                  ? []
                  : [{ label: 'Task 1B', essay_id: 'essay-short-1', can_skip: true }],
              }),
              rosterRow({
                sitting_id: sidLong,
                student_name: 'Trần Bình',
                writing_pending: [{ label: 'Task 2', essay_id: 'essay-long-1', can_skip: false }],
              }),
            ],
            writing_labels: { task1: 'Task 1B', task2: 'Task 2' },
          };
        }
        if (path.endsWith('/retest-summary')) {
          return { total_sittings: 2, reviewed_sittings: 0, needs_retest_count: 0, per_skill: { listening: 0, reading: 0, writing: 0, speaking: 0 }, students: [] };
        }
        if (path === '/admin/mock-exams') {
          return { exams: [{ id: EXAM_ID, code: 'M1', title: 'Mock 1' }] };
        }
        return {};
      },
      post: async (path) => {
        if (path.endsWith('/bulk-final-bands')) {
          return {
            saved: [],
            skipped: [
              { sitting_id: sidShort, reason: 'Writing chưa duyệt xong (Task 1B). Chấm và duyệt trước, hoặc mở bài này để chốt không có band Writing.' },
              { sitting_id: sidLong, reason: 'Writing chưa duyệt xong (Task 2). Chấm và duyệt trước, hoặc mở bài này để chốt không có band Writing.' },
            ],
          };
        }
        if (path === '/admin/mock-exams/writing/essays/essay-short-1/skip-grading') {
          skippedShort = true;
          return { ok: true, essay_id: 'essay-short-1', grading_skipped: true };
        }
        return {};
      },
    });

    render(<AdminMockReviews examId={EXAM_ID} embedded={false} />);
    await screen.findByText('Nguyễn An');
    fireEvent.click(screen.getByLabelText('Chọn tất cả'));
    fireEvent.click(screen.getByRole('button', { name: 'Chốt band (2)' }));

    const skipBox = await screen.findByRole('alert');
    expect(skipBox.className).toContain('mrr-skips');
    expect(within(skipBox).getByText('Nguyễn An · Task 1B')).toBeTruthy();
    expect(within(skipBox).getByText('Trần Bình · Task 2')).toBeTruthy();
    // Only 1 skippable essay → single button, NO bulk button.
    const skipButtons = within(skipBox).getAllByRole('button', { name: 'Bỏ qua chấm' });
    expect(skipButtons).toHaveLength(1);
    expect(within(skipBox).queryByRole('button', { name: /Bỏ qua cả/ })).toBeNull();
    expect(skipBox.textContent).toContain('Chấm và duyệt trước');

    skipButtons[0].focus();
    fireEvent.click(skipButtons[0]);

    await waitFor(() => {
      expect(within(skipBox).queryByRole('button', { name: 'Bỏ qua chấm' })).toBeNull();
    });
    expect(within(skipBox).queryByText('Nguyễn An · Task 1B')).toBeNull();
    // Non-skippable student stays.
    expect(within(skipBox).getByText('Trần Bình · Task 2')).toBeTruthy();
    // Only 1 bulk-final-bands call (no auto-finalize after skip) and 1 skip-grading call.
    const calledPaths = postMock.mock.calls.map(([p]) => p);
    expect(calledPaths.filter((p) => p.endsWith('/skip-grading'))).toEqual([
      '/admin/mock-exams/writing/essays/essay-short-1/skip-grading',
    ]);
    expect(calledPaths.filter((p) => p.endsWith('/bulk-final-bands'))).toHaveLength(1);
    // Focus stays inside the skip panel rather than dropping to document.body.
    // It moves one render after the row goes, when the page stops being busy.
    await waitFor(() => { expect(skipBox.contains(document.activeElement)).toBe(true); });
  });

  it('prompts inline confirmation listing all names for 2+ short essays in Release dialog, runs sequentially, keeps 409 failure with server reason, does not auto-release, and retains focus', async () => {
    const sidA = 'aaaa1111-0000-0000-0000-000000000001';
    const sidB = 'bbbb2222-0000-0000-0000-000000000002';
    const sidC = 'cccc3333-0000-0000-0000-000000000003';
    let aSkipped = false;
    let bState: 'pending' | 'grading' = 'pending';
    const callOrder: string[] = [];

    const { postMock } = setupWindowApi({
      get: async (path) => {
        if (path.endsWith('/roster')) {
          return {
            roster: [
              rosterRow({
                sitting_id: sidA,
                student_name: 'Nguyễn An',
                review_status: 'reviewed',
                writing_pending: aSkipped ? [] : [{ label: 'Task 1A', essay_id: 'essay-a', can_skip: true }],
              }),
              rosterRow({
                sitting_id: sidB,
                student_name: 'Trần Bình',
                review_status: 'reviewed',
                writing_pending: [{ label: 'Task 2', essay_id: 'essay-b', can_skip: bState === 'pending' }],
              }),
              rosterRow({
                sitting_id: sidC,
                student_name: 'Lê Chi',
                review_status: 'reviewed',
                writing_pending: [{ label: 'Task 2', essay_id: 'essay-c', can_skip: false }],
              }),
            ],
            writing_labels: { task1: 'Task 1A', task2: 'Task 2' },
          };
        }
        if (path.endsWith('/retest-summary')) {
          return { total_sittings: 3, reviewed_sittings: 3, needs_retest_count: 0, per_skill: { listening: 0, reading: 0, writing: 0, speaking: 0 }, students: [] };
        }
        if (path === '/admin/mock-exams') {
          return { exams: [{ id: EXAM_ID, code: 'M1', title: 'Mock 1' }] };
        }
        return {};
      },
      post: async (path) => {
        if (path === '/admin/mock-exams/writing/essays/essay-a/skip-grading') {
          callOrder.push('start:a');
          await new Promise((r) => setTimeout(r, 15));
          aSkipped = true;
          callOrder.push('end:a');
          return { ok: true };
        }
        if (path === '/admin/mock-exams/writing/essays/essay-b/skip-grading') {
          callOrder.push('start:b');
          bState = 'grading';
          callOrder.push('end:b');
          throw Object.assign(new Error('Bài đang được chấm ở tab khác.'), { status: 409 });
        }
        return {};
      },
    });

    render(<AdminMockReviews examId={EXAM_ID} embedded={false} />);
    await screen.findByText('Nguyễn An');
    fireEvent.click(screen.getByLabelText('Chọn tất cả'));
    fireEvent.click(screen.getByRole('button', { name: 'Trả kết quả (3)' }));

    const dialog = await screen.findByRole('dialog');
    // 2 skippable essays, 1 non-skippable.
    expect(await within(dialog).findAllByRole('button', { name: 'Bỏ qua chấm' })).toHaveLength(2);
    const bulkBtn = within(dialog).getByRole('button', { name: 'Bỏ qua cả 2 bài ngắn' });
    fireEvent.click(bulkBtn);

    // Inline confirmation names ALL students and exact warning copy.
    expect(dialog.textContent).toContain('Nguyễn An (Task 1A)');
    expect(dialog.textContent).toContain('Trần Bình (Task 2)');
    expect(dialog.textContent).toContain(
      'Các em vẫn nhận kết quả nhưng không có bài chữa cho phần này. Không hoàn tác được ở màn này.',
    );

    // Cancel dismisses confirm without sending POST.
    fireEvent.click(within(dialog).getByRole('button', { name: 'Huỷ' }));
    expect(postMock).not.toHaveBeenCalled();

    // Open confirm again and confirm.
    fireEvent.click(within(dialog).getByRole('button', { name: 'Bỏ qua cả 2 bài ngắn' }));
    const confirmBtn = within(dialog).getByRole('button', { name: 'Xác nhận bỏ qua' });
    confirmBtn.focus();
    fireEvent.click(confirmBtn);

    await waitFor(() => {
      expect(within(dialog).getByText('Bài đang được chấm ở tab khác.')).toBeTruthy();
    });
    // Sequential execution: essay-a finishes before essay-b starts.
    expect(callOrder).toEqual(['start:a', 'end:a', 'start:b', 'end:b']);
    // essay-a resolved and removed; essay-b kept with server 409 error and button gone.
    expect(within(dialog).queryByText('Nguyễn An · Task 1A')).toBeNull();
    expect(within(dialog).getByText('Trần Bình · Task 2')).toBeTruthy();
    expect(within(dialog).getByText('Lê Chi · Task 2')).toBeTruthy();
    expect(within(dialog).queryAllByRole('button', { name: 'Bỏ qua chấm' })).toHaveLength(0);
    // No auto-release POST and dialog stays open.
    expect(postMock.mock.calls.some(([p]) => String(p).includes('/bulk-release'))).toBe(false);
    expect(screen.getByRole('dialog')).toBe(dialog);
    // Pre-release advisories remain role="status" (never role="alert") so #3897 alert test stays isolated.
    expect(within(dialog).queryByRole('alert')).toBeNull();
    // Focus stays inside the dialog.
    await waitFor(() => { expect(dialog.contains(document.activeElement)).toBe(true); });
  });

  it('guards against double-click sending duplicate POSTs and trusts reloaded roster on lost response', async () => {
    const sid = 'dddd4444-0000-0000-0000-000000000004';
    let skipped = false;
    let skipCalls = 0;

    setupWindowApi({
      get: async (path) => {
        if (path.endsWith('/roster')) {
          return {
            roster: [
              rosterRow({
                sitting_id: sid,
                student_name: 'Phạm Dũng',
                review_status: 'reviewed',
                writing_pending: skipped ? [] : [{ label: 'Task 2', essay_id: 'essay-d', can_skip: true }],
              }),
            ],
            writing_labels: { task2: 'Task 2' },
          };
        }
        if (path.endsWith('/retest-summary')) {
          return { total_sittings: 1, reviewed_sittings: 1, needs_retest_count: 0, per_skill: { listening: 0, reading: 0, writing: 0, speaking: 0 }, students: [] };
        }
        if (path === '/admin/mock-exams') {
          return { exams: [{ id: EXAM_ID, code: 'M1', title: 'Mock 1' }] };
        }
        return {};
      },
      post: async (path) => {
        if (path === '/admin/mock-exams/writing/essays/essay-d/skip-grading') {
          skipCalls += 1;
          await new Promise((r) => setTimeout(r, 20));
          // Simulate lost network response even though backend committed the skip.
          skipped = true;
          throw new Error('Failed to fetch');
        }
        return {};
      },
    });

    render(<AdminMockReviews examId={EXAM_ID} embedded={false} />);
    await screen.findByText('Phạm Dũng');
    fireEvent.click(screen.getByLabelText('Chọn tất cả'));
    fireEvent.click(screen.getByRole('button', { name: 'Trả kết quả (1)' }));

    const dialog = await screen.findByRole('dialog');
    const btn = await within(dialog).findByRole('button', { name: 'Bỏ qua chấm' });
    // Fire two clicks synchronously in the same tick.
    fireEvent.click(btn);
    fireEvent.click(btn);

    await waitFor(() => {
      expect(within(dialog).queryByText(/Writing chưa duyệt xong/)).toBeNull();
    });
    expect(skipCalls).toBe(1);
    // Lost response is resolved via reloaded roster — NO error shown.
    expect(dialog.textContent).not.toContain('Failed to fetch');
    await waitFor(() => { expect(dialog.contains(document.activeElement)).toBe(true); });
  });
});
