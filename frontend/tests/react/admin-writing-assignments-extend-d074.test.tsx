import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { AdminWritingAssignments } from '@/app/(authed-admin-writing-assignments)/admin/writing/assignments/admin-writing-assignments';
import * as browserApi from '@/lib/browser-api';
import type { components } from '@/types/api';

type AssignmentUpdate = components['schemas']['AssignmentUpdate'];

const routerReplace = vi.fn();

vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace: routerReplace }),
  useSearchParams: () => new URLSearchParams(),
}));

vi.mock('@/components/admin-access-gate', () => ({
  useAdminProfile: () => ({ id: 'admin-1', email: 'admin@averlearning.test' }),
}));

beforeAll(() => {
  const proto = HTMLDialogElement.prototype as HTMLDialogElement & { showModal: () => void; close: () => void };
  proto.showModal = vi.fn(function (this: HTMLDialogElement) { this.setAttribute('open', ''); });
  proto.close = vi.fn(function (this: HTMLDialogElement) { this.removeAttribute('open'); });
});

type RawRow = {
  id: string;
  prompt_id: string;
  student_id: string;
  status: 'pending' | 'in_progress' | 'submitted' | 'graded' | 'delivered';
  assignment_group_id: string | null;
  cohort_id: string | null;
  name: string | null;
  deadline: string | null;
  created_at: string;
  started_at: string | null;
  essay_id: string | null;
  writing_prompts: { title: string; task_type: string; difficulty: string | null };
  students: { full_name: string; student_code: string };
};

const BASE_ROWS: RawRow[] = [
  {
    id: 'assign-pending-cohort',
    prompt_id: 'prompt-1',
    student_id: 'student-1',
    status: 'pending',
    assignment_group_id: 'grp-1',
    cohort_id: 'cohort-1',
    name: 'Lượt giao lớp',
    deadline: '2026-10-27T16:00:00Z',
    created_at: '2026-10-20T09:00:00Z',
    started_at: null,
    essay_id: null,
    writing_prompts: { title: 'Task 2 Urbanisation', task_type: 'task2', difficulty: 'Band 7' },
    students: { full_name: 'Nguyễn Minh Anh', student_code: 'HS-101' },
  },
  {
    id: 'assign-in-progress-solo',
    prompt_id: 'prompt-2',
    student_id: 'student-2',
    status: 'in_progress',
    assignment_group_id: 'grp-2',
    cohort_id: null,
    name: 'Lượt giao cá nhân',
    deadline: null,
    created_at: '2026-10-21T09:00:00Z',
    started_at: '2026-10-21T10:00:00Z',
    essay_id: null,
    writing_prompts: { title: 'Task 1 Line Graph', task_type: 'task1_academic', difficulty: 'Band 6.5' },
    students: { full_name: 'Trần Quốc Bảo', student_code: 'HS-102' },
  },
  {
    id: 'assign-submitted',
    prompt_id: 'prompt-3',
    student_id: 'student-3',
    status: 'submitted',
    assignment_group_id: 'grp-3',
    cohort_id: null,
    name: 'Lượt đã nộp',
    deadline: '2026-10-27T16:00:00Z',
    created_at: '2026-10-22T09:00:00Z',
    started_at: '2026-10-22T10:00:00Z',
    essay_id: 'essay-3',
    writing_prompts: { title: 'Task 2 Climate Change', task_type: 'task2', difficulty: 'Band 7' },
    students: { full_name: 'Lê Thu Hà', student_code: 'HS-103' },
  },
];

function setupApi({ rows = BASE_ROWS, patchImpl }: { rows?: RawRow[]; patchImpl?: ReturnType<typeof vi.fn> } = {}) {
  const get = vi.fn(async (path: string) => {
    if (path.startsWith('/admin/writing/assignments')) return { assignments: rows, capped: false };
    if (path.startsWith('/admin/writing/prompts')) return [];
    if (path.startsWith('/admin/writing/cohorts')) return [];
    if (path.startsWith('/admin/students')) return [];
    throw new Error(`Unexpected GET ${path}`);
  });
  const patch = patchImpl ?? vi.fn().mockResolvedValue({ id: 'assign-pending-cohort' });
  const del = vi.fn().mockResolvedValue({ ok: true });
  const post = vi.fn().mockResolvedValue({});
  Object.defineProperty(window, 'api', { configurable: true, value: { get, patch, delete: del, post } });
  return { get, patch, del, post };
}

function rowContainerFor(studentName: string): HTMLElement {
  const node = Array.from(document.querySelectorAll('.awa-row')).find((el) => el.textContent?.includes(studentName));
  if (!node) throw new Error(`Missing .awa-row for ${studentName}`);
  return node as HTMLElement;
}

beforeEach(() => {
  sessionStorage.clear();
  routerReplace.mockReset();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('D-074 — AdminWritingAssignments Đổi hạn flow', () => {
  it('renders Đổi hạn only on pending and in_progress rows while preserving Xóa on unstarted pending', async () => {
    setupApi();
    render(<AdminWritingAssignments />);

    await screen.findByText('Nguyễn Minh Anh');

    const pendingRow = rowContainerFor('Nguyễn Minh Anh');
    expect(within(pendingRow).getByRole('button', { name: 'Đổi hạn' })).toBeTruthy();
    expect(within(pendingRow).getByRole('button', { name: /Xóa bài giao/i })).toBeTruthy();

    const inProgressRow = rowContainerFor('Trần Quốc Bảo');
    expect(within(inProgressRow).getByRole('button', { name: 'Đổi hạn' })).toBeTruthy();
    expect(within(inProgressRow).queryByRole('button', { name: /Xóa/i })).toBeNull();

    const submittedRow = rowContainerFor('Lê Thu Hà');
    expect(within(submittedRow).queryByRole('button', { name: 'Đổi hạn' })).toBeNull();
    expect(within(submittedRow).getByRole('link', { name: 'Mở bài ↗' })).toBeTruthy();
  });

  it('shows VN-time inputs, cohort warning only when cohort_id != null, saves new deadline and reloads canonical list', async () => {
    let listRows = BASE_ROWS;
    const patch = vi.fn(async () => {
      listRows = listRows.map((item) => item.id === 'assign-pending-cohort' ? { ...item, deadline: '2026-11-05T20:30:00+07:00' } : item);
      return { id: 'assign-pending-cohort' };
    });
    const get = vi.fn(async (path: string) => {
      if (path.startsWith('/admin/writing/assignments')) return { assignments: listRows, capped: false };
      return [];
    });
    Object.defineProperty(window, 'api', { configurable: true, value: { get, patch, delete: vi.fn(), post: vi.fn() } });

    const patchAdapterSpy = vi.spyOn(browserApi, 'patchBrowserJsonAt');
    render(<AdminWritingAssignments />);
    await screen.findByText('Nguyễn Minh Anh');

    // Open individual assignment (no cohort_id) first -> no cohort warning, default 19:00
    fireEvent.click(within(rowContainerFor('Trần Quốc Bảo')).getByRole('button', { name: 'Đổi hạn' }));
    const soloDialog = screen.getByRole('dialog');
    expect(within(soloDialog).queryByText(/Gia hạn riêng cho học viên này/)).toBeNull();
    expect((within(soloDialog).getByLabelText('Ngày hạn mới') as HTMLInputElement).value).toBe('');
    expect((within(soloDialog).getByLabelText('Giờ hạn mới') as HTMLInputElement).value).toBe('19:00');
    fireEvent.click(within(soloDialog).getByRole('button', { name: 'Hủy' }));

    // Open cohort assignment -> prefilled VN 2026-10-27 23:00 + cohort warning visible
    fireEvent.click(within(rowContainerFor('Nguyễn Minh Anh')).getByRole('button', { name: 'Đổi hạn' }));
    const dialog = screen.getByRole('dialog');
    expect(within(dialog).getByText('Gia hạn riêng cho học viên này; các bạn khác trong lớp giữ hạn cũ.')).toBeTruthy();

    const dateInput = within(dialog).getByLabelText('Ngày hạn mới') as HTMLInputElement;
    const timeInput = within(dialog).getByLabelText('Giờ hạn mới') as HTMLInputElement;
    expect(dateInput.value).toBe('2026-10-27');
    expect(timeInput.value).toBe('23:00');

    const expectedUpdate = { deadline: '2026-11-05T20:30:00+07:00' } satisfies AssignmentUpdate;
    fireEvent.change(dateInput, { target: { value: '2026-11-05' } });
    fireEvent.change(timeInput, { target: { value: '20:30' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Lưu hạn mới' }));

    await waitFor(() => {
      expect(patchAdapterSpy).toHaveBeenCalledWith(
        '/admin/writing/assignments/{assignment_id}',
        '/admin/writing/assignments/assign-pending-cohort',
        expectedUpdate,
      );
      expect(patch).toHaveBeenCalledWith('/admin/writing/assignments/assign-pending-cohort', expectedUpdate);
    });
    expect(await screen.findByText('Đã đổi hạn')).toBeTruthy();
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(within(rowContainerFor('Nguyễn Minh Anh')).getByText(/05\/11\/2026 20:30/)).toBeTruthy();
  });

  it('sends { deadline: null } via patchBrowserJsonAt on Bỏ hạn and shows Đã đổi hạn', async () => {
    const { patch } = setupApi();
    const patchAdapterSpy = vi.spyOn(browserApi, 'patchBrowserJsonAt');
    const expectedClear = { deadline: null } satisfies AssignmentUpdate;
    render(<AdminWritingAssignments />);
    await screen.findByText('Nguyễn Minh Anh');

    fireEvent.click(within(rowContainerFor('Nguyễn Minh Anh')).getByRole('button', { name: 'Đổi hạn' }));
    const dialog = screen.getByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Bỏ hạn' }));

    await waitFor(() => {
      expect(patchAdapterSpy).toHaveBeenCalledWith(
        '/admin/writing/assignments/{assignment_id}',
        '/admin/writing/assignments/assign-pending-cohort',
        expectedClear,
      );
      expect(patch).toHaveBeenCalledWith('/admin/writing/assignments/assign-pending-cohort', expectedClear);
    });
    expect(await screen.findByText('Đã đổi hạn')).toBeTruthy();
  });

  it('preserves chosen date/time and shows inline error without changing list when PATCH returns 409 or 500', async () => {
    const patch = vi.fn().mockRejectedValue(Object.assign(new Error('Bài đã nộp, không đổi hạn'), { status: 409 }));
    const { get } = setupApi({ patchImpl: patch });
    render(<AdminWritingAssignments />);
    await screen.findByText('Nguyễn Minh Anh');

    const initialListGetCount = get.mock.calls.filter(([p]) => String(p).startsWith('/admin/writing/assignments')).length;

    fireEvent.click(within(rowContainerFor('Nguyễn Minh Anh')).getByRole('button', { name: 'Đổi hạn' }));
    const dialog = screen.getByRole('dialog');
    const dateInput = within(dialog).getByLabelText('Ngày hạn mới') as HTMLInputElement;
    const timeInput = within(dialog).getByLabelText('Giờ hạn mới') as HTMLInputElement;

    fireEvent.change(dateInput, { target: { value: '2026-12-01' } });
    fireEvent.change(timeInput, { target: { value: '21:45' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Lưu hạn mới' }));

    await within(dialog).findByText('Bài đã nộp, không đổi hạn');
    expect(dateInput.value).toBe('2026-12-01');
    expect(timeInput.value).toBe('21:45');
    expect(screen.getByRole('dialog')).toBeTruthy();
    expect(within(rowContainerFor('Nguyễn Minh Anh')).getByText(/27\/10\/2026 23:00/)).toBeTruthy();
    expect(get.mock.calls.filter(([p]) => String(p).startsWith('/admin/writing/assignments')).length).toBe(initialListGetCount);

    patch.mockRejectedValueOnce(Object.assign(new Error('Máy chủ lỗi tạm thời'), { status: 500 }));
    fireEvent.change(dateInput, { target: { value: '2026-12-03' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Lưu hạn mới' }));
    expect(await within(dialog).findByText('Máy chủ lỗi tạm thời')).toBeTruthy();
    expect(dateInput.value).toBe('2026-12-03');
    expect(timeInput.value).toBe('21:45');
  });
});
