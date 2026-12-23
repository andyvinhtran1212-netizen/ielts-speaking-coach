import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

beforeAll(() => {
  const proto = HTMLDialogElement.prototype as HTMLDialogElement & { showModal: () => void; close: () => void };
  proto.showModal = vi.fn(function (this: HTMLDialogElement) { this.setAttribute('open', ''); });
  proto.close = vi.fn(function (this: HTMLDialogElement) { this.removeAttribute('open'); });
});

import { AdminVocabQuizAnalytics } from '@/app/(authed-admin)/(vocab)/admin/vocab/quiz-analytics/admin-vocab-quiz-analytics';

vi.mock('@/components/admin-access-gate', () => ({
  useAdminProfile: () => ({ id: 'admin-qa-s076' }),
}));

const searchParams = new URLSearchParams();
vi.mock('next/navigation', () => ({
  useSearchParams: () => searchParams,
}));

const BANK_ID = '22222222-2222-4222-8222-222222222201';
const USER_ID = '11111111-1111-4111-8111-111111111101';

let get: ReturnType<typeof vi.fn>;
let resolveBankAnalytics: ((value: unknown) => void) | null;

beforeEach(() => {
  resolveBankAnalytics = null;
  get = vi.fn(async (path: string) => {
    if (path.startsWith('/admin/quiz/students?')) {
      return {
        overview: {
          active_learners: 1,
          total_sessions: 3,
          total_time_sec: 120,
          total_words_mastered: 15,
          avg_accuracy: 0.85,
        },
        students: [
          {
            user_id: USER_ID,
            name: 'Lan Anh',
            email: 'lan@example.com',
            sessions: 3,
            graded_sessions: 3,
            time_sec: 120,
            avg_accuracy: 0.85,
            words_mastered: 15,
            last_active: '2026-10-10T00:00:00Z',
          },
        ],
      };
    }
    if (path.startsWith(`/admin/quiz/students/${USER_ID}?`)) {
      return {
        user: { user_id: USER_ID, name: 'Lan Anh', email: 'lan@example.com' },
        banks: [],
        recent_sessions: [],
      };
    }
    if (path.startsWith('/admin/quiz/banks?')) {
      return [
        {
          id: BANK_ID,
          topic_id: null,
          code: 'L02',
          title: 'Bộ từ 2',
          skill_area: 'vocab',
          words_count: 20,
          source: null,
          version: 1,
          is_published: true,
          updated_at: null,
        },
      ];
    }
    if (path === `/admin/quiz/banks/${BANK_ID}/analytics`) {
      return new Promise((resolve) => {
        resolveBankAnalytics = resolve;
      });
    }
    throw new Error(`unexpected GET ${path}`);
  });
  Object.defineProperty(window, 'api', { configurable: true, value: { get } });
});

afterEach(() => {
  cleanup();
  delete (window as { api?: unknown }).api;
  vi.restoreAllMocks();
});

describe('AdminVocabQuizAnalytics localization (K-D52-S076)', () => {
  it('localizes back link, hard-tab prompts, loading/empty states, error tables, and drill-down eyebrow', async () => {
    const { container } = render(<AdminVocabQuizAnalytics />);
    await screen.findByText('Lan Anh', { exact: true });

    // Hero + pinned controls
    expect(screen.getByRole('link', { name: '← Không gian từ vựng' }).getAttribute('href')).toBe('/admin/vocab');
    expect(screen.getByRole('heading', { level: 1, name: 'Kết quả luyện tập từ vựng' })).toBeTruthy();
    expect(screen.queryByRole('link', { name: '← Vocabulary workspace' })).toBeNull();

    // Student detail modal
    fireEvent.click(screen.getByRole('button', { name: 'Xem chi tiết' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText('Chi tiết học viên', { exact: true })).toBeTruthy();
    expect(within(dialog).queryByText('Drill-down học viên', { exact: true })).toBeNull();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Đóng' }));

    // Hard tab: initial empty bank prompt
    fireEvent.click(screen.getByRole('tab', { name: /Từ khó/ }));
    expect(await screen.findByText('Chọn một bộ để xem mục/kỹ năng dễ sai.', { exact: true })).toBeTruthy();
    expect(screen.getByLabelText(/Chọn bộ để xem mục\/kỹ năng dễ sai/)).toBeTruthy();
    expect(screen.queryByText('Chọn một bank để xem tín hiệu khó.', { exact: true })).toBeNull();
    expect(screen.queryByLabelText(/Chọn bộ để xem mục\/skill dễ sai/)).toBeNull();

    // Hard tab: loading state while analytics request is pending
    await screen.findByRole('option', { name: 'L02 · Bộ từ 2' });
    fireEvent.change(screen.getByLabelText('Chọn bộ'), { target: { value: BANK_ID } });
    expect(await screen.findByText('Đang tải thống kê…', { exact: true })).toBeTruthy();
    expect(screen.queryByText('Đang tải analytics…', { exact: true })).toBeNull();

    // Resolve analytics and inspect ErrorTable eyebrows
    resolveBankAnalytics?.({
      session_count: 5,
      items: [{ item_key: 'mitigate', total: 4, wrong: 2, error_rate: 0.5 }],
      skills: [{ skill: 'meaning', total: 4, wrong: 1, error_rate: 0.25 }],
    });
    expect(await screen.findByText('mitigate', { exact: true })).toBeTruthy();
    expect(container.querySelectorAll('.avv-error-table p[data-error-eyebrow]')).toHaveLength(2);
    for (const el of container.querySelectorAll('.avv-error-table p[data-error-eyebrow]')) {
      expect(el.textContent).toBe('Tỉ lệ sai');
    }
    expect(screen.queryByText('Error rate', { exact: true })).toBeNull();
  });

  it('localizes malformed rollup and banks payload errors without Backend/rollup/bank jargon', async () => {
    get.mockImplementation(async (path: string) => {
      if (path.startsWith('/admin/quiz/students?')) return {};
      if (path.startsWith('/admin/quiz/banks?')) return {};
      throw new Error(`unexpected GET ${path}`);
    });

    render(<AdminVocabQuizAnalytics />);
    const rollupAlert = await screen.findByText(/Máy chủ trả kết quả học viên không đúng định dạng/);
    expect(rollupAlert.getAttribute('role')).toBe('alert');
    expect(rollupAlert.textContent).not.toMatch(/Backend|rollup/i);

    fireEvent.click(screen.getByRole('tab', { name: /Từ khó/ }));
    const banksAlert = (await screen.findByText(/Máy chủ trả danh sách bộ không đúng định dạng/)).closest('[role="alert"]') as HTMLElement;
    expect(banksAlert).toBeTruthy();
    expect(banksAlert.textContent).not.toMatch(/bộ từ|bank/i);
    expect(within(banksAlert).getByRole('button', { name: 'Thử lại' })).toBeTruthy();
    expect(screen.queryByText('Chọn một bộ để xem mục/kỹ năng dễ sai.')).toBeNull();
  });

  it('localizes banks fetch failure banner cleanly without bộ từ or bank wording', async () => {
    get.mockImplementation(async (path: string) => {
      if (path.startsWith('/admin/quiz/students?')) return {};
      if (path.startsWith('/admin/quiz/banks?')) throw new Error('503');
      throw new Error(`unexpected GET ${path}`);
    });

    render(<AdminVocabQuizAnalytics />);
    await screen.findByText(/Máy chủ trả kết quả học viên không đúng định dạng/);

    fireEvent.click(screen.getByRole('tab', { name: /Từ khó/ }));
    const failAlert = (await screen.findByText(/Không tải được danh sách bộ: 503/)).closest('[role="alert"]') as HTMLElement;
    expect(failAlert).toBeTruthy();
    expect(failAlert.textContent).not.toMatch(/bộ từ|bank/i);
    expect(within(failAlert).getByRole('button', { name: 'Thử lại' })).toBeTruthy();
    expect(screen.queryByText('Chọn một bộ để xem mục/kỹ năng dễ sai.')).toBeNull();
  });
});
