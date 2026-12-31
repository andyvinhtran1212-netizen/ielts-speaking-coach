// Mục 1248 (D-1640): behavioral tests for release dialog Writing warnings,
// fresh roster reload on open, duplicate-name disambiguation, blank-Writing
// notice after bulk finalize, and skipped-list names.
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/components/admin-access-gate', () => ({
  useAdminProfile: () => ({ id: 'admin-1', email: 'admin@example.test', role: 'admin' }),
}));

import { AdminMockReviews } from '@/app/(authed-admin)/(mock-reviews)/admin/mock-reviews/admin-mock-reviews';

const EXAM_ID = 'exam-1248';

beforeAll(() => {
  const proto = HTMLDialogElement.prototype as HTMLDialogElement & { showModal: () => void; close: () => void };
  proto.showModal = vi.fn(function (this: HTMLDialogElement) { this.setAttribute('open', ''); });
  proto.close = vi.fn(function (this: HTMLDialogElement) { this.removeAttribute('open'); });
});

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
      task2_wc: 260,
      task1_essay_id: null,
      task2_essay_id: 'e-2',
      band: null,
      band_is_final: false,
    },
    speaking: { count: 0, band: null, band_is_final: false },
    review_status: 'reviewed',
    claimed: true,
    needs_retest: false,
    writing_not_applicable: false,
    writing_na_eligible: false,
    writing_pending: [],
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
  Object.defineProperty(window, 'api', {
    configurable: true,
    value: {
      get: vi.fn(get),
      post: vi.fn(post ?? (async () => ({}))),
    },
  });
}

beforeEach(() => {
  cleanup();
});

afterEach(() => {
  cleanup();
  delete (window as { api?: unknown }).api;
  vi.restoreAllMocks();
});

describe('AdminMockReviews (1248 / D-1640)', () => {
  it('reloads roster on bulk release open, shows both warning groups with >5 truncation, disambiguates duplicate names, and keeps confirm clickable', async () => {
    const dupA = 'aaaa1111-0000-0000-0000-000000000001';
    const dupB = 'bbbb2222-0000-0000-0000-000000000002';
    const many = [
      rosterRow({ sitting_id: dupA, student_name: 'Nguyễn An', writing_pending: ['Task 2'] }),
      rosterRow({ sitting_id: dupB, student_name: 'Nguyễn An', writing_pending: ['Task 1B'] }),
      rosterRow({ sitting_id: 'cccc3333-0000-0000-0000-000000000003', student_name: 'Trần Bình', writing_pending: ['Task 2'] }),
      rosterRow({ sitting_id: 'dddd4444-0000-0000-0000-000000000004', student_name: 'Lê Chi', writing_pending: ['Task 2'] }),
      rosterRow({ sitting_id: 'eeee5555-0000-0000-0000-000000000005', student_name: 'Phạm Dũng', writing_pending: ['Task 2'] }),
      rosterRow({ sitting_id: 'ffff6666-0000-0000-0000-000000000006', student_name: 'Vũ Em', writing_pending: ['Task 2'] }),
      rosterRow({
        sitting_id: '99997777-0000-0000-0000-000000000007',
        student_name: 'Hoàng Gia',
        writing_pending: [],
        writing: { task1_wc: null, task2_wc: 260, task1_essay_id: null, task2_essay_id: 'e-g', band: 6.5, band_is_final: false },
      }),
    ];
    let rosterReads = 0;
    setupWindowApi({
      get: async (path) => {
        if (path.endsWith('/roster')) { rosterReads += 1; return { roster: many, writing_labels: { task2: 'Task 2' } }; }
        if (path.endsWith('/retest-summary')) return { total_sittings: 7, reviewed_sittings: 7, needs_retest_count: 0, per_skill: {}, students: [] };
        if (path === '/admin/mock-exams') return { exams: [{ id: EXAM_ID, code: 'M1', title: 'Mock 1' }] };
        return {};
      },
    });

    render(<AdminMockReviews examId={EXAM_ID} embedded={false} />);
    await screen.findByText('Trần Bình');
    const readsBeforeOpen = rosterReads;
    fireEvent.click(screen.getByLabelText('Chọn tất cả'));
    fireEvent.click(screen.getByRole('button', { name: 'Trả kết quả (7)' }));

    const dialog = await screen.findByRole('dialog');
    expect(await within(dialog).findByText(/Writing chưa duyệt xong, trả bây giờ thì học viên chưa có phần chữa:/)).toBeTruthy();
    expect(rosterReads).toBeGreaterThan(readsBeforeOpen);
    expect(dialog.textContent).toContain('Nguyễn An (aaaa1111) (Task 2)');
    expect(dialog.textContent).toContain('Nguyễn An (bbbb2222) (Task 1B)');
    expect(dialog.textContent).toContain('và 1 em nữa');
    expect(dialog.textContent).toContain('Bài Writing đã có band gợi ý nhưng band cuối đang trống:');
    expect(dialog.textContent).toContain('Hoàng Gia');
    expect((within(dialog).getByRole('button', { name: 'Xác nhận công bố' }) as HTMLButtonElement).disabled).toBe(false);
  });

  it('clears the unreviewed warning when reopened after essays are reviewed in another tab, and warns when writing_pending is null or fetch fails', async () => {
    const sid = '12345678-0000-0000-0000-000000000001';
    let mode: 'pending' | 'reviewed' | 'null' | 'fail' = 'pending';
    setupWindowApi({
      get: async (path) => {
        if (path.endsWith('/roster')) {
          if (mode === 'fail') throw new Error('network down');
          return {
            roster: [rosterRow({
              sitting_id: sid,
              student_name: 'Minh Thư',
              writing_pending: mode === 'pending' ? ['Task 2'] : mode === 'reviewed' ? [] : null,
            })],
            writing_labels: { task2: 'Task 2' },
          };
        }
        if (path.endsWith('/retest-summary')) return { total_sittings: 1, reviewed_sittings: 1, needs_retest_count: 0, per_skill: {}, students: [] };
        if (path === '/admin/mock-exams') return { exams: [{ id: EXAM_ID, code: 'M1', title: 'Mock 1' }] };
        return {};
      },
    });

    render(<AdminMockReviews examId={EXAM_ID} embedded={false} />);
    await screen.findByText('Minh Thư');
    fireEvent.click(screen.getByLabelText('Chọn Minh Thư'));

    fireEvent.click(screen.getByRole('button', { name: 'Trả kết quả (1)' }));
    let dialog = await screen.findByRole('dialog');
    expect(await within(dialog).findByText(/Writing chưa duyệt xong/)).toBeTruthy();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Rà lại' }));

    mode = 'reviewed';
    fireEvent.click(screen.getByRole('button', { name: 'Trả kết quả (1)' }));
    dialog = await screen.findByRole('dialog');
    expect(within(dialog).queryByText(/Writing chưa duyệt xong/)).toBeNull();
    expect(within(dialog).queryByText(/Chưa kiểm được Writing đã duyệt hết hay chưa/)).toBeNull();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Rà lại' }));

    mode = 'null';
    fireEvent.click(screen.getByRole('button', { name: 'Trả kết quả (1)' }));
    dialog = await screen.findByRole('dialog');
    expect(await within(dialog).findByText('Chưa kiểm được Writing đã duyệt hết hay chưa.')).toBeTruthy();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Rà lại' }));

    mode = 'fail';
    fireEvent.click(screen.getByRole('button', { name: 'Trả kết quả (1)' }));
    dialog = await screen.findByRole('dialog');
    expect(await within(dialog).findByText('Chưa kiểm được Writing đã duyệt hết hay chưa.')).toBeTruthy();
    expect((within(dialog).getByRole('button', { name: 'Xác nhận công bố' }) as HTMLButtonElement).disabled).toBe(false);
  });

  it('shows blank-Writing notice after bulk finalize and names (with 8-char code for missing/duplicate) in skipped list', async () => {
    const sBlank = 'aaaa0000-0000-0000-0000-000000000001';
    const sDup1 = 'bbbb1111-0000-0000-0000-000000000002';
    const sDup2 = 'cccc2222-0000-0000-0000-000000000003';
    const sNoName = 'dddd3333-0000-0000-0000-000000000004';
    const sUniqueSkip = 'eeee4444-0000-0000-0000-000000000005';
    let finalized = false;

    setupWindowApi({
      get: async (path) => {
        if (path.endsWith('/roster')) {
          return {
            roster: [
              rosterRow({
                sitting_id: sBlank,
                student_name: 'Lan Anh',
                review_status: finalized ? 'reviewed' : 'claimed',
                writing: { task1_wc: null, task2_wc: 250, task1_essay_id: null, task2_essay_id: 'e-lan', band: null, band_is_final: false },
              }),
              rosterRow({ sitting_id: sDup1, student_name: 'Bảo Nam', review_status: 'claimed' }),
              rosterRow({ sitting_id: sDup2, student_name: 'Bảo Nam', review_status: 'claimed' }),
              rosterRow({ sitting_id: sNoName, student_name: '—', review_status: 'claimed' }),
              rosterRow({ sitting_id: sUniqueSkip, student_name: 'Ngọc Hân', review_status: 'claimed' }),
            ],
            writing_labels: { task2: 'Task 2' },
          };
        }
        if (path.endsWith('/retest-summary')) return { total_sittings: 5, reviewed_sittings: finalized ? 1 : 0, needs_retest_count: 0, per_skill: {}, students: [] };
        if (path === '/admin/mock-exams') return { exams: [{ id: EXAM_ID, code: 'M1', title: 'Mock 1' }] };
        return {};
      },
      post: async (path) => {
        if (path.endsWith('/bulk-final-bands')) {
          finalized = true;
          return {
            saved: [sBlank],
            skipped: [
              { sitting_id: sDup1, reason: 'Writing chưa duyệt xong (Task 2).' },
              { sitting_id: sNoName, reason: 'Chưa kiểm được bài Writing. Bấm lại sau.' },
              { sitting_id: sUniqueSkip, reason: 'Writing chưa duyệt xong (Task 2).' },
            ],
          };
        }
        return {};
      },
    });

    render(<AdminMockReviews examId={EXAM_ID} embedded={false} />);
    await screen.findByText('Lan Anh');
    fireEvent.click(screen.getByLabelText('Chọn tất cả'));
    fireEvent.click(screen.getByRole('button', { name: 'Chốt band (5)' }));

    expect(await screen.findByText(/1 em chưa có band Writing: Lan Anh\. Mở từng em nếu muốn nhập\./)).toBeTruthy();
    const skipBox = document.querySelector('.mrr-skips') as HTMLElement;
    expect(skipBox.textContent).toContain('Bảo Nam (bbbb1111) — Writing chưa duyệt xong (Task 2).');
    expect(skipBox.textContent).toContain('dddd3333 — Chưa kiểm được bài Writing. Bấm lại sau.');
    expect(skipBox.textContent).toContain('Ngọc Hân — Writing chưa duyệt xong (Task 2).');
  });

  it('reloads roster when opening single-student release dialog and warns on missing writing_pending field', async () => {
    const sid = '11112222-0000-0000-0000-000000000001';
    const rid = `rev-${sid.slice(0, 8)}`;
    const rowWithoutField = rosterRow({ sitting_id: sid, review_id: rid, student_name: 'Gia Huy' });
    delete (rowWithoutField as Record<string, unknown>).writing_pending;
    let rosterReads = 0;

    setupWindowApi({
      get: async (path) => {
        if (path.endsWith('/roster')) { rosterReads += 1; return { roster: [rowWithoutField], writing_labels: { task2: 'Task 2' } }; }
        if (path.endsWith('/retest-summary')) return { total_sittings: 1, reviewed_sittings: 1, needs_retest_count: 0, per_skill: {}, students: [] };
        if (path === '/admin/mock-exams') return { exams: [{ id: EXAM_ID, code: 'M1', title: 'Mock 1' }] };
        if (path === `/admin/mock-reviews/${rid}`) {
          return {
            review: { id: rid, sitting_id: sid, status: 'reviewed', claimed_by: 'admin-1', ai_draft: {}, final_bands: { listening: 7, reading: 7 }, per_skill_notes: {}, retest_flags: {}, examiner_comment_vi: '' },
            sitting: { id: sid, student_name: 'Gia Huy', status: 'all_submitted', listening_attempt_id: null, reading_attempt_id: null, essay_task1_id: null, essay_task2_id: null, speaking_session_ids: [], writing_submission: {} },
            required_skills: ['listening', 'reading', 'writing'],
            blankable_skills: ['writing'],
            writing_labels: { task2: 'Task 2' },
            speaking_machine_bands: null,
          };
        }
        return {};
      },
    });

    render(<AdminMockReviews examId={EXAM_ID} embedded={false} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Gia Huy' }));
    const readsBeforeOpen = rosterReads;
    fireEvent.click(await screen.findByRole('button', { name: 'Trả kết quả' }));

    const dialog = await screen.findByRole('dialog');
    expect(await within(dialog).findByText('Chưa kiểm được Writing đã duyệt hết hay chưa.')).toBeTruthy();
    expect(rosterReads).toBeGreaterThan(readsBeforeOpen);
    expect((within(dialog).getByRole('button', { name: 'Xác nhận công bố' }) as HTMLButtonElement).disabled).toBe(false);
  });

  it('holds the confirm button until the reread answers, and lets it go after a deadline when it never does', async () => {
    const row = rosterRow({ sitting_id: 'aaaa1111-0000-0000-0000-000000000001', student_name: 'Lan Anh', writing_pending: ['Task 2'] });
    let hold = false;
    let answer: (value: unknown) => void = () => {};
    setupWindowApi({
      get: async (path) => {
        if (path.endsWith('/roster')) return hold ? new Promise((resolve) => { answer = resolve; }) : { roster: [row], writing_labels: { task2: 'Task 2' } };
        if (path.endsWith('/retest-summary')) return { total_sittings: 1, reviewed_sittings: 1, needs_retest_count: 0, per_skill: {}, students: [] };
        if (path === '/admin/mock-exams') return { exams: [{ id: EXAM_ID, code: 'M1', title: 'Mock 1' }] };
        return {};
      },
    });
    render(<AdminMockReviews examId={EXAM_ID} embedded={false} />);
    await screen.findByText('Lan Anh');
    fireEvent.click(screen.getByLabelText('Chọn tất cả'));
    hold = true;
    const confirm = () => within(screen.getByRole('dialog')).getByRole('button', { name: 'Xác nhận công bố' }) as HTMLButtonElement;

    fireEvent.click(screen.getByRole('button', { name: 'Trả kết quả (1)' }));
    await screen.findByRole('dialog');
    expect(confirm().disabled).toBe(true);
    await act(async () => { answer({ roster: [row], writing_labels: { task2: 'Task 2' } }); });
    expect(await screen.findByText(/Writing chưa duyệt xong, trả bây giờ/)).toBeTruthy();
    expect(confirm().disabled).toBe(false);

    fireEvent.click(screen.getByRole('button', { name: 'Rà lại' }));
    vi.useFakeTimers();
    try {
      fireEvent.click(screen.getByRole('button', { name: 'Trả kết quả (1)' }));
      expect(confirm().disabled).toBe(true);
      await act(async () => { await vi.advanceTimersByTimeAsync(15_000); });
      expect(screen.getByText('Chưa kiểm được Writing đã duyệt hết hay chưa.')).toBeTruthy();
      expect(confirm().disabled).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });
});
