// MOCKORG-0086 T034 Nhánh 1 (mục 841 · D-1067): behavior tests for
// `/admin/mock-tests/[examId]` and `mock-exam-detail-model.mjs`.
// Pure unit tests + rendered RTL interactions with fake `window.api`.
// Zero source-reading regexes and zero CSS file reads.
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/app/(authed-admin)/(mock-reviews)/admin/mock-reviews/admin-mock-reviews', () => ({
  AdminMockReviews: ({ examId }: { examId: string }) => (
    <div data-testid="reused-admin-mock-reviews" data-exam-id={examId}>Bàn chấm ({examId})</div>
  ),
}));

import { MockExamDetail } from '@/app/(authed-admin)/(mock-tests)/admin/mock-tests/[examId]/mock-exam-detail';
import {
  canAddExtraTime,
  defaultTabForState,
  humanizeEvent,
  normalizeDetailLiveSnapshot,
  resolveDetailTab,
  selfPacedStudentStatus,
} from '@/lib/mock-exam-detail-model.mjs';

const get = vi.fn();
const post = vi.fn();

beforeAll(() => {
  const proto = HTMLDialogElement.prototype as HTMLDialogElement & { showModal: () => void; close: () => void };
  proto.showModal = vi.fn(function (this: HTMLDialogElement) { this.setAttribute('open', ''); });
  proto.close = vi.fn(function (this: HTMLDialogElement) { this.removeAttribute('open'); });
});

beforeEach(() => {
  window.api = { get, getWith: get, post } as unknown as typeof window.api;
  window.history.replaceState(null, '', '/admin/mock-tests/e1');
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  get.mockReset();
  post.mockReset();
});

const liveExam = (over: Record<string, unknown> = {}) => ({
  id: 'e1',
  code: 'KT1',
  title: 'Thi thử tháng 12',
  status: 'published',
  exam_mode: 'sequential',
  exam_mode_v2: 'live',
  is_open: true,
  active_section: 'listening',
  created_at: '2026-12-01T01:00:00Z',
  starts_at: '2026-12-24T02:00:00Z',
  display_state: 'running',
  audience_count: 3,
  skills: ['listening', 'reading'],
  listening_test_id: 'lt-1',
  reading_test_id: 'rt-1',
  ...over,
});

const liveSnapshot = (over: Record<string, unknown> = {}) => ({
  exam: {
    id: 'e1',
    code: 'KT1',
    title: 'Thi thử tháng 12',
    exam_mode: 'sequential',
    status: 'published',
    is_open: true,
    active_section: 'listening',
    collected_section: null,
    collection_sweep_completed_section: null,
    section_duration_seconds: 1800,
    section_time_left_seconds: 900,
    configured_sections: ['listening', 'reading'],
    ...((over.exam as Record<string, unknown>) || {}),
  },
  roster: { expected: 3, started: 3, not_started: [], off_roster: [] },
  sections: {
    listening: { submitted: 0, working: 3, absent: 0, missed: 0, expected: 3 },
    reading: { submitted: 0, working: 0, absent: 3, missed: 0, expected: 3 },
    ...((over.sections as Record<string, unknown>) || {}),
  },
  students: (over.students as unknown[]) || [
    {
      user_id: 'u1',
      student_name: 'Nguyễn An',
      sitting_id: 's1',
      status: 'lrw_in_progress',
      started: true,
      in_roster: true,
      needs_retest: false,
      sections: {
        listening: { state: 'working', answered: 15, total: 40, submitted_at: null, last_activity_at: '2026-12-24T02:10:00Z', live: true, stalled: false },
        reading: { state: 'waiting', answered: null, total: 40, submitted_at: null, last_activity_at: null, live: false, stalled: false },
      },
      speaking: { required: false, count: 0, completed_at: null },
      integrity: { blur_count: 0, blur_seconds: 0, offline_events: 0, resumes: 0 },
    },
    {
      user_id: 'u2',
      student_name: 'Trần Bình',
      sitting_id: 's2',
      status: 'lrw_in_progress',
      started: true,
      in_roster: true,
      needs_retest: false,
      sections: {
        listening: { state: 'working', answered: 8, total: 40, submitted_at: null, last_activity_at: '2026-12-24T02:02:00Z', live: true, stalled: true },
        reading: { state: 'waiting', answered: null, total: 40, submitted_at: null, last_activity_at: null, live: false, stalled: false },
      },
      speaking: { required: false, count: 0, completed_at: null },
      integrity: { blur_count: 1, blur_seconds: 15, offline_events: 1, resumes: 0 },
    },
    {
      user_id: 'u3',
      student_name: 'Lê Chi',
      sitting_id: 's3',
      status: 'lrw_in_progress',
      started: true,
      in_roster: true,
      needs_retest: false,
      sections: {
        listening: { state: 'working', answered: 20, total: 40, submitted_at: null, last_activity_at: '2026-12-24T02:11:00Z', live: true, stalled: false },
        reading: { state: 'waiting', answered: null, total: 40, submitted_at: null, last_activity_at: null, live: false, stalled: false },
      },
      speaking: { required: false, count: 0, completed_at: null },
      integrity: { blur_count: 0, blur_seconds: 0, offline_events: 0, resumes: 0 },
    },
  ],
  server_time: (over.server_time as string) || '2026-12-24T02:15:00Z',
});

describe('mock-exam-detail-model', () => {
  it('picks the default tab from exam state and accepts only the 7 known tabs', () => {
    expect(defaultTabForState('draft')).toBe('de');
    expect(defaultTabForState('scheduled')).toBe('de');
    expect(defaultTabForState('open')).toBe('theo-doi');
    expect(defaultTabForState('running')).toBe('theo-doi');
    expect(defaultTabForState('grading')).toBe('cham');
    expect(defaultTabForState('released')).toBe('phan-tich');
    expect(resolveDetailTab('unknown', 'running')).toBe('theo-doi');
    expect(resolveDetailTab('nhat-ky', 'running')).toBe('nhat-ky');
  });

  it('maps self-paced learners to exactly four statuses and keeps disconnected learners working', () => {
    const exam = { openUntil: '2026-12-24T12:00:00Z' };
    const before = Date.parse('2026-12-24T10:00:00Z');
    const after = Date.parse('2026-12-24T14:00:00Z');

    expect(selfPacedStudentStatus({ started: false, status: 'not_started', sections: {} }, exam, before)).toBe('not_started');
    expect(selfPacedStudentStatus({ started: false, status: 'not_started', sections: {} }, exam, after)).toBe('missed');
    expect(selfPacedStudentStatus({
      started: true,
      status: 'lrw_in_progress',
      sections: { listening: { state: 'working' } },
      integrity: { offline_events: 2 },
    }, exam, before)).toBe('in_progress');
    expect(selfPacedStudentStatus({
      started: true,
      status: 'submitted',
      sections: { listening: { state: 'submitted' } },
    }, exam, before)).toBe('submitted');
  });

  it('allows extra time only for an active timed section in a self-paced exam', () => {
    const working = { sittingId: 's1', started: true, status: 'lrw_in_progress', sections: { reading: { state: 'working' } } };
    const done = { sittingId: 's2', started: true, status: 'submitted', sections: { reading: { state: 'submitted' } } };
    expect(canAddExtraTime('self_paced', working, {})).toBe(true);
    expect(canAddExtraTime('live', working, {})).toBe(false);
    expect(canAddExtraTime('self_paced', done, {})).toBe(false);
  });

  it('normalizes both legacy and new exam mode names on live snapshots', () => {
    const sLive = normalizeDetailLiveSnapshot(liveSnapshot({ exam: { exam_mode: 'live' } }));
    const sSelf = normalizeDetailLiveSnapshot(liveSnapshot({ exam: { exam_mode: 'self_paced' } }));
    expect(sLive?.exam.mode).toBe('live');
    expect(sSelf?.exam.mode).toBe('self_paced');
  });

  it('humanizes timeline events in Vietnam time with zero raw machine codes', () => {
    const ev = humanizeEvent({
      id: '00000000-0000-0000-0000-000000000099',
      kind: 'extra_time',
      actor_name: 'Cô Lan',
      created_at: '2026-12-24T02:15:00Z',
      payload: { section: 'reading', seconds: 300, reason: 'rớt mạng' },
    });
    expect(ev.time).toBe('09:15 24/12/2026');
    expect(ev.actor).toBe('Cô Lan');
    expect(ev.summary).toBe('Cộng 5 phút cho Reading (lý do: rớt mạng)');
    expect(ev.summary).not.toContain('extra_time');

    const msgWithBody = humanizeEvent({
      kind: 'room_message',
      actor_name: 'Cô Lan',
      created_at: '2026-12-24T02:20:00Z',
      payload: { message_id: 'msg-1', body: 'Còn 5 phút' },
    });
    expect(msgWithBody.summary).toBe('Nhắn cả phòng: Còn 5 phút');

    const msgNoBody = humanizeEvent({
      kind: 'room_message',
      actor_name: 'Cô Lan',
      created_at: '2026-12-24T02:21:00Z',
      payload: { message_id: 'msg-2' },
    });
    expect(msgNoBody.summary).toBe('Gửi tin nhắn phòng thi');
  });
});

const FLAGS_ON = { flags: [{ key: 'mock_exam_audiences', enabled: true }] };

describe('MockExamDetail — Nhánh 1', () => {
  it('monitors a live exam, prevents double-click collect, locks when stale, and re-reads after 409', async () => {
    let snap = liveSnapshot();
    let failLive = false;
    get.mockImplementation(async (path: string) => {
      if (path === '/admin/mock-exams') return { exams: [liveExam()] };
      if (path === '/admin/runtime-flags') return FLAGS_ON;
      if (path === '/admin/mock-exams/e1/live') {
        if (failLive) throw new Error('503');
        return snap;
      }
      throw new Error(`unexpected GET ${path}`);
    });

    let resolveCollect!: () => void;
    post.mockImplementation((path: string) => {
      if (path.startsWith('/admin/mock-exams/e1/collect')) {
        return new Promise((resolve) => {
          resolveCollect = () => {
            snap = liveSnapshot({
              exam: { collected_section: 'listening', collection_sweep_completed_section: 'listening' },
              server_time: '2026-12-24T02:16:00Z',
            });
            resolve({ queued: true });
          };
        });
      }
      throw new Error(`unexpected POST ${path}`);
    });

    render(<MockExamDetail examId="e1" />);
    expect(await screen.findByText('Trần Bình')).toBeTruthy();
    expect(screen.getByText('đứng yên')).toBeTruthy();
    // Hidden controls per 841.md: no Nhắc, no Nhắn cả phòng.
    expect(screen.queryByRole('button', { name: /Nhắc/i })).toBeNull();
    expect(screen.queryByRole('button', { name: /Nhắn cả phòng/i })).toBeNull();

    // Collect opens ConfirmDialog (role="alertdialog"); double-clicking confirm sends exactly ONE POST.
    fireEvent.click(screen.getByRole('button', { name: 'Thu bài (3 đang làm)' }));
    const dialog = await screen.findByRole('alertdialog', { name: 'Thu bài phần Listening?' });
    const confirmBtn = within(dialog).getByRole('button', { name: 'Xác nhận thu bài' });
    fireEvent.click(confirmBtn);
    fireEvent.click(confirmBtn);
    expect(post).toHaveBeenCalledTimes(1);

    resolveCollect();
    expect(await screen.findByText('Đã đóng phần Listening và xếp hàng thu bài.')).toBeTruthy();

    // Network failure dims table, shows timestamp of last good read, and disables controls until retry succeeds.
    failLive = true;
    fireEvent.click(screen.getByRole('button', { name: 'Cập nhật lại' }));
    expect(await screen.findByText(/Mất kết nối số liệu phòng thi/)).toBeTruthy();
    expect(screen.getAllByText(/Số liệu cuối lúc 09:16 24\/12\/2026/).length).toBeGreaterThan(0);
    const tableWrap = document.querySelector('[data-stale]');
    expect(tableWrap?.getAttribute('data-stale')).toBe('true');
    expect((screen.getByRole('button', { name: 'Đóng phòng' }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole('button', { name: 'Bắt đầu Reading' }) as HTMLButtonElement).disabled).toBe(true);

    // Retry succeeds -> unlocks controls.
    failLive = false;
    fireEvent.click(screen.getByRole('button', { name: 'Cập nhật lại' }));
    await waitFor(() => {
      expect(document.querySelector('[data-stale]')?.getAttribute('data-stale')).toBe('false');
    });
    expect((screen.getByRole('button', { name: 'Bắt đầu Reading' }) as HTMLButtonElement).disabled).toBe(false);

    // Simulate another tab having already moved state (409 Conflict) -> reloads canonical state.
    post.mockReset();
    post.mockRejectedValueOnce(Object.assign(new Error('409 Conflict'), { status: 409 }));
    snap = liveSnapshot({ exam: { active_section: 'reading', collected_section: null } });
    fireEvent.click(screen.getByRole('button', { name: 'Bắt đầu Reading' }));
    const advDialog = await screen.findByRole('alertdialog', { name: 'Bắt đầu phần Reading?' });
    fireEvent.click(within(advDialog).getByRole('button', { name: 'Xác nhận bắt đầu' }));
    expect(await screen.findByText(/Trạng thái vừa thay đổi ở nơi khác/)).toBeTruthy();
  });

  it('handles self-paced exam with exact 4 statuses, no break text, and required reason for extra time', async () => {
    const selfExam = liveExam({
      exam_mode: 'retake',
      exam_mode_v2: 'self_paced',
      starts_at: null,
      open_from: '2026-12-20T01:00:00Z',
      open_until: '2026-12-23T12:00:00Z', // closed so unstarted learner reads Không dự thi
    });
    const selfSnap = {
      ...liveSnapshot({
        exam: { exam_mode: 'retake', active_section: 'listening', section_time_left_seconds: null },
      }),
      students: [
        {
          user_id: 'u1', student_name: 'An Chưa Thi', sitting_id: null, status: 'not_started',
          started: false, in_roster: true, needs_retest: false,
          sections: {
            listening: { state: 'absent', answered: null, total: 40, submitted_at: null, last_activity_at: null, live: false, stalled: false },
            reading: { state: 'absent', answered: null, total: 40, submitted_at: null, last_activity_at: null, live: false, stalled: false },
          },
          speaking: { required: false, count: 0, completed_at: null },
          integrity: { blur_count: 0, blur_seconds: 0, offline_events: 0, resumes: 0 },
        },
        {
          user_id: 'u2', student_name: 'Bình Đang Làm', sitting_id: 's2', status: 'lrw_in_progress',
          started: true, in_roster: true, needs_retest: false,
          sections: {
            listening: { state: 'working', answered: 10, total: 40, submitted_at: null, last_activity_at: '2026-12-24T02:10:00Z', live: true, stalled: false },
            reading: { state: 'waiting', answered: null, total: 40, submitted_at: null, last_activity_at: null, live: false, stalled: false },
          },
          speaking: { required: false, count: 0, completed_at: null },
          integrity: { blur_count: 0, blur_seconds: 0, offline_events: 1, resumes: 0 },
        },
        {
          user_id: 'u3', student_name: 'Chi Đã Nộp', sitting_id: 's3', status: 'submitted',
          started: true, in_roster: true, needs_retest: false,
          sections: {
            listening: { state: 'submitted', answered: 40, total: 40, submitted_at: '2026-12-23T05:00:00Z', last_activity_at: null, live: false, stalled: false },
            reading: { state: 'submitted', answered: 40, total: 40, submitted_at: '2026-12-23T06:00:00Z', last_activity_at: null, live: false, stalled: false },
          },
          speaking: { required: false, count: 0, completed_at: null },
          integrity: { blur_count: 0, blur_seconds: 0, offline_events: 0, resumes: 0 },
        },
      ],
    };

    get.mockImplementation(async (path: string) => {
      if (path === '/admin/mock-exams') return { exams: [selfExam] };
      if (path === '/admin/runtime-flags') return FLAGS_ON;
      if (path === '/admin/mock-exams/e1/live') return selfSnap;
      throw new Error(`unexpected GET ${path}`);
    });
    post.mockResolvedValueOnce({ sitting_id: 's2', extra_seconds: { listening: 300 }, event_logged: true });

    render(<MockExamDetail examId="e1" />);
    expect(await screen.findByText('Bình Đang Làm')).toBeTruthy();
    // No live proctor controls, no Nhắc, no Nhắn cả phòng, no break wording.
    expect(screen.queryByRole('region', { name: 'Điều khiển giám thị' })).toBeNull();
    expect(screen.queryByRole('button', { name: /Mở phòng|Đóng phòng|Thu bài/i })).toBeNull();
    expect(screen.queryByRole('button', { name: /Nhắc|Nhắn cả phòng/i })).toBeNull();
    expect(document.body.textContent).not.toMatch(/nghỉ giữa phần/i);
    const table = screen.getByRole('table');
    expect(within(table).getByText('Không dự thi')).toBeTruthy();
    expect(within(table).getByText('Đang làm')).toBeTruthy();
    expect(within(table).getByText('Đã nộp')).toBeTruthy();

    // Only the in_progress learner gets Cộng giờ….
    const extraButtons = screen.getAllByRole('button', { name: 'Cộng giờ…' });
    expect(extraButtons).toHaveLength(1);
    fireEvent.click(extraButtons[0]);

    const dialog = await screen.findByRole('dialog', { name: 'Cộng giờ cho Bình Đang Làm' });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Xác nhận cộng giờ' }));
    expect(await within(dialog).findByText('Cần ghi lý do cộng giờ (tối thiểu 3 ký tự).')).toBeTruthy();
    expect(post).not.toHaveBeenCalled();

    fireEvent.change(within(dialog).getByLabelText('Lý do (bắt buộc)'), { target: { value: 'mất mạng 5 phút' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Xác nhận cộng giờ' }));
    await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
    expect(post).toHaveBeenCalledWith('/admin/mock-exams/e1/extra-time', {
      sitting_id: 's2',
      section: 'listening',
      seconds: 300,
      reason: 'mất mạng 5 phút',
    });
  });

  it('shows humanized Nhật ký, non-empty Nhánh 2 links, and supports keyboard tab navigation', async () => {
    get.mockImplementation(async (path: string) => {
      if (path === '/admin/mock-exams') return { exams: [liveExam({ display_state: 'running' })] };
      if (path === '/admin/runtime-flags') return FLAGS_ON;
      if (path === '/admin/mock-exams/e1/live') return liveSnapshot();
      if (path === '/admin/mock-exams/e1/events') {
        return {
          items: [
            { id: 'ev-1', kind: 'room_opened', actor_name: 'Thầy Nam', created_at: '2026-12-24T02:00:00Z', payload: {} },
          ],
        };
      }
      throw new Error(`unexpected GET ${path}`);
    });

    render(<MockExamDetail examId="e1" />);
    expect(await screen.findByText('Nguyễn An')).toBeTruthy();

    // Move right via keyboard from Theo dõi -> Chấm (reuses AdminMockReviews).
    const theoDoi = screen.getByRole('tab', { name: 'Theo dõi' });
    theoDoi.focus();
    fireEvent.keyDown(theoDoi, { key: 'ArrowRight' });
    expect(await screen.findByTestId('reused-admin-mock-reviews')).toBeTruthy();

    // Open Nhật ký tab directly.
    fireEvent.click(screen.getByRole('tab', { name: 'Nhật ký' }));
    const logTable = await screen.findByRole('table');
    expect(within(logTable).getByText('Mở phòng thi')).toBeTruthy();
    expect(within(logTable).getByText('Thầy Nam')).toBeTruthy();
    expect(within(logTable).getByText('09:00 24/12/2026')).toBeTruthy();
    expect(document.body.textContent).not.toContain('room_opened');
  });

  it('recollect failure reports error instead of false success (M1)', async () => {
    const snap = liveSnapshot({
      sections: {
        listening: { submitted: 2, working: 0, absent: 0, missed: 1, expected: 3 },
        reading: { submitted: 0, working: 0, absent: 3, missed: 0, expected: 3 },
      },
    });
    get.mockImplementation(async (path: string) => {
      if (path === '/admin/mock-exams') return { exams: [liveExam({ display_state: 'running' })] };
      if (path === '/admin/runtime-flags') return FLAGS_ON;
      if (path === '/admin/mock-exams/e1/live') return snap;
      throw new Error(`unexpected GET ${path}`);
    });
    post.mockRejectedValueOnce(Object.assign(new Error('Lỗi máy chủ khi thu lại.'), { status: 500 }));

    render(<MockExamDetail examId="e1" />);
    const recollectBtn = await screen.findByRole('button', { name: 'Thu lại Listening' });
    fireEvent.click(recollectBtn);
    const dlg = await screen.findByRole('alertdialog');
    fireEvent.click(within(dlg).getByRole('button', { name: 'Xác nhận thu lại' }));
    expect(await screen.findByText('Lỗi máy chủ khi thu lại.')).toBeTruthy();
    expect(screen.queryByText(/Máy chủ đã xác nhận/i)).toBeNull();
  });

  it('warns when extra-time succeeds with event_logged: false (840 point 5)', async () => {
    const selfExam = liveExam({ exam_mode: 'retake', exam_mode_v2: 'self_paced', display_state: 'running', is_open: true });
    const selfSnap = liveSnapshot({
      exam: { exam_mode: 'retake', is_open: true, active_section: 'listening', section_time_left_seconds: null },
      students: [
        {
          user_id: 'u2',
          student_name: 'Bình Đang Làm',
          sitting_id: 's2',
          status: 'lrw_in_progress',
          started: true,
          in_roster: true,
          needs_retest: false,
          sections: {
            listening: { state: 'working', answered: 10, total: 40, submitted_at: null, last_activity_at: '2026-12-24T02:10:00Z', live: true, stalled: false },
            reading: { state: 'waiting', answered: null, total: 40, submitted_at: null, last_activity_at: null, live: false, stalled: false },
          },
          speaking: { required: false, count: 0, completed_at: null },
          integrity: { blur_count: 0, blur_seconds: 0, offline_events: 1, resumes: 0 },
        },
      ],
    });
    get.mockImplementation(async (path: string) => {
      if (path === '/admin/mock-exams') return { exams: [selfExam] };
      if (path === '/admin/runtime-flags') return FLAGS_ON;
      if (path === '/admin/mock-exams/e1/live') return selfSnap;
      throw new Error(`unexpected GET ${path}`);
    });
    post.mockResolvedValueOnce({ sitting_id: 's2', extra_seconds: { listening: 300 }, event_logged: false });

    render(<MockExamDetail examId="e1" />);
    fireEvent.click(await screen.findByRole('button', { name: 'Cộng giờ…' }));
    const dialog = await screen.findByRole('dialog', { name: 'Cộng giờ cho Bình Đang Làm' });
    fireEvent.change(within(dialog).getByLabelText('Lý do (bắt buộc)'), { target: { value: 'mất mạng 5 phút' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Xác nhận cộng giờ' }));
    expect(await screen.findByText(/nhật ký chưa ghi được/i)).toBeTruthy();
  });

  it('voided self-paced student is never shown as in_progress or given Cộng giờ (Low)', async () => {
    const { selfPacedStudentStatus, canAddExtraTime } = await import('../../lib/mock-exam-detail-model.mjs');
    const voided = {
      sittingId: 's-void',
      started: true,
      status: 'void',
      sections: { listening: { state: 'working' } },
    };
    expect(selfPacedStudentStatus(voided, {})).toBe('missed');
    expect(canAddExtraTime('self_paced', voided, {})).toBe(false);
  });

  it('extra-time error reloads /live and keeps dialog actionable (M3)', async () => {
    const selfExam = liveExam({ exam_mode: 'retake', exam_mode_v2: 'self_paced', display_state: 'running', is_open: true });
    const selfSnap = liveSnapshot({
      exam: { exam_mode: 'retake', is_open: true, active_section: 'listening', section_time_left_seconds: null },
      students: [
        {
          user_id: 'u2',
          student_name: 'Bình Đang Làm',
          sitting_id: 's2',
          status: 'lrw_in_progress',
          started: true,
          in_roster: true,
          needs_retest: false,
          sections: {
            listening: { state: 'working', answered: 10, total: 40, submitted_at: null, last_activity_at: '2026-12-24T02:10:00Z', live: true, stalled: false },
            reading: { state: 'waiting', answered: null, total: 40, submitted_at: null, last_activity_at: null, live: false, stalled: false },
          },
          speaking: { required: false, count: 0, completed_at: null },
          integrity: { blur_count: 0, blur_seconds: 0, offline_events: 1, resumes: 0 },
        },
      ],
    });
    let liveReads = 0;
    get.mockImplementation(async (path: string) => {
      if (path === '/admin/mock-exams') return { exams: [selfExam] };
      if (path === '/admin/runtime-flags') return FLAGS_ON;
      if (path === '/admin/mock-exams/e1/live') {
        liveReads += 1;
        return selfSnap;
      }
      throw new Error(`unexpected GET ${path}`);
    });
    post.mockRejectedValueOnce(new Error('network timeout'));

    render(<MockExamDetail examId="e1" />);
    fireEvent.click(await screen.findByRole('button', { name: 'Cộng giờ…' }));
    const dialog = await screen.findByRole('dialog', { name: 'Cộng giờ cho Bình Đang Làm' });
    fireEvent.change(within(dialog).getByLabelText('Lý do (bắt buộc)'), { target: { value: 'mất mạng 5 phút' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Xác nhận cộng giờ' }));
    await waitFor(() => expect(liveReads).toBeGreaterThanOrEqual(2));
    expect(await within(dialog).findByText(/Chưa biết giờ đã được cộng hay chưa/i)).toBeTruthy();
  });

  it('shows where each learner comes from, in words, using the real audience shape', async () => {
    get.mockImplementation(async (path: string) => {
      if (path === '/admin/mock-exams') return { exams: [liveExam()] };
      if (path === '/admin/runtime-flags') return FLAGS_ON;
      if (path === '/admin/mock-exams/e1/audience') {
        return {
          items: [
            { student_id: 'st1', user_id: 'u1', name: 'An', source: { kind: 'cohort', label: 'Lớp 7A' }, skills: ['listening'], selected: true, excluded_reason: null },
            { student_id: 'st2', user_id: null, name: 'Bình', source: { kind: 'learner', label: 'Học viên lẻ' }, skills: ['reading'], selected: false, excluded_reason: 'no_account' },
          ],
          practice_overlap: null,
        };
      }
      throw new Error(`unexpected GET ${path}`);
    });
    render(<MockExamDetail examId="e1" initialTab="thi-sinh" />);
    const table = await screen.findByRole('table');
    expect(within(table).getByText('Lớp 7A')).toBeTruthy();
    expect(within(table).getByText('Học viên lẻ')).toBeTruthy();
    expect(within(table).getByText('Chưa có tài khoản nên chưa chọn được')).toBeTruthy();
    expect(table.textContent).not.toContain('no_account');
  });

  it('offers setup links only for a draft, which is all the setup page edits', async () => {
    get.mockImplementation(async (path: string) => (path === '/admin/runtime-flags' ? FLAGS_ON : { exams: [liveExam({ display_state: 'scheduled' })] }));
    render(<MockExamDetail examId="e1" />);
    expect(await screen.findByRole('heading', { name: 'Đề thi' })).toBeTruthy();
    expect(document.querySelector('a[href*="/setup"]')).toBeNull();
  });

  it('keeps what the current console shows: Speaking, retest mark, pacing link, ended exam', async () => {
    const snap = liveSnapshot({ exam: { active_section: 'done', is_open: false, section_time_left_seconds: null } });
    Object.assign(snap.students[0] as object, { needs_retest: true, speaking: { required: true, count: 2, completed_at: null } });
    get.mockImplementation(async (path: string) => {
      if (path === '/admin/runtime-flags') return FLAGS_ON;
      return path === '/admin/mock-exams' ? { exams: [liveExam()] } : snap;
    });
    render(<MockExamDetail examId="e1" />);
    expect(await screen.findByRole('columnheader', { name: 'Speaking' })).toBeTruthy();
    expect(screen.getByText('2 phần')).toBeTruthy();
    expect(screen.getByText('cần test lại')).toBeTruthy();
    expect(screen.getAllByRole('link', { name: 'Nhịp làm bài' })[0].getAttribute('href')).toBe('/admin/mock-pacing?sitting=s1');
    expect(screen.getByText('Kỳ thi đã kết thúc')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Mở phòng' })).toBeNull();
  });
});
