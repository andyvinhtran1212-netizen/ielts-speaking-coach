// G02-T03 (H90): learner-facing screens say "giáo viên", not "giảng viên".
// These replace the old regexes that read the TSX source; they render the
// screens and check what the learner actually sees.
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { MyClassWorkspace } from '@/app/(authed-my-class)/course/assigned/my-class-workspace';
import { WritingShell } from '@/app/(authed-writing)/writing/dashboard/page-shell';
import {
  WritingBehavior,
  createModalState,
  createPageState,
  submitFromModal,
} from '@/app/(authed-writing)/writing/dashboard/writing-behavior';

const auth = vi.hoisted(() => ({ status: 'signed-in', user: { id: 'learner-1' } }));
vi.mock('@/lib/auth/auth-provider', () => ({ useAuth: () => auth }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }));

const CLASS = { id: 'c1', name: 'Lớp 1', description: null, course: null };

function mount(assignments: unknown[], progress: Record<string, unknown>) {
  const body = { has_class: true, class: CLASS, classes: [CLASS], assignments, lessons: [], progress, degraded: [] };
  const get = vi.fn(async () => body);
  Object.defineProperty(window, 'api', { configurable: true, value: { get, getWith: get } });
  return render(<MyClassWorkspace />);
}

beforeEach(() => {
  Object.defineProperty(window, 'showToast', { configurable: true, value: vi.fn() });
  vi.stubGlobal('ResizeObserver', class {
    observe() {}
    unobserve() {}
    disconnect() {}
  });
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  delete (window as any).api;
  delete (window as any).WritingSubmitReceipt;
});

it('overdue task with no action tells the learner to contact their "giáo viên"', async () => {
  const overdue = {
    item_id: 'i1', state: 'assigned', submitted_at: null, score: null, passed_at: null,
    course_action: null, is_late: false, is_missing: true, writing_expected: null,
    assignment: { id: 'a1', cohort_id: 'c1', cohort_name: 'Lớp 1', title: 'Bài quá hạn',
      skill: 'speaking', due_at: '2020-01-01T00:00:00Z', instructions: null, content_config: {} },
  };
  mount([overdue], { total: 1, submitted: 0, todo: 0, missing: 1, late: 0, on_time_pct: null });
  const note = await screen.findByText(/Hạn nộp đã đóng\./);
  expect(note.textContent).toBe('Hạn nộp đã đóng. Liên hệ giáo viên nếu bạn cần được mở lại bài.');
});

it('class with no tasks yet says "giáo viên" will assign them', async () => {
  mount([], { total: 0, submitted: 0, todo: 0, missing: 0, late: 0, on_time_pct: null });
  await waitFor(() => expect(screen.getByText(/Chưa có bài tập nào/)).toBeTruthy());
  expect(screen.getByText('Chưa có bài tập nào. Khi giáo viên giao bài, bài sẽ hiện ở đây.')).toBeTruthy();
  expect(document.body.textContent).not.toMatch(/giảng viên/i);
});

it('empty class workspace offers Practice and Library links instead of a dead end (K-D52-S034)', async () => {
  const get = vi.fn(async () => ({ has_class: false }));
  Object.defineProperty(window, 'api', { configurable: true, value: { get, getWith: get } });
  render(<MyClassWorkspace />);
  expect(await screen.findByText(/Bạn chưa được xếp vào lớp nào\./)).toBeTruthy();
  expect(screen.getByRole('link', { name: 'Luyện tập' }).getAttribute('href')).toBe('/speaking');
  expect(screen.getByRole('link', { name: 'Thư viện' }).getAttribute('href')).toBe('/library');
  expect(screen.getByRole('link', { name: 'Nhập mã kích hoạt' }).getAttribute('href')).toBe('/activate');
});

it('Writing assignments inbox empty hint says "giáo viên"', () => {
  render(<WritingShell />);
  expect(screen.getByText('Khi giáo viên giao đề, bạn sẽ thấy ở đây.')).toBeTruthy();
});

it('Writing dashboard failed essay pill and submit notices say "giáo viên", never "giảng viên"', async () => {
  const get = vi.fn(async (path: string) => {
    if (path.includes('/my-essays')) {
      return {
        essays: [{ id: 'e-fail', status: 'failed', is_flagged: false, task_type: 'task2', prompt_title: 'Bài lỗi' }],
      };
    }
    if (path.includes('/permissions')) return { has_permission: true };
    return { assignments: [], prompts: [] };
  });
  Object.defineProperty(window, 'api', { configurable: true, writable: true, value: { get, getWith: get } });
  Object.defineProperty(window, 'WritingSubmitReceipt', {
    configurable: true,
    writable: true,
    value: {
      begin: (_acc: string, _asg: string, essayText: string) => ({
        account: 'learner-1',
        assignmentId: 'a-1',
        essayText,
        requestId: '11111111-1111-4111-8111-111111111111',
      }),
      normalizeAck: (raw: any, assignmentId: string) => (
        raw?.assignment_id === assignmentId
          ? { isFlagged: raw.is_flagged === true, message: raw.message || '' }
          : null
      ),
      remove: vi.fn(),
      read: () => null,
      list: () => [],
    },
  });

  render(<div><WritingShell /><WritingBehavior /></div>);

  expect(await screen.findByText('Chưa chấm được')).toBeTruthy();
  expect(screen.getByText('Lần chấm này bị lỗi, không phải do bài của bạn. Hãy nhắn giáo viên của bạn để được chấm lại.')).toBeTruthy();
  expect(document.body.textContent).not.toMatch(/giảng viên/i);

  cleanup();
  vi.spyOn(window, 'confirm').mockReturnValue(true);

  const submitCase = async (isFlagged: boolean) => {
    render(<div>
      <div id="writing-submit-notice" className="hidden" />
      <textarea id="modal-essay-textarea" aria-label="Bài viết" defaultValue="Sample essay response." />
      <button id="modal-btn-submit">Nộp bài</button>
      <button id="modal-btn-save">Lưu nháp</button>
      <section><div id="assignments-list" /></section>
      <div id="essays-list" />
    </div>);
    const ms = createModalState(createPageState());
    ms.accountId = 'learner-1';
    ms.assignmentId = 'a-1';
    ms.workspaceReady = true;
    (window as any).api = {
      postWith: vi.fn(async () => ({
        essay_id: 'e-1',
        assignment_id: 'a-1',
        status: isFlagged ? 'flagged' : 'submitted',
        is_flagged: isFlagged,
        message: isFlagged ? 'Bài đã nộp nhưng không được chấm.' : '',
      })),
      get: vi.fn(async () => ({ assignments: [], essays: [] })),
      getWith: vi.fn(async () => ({ assignments: [], essays: [] })),
    };
    (window as any).WritingSubmitReceipt = {
      read: () => null,
      begin: (_acc: string, _asg: string, essayText: string) => ({
        account: 'learner-1',
        assignmentId: 'a-1',
        essayText,
        requestId: '11111111-1111-4111-8111-111111111111',
      }),
      normalizeAck: (raw: any, assignmentId: string) => (
        raw?.assignment_id === assignmentId
          ? { isFlagged: raw.is_flagged === true, message: raw.message || '' }
          : null
      ),
      remove: vi.fn(),
    };
    await submitFromModal(ms, false);
  };

  await submitCase(false);
  expect(screen.getByText('Đã gửi bài thành công! Giáo viên sẽ duyệt và trả bài trong 24–48 tiếng.')).toBeTruthy();
  expect(document.body.textContent).not.toMatch(/giảng viên/i);
  cleanup();

  await submitCase(true);
  expect(screen.getByText('Bài đã nộp nhưng không được chấm. Nếu bạn nghĩ đây là lỗi, vui lòng liên hệ giáo viên.')).toBeTruthy();
  expect(document.body.textContent).not.toMatch(/giảng viên/i);
});
