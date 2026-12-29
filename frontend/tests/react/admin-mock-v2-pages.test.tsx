// Item 679: live room, exam papers, retake dialog, corrections and pacing on
// the v2 content UI keep their rules (what is offered when) and never show a
// failed read as an empty result.
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const nav = vi.hoisted(() => ({ searchParams: new URLSearchParams() }));
vi.mock('next/navigation', () => ({ useSearchParams: () => nav.searchParams }));
vi.mock('@/components/admin-access-gate', () => ({ useAdminProfile: () => ({ id: 'admin-679' }) }));

import { AdminMockCorrections } from '@/app/(authed-admin)/(mock-exams)/admin/mock-exams/corrections/admin-mock-corrections';
import { AdminMockExams } from '@/app/(authed-admin)/(mock-exams)/admin/mock-exams/admin-mock-exams';
import { RetakeAssignmentDialog } from '@/app/(authed-admin)/(mock-exams)/admin/mock-exams/retake-assignment-dialog';
import { AdminMockLive } from '@/app/(authed-admin)/(mock-live)/admin/mock-live/admin-mock-live';
import { VoidSittingDialog } from '@/app/(authed-admin)/(mock-live)/admin/mock-live/void-sitting-dialog';
import { AdminMockPacing } from '@/app/(authed-admin)/(mock-live)/admin/mock-pacing/admin-mock-pacing';

const get = vi.fn();
const post = vi.fn();

beforeAll(() => {
  const proto = HTMLDialogElement.prototype as HTMLDialogElement & { showModal: () => void; close: () => void };
  proto.showModal = vi.fn(function (this: HTMLDialogElement) { this.setAttribute('open', ''); });
  proto.close = vi.fn(function (this: HTMLDialogElement) { this.removeAttribute('open'); });
});

beforeEach(() => {
  window.api = { get, getWith: get, post } as unknown as typeof window.api;
  window.history.replaceState(null, '', '/');
});

afterEach(() => {
  cleanup();
  get.mockReset();
  post.mockReset();
  nav.searchParams = new URLSearchParams();
});

const listed = { id: 'e1', code: 'MOCK-01', title: 'Thi tháng 1', status: 'published', exam_mode: 'sequential', is_open: true, active_section: 'listening' };

function room(exam: Record<string, unknown> = {}) {
  const section = { state: 'working', answered: 4, total: 40, submitted_at: null, last_activity_at: null, live: true, stalled: false };
  return {
    exam: {
      id: 'e1', code: 'MOCK-01', title: 'Thi tháng 1', exam_mode: 'sequential', status: 'published', is_open: true,
      active_section: 'listening', collected_section: null, collection_sweep_completed_section: null,
      section_started_at: null, section_duration_seconds: 1800, section_time_left_seconds: 600,
      configured_sections: ['listening', 'reading'], cohort_id: null, ...exam,
    },
    roster: { expected: null, started: 1, not_started: [], off_roster: [] },
    sections: {
      listening: { submitted: 0, working: 1, absent: 0, missed: 0, expected: 1 },
      reading: { submitted: 0, working: 0, absent: 0, missed: 0, expected: 1 },
    },
    students: [{
      user_id: 'u1', student_name: 'Nguyễn An', sitting_id: 's1', status: 'lrw_in_progress', started: true, in_roster: true, needs_retest: false,
      sections: { listening: section, reading: section },
      speaking: { required: false, count: 0, completed_at: null },
      integrity: { blur_count: 0, blur_seconds: 0, offline_events: 0, resumes: 0 },
    }],
    server_time: '2026-12-23T08:00:00Z',
  };
}

function liveApi(exam: Record<string, unknown> = {}) {
  get.mockImplementation(async (path: string) => (path === '/admin/mock-exams' ? { exams: [listed] } : room(exam)));
}

describe('live room', () => {
  it('drops the page header and the steps only inside the console frame', async () => {
    liveApi();
    const { unmount } = render(<AdminMockLive initialExamId="e1" embedded={false} />);
    await screen.findByText('Nguyễn An');
    expect(screen.getByRole('link', { name: 'Quản lý & giao đề' })).toBeTruthy();
    expect(screen.getByRole('navigation', { name: 'Quy trình vận hành đề thi' })).toBeTruthy();
    unmount();

    render(<AdminMockLive initialExamId="e1" embedded />);
    await screen.findByText('Nguyễn An');
    expect(screen.queryByRole('link', { name: 'Quản lý & giao đề' })).toBeNull();
    expect(screen.queryByRole('navigation', { name: 'Quy trình vận hành đề thi' })).toBeNull();
    expect(screen.getAllByRole('heading', { level: 1 })).toHaveLength(1);
    expect(screen.getByRole('link', { name: 'Nhịp làm bài' }).getAttribute('target')).toBe('_top');
  });

  it('offers Collect while a section runs and not during the break', async () => {
    liveApi();
    const { unmount } = render(<AdminMockLive initialExamId="e1" embedded />);
    expect(await screen.findByRole('button', { name: 'Thu bài (1 đang làm)' })).toBeTruthy();
    expect((screen.getByRole('button', { name: 'Thu bài trước' }) as HTMLButtonElement).disabled).toBe(true);
    unmount();

    liveApi({ collected_section: 'listening', collection_sweep_completed_section: 'listening' });
    render(<AdminMockLive initialExamId="e1" embedded />);
    expect((await screen.findByRole('button', { name: 'Mở Reading →' }) as HTMLButtonElement).disabled).toBe(false);
    expect(screen.queryByRole('button', { name: /^Thu bài \(/ })).toBeNull();
  });

  it('has no reopen control on a finished exam, but still closes one left open', async () => {
    liveApi({ active_section: 'done', is_open: false });
    const { unmount } = render(<AdminMockLive initialExamId="e1" embedded />);
    expect(await screen.findByText('Kỳ thi đã kết thúc')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /^(Mở|Đóng) kỳ$/ })).toBeNull();
    unmount();

    liveApi({ active_section: 'done', is_open: true });
    render(<AdminMockLive initialExamId="e1" embedded />);
    expect(await screen.findByRole('button', { name: 'Đóng kỳ' })).toBeTruthy();
  });

  it('reads the exam list again on "Thử lại" and never says the room list is empty after an error', async () => {
    liveApi();
    get.mockRejectedValueOnce(new Error('máy chủ bận'));
    render(<AdminMockLive initialExamId="e1" embedded />);
    expect((await screen.findByRole('alert')).textContent).toContain('máy chủ bận');
    fireEvent.click(screen.getByRole('button', { name: 'Thử lại' }));
    expect(await screen.findByText('Nguyễn An')).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
    cleanup();

    get.mockImplementation(async (path: string) => {
      if (path === '/admin/mock-exams') return { exams: [listed] };
      throw new Error('mất kết nối');
    });
    render(<AdminMockLive initialExamId="e1" embedded />);
    expect((await screen.findByRole('alert')).textContent).toContain('Không tải được phòng thi.');
    expect(screen.queryByText('Chưa có kỳ thi để hiển thị.')).toBeNull();
  });

  it('voids a sitting only with a reason, and moves focus to the field without one', async () => {
    const onConfirm = vi.fn(async () => {});
    render(<VoidSittingDialog studentName="Nguyễn An" busy={false} onCancel={vi.fn()} onConfirm={onConfirm} />);
    const dialog = screen.getByRole('dialog', { name: 'Hủy lượt thi của Nguyễn An?' });
    // The dialog takes its opening focus a moment after it shows.
    await waitFor(() => expect(dialog.contains(document.activeElement)).toBe(true));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Hủy lượt thi' }));
    const field = within(dialog).getByLabelText('Lý do hủy *');
    await waitFor(() => expect(field.getAttribute('aria-invalid')).toBe('true'));
    expect(document.activeElement).toBe(field);
    expect(onConfirm).not.toHaveBeenCalled();
    fireEvent.change(field, { target: { value: '  mở nhầm đề ' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Hủy lượt thi' }));
    await waitFor(() => expect(onConfirm).toHaveBeenCalledWith('mở nhầm đề'));
  });
});

describe('exam papers', () => {
  const progress = { active_section: 'done', sections: { listening: { submitted: 1, total: 1 }, reading: { submitted: 1, total: 1 }, writing: { submitted: 1, total: 1 } } };
  const api = (exam: Record<string, unknown>) => get.mockImplementation(async (path: string) => {
    if (path === '/admin/mock-exams') return { exams: [{ ...listed, ...exam }] };
    if (path.endsWith('/section-progress')) return progress;
    return { cohorts: [] };
  });

  it('drops the page header and the steps only inside the console frame', async () => {
    api({});
    const { unmount } = render(<AdminMockExams />);
    await screen.findByText('MOCK-01');
    expect(screen.getByRole('region', { name: 'Tổng quan quản lý đề' })).toBeTruthy();
    expect(screen.getByRole('navigation', { name: 'Quy trình vận hành đề thi' })).toBeTruthy();
    unmount();

    nav.searchParams = new URLSearchParams('embed=1');
    render(<AdminMockExams />);
    await screen.findByText('MOCK-01');
    expect(screen.queryByRole('region', { name: 'Tổng quan quản lý đề' })).toBeNull();
    expect(screen.queryByRole('navigation', { name: 'Quy trình vận hành đề thi' })).toBeNull();
    expect(screen.getAllByRole('heading', { level: 1 })).toHaveLength(1);
  });

  it('has no reopen control on a finished exam, but still closes one left open', async () => {
    api({ active_section: 'done', is_open: false });
    const { unmount } = render(<AdminMockExams />);
    expect(await screen.findByText('Kỳ thi đã kết thúc')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /^(Mở|Đóng) kỳ$/ })).toBeNull();
    unmount();

    api({ active_section: 'done', is_open: true });
    render(<AdminMockExams />);
    expect(await screen.findByRole('button', { name: 'Đóng kỳ' })).toBeTruthy();
  });

  it('shows "—" and an error with "Thử lại" when the list cannot be read', async () => {
    api({});
    const ok = get.getMockImplementation() as (path: string) => Promise<unknown>;
    let failing = true;
    get.mockImplementation(async (path: string) => {
      if (path === '/admin/mock-exams' && failing) throw new Error('máy chủ bận');
      return ok(path);
    });
    render(<AdminMockExams />);
    expect(await screen.findByRole('heading', { name: 'Không tải được danh sách đề.' })).toBeTruthy();
    const totals = screen.getByRole('region', { name: 'Tổng quan quản lý đề' });
    expect(within(totals).getAllByText('—')).toHaveLength(5);
    expect(screen.queryByText('Chưa có đề nào.')).toBeNull();
    failing = false;
    fireEvent.click(screen.getByRole('button', { name: 'Thử lại' }));
    expect(await screen.findByText('MOCK-01')).toBeTruthy();
    expect(within(totals).queryByText('—')).toBeNull();
  });
});

describe('retake dialog', () => {
  it('names the students kept on the old assignment and those not refreshed, in one lasting warning', async () => {
    const exam = { id: 'r1', code: 'RETAKE-1', title: 'Test lại', status: 'published', cohortId: null, listeningTestId: null, readingTestId: 'read-1' };
    const source = { ...exam, id: 'src', code: 'SOURCE-1' };
    get.mockImplementation(async (path: string) => (path.endsWith('/assignments') ? { assignments: [] } : {
      students: [
        { user_id: 'u1', student_name: 'Nguyễn An', skills: ['reading'] },
        { user_id: 'u2', student_name: 'Trần Bình', skills: ['reading'] },
      ],
    }));
    post.mockResolvedValue({ assigned: [], skipped: [], locked: ['u1'], refresh_failed: ['u2'] });
    render(<RetakeAssignmentDialog exam={exam} exams={[exam, source]} cohorts={[]} onClose={vi.fn()} onChanged={async () => {}} />);
    await screen.findByText('Chưa gán học viên nào.');
    fireEvent.change(screen.getByLabelText('Đề gốc'), { target: { value: 'src' } });
    await screen.findByText('Trần Bình');
    fireEvent.click(screen.getByRole('button', { name: 'Gán assignment đã chọn' }));
    const warning = await screen.findByRole('alert');
    expect(warning.textContent).toContain('Đang làm bài, giữ assignment cũ: Nguyễn An.');
    expect(warning.textContent).toContain('Không làm mới được lượt thi: Trần Bình.');
    expect(post).toHaveBeenCalledTimes(1);
  });
});

describe('corrections', () => {
  it('shows "—", not zero and not "no attempts", when the read fails; "Thử lại" reads again', async () => {
    get.mockRejectedValue(new Error('máy chủ bận'));
    render(<AdminMockCorrections />);
    expect((await screen.findByRole('alert')).textContent).toContain('máy chủ bận');
    const totals = screen.getByRole('region', { name: 'Tổng quan kết quả' });
    expect(totals.textContent).not.toContain('0');
    expect(screen.queryByText('Chưa có lượt làm câu nào trong phạm vi này.')).toBeNull();
    const before = get.mock.calls.length;
    fireEvent.click(screen.getByRole('button', { name: 'Thử lại' }));
    await waitFor(() => expect(get.mock.calls.length).toBe(before + 2));
  });
});

describe('pacing strip', () => {
  it('gives a cleared save its own marker instead of an answer bar', async () => {
    get.mockResolvedValue({
      sitting_id: 's1', exam_id: 'e1', student_name: 'Nguyễn An', exam_code: 'MOCK-01', status: 'released',
      caveats: { answered_at_is_last_touch: true, gap_is_time_since_previous_answer: true },
      sections: { listening: {
        started_at: '2026-12-23T08:00:00Z', ended_at: '2026-12-23T08:30:00Z', answered: 1, total: 40,
        timeline: [
          { q_num: 1, at: '2026-12-23T08:00:30Z', gap_seconds: 30, is_answered: true },
          { q_num: 2, at: '2026-12-23T08:01:30Z', gap_seconds: 60, is_answered: false },
        ],
        answers_in_final_minutes: 0, idle_tail_seconds: 10, worked_in_paper_order: true,
      } },
    });
    const { container } = render(<AdminMockPacing sittingId="s1" />);
    await screen.findByRole('heading', { level: 1, name: 'Nguyễn An' });
    const cleared = container.querySelectorAll('.is-cleared');
    expect(cleared).toHaveLength(1);
    expect(cleared[0].textContent).toBe('2');
  });
});
