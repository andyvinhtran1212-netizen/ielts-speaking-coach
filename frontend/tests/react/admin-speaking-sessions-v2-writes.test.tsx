import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const mockState = vi.hoisted(() => ({
  search: 'session=s-p2',
  replace: vi.fn(),
}));

vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace: mockState.replace }),
  useSearchParams: () => new URLSearchParams(mockState.search),
}));

vi.mock('@/components/admin-access-gate', () => ({
  useAdminProfile: () => ({ id: 'admin-1', email: 'admin@test.local', role: 'admin' }),
}));

import { AdminSpeakingSessions } from '@/app/(authed-admin)/(speaking-sessions)/admin/speaking/sessions/admin-speaking-sessions';

function makeDetail() {
  return {
    id: 's-p2',
    user_id: 'u-1',
    user_email: 'student@test.local',
    user_lookup_failed: false,
    mode: 'test_full',
    part: 2,
    topic: 'Travel',
    status: 'completed',
    started_at: '2026-12-01T08:00:00Z',
    p1_session_id: 's-p1',
    p2_session_id: 's-p2',
    p3_session_id: 's-p3',
    questions_lookup_failed: false,
    responses_lookup_failed: false,
    full_test_siblings_lookup_failed: false,
    questions: [{ id: 'q1', question_text: 'Describe a trip', order_num: 1 }],
    responses: [
      {
        id: 'r1',
        question_id: 'q1',
        transcript: 'Sample answer',
        overall_band: 6.5,
        grading_status: 'completed',
        stt_status: 'completed',
        feedback: null,
      },
    ],
  };
}

let postWith: ReturnType<typeof vi.fn>;
let getWith: ReturnType<typeof vi.fn>;

beforeEach(() => {
  // jsdom 26 has no HTMLDialogElement.showModal/close (AdminV2Dialog uses native <dialog>).
  const proto = HTMLDialogElement.prototype as HTMLDialogElement & { showModal: () => void; close: () => void };
  proto.showModal = vi.fn(function (this: HTMLDialogElement) { this.setAttribute('open', ''); });
  proto.close = vi.fn(function (this: HTMLDialogElement) { this.removeAttribute('open'); });
  mockState.search = 'session=s-p2';
  mockState.replace.mockReset();
  getWith = vi.fn(async (path: string) => {
    if (path === '/admin/sessions/s-p2') return makeDetail();
    return [];
  });
  postWith = vi.fn(async (path: string) => {
    if (path === '/admin/responses/r1/regrade') {
      return { ok: true, response_id: 'r1', session_id: 's-p2', session_updated: true, remaining_failed: 0, re_transcribed: false };
    }
    if (path.startsWith('/admin/sessions/s-p2/regrade')) {
      return { ok: true, session_id: 's-p2', regraded: 1, skipped: 0, failed: 0, partial_failure: false };
    }
    if (path.startsWith('/admin/sessions/s-p1/rebuild-summary')) {
      return { ok: true, sessions: [{ session_id: 's-p1', ok: true }, { session_id: 's-p2', ok: true }, { session_id: 's-p3', ok: true }] };
    }
    return { ok: true, sessions: [{ session_id: 's-p2', ok: true }] };
  });
  Object.defineProperty(window, 'api', {
    configurable: true,
    writable: true,
    value: {
      get: (path: string) => getWith(path),
      getWith: (path: string) => getWith(path),
      post: (path: string, body?: unknown) => postWith(path, body),
      postWith: (path: string, body?: unknown) => postWith(path, body),
    },
  });
});

afterEach(() => {
  cleanup();
  Reflect.deleteProperty(window, 'api');
  vi.restoreAllMocks();
});

it('renders inside av2-root with one h1 and preserves exact write endpoints and payloads', async () => {
  const { container } = render(<AdminSpeakingSessions />);
  expect(container.querySelector('main.av2-root')).not.toBeNull();
  expect(screen.getAllByRole('heading', { level: 1 })).toHaveLength(1);

  const detailDialog = await screen.findByRole('dialog');
  expect(detailDialog.querySelector('.ass-detail-dialog')).not.toBeNull();

  // 1. Repair
  fireEvent.click(within(detailDialog).getByRole('button', { name: 'Repair câu lỗi' }));
  const repairConfirm = await screen.findByRole('alertdialog', { name: 'Repair các câu lỗi?' });
  fireEvent.click(within(repairConfirm).getByRole('button', { name: 'Repair session' }));
  expect(postWith).toHaveBeenCalledWith('/admin/sessions/s-p2/regrade', {});
  await screen.findByText(/Đã chấm lại 1 câu/);

  // 2. Force regrade
  const d2 = await screen.findByRole('dialog');
  fireEvent.click(within(d2).getByRole('button', { name: 'Full regrade' }));
  const forceConfirm = await screen.findByRole('alertdialog', { name: 'Full regrade toàn bộ session?' });
  fireEvent.click(within(forceConfirm).getByRole('button', { name: 'Full regrade' }));
  expect(postWith).toHaveBeenCalledWith('/admin/sessions/s-p2/regrade?force=true', {});
  await screen.findByText(/Đã chấm lại 1 câu/);

  // 3. Rebuild single
  const d3 = await screen.findByRole('dialog');
  fireEvent.click(within(d3).getByRole('button', { name: 'Tổng hợp lại' }));
  const rebuildConfirm = await screen.findByRole('alertdialog', { name: 'Tổng hợp lại band?' });
  fireEvent.click(within(rebuildConfirm).getByRole('button', { name: 'Tổng hợp lại' }));
  expect(postWith).toHaveBeenCalledWith('/admin/sessions/s-p2/rebuild-summary', {});
  await screen.findByText(/Đã tổng hợp 1 session/);

  // 4. Rebuild Full Test (P1/P2/P3 canonical query)
  const d4 = await screen.findByRole('dialog');
  fireEvent.click(within(d4).getByRole('button', { name: 'Tổng hợp Full Test' }));
  const fullConfirm = await screen.findByRole('alertdialog', { name: 'Tổng hợp lại Full Test?' });
  fireEvent.click(within(fullConfirm).getByRole('button', { name: 'Tổng hợp lại' }));
  expect(postWith).toHaveBeenCalledWith('/admin/sessions/s-p1/rebuild-summary?p2_id=s-p2&p3_id=s-p3', {});
  await screen.findByText(/Đã tổng hợp 3 session/);

  // 5. Response regrade
  const d5 = await screen.findByRole('dialog');
  fireEvent.click(within(d5).getByRole('button', { name: 'Chấm lại câu này' }));
  const respConfirm = await screen.findByRole('alertdialog', { name: 'Chấm lại câu trả lời?' });
  fireEvent.click(within(respConfirm).getByRole('button', { name: 'Chấm lại câu' }));
  expect(postWith).toHaveBeenCalledWith('/admin/responses/r1/regrade', {});
  await screen.findByText(/Đã chấm lại câu\./);

  expect(postWith).toHaveBeenCalledTimes(5);
});

it('keeps error banner visible with no auto-dismiss timer until the next action', async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  try {
    postWith.mockRejectedValueOnce(new Error('máy chủ bận'));
    render(<AdminSpeakingSessions />);

    const detailDialog = await screen.findByRole('dialog');
    fireEvent.click(within(detailDialog).getByRole('button', { name: 'Repair câu lỗi' }));
    const confirm = await screen.findByRole('alertdialog', { name: 'Repair các câu lỗi?' });
    fireEvent.click(within(confirm).getByRole('button', { name: 'Repair session' }));

    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('Không hoàn tất thao tác: máy chủ bận');

    await vi.advanceTimersByTimeAsync(10_000);
    expect(screen.getByRole('alert').textContent).toContain('Không hoàn tất thao tác: máy chủ bận');
  } finally {
    vi.useRealTimers();
  }
});
