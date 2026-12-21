import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/components/admin-access-gate', () => ({
  useAdminProfile: () => ({ id: 'admin-arc-1', email: 'admin@test.local', role: 'admin' }),
}));

import { AdminClassesDirectory } from '@/app/(authed-admin)/(classes)/admin/classes/admin-classes-directory';

const ACTIVE_COHORT = {
  id: 'co-active',
  name: 'IELTS Nền Tảng',
  description: null,
  code_prefix: 'NT1',
  course_id: null,
  course: null,
  is_active: true,
  member_count: 5,
  unactivated_count: 1,
  created_at: '2026-08-01T00:00:00Z',
};

const ARCHIVED_COHORT = {
  ...ACTIVE_COHORT,
  id: 'co-archived',
  name: 'IELTS Đã Lưu',
  is_active: false,
};

function installApi({
  cohorts = [ACTIVE_COHORT],
  getPreview,
  patchImpl,
}: {
  cohorts?: typeof ACTIVE_COHORT[];
  getPreview: (path: string, opts?: { signal?: AbortSignal }) => Promise<unknown>;
  patchImpl?: (path: string, body: unknown) => Promise<unknown>;
}) {
  const getWith = vi.fn(async (path: string, _query?: unknown, opts?: { signal?: AbortSignal }) => {
    if (path.startsWith('/admin/cohorts/') && path.endsWith('/archive-preview')) {
      return getPreview(path, opts);
    }
    if (path.startsWith('/admin/cohorts')) {
      return { cohorts, rollup_failed: false, course_lookup_failed: false };
    }
    if (path.startsWith('/admin/courses')) {
      return { courses: [] };
    }
    throw new Error(`Unexpected GET ${path}`);
  });
  const patch = vi.fn(patchImpl ?? (async () => ({ ok: true })));
  Object.defineProperty(window, 'api', { configurable: true, value: { getWith, patch } });
  return { getWith, patch };
}

afterEach(() => {
  cleanup();
  delete (window as { api?: unknown }).api;
  vi.restoreAllMocks();
});

describe('#429 ADMIN-CLASS-ARCHIVE-PREVIEW-1 — archive/restore dialog behavior', () => {
  it('locks submit while counting, renders only >0 impact lines with D3=a & temporary code copy, trims reason, and reloads list after PATCH', async () => {
    let resolvePreview!: (value: unknown) => void;
    const { getWith, patch } = installApi({
      getPreview: () => new Promise((resolve) => { resolvePreview = resolve; }),
    });

    render(<AdminClassesDirectory />);
    const row = (await screen.findByText('IELTS Nền Tảng')).closest('tr')!;
    fireEvent.click(within(row).getByRole('button', { name: 'Lưu trữ' }));

    const dialog = screen.getByRole('dialog');
    expect(within(dialog).getByText('Đang đếm…')).toBeTruthy();
    const confirmBtn = within(dialog).getByRole('button', { name: 'Lưu trữ' }) as HTMLButtonElement;
    expect(confirmBtn.disabled).toBe(true);

    resolvePreview({
      cohort_id: 'co-active',
      counts: { active_members: 5, open_writing_gives: 2, open_class_items: 0, unused_class_codes: 3 },
    });

    expect(await within(dialog).findByText('5 học viên đang học sẽ không thấy lớp.')).toBeTruthy();
    expect(within(dialog).getByText('2 bài Writing đang mở sẽ ngừng nhận bài (bài viết tính giờ đang làm dở vẫn nộp được).')).toBeTruthy();
    expect(within(dialog).getByText('3 mã lớp chưa dùng sẽ tạm không kích hoạt được (người nhập chỉ thấy báo mã không hợp lệ); khôi phục lớp thì dùng lại được.')).toBeTruthy();
    expect(within(dialog).queryByText(/bài lớp đang mở/)).toBeNull();
    expect(confirmBtn.disabled).toBe(false);

    const cohortsReadsBefore = getWith.mock.calls.filter(([path]) => path === '/admin/cohorts?with_rollup=true').length;
    fireEvent.change(within(dialog).getByLabelText(/^Lý do \(tùy chọn\)/), { target: { value: '  Kết thúc khoá học  ' } });
    fireEvent.click(confirmBtn);

    expect(await screen.findByText('Đã lưu trữ lớp.')).toBeTruthy();
    expect(patch).toHaveBeenCalledWith('/admin/cohorts/co-active', {
      is_active: false,
      archive_reason: 'Kết thúc khoá học',
    });
    const cohortsReadsAfter = getWith.mock.calls.filter(([path]) => path === '/admin/cohorts?with_rollup=true').length;
    expect(cohortsReadsAfter).toBe(cohortsReadsBefore + 1);
  });

  it('shows empty-impact message when all 4 counts are 0 and sends archive_reason: null for blank input', async () => {
    const { patch } = installApi({
      getPreview: async () => ({
        cohort_id: 'co-active',
        counts: { active_members: 0, open_writing_gives: 0, open_class_items: 0, unused_class_codes: 0 },
      }),
    });

    render(<AdminClassesDirectory />);
    const row = (await screen.findByText('IELTS Nền Tảng')).closest('tr')!;
    fireEvent.click(within(row).getByRole('button', { name: 'Lưu trữ' }));

    const dialog = screen.getByRole('dialog');
    expect(await within(dialog).findByText('Lớp không còn học viên hay bài đang mở.')).toBeTruthy();
    fireEvent.change(within(dialog).getByLabelText(/^Lý do \(tùy chọn\)/), { target: { value: '   ' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Lưu trữ' }));

    expect(await screen.findByText('Đã lưu trữ lớp.')).toBeTruthy();
    expect(patch).toHaveBeenCalledWith('/admin/cohorts/co-active', {
      is_active: false,
      archive_reason: null,
    });
  });

  it('aborts in-flight preview request when dialog closes', async () => {
    let capturedSignal: AbortSignal | undefined;
    let resolvePreview!: (value: unknown) => void;
    installApi({
      getPreview: (_path, opts) => {
        capturedSignal = opts?.signal;
        return new Promise((resolve) => { resolvePreview = resolve; });
      },
    });

    render(<AdminClassesDirectory />);
    const row = (await screen.findByText('IELTS Nền Tảng')).closest('tr')!;
    fireEvent.click(within(row).getByRole('button', { name: 'Lưu trữ' }));
    expect(capturedSignal?.aborted).toBe(false);

    const dialog = screen.getByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Hủy' }));
    expect(capturedSignal?.aborted).toBe(true);
    expect(screen.queryByRole('dialog')).toBeNull();

    await act(async () => {
      resolvePreview({
        cohort_id: 'co-active',
        counts: { active_members: 1, open_writing_gives: 0, open_class_items: 0, unused_class_codes: 0 },
      });
      await Promise.resolve();
    });
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('aborts in-flight preview request on unmount without warnings (C4)', async () => {
    let capturedSignal: AbortSignal | undefined;
    let resolvePreview!: (value: unknown) => void;
    installApi({
      getPreview: (_path, opts) => {
        capturedSignal = opts?.signal;
        return new Promise((resolve) => { resolvePreview = resolve; });
      },
    });
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    const view = render(<AdminClassesDirectory />);
    const row = (await screen.findByText('IELTS Nền Tảng')).closest('tr')!;
    fireEvent.click(within(row).getByRole('button', { name: 'Lưu trữ' }));
    expect(capturedSignal?.aborted).toBe(false);

    view.unmount();
    expect(capturedSignal?.aborted).toBe(true);

    await act(async () => {
      resolvePreview({
        cohort_id: 'co-active',
        counts: { active_members: 1, open_writing_gives: 0, open_class_items: 0, unused_class_codes: 0 },
      });
      await Promise.resolve();
    });
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it('allows deliberate "Vẫn lưu trữ" with warning above buttons on 5xx, and retry recovers counts', async () => {
    let attempt = 0;
    installApi({
      getPreview: async () => {
        attempt += 1;
        if (attempt === 1) throw Object.assign(new Error('503'), { status: 503 });
        return {
          cohort_id: 'co-active',
          counts: { active_members: 2, open_writing_gives: 0, open_class_items: 0, unused_class_codes: 0 },
        };
      },
    });

    render(<AdminClassesDirectory />);
    const row = (await screen.findByText('IELTS Nền Tảng')).closest('tr')!;
    fireEvent.click(within(row).getByRole('button', { name: 'Lưu trữ' }));

    const dialog = screen.getByRole('dialog');
    const warning = await within(dialog).findByText(/Chưa đếm được số học viên và bài đang mở/);
    expect(warning).toBeTruthy();
    expect(within(dialog).getByRole('button', { name: 'Vẫn lưu trữ' })).toBeTruthy();

    fireEvent.click(within(dialog).getByRole('button', { name: 'Thử lại' }));
    expect(await within(dialog).findByText('2 học viên đang học sẽ không thấy lớp.')).toBeTruthy();
    expect(within(dialog).getByRole('button', { name: 'Lưu trữ' })).toBeTruthy();
    expect(within(dialog).queryByRole('button', { name: 'Vẫn lưu trữ' })).toBeNull();
  });

  it('allows "Vẫn lưu trữ" on network error and when counts payload misses a required key (C2)', async () => {
    const api = installApi({
      getPreview: async () => { throw new TypeError('Failed to fetch'); },
    });

    render(<AdminClassesDirectory />);
    const row = (await screen.findByText('IELTS Nền Tảng')).closest('tr')!;
    fireEvent.click(within(row).getByRole('button', { name: 'Lưu trữ' }));

    const dialog = screen.getByRole('dialog');
    expect(await within(dialog).findByText(/Chưa đếm được số học viên và bài đang mở/)).toBeTruthy();
    expect(within(dialog).getByRole('button', { name: 'Vẫn lưu trữ' })).toBeTruthy();

    api.getWith.mockImplementation(async (path: string) => {
      if (path.endsWith('/archive-preview')) {
        return { cohort_id: 'co-active', counts: { active_members: 1, open_writing_gives: 0, open_class_items: 0 } };
      }
      if (path.startsWith('/admin/cohorts')) return { cohorts: [ACTIVE_COHORT], rollup_failed: false, course_lookup_failed: false };
      return { courses: [] };
    });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Thử lại' }));
    expect(await within(dialog).findByText(/Chưa đếm được số học viên và bài đang mở/)).toBeTruthy();
    expect(within(dialog).getByRole('button', { name: 'Vẫn lưu trữ' })).toBeTruthy();
    expect(within(dialog).queryByText(/1 học viên/)).toBeNull();
  });

  it('shows "Không tìm thấy lớp." with no archive button on 404, and no "Vẫn lưu trữ" on 403', async () => {
    let statusCode = 404;
    installApi({
      getPreview: async () => { throw Object.assign(new Error(statusCode === 404 ? 'Not found' : 'Forbidden'), { status: statusCode }); },
    });

    render(<AdminClassesDirectory />);
    const row = (await screen.findByText('IELTS Nền Tảng')).closest('tr')!;
    fireEvent.click(within(row).getByRole('button', { name: 'Lưu trữ' }));

    const dialog404 = screen.getByRole('dialog');
    expect(await within(dialog404).findByText('Không tìm thấy lớp.')).toBeTruthy();
    expect(within(dialog404).queryByRole('button', { name: 'Lưu trữ' })).toBeNull();
    expect(within(dialog404).queryByRole('button', { name: 'Vẫn lưu trữ' })).toBeNull();
    expect(within(dialog404).queryByRole('button', { name: 'Thử lại' })).toBeNull();

    fireEvent.click(within(dialog404).getByText('Đóng'));
    statusCode = 403;
    fireEvent.click(within(row).getByRole('button', { name: 'Lưu trữ' }));
    const dialog403 = screen.getByRole('dialog');
    expect(await within(dialog403).findByText('Forbidden')).toBeTruthy();
    expect(within(dialog403).queryByRole('button', { name: 'Vẫn lưu trữ' })).toBeNull();
    expect(within(dialog403).queryByRole('button', { name: 'Lưu trữ' })).toBeNull();
  });

  it('blocks reasons >500 trimmed chars on client and keeps dialog open with text on server 422', async () => {
    const { patch } = installApi({
      getPreview: async () => ({
        cohort_id: 'co-active',
        counts: { active_members: 0, open_writing_gives: 0, open_class_items: 0, unused_class_codes: 0 },
      }),
      patchImpl: async () => { throw Object.assign(new Error('Lý do lưu trữ tối đa 500 ký tự'), { status: 422 }); },
    });

    render(<AdminClassesDirectory />);
    const row = (await screen.findByText('IELTS Nền Tảng')).closest('tr')!;
    fireEvent.click(within(row).getByRole('button', { name: 'Lưu trữ' }));

    const dialog = screen.getByRole('dialog');
    await within(dialog).findByText('Lớp không còn học viên hay bài đang mở.');
    const textarea = within(dialog).getByLabelText(/^Lý do \(tùy chọn\)/) as HTMLTextAreaElement;
    const submitBtn = within(dialog).getByRole('button', { name: 'Lưu trữ' }) as HTMLButtonElement;

    fireEvent.change(textarea, { target: { value: `  ${'a'.repeat(501)}  ` } });
    expect(within(dialog).getByText('501/500 ký tự (tính sau khi bỏ khoảng trắng đầu/cuối).')).toBeTruthy();
    expect(submitBtn.disabled).toBe(true);
    expect(within(dialog).getByText('Lý do lưu trữ tối đa 500 ký tự.')).toBeTruthy();

    fireEvent.change(textarea, { target: { value: `  ${'b'.repeat(500)}  ` } });
    expect(submitBtn.disabled).toBe(false);
    fireEvent.click(submitBtn);

    await waitFor(() => expect(patch).toHaveBeenCalledTimes(1));
    expect(await within(dialog).findByText('Lý do lưu trữ tối đa 500 ký tự')).toBeTruthy();
    expect(textarea.value).toBe(`  ${'b'.repeat(500)}  `);
  });

  it('never calls archive-preview when restoring an archived class and sends archive_reason', async () => {
    const getPreview = vi.fn();
    const { patch } = installApi({
      cohorts: [ARCHIVED_COHORT],
      getPreview,
    });

    render(<AdminClassesDirectory />);
    fireEvent.change(screen.getByLabelText('Trạng thái'), { target: { value: 'archived' } });
    const row = (await screen.findByText('IELTS Đã Lưu')).closest('tr')!;
    fireEvent.click(within(row).getByRole('button', { name: 'Khôi phục' }));

    const dialog = screen.getByRole('dialog');
    expect(within(dialog).getByText(/sẽ hiển thị lại với học viên và các bài đang mở sẽ mở lại theo hạn cũ/)).toBeTruthy();
    expect(getPreview).not.toHaveBeenCalled();

    fireEvent.change(within(dialog).getByLabelText(/^Lý do \(tùy chọn\)/), { target: { value: 'Mở lại lớp' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Khôi phục' }));

    expect(await screen.findByText('Đã khôi phục lớp.')).toBeTruthy();
    expect(patch).toHaveBeenCalledWith('/admin/cohorts/co-archived', {
      is_active: true,
      archive_reason: 'Mở lại lớp',
    });
    expect(getPreview).not.toHaveBeenCalled();
  });
});
