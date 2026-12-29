// Mục 1093 (D-1424): /admin/students draws the shared record dialogs.
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('next/link', () => ({
  default: ({ href, children, ...rest }: { href: string; children: ReactNode }) => <a href={href} {...rest}>{children}</a>,
}));
vi.mock('@/components/admin-access-gate', () => ({ useAdminProfile: () => ({ id: 'admin-1', role: 'admin' }) }));
const list = vi.hoisted(() => ({ rows: [] as unknown[], read: vi.fn() }));
vi.mock('@/lib/admin-students-api', () => ({ getAdminStudents: list.read }));
vi.mock('@/lib/admin-cohorts-api', () => ({ getAdminCohorts: async () => ({ cohorts: [] }) }));

import { AdminStudentsDirectory } from '@/app/(authed-admin)/(students)/admin/students/admin-students-directory';

const ROW = {
  id: 'st-1', student_code: 'HV001', full_name: 'HS Mẫu 1', user_id: 'u-1', cohort_id: null, cohorts: [],
  target_band: 6.5, current_band_estimate: 5.5, target_date: null, persona_notes: 'Ghi chú cũ', archived_at: null,
};
const api = { get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn(), upload: vi.fn() };

beforeEach(() => {
  list.rows = [ROW];
  list.read.mockReset().mockImplementation(async () => list.rows);
  Object.values(api).forEach((fn) => fn.mockReset());
  api.delete.mockImplementation(async () => { list.rows = []; return null; });
  api.patch.mockResolvedValue({});
  Object.assign(window, { api });
});
afterEach(() => { cleanup(); });

const openArchive = async () => {
  fireEvent.click(await screen.findByRole('button', { name: 'Lưu trữ HS Mẫu 1' }));
  return screen.findByRole('dialog', { name: 'Lưu trữ HS Mẫu 1' });
};

describe('/admin/students record dialogs', () => {
  it('archiving asks first, says the work is kept, then shows the list read back', async () => {
    render(<AdminStudentsDirectory />);
    const dialog = await openArchive();
    expect(dialog.textContent).toContain('Bài làm, điểm và lịch sử được giữ nguyên.');
    expect(dialog.textContent).not.toMatch(/bị xóa/);
    expect(api.delete).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Lưu trữ' }));
    await screen.findByText('Đã lưu trữ HS Mẫu 1. Bài làm và điểm được giữ nguyên.');
    expect(api.delete).toHaveBeenCalledWith('/admin/students/st-1');
    expect(screen.queryByRole('button', { name: 'Lưu trữ HS Mẫu 1' })).toBeNull();
  });

  it('an error keeps the row, the dialog and the reason', async () => {
    api.delete.mockRejectedValueOnce(new Error('Không lưu trữ được học viên.'));
    render(<AdminStudentsDirectory />);
    const dialog = await openArchive();
    fireEvent.change(within(dialog).getByLabelText('Lý do (tuỳ chọn)'), { target: { value: 'Chuyển trường' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Lưu trữ' }));
    expect((await within(dialog).findByRole('alert')).textContent).toContain('Không lưu trữ được học viên.');
    expect((within(dialog).getByLabelText('Lý do (tuỳ chọn)') as HTMLTextAreaElement).value).toBe('Chuyển trường');
    expect(screen.getByRole('button', { name: 'Lưu trữ HS Mẫu 1' })).toBeTruthy();
  });

  it('locking the account with the archive needs a reason', async () => {
    render(<AdminStudentsDirectory />);
    const dialog = await openArchive();
    fireEvent.click(within(dialog).getByRole('checkbox', { name: /Khoá luôn tài khoản đăng nhập/ }));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Lưu trữ' }));
    expect(within(dialog).getByRole('alert').textContent).toContain('Ghi lý do');
    expect(api.delete).not.toHaveBeenCalled();
  });

  it('the edit dialog still saves the row', async () => {
    render(<AdminStudentsDirectory />);
    fireEvent.click(await screen.findByRole('button', { name: 'Sửa hồ sơ HS Mẫu 1' }));
    const dialog = await screen.findByRole('dialog', { name: 'Sửa hồ sơ học viên' });
    fireEvent.change(within(dialog).getByLabelText('Họ tên'), { target: { value: 'HS Mẫu 2' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Lưu thay đổi' }));
    await screen.findByText('Đã cập nhật hồ sơ học viên.');
    await waitFor(() => expect(api.patch).toHaveBeenCalledTimes(1));
    expect(api.patch.mock.calls[0][1]).toMatchObject({ full_name: 'HS Mẫu 2', persona_notes: 'Ghi chú cũ' });
  });
});
