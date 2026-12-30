import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/components/admin-access-gate', () => ({
  useAdminProfile: () => ({ id: 'admin-1', email: 'admin@test.local', role: 'admin' }),
}));

import { AdminClassHomework } from '@/app/(authed-admin)/(classes)/admin/classes/[cohortId]/admin-class-homework';

const ASSIGNMENT = {
  id: 'asg-1',
  cohort_id: 'coh-1',
  title: 'Bài tập Listening 1',
  skill: 'listening',
  kind: 'daily',
  status: 'published',
  due_at: '2026-12-30T12:00:00Z',
  recipient_scope: 'class',
  progress: { assigned: 10, submitted: 0, late: 0, missing: 0, no_account: 0, left: 0 },
  timed_started_at: null,
};

describe('AdminClassHomework — đóng bài & xoá 409 (Mục 918)', () => {
  afterEach(() => {
    cleanup();
  });

  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it('opens close confirmation dialog when DELETE returns 409 and allows closing', async () => {
    const deleteMock = vi.fn().mockRejectedValueOnce({
      status: 409,
      detail: 'Đã có học viên mở hoặc nộp bài này, không xoá được. Bạn có thể đóng bài.',
    });
    const patchMock = vi.fn()
      .mockRejectedValueOnce({
        status: 409,
        detail: {
          needs_confirm: true,
          opened_unsubmitted: 2,
          message: '2 em đã mở bài mà chưa nộp. Đóng bài thì bài không còn trong Lớp của tôi. Em đang làm vẫn nộp được.',
        },
      })
      .mockResolvedValueOnce({ ...ASSIGNMENT, status: 'archived' });
    const getMock = vi.fn(async (url: string) => {
      if (url.includes('/assignments')) return { assignments: [ASSIGNMENT] };
      if (url.includes('/members')) return { members: [] };
      return {};
    });
    (window as any).api = { get: getMock, delete: deleteMock, patch: patchMock, post: vi.fn() };

    render(<AdminClassHomework cohortId="coh-1" />);
    fireEvent.click(await screen.findByRole('button', { name: 'Xóa' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Xóa bài giao' }));
    const offer = await screen.findByRole('dialog', { name: 'Đóng bài giao?' });
    expect(patchMock).not.toHaveBeenCalled();
    fireEvent.click(within(offer).getByRole('button', { name: 'Đóng bài' }));

    expect(await screen.findByText(/2 em đã mở bài mà chưa nộp\./)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Vẫn đóng bài' }));

    await waitFor(() => {
      expect(patchMock).toHaveBeenCalledTimes(2);
    });
    expect(patchMock).toHaveBeenLastCalledWith('/admin/cohorts/coh-1/assignments/asg-1', {
      status: 'archived',
      confirm_close: true,
      confirmed_opened_unsubmitted: 2,
      confirmed_count_failed: false,
    });
  });

  it('cancels close dialog when clicking Để sau without re-PATCHing', async () => {
    const deleteMock = vi.fn().mockRejectedValueOnce({ status: 409, detail: 'Đã có học viên mở hoặc nộp bài này, không xoá được. Bạn có thể đóng bài.' });
    const patchMock = vi.fn().mockRejectedValueOnce({
      status: 409,
      detail: {
        needs_confirm: true,
        opened_unsubmitted: null,
        count_failed: true,
        message: 'Không đếm được số em đang làm dở. Đóng bài thì bài không còn trong Lớp của tôi. Em đang làm vẫn nộp được.',
      },
    });
    const getMock = vi.fn(async (url: string) => {
      if (url.includes('/assignments')) return { assignments: [ASSIGNMENT] };
      if (url.includes('/members')) return { members: [] };
      return {};
    });
    (window as any).api = { get: getMock, delete: deleteMock, patch: patchMock, post: vi.fn() };

    render(<AdminClassHomework cohortId="coh-1" />);
    fireEvent.click(await screen.findByRole('button', { name: 'Xóa' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Xóa bài giao' }));
    const offer = await screen.findByRole('dialog', { name: 'Đóng bài giao?' });
    expect(patchMock).not.toHaveBeenCalled();
    fireEvent.click(within(offer).getByRole('button', { name: 'Đóng bài' }));

    expect(await screen.findByText(/Không đếm được số em đang làm dở\./)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Để sau' }));
    expect(patchMock).toHaveBeenCalledTimes(1);
  });

  it('never closes by itself when a delete is refused and nobody is mid-attempt', async () => {
    // Everyone who opened the give has handed it in: the server would close without asking.
    const deleteMock = vi.fn().mockRejectedValueOnce(Object.assign(
      new Error('Đã có học viên mở hoặc nộp bài này, không xoá được. Bạn có thể đóng bài.'), { status: 409 },
    ));
    const patchMock = vi.fn().mockResolvedValue({ ...ASSIGNMENT, status: 'archived' });
    const getMock = vi.fn(async (url: string) => (url.includes('/assignments') ? { assignments: [ASSIGNMENT] } : {}));
    (window as any).api = { get: getMock, delete: deleteMock, patch: patchMock, post: vi.fn() };

    render(<AdminClassHomework cohortId="coh-1" />);
    fireEvent.click(await screen.findByRole('button', { name: 'Xóa' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Xóa bài giao' }));

    const offer = await screen.findByRole('dialog', { name: 'Đóng bài giao?' });
    expect(within(offer).getByText(/không xoá được\. Bạn có thể đóng bài\./)).toBeTruthy();
    fireEvent.click(within(offer).getByRole('button', { name: 'Để sau' }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Đóng bài giao?' })).toBeNull());
    expect(patchMock).not.toHaveBeenCalled();
  });

  it('reloads assignment list in background on 409 DELETE (0/13 -> 1/13 with Đóng bài and no Xóa)', async () => {
    const initial = {
      ...ASSIGNMENT,
      progress: { assigned: 13, submitted: 0, late: 0, missing: 0, no_account: 0, left: 0 },
    };
    const updated = {
      ...ASSIGNMENT,
      progress: { assigned: 13, submitted: 1, late: 0, missing: 0, no_account: 0, left: 0 },
    };
    let listCalls = 0;
    const deleteMock = vi.fn().mockRejectedValueOnce({
      status: 409,
      detail: 'Đã có học viên mở hoặc nộp bài này, không xoá được. Bạn có thể đóng bài.',
    });
    const getMock = vi.fn(async (url: string) => {
      if (url.includes('/assignments')) {
        listCalls += 1;
        return { assignments: [listCalls === 1 ? initial : updated] };
      }
      if (url.includes('/members')) return { members: [] };
      return {};
    });
    (window as any).api = { get: getMock, delete: deleteMock, patch: vi.fn(), post: vi.fn() };

    render(<AdminClassHomework cohortId="coh-1" />);
    expect(await screen.findByText(/0\/13/)).toBeTruthy();
    const rowBefore = (await screen.findByText('Bài tập Listening 1')).closest('tr')!;
    expect(within(rowBefore).getByRole('button', { name: 'Xóa' })).toBeTruthy();

    fireEvent.click(within(rowBefore).getByRole('button', { name: 'Xóa' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Xóa bài giao' }));

    expect(await screen.findByRole('dialog', { name: 'Đóng bài giao?' })).toBeTruthy();
    await waitFor(() => expect(screen.getByText(/1\/13/)).toBeTruthy());
    const rowAfter = screen.getByText('Bài tập Listening 1').closest('tr')!;
    expect(within(rowAfter).queryByRole('button', { name: 'Xóa' })).toBeNull();
    expect(within(rowAfter).getByRole('button', { name: 'Đóng bài' })).toBeTruthy();
  });

  it('keeps close dialog open when background reload fails after 409 DELETE', async () => {
    let listCalls = 0;
    const deleteMock = vi.fn().mockRejectedValueOnce({
      status: 409,
      detail: 'Đã có học viên mở hoặc nộp bài này, không xoá được. Bạn có thể đóng bài.',
    });
    const getMock = vi.fn(async (url: string) => {
      if (url.includes('/assignments')) {
        listCalls += 1;
        if (listCalls > 1) throw new Error('network down');
        return { assignments: [ASSIGNMENT] };
      }
      if (url.includes('/members')) return { members: [] };
      return {};
    });
    (window as any).api = { get: getMock, delete: deleteMock, patch: vi.fn(), post: vi.fn() };

    render(<AdminClassHomework cohortId="coh-1" />);
    fireEvent.click(await screen.findByRole('button', { name: 'Xóa' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Xóa bài giao' }));

    expect(await screen.findByRole('dialog', { name: 'Đóng bài giao?' })).toBeTruthy();
    await waitFor(() => expect(listCalls).toBe(2));
    expect(screen.getByRole('dialog', { name: 'Đóng bài giao?' })).toBeTruthy();
  });

  it('does not trigger background reload on non-409 DELETE error', async () => {
    let listCalls = 0;
    const deleteMock = vi.fn().mockRejectedValueOnce(
      Object.assign(new Error('Lỗi máy chủ'), { status: 500 }),
    );
    const getMock = vi.fn(async (url: string) => {
      if (url.includes('/assignments')) {
        listCalls += 1;
        return { assignments: [ASSIGNMENT] };
      }
      if (url.includes('/members')) return { members: [] };
      return {};
    });
    (window as any).api = { get: getMock, delete: deleteMock, patch: vi.fn(), post: vi.fn() };

    render(<AdminClassHomework cohortId="coh-1" />);
    fireEvent.click(await screen.findByRole('button', { name: 'Xóa' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Xóa bài giao' }));

    expect(await screen.findByRole('alert')).toBeTruthy();
    expect(listCalls).toBe(1);
    expect(screen.queryByRole('dialog', { name: 'Đóng bài giao?' })).toBeNull();
  });
});
