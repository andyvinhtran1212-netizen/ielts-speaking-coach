import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { VoidSittingDialog } from '@/app/(authed-admin)/(mock-live)/admin/mock-live/void-sitting-dialog';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

it('renders Vietnamese void description & validation error without void/audit trail jargon while keeping pinned controls', async () => {
  const onConfirm = vi.fn(async () => {});
  render(<VoidSittingDialog studentName="Nguyễn An" busy={false} onCancel={vi.fn()} onConfirm={onConfirm} />);

  expect(screen.getByRole('heading', { name: 'Hủy lượt thi của Nguyễn An?' })).toBeTruthy();
  expect(screen.getByText('Lượt thi vẫn được giữ trong dữ liệu với trạng thái đã hủy và không thể công bố kết quả.')).toBeTruthy();
  expect(screen.queryByText(/\bvoid\b/i)).toBeNull();
  expect(screen.getByRole('button', { name: 'Quay lại' })).toBeTruthy();

  const submitBtn = screen.getByRole('button', { name: 'Hủy lượt thi' });
  fireEvent.click(submitBtn);
  const alert = await screen.findByRole('alert');
  expect(alert.textContent).toBe('Cần nêu lý do để lưu nhật ký kiểm tra cho lượt thi bị hủy.');
  expect(alert.textContent).not.toContain('audit trail');
  expect(onConfirm).not.toHaveBeenCalled();

  fireEvent.change(screen.getByLabelText(/Lý do hủy/), { target: { value: '  Mở nhầm đề  ' } });
  fireEvent.click(submitBtn);
  await waitFor(() => expect(onConfirm).toHaveBeenCalledWith('Mở nhầm đề'));
  expect(screen.queryByRole('alert')).toBeNull();
});
