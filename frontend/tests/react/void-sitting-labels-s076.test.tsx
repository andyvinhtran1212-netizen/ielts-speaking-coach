import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeAll, expect, it, vi } from 'vitest';
import { VoidSittingDialog } from '@/app/(authed-admin)/(mock-live)/admin/mock-live/void-sitting-dialog';

// jsdom has no showModal/close; the v2 dialogs are native <dialog> elements.
beforeAll(() => {
  const proto = HTMLDialogElement.prototype as HTMLDialogElement & { showModal: () => void; close: () => void };
  proto.showModal = vi.fn(function (this: HTMLDialogElement) { this.setAttribute('open', ''); });
  proto.close = vi.fn(function (this: HTMLDialogElement) { this.removeAttribute('open'); });
});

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
  // The error is the field's own description, read out when the field takes focus.
  const field = await screen.findByRole('textbox', { description: 'Cần nêu lý do để lưu nhật ký kiểm tra cho lượt thi bị hủy.' });
  expect(field.getAttribute('aria-invalid')).toBe('true');
  expect(onConfirm).not.toHaveBeenCalled();

  fireEvent.change(screen.getByLabelText(/Lý do hủy/), { target: { value: '  Mở nhầm đề  ' } });
  fireEvent.click(submitBtn);
  await waitFor(() => expect(onConfirm).toHaveBeenCalledWith('Mở nhầm đề'));
  expect(screen.getByLabelText(/Lý do hủy/).getAttribute('aria-invalid')).toBeNull();
});
