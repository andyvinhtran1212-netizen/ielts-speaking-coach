import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

const nav = vi.hoisted(() => ({
  searchParams: new URLSearchParams(),
}));

vi.mock('next/navigation', () => ({
  useSearchParams: () => nav.searchParams,
}));

vi.mock('@/components/admin-access-gate', () => ({ useAdminProfile: () => ({ id: 'admin-guard' }) }));

import { AdminVocabQuizImport } from '@/app/(authed-admin)/(vocab)/admin/vocab/quiz/admin-vocab-quiz-import';
import { AdminVocabTopics } from '@/app/(authed-admin)/(vocab)/admin/vocab/topics/admin-vocab-topics';

afterEach(() => {
  cleanup();
  nav.searchParams = new URLSearchParams();
  delete (window as { api?: unknown }).api;
  vi.restoreAllMocks();
});

const TOPIC_ID = '00000000-0000-4000-8000-000000000501';
const BANK_ID = '00000000-0000-4000-8000-000000000601';
const GUARD_DETAIL = 'Bank đã có học viên làm hoặc đang được dùng trong khoá/lớp; không thể xoá. Dùng nút Ẩn để ngừng hiển thị.';
const CONFIRM_COPY = 'Bank chưa có học viên làm sẽ bị xoá cùng câu hỏi. Bank đã có người làm hoặc đang dùng trong khoá/lớp sẽ bị từ chối; khi đó hãy dùng nút Ẩn.';

const topicRow = {
  id: TOPIC_ID,
  slug: 'work-careers',
  title: 'Work & Careers',
  skill_area: 'vocab',
  title_vi: 'Công việc',
  description: 'Workplace vocabulary',
  order: 1,
  is_published: true,
};

const bankRow = {
  id: BANK_ID,
  topic_id: TOPIC_ID,
  code: 'QC-WORK-01',
  title: 'Work Quick Check',
  skill_area: 'vocab',
  words_count: 10,
  is_published: true,
};

const installApi = (deleteImpl: () => Promise<unknown>) => {
  const del = vi.fn(deleteImpl);
  Object.defineProperty(window, 'api', {
    configurable: true,
    value: {
      get: vi.fn((url: string) => {
        if (url.endsWith('/bundle')) {
          return Promise.resolve({
            topic: topicRow,
            vocab_cards: [],
            quiz_banks: [bankRow],
            counts: { vocab_cards: 0, quiz_banks: 1 },
          });
        }
        if (url.startsWith('/admin/quiz/banks')) {
          return Promise.resolve([bankRow]);
        }
        return Promise.resolve([topicRow]);
      }),
      post: vi.fn(),
      patch: vi.fn(),
      delete: del,
    },
  });
  return del;
};

describe('QUIZ-BANK-DELETE-GUARD-1 frontend delete behavior', () => {
  it('AdminVocabTopics shows updated modal copy and renders 409 detail directly without prefix while keeping bank in list', async () => {
    const del = installApi(() =>
      Promise.reject(Object.assign(new Error(GUARD_DETAIL), { status: 409, detail: GUARD_DETAIL })),
    );

    render(<AdminVocabTopics />);
    expect(await screen.findByText('QC-WORK-01')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Xóa' }));
    expect(screen.getByRole('dialog')).toBeTruthy();
    expect(screen.getByText(CONFIRM_COPY)).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Xóa bank' }));

    await waitFor(() => {
      expect(del).toHaveBeenCalledWith(`/admin/quiz/banks/${BANK_ID}`);
      const alert = screen.getByRole('alert');
      expect(alert.textContent).toBe(GUARD_DETAIL);
    });
    expect(screen.queryByText(/Không xác nhận được thao tác xóa:/)).toBeNull();
    expect(screen.getByText('QC-WORK-01')).toBeTruthy();
  });

  it('AdminVocabQuizImport shows updated modal copy and renders 409 detail directly without prefix while keeping bank in catalog', async () => {
    const del = installApi(() =>
      Promise.reject(Object.assign(new Error(GUARD_DETAIL), { status: 409, detail: GUARD_DETAIL })),
    );

    render(<AdminVocabQuizImport />);
    expect(await screen.findByText('QC-WORK-01')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Xóa' }));
    expect(screen.getByRole('dialog')).toBeTruthy();
    expect(screen.getByText(CONFIRM_COPY)).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Xóa bank' }));

    await waitFor(() => {
      expect(del).toHaveBeenCalledWith(`/admin/quiz/banks/${BANK_ID}`);
      const alert = screen.getByRole('alert');
      expect(alert.textContent).toBe(GUARD_DETAIL);
    });
    expect(screen.queryByText(/Không xác nhận được delete:/)).toBeNull();
    expect(screen.getByText('QC-WORK-01')).toBeTruthy();
  });
});
