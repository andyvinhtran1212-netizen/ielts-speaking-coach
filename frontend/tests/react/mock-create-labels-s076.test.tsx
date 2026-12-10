import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ExamCreateForm } from '@/app/(authed-admin)/(mock-exams)/admin/mock-exams/exam-create-form';

beforeEach(() => {
  Object.defineProperty(window, 'api', {
    configurable: true,
    value: {
      get: vi.fn(async (url: string) => {
        const kind = new URL(url, 'http://localhost').searchParams.get('kind');
        return { items: [{ id: kind, title: `Source ${kind}`, is_public: false }], total: 1 };
      }),
    },
  });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  delete (window as { api?: unknown }).api;
});

describe('K-D52-S076-MOCK-CREATE-LABELS — localized ExamCreateForm copy', () => {
  it('renders localized Vietnamese copy while preserving Web explanation label', async () => {
    render(
      <ExamCreateForm
        cohorts={[{ id: 'class-1', name: 'IELTS C1' }]}
        disabled={false}
        onCreate={vi.fn(async () => true)}
        onError={vi.fn()}
      />,
    );

    await waitFor(() => expect(screen.getByRole('button', { name: 'Lưu đề nháp' }).hasAttribute('disabled')).toBe(false));

    expect(screen.getByText('Hoàn tất lần lượt thông tin, nội dung và thời lượng trước khi phát hành.')).toBeTruthy();
    expect(screen.getByRole('combobox', { name: /^Web explanation/ })).toBeTruthy();
    expect(screen.getByText('Bật lời giải đồng thời xác nhận duyệt 40 lời giải của từng đề Reading/Listening đã chọn.')).toBeTruthy();
    const captureCheckbox = screen.getByRole('checkbox', { name: 'Thu mức chắc chắn trước khi trả kết quả' }) as HTMLInputElement;
    expect(captureCheckbox.checked).toBe(true);
    expect(screen.getByText('Đề chưa hiển thị cho học viên. Sau khi rà soát, phát hành để giao đề và mở phòng thi.')).toBeTruthy();
    expect(screen.getByText('Bạn vẫn có thể rà soát trước khi phát hành.')).toBeTruthy();

    fireEvent.change(screen.getByLabelText('Hình thức giao'), { target: { value: 'retake' } });
    expect(screen.getByRole('option', { name: 'Gán theo học viên sau khi phát hành' })).toBeTruthy();

    expect(screen.queryByText(/publish|confidence|40 objects/i)).toBeNull();
  });
});
