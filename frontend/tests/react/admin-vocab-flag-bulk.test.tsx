import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const nav = vi.hoisted(() => ({
  search: 'days=30',
  replace: vi.fn(),
}));

vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace: nav.replace }),
  useSearchParams: () => new URLSearchParams(nav.search),
}));

vi.mock('@/components/admin-access-gate', () => ({
  useAdminProfile: () => ({ id: 'admin-1', email: 'admin@example.com', role: 'admin' }),
}));

import { AdminVocabStats } from '@/app/(authed-admin)/(vocab)/admin/vocab/stats/admin-vocab-stats';

const FLASHCARDS = {
  period_days: 30,
  computed_at: '2026-12-08T00:00:00Z',
  stats: {
    activity: { total_manual_stacks: 5, total_cards_in_manual_stacks: 42, total_active_users: 11, total_reviews_all_time: 230 },
    srs_health: {
      rating_total_count: 55,
      avg_ease_factor: 2.5,
      cards_mastered_30plus_days: 14,
      cards_with_lapses: 3,
      rating_distribution_percent: { again: 5, hard: 15, good: 50, easy: 30 },
    },
    engagement: { avg_reviews_per_user_last_7_days: 6, avg_dau_last_30_days: 4, top_reviewed_words: [] },
    timeseries: [],
  },
};

beforeEach(() => {
  nav.search = 'days=30';
  nav.replace.mockReset();
  if (typeof HTMLDialogElement !== 'undefined') {
    HTMLDialogElement.prototype.showModal = function showModal() {
      this.setAttribute('open', '');
    };
    HTMLDialogElement.prototype.close = function close() {
      this.removeAttribute('open');
    };
  }
});

afterEach(() => {
  cleanup();
  Reflect.deleteProperty(window, 'api');
});

it('runs cohort preview -> global_enabled warning -> ConfirmDialog -> apply -> refetch', async () => {
  let enabledUsers = 2;
  const get = vi.fn(async (url: string) => {
    if (url === '/admin/vocab/stats') {
      return { vocab_bank_total: 120, fp_reports_total: 4, fp_rate_percent: 3.3, users_with_vocab_enabled: enabledUsers };
    }
    if (url === '/admin/cohorts?is_active=true') {
      return { cohorts: [{ id: 'c-1', name: 'IELTS Morning' }, { id: 'c-2', name: 'IELTS Evening' }] };
    }
    return FLASHCARDS;
  });
  const post = vi.fn(async (_url: string, body: Record<string, unknown>) => {
    if (body.dry_run) {
      return {
        targets: 10,
        already: 3,
        will_change: 7,
        no_account: 1,
        global_enabled: false,
        preview_receipt: 'v1.receipt-c1.sig',
      };
    }
    enabledUsers = 9;
    return { changed: 7, failed: 0 };
  });
  Object.defineProperty(window, 'api', { configurable: true, writable: true, value: { get, post } });

  render(<AdminVocabStats />);
  const cohortBox = await screen.findByLabelText('IELTS Morning');
  fireEvent.click(cohortBox);

  fireEvent.click(screen.getByRole('button', { name: 'Xem trước' }));
  await waitFor(() => expect(post).toHaveBeenCalledWith('/admin/vocab/flag-bulk', {
    cohort_ids: ['c-1'],
    enabled: true,
    dry_run: true,
  }));

  expect(await screen.findByText(/VOCAB_BANK_FEATURE_FLAG_ENABLED/)).toBeTruthy();
  const preview = screen.getByRole('region', { name: 'Kết quả xem trước bật sổ từ theo lớp' });
  expect(within(preview).getByText('10')).toBeTruthy();
  expect(within(preview).getByText('7')).toBeTruthy();

  fireEvent.click(within(preview).getByRole('button', { name: 'Xác nhận áp dụng' }));
  const dialog = screen.getByRole('alertdialog');
  expect(within(dialog).getByText(/7 học viên/)).toBeTruthy();
  fireEvent.click(within(dialog).getByRole('button', { name: 'Xác nhận bật' }));

  await waitFor(() => expect(post).toHaveBeenCalledWith('/admin/vocab/flag-bulk', {
    cohort_ids: ['c-1'],
    enabled: true,
    dry_run: false,
    expected_count: 7,
    preview_receipt: 'v1.receipt-c1.sig',
  }));
  expect(await screen.findByText('Đã cập nhật 7 học viên.')).toBeTruthy();
  await waitFor(() => expect(get.mock.calls.filter(([u]) => u === '/admin/vocab/stats').length).toBeGreaterThanOrEqual(2));
});

it('clears preview on selection change, supports all_cohorts, and handles 409 error', async () => {
  const get = vi.fn(async (url: string) => {
    if (url === '/admin/vocab/stats') {
      return { vocab_bank_total: 10, fp_reports_total: 0, fp_rate_percent: 0, users_with_vocab_enabled: 0 };
    }
    if (url === '/admin/cohorts?is_active=true') {
      return { cohorts: [{ id: 'c-1', name: 'Class 1' }] };
    }
    return FLASHCARDS;
  });
  const post = vi.fn(async (_url: string, body: Record<string, unknown>) => {
    if (body.dry_run) {
      return {
        targets: 5,
        already: 0,
        will_change: 5,
        no_account: 0,
        global_enabled: true,
        preview_receipt: 'v1.receipt-all.sig',
      };
    }
    throw new Error('409 conflict');
  });
  Object.defineProperty(window, 'api', { configurable: true, writable: true, value: { get, post } });

  render(<AdminVocabStats />);
  fireEvent.click(await screen.findByLabelText('Tất cả lớp đang hoạt động'));
  fireEvent.click(screen.getByRole('button', { name: 'Xem trước' }));

  await waitFor(() => expect(post).toHaveBeenCalledWith('/admin/vocab/flag-bulk', {
    cohort_ids: 'all_cohorts',
    enabled: true,
    dry_run: true,
  }));
  expect(screen.queryByText(/VOCAB_BANK_FEATURE_FLAG_ENABLED/)).toBeNull();

  // Toggling cohort resets stale preview.
  fireEvent.click(screen.getByLabelText('Tất cả lớp đang hoạt động'));
  expect(screen.queryByRole('region', { name: 'Kết quả xem trước bật sổ từ theo lớp' })).toBeNull();

  // Re-preview and hit 409 error.
  fireEvent.click(screen.getByLabelText('Tất cả lớp đang hoạt động'));
  fireEvent.click(screen.getByRole('button', { name: 'Xem trước' }));
  const preview = await screen.findByRole('region', { name: 'Kết quả xem trước bật sổ từ theo lớp' });
  fireEvent.click(within(preview).getByRole('button', { name: 'Xác nhận áp dụng' }));
  fireEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Xác nhận bật' }));
  expect(await screen.findByText(/Không thể áp dụng thay đổi hàng loạt: 409 conflict/)).toBeTruthy();
  expect(screen.queryByRole('region', { name: 'Kết quả xem trước bật sổ từ theo lớp' })).toBeNull();
});

it('disables apply when will_change is 0', async () => {
  const get = vi.fn(async (url: string) => {
    if (url === '/admin/vocab/stats') {
      return { vocab_bank_total: 10, fp_reports_total: 0, fp_rate_percent: 0, users_with_vocab_enabled: 5 };
    }
    if (url === '/admin/cohorts?is_active=true') {
      return { cohorts: [{ id: 'c-1', name: 'Class 1' }] };
    }
    return FLASHCARDS;
  });
  const post = vi.fn(async () => ({
    targets: 5,
    already: 5,
    will_change: 0,
    no_account: 0,
    global_enabled: true,
    preview_receipt: 'v1.receipt-zero.sig',
  }));
  Object.defineProperty(window, 'api', { configurable: true, writable: true, value: { get, post } });

  render(<AdminVocabStats />);
  fireEvent.click(await screen.findByLabelText('Class 1'));
  fireEvent.click(screen.getByRole('button', { name: 'Xem trước' }));
  const preview = await screen.findByRole('region', { name: 'Kết quả xem trước bật sổ từ theo lớp' });
  expect((within(preview).getByRole('button', { name: 'Xác nhận áp dụng' }) as HTMLButtonElement).disabled).toBe(true);
});

it('surfaces cohort load failure distinctly from an empty roster while stats still render', async () => {
  const get = vi.fn(async (url: string) => {
    if (url === '/admin/vocab/stats') {
      return { vocab_bank_total: 123, fp_reports_total: 1, fp_rate_percent: 2.4, users_with_vocab_enabled: 8 };
    }
    if (url === '/admin/cohorts?is_active=true') {
      throw new Error('503 unavailable');
    }
    return FLASHCARDS;
  });
  Object.defineProperty(window, 'api', { configurable: true, writable: true, value: { get, post: vi.fn() } });

  render(<AdminVocabStats />);
  const alert = await screen.findByRole('alert');
  expect(within(alert).getByText('Không tải được danh sách lớp: 503 unavailable')).toBeTruthy();
  expect(screen.getByText('Không tải được danh sách lớp đang hoạt động. Vui lòng thử làm mới.')).toBeTruthy();
  expect(screen.queryByText('Chưa có lớp đang hoạt động để chọn.')).toBeNull();
  expect(screen.getByText('123')).toBeTruthy();
  expect(screen.getByText('Manual stacks')).toBeTruthy();
});

it('clears stale cohorts and selection when refresh returns a malformed cohorts payload', async () => {
  let cohortsResponse: unknown = { cohorts: [{ id: 'c-1', name: 'Class 1' }] };
  const get = vi.fn(async (url: string) => {
    if (url === '/admin/vocab/stats') {
      return { vocab_bank_total: 10, fp_reports_total: 0, fp_rate_percent: 0, users_with_vocab_enabled: 5 };
    }
    if (url === '/admin/cohorts?is_active=true') {
      return cohortsResponse;
    }
    return FLASHCARDS;
  });
  Object.defineProperty(window, 'api', { configurable: true, writable: true, value: { get, post: vi.fn() } });

  render(<AdminVocabStats />);
  const classBox = await screen.findByLabelText('Class 1');
  fireEvent.click(classBox);
  expect((screen.getByRole('button', { name: 'Xem trước' }) as HTMLButtonElement).disabled).toBe(false);

  cohortsResponse = { unexpected: true };
  fireEvent.click(screen.getByRole('button', { name: 'Làm mới' }));

  const alert = await screen.findByRole('alert');
  expect(within(alert).getByText('Danh sách lớp trả về dữ liệu không đúng định dạng.')).toBeTruthy();
  expect(screen.queryByLabelText('Class 1')).toBeNull();
  expect(screen.getByText('Không tải được danh sách lớp đang hoạt động. Vui lòng thử làm mới.')).toBeTruthy();
  expect((screen.getByRole('button', { name: 'Xem trước' }) as HTMLButtonElement).disabled).toBe(true);
});

it('rejects a preview payload missing preview_receipt so apply cannot proceed without receipt binding', async () => {
  const get = vi.fn(async (url: string) => {
    if (url === '/admin/vocab/stats') {
      return { vocab_bank_total: 10, fp_reports_total: 0, fp_rate_percent: 0, users_with_vocab_enabled: 0 };
    }
    if (url === '/admin/cohorts?is_active=true') {
      return { cohorts: [{ id: 'c-1', name: 'Class 1' }] };
    }
    return FLASHCARDS;
  });
  const post = vi.fn(async () => ({ targets: 5, already: 0, will_change: 5, no_account: 0, global_enabled: true }));
  Object.defineProperty(window, 'api', { configurable: true, writable: true, value: { get, post } });

  render(<AdminVocabStats />);
  fireEvent.click(await screen.findByLabelText('Class 1'));
  fireEvent.click(screen.getByRole('button', { name: 'Xem trước' }));

  expect(await screen.findByText(/Backend trả về dữ liệu xem trước không hợp lệ/)).toBeTruthy();
  expect(screen.queryByRole('region', { name: 'Kết quả xem trước bật sổ từ theo lớp' })).toBeNull();
});

it('drops a stale in-flight preview response after cohort selection changes', async () => {
  let resolvePreview!: (value: unknown) => void;
  const get = vi.fn(async (url: string) => {
    if (url === '/admin/vocab/stats') {
      return { vocab_bank_total: 10, fp_reports_total: 0, fp_rate_percent: 0, users_with_vocab_enabled: 0 };
    }
    if (url === '/admin/cohorts?is_active=true') {
      return { cohorts: [{ id: 'c-1', name: 'Class 1' }, { id: 'c-2', name: 'Class 2' }] };
    }
    return FLASHCARDS;
  });
  const post = vi.fn(() => new Promise((resolve) => { resolvePreview = resolve; }));
  Object.defineProperty(window, 'api', { configurable: true, writable: true, value: { get, post } });

  render(<AdminVocabStats />);
  fireEvent.click(await screen.findByLabelText('Class 1'));
  fireEvent.click(screen.getByRole('button', { name: 'Xem trước' }));
  await waitFor(() => expect(post).toHaveBeenCalledTimes(1));

  // Change selection while preview request is still in flight.
  fireEvent.click(screen.getByLabelText('Class 2'));
  resolvePreview({
    targets: 5,
    already: 0,
    will_change: 5,
    no_account: 0,
    global_enabled: true,
    preview_receipt: 'v1.stale-receipt.sig',
  });

  await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
  // Flush microtasks and confirm the stale preview never mounts.
  await new Promise((r) => setTimeout(r, 10));
  expect(screen.queryByRole('region', { name: 'Kết quả xem trước bật sổ từ theo lớp' })).toBeNull();
});

it('keeps bulk controls locked if days changes while applyBulk is still in flight', async () => {
  let resolveApply!: (value: unknown) => void;
  const get = vi.fn(async (url: string) => {
    if (url === '/admin/vocab/stats') {
      return { vocab_bank_total: 10, fp_reports_total: 0, fp_rate_percent: 0, users_with_vocab_enabled: 0 };
    }
    if (url === '/admin/cohorts?is_active=true') {
      return { cohorts: [{ id: 'c-1', name: 'Class 1' }] };
    }
    return FLASHCARDS;
  });
  const post = vi.fn((_url: string, body: Record<string, unknown>) => {
    if (body.dry_run) {
      return Promise.resolve({
        targets: 2,
        already: 0,
        will_change: 2,
        no_account: 0,
        global_enabled: true,
        preview_receipt: 'v1.apply-lock.sig',
      });
    }
    return new Promise((resolve) => { resolveApply = resolve; });
  });
  Object.defineProperty(window, 'api', { configurable: true, writable: true, value: { get, post } });

  render(<AdminVocabStats />);
  fireEvent.click(await screen.findByLabelText('Class 1'));
  fireEvent.click(screen.getByRole('button', { name: 'Xem trước' }));
  const preview = await screen.findByRole('region', { name: 'Kết quả xem trước bật sổ từ theo lớp' });
  fireEvent.click(within(preview).getByRole('button', { name: 'Xác nhận áp dụng' }));
  fireEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Xác nhận bật' }));

  await waitFor(() => expect(post).toHaveBeenCalledTimes(2));
  expect((screen.getByRole('button', { name: 'Xem trước' }) as HTMLButtonElement).disabled).toBe(true);

  // Wait for initial load to finish so the days select is enabled, then change days during apply.
  const daysSelect = await screen.findByLabelText('Khoảng thời gian');
  await waitFor(() => expect((daysSelect as HTMLSelectElement).disabled).toBe(false));
  fireEvent.change(daysSelect, { target: { value: '7' } });

  // Double-submit lock must remain held until applyBulk settles (button is disabled and busy).
  expect((screen.getByRole('button', { name: /Xem trước|Đang xem trước/ }) as HTMLButtonElement).disabled).toBe(true);
  expect((screen.getByLabelText('Hành động') as HTMLSelectElement).disabled).toBe(true);

  resolveApply({ changed: 2, failed: 0 });
  await waitFor(() => expect((screen.getByRole('button', { name: 'Xem trước' }) as HTMLButtonElement).disabled).toBe(false));
});
