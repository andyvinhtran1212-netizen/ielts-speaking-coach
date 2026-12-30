import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mockGetQueuePage = vi.fn();
const mockGetCohorts = vi.fn();

vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace: vi.fn(), push: vi.fn() }),
  useSearchParams: () => new URLSearchParams('mocklane=1&queue_status=pending'),
}));

vi.mock('@/components/admin-access-gate', () => ({
  AdminAccessGate: ({ children }: { children: unknown }) => children,
  useAdminProfile: () => ({ id: 'admin-1', email: 'admin@local', role: 'admin' }),
}));

vi.mock('@/lib/admin-cohorts-api', () => ({
  getAdminCohorts: (...args: unknown[]) => mockGetCohorts(...args),
}));

vi.mock('@/lib/admin-writing-queue-api', () => ({
  getAdminWritingQueuePage: (...args: unknown[]) => mockGetQueuePage(...args),
}));

import { AdminWritingQueue } from '@/app/(authed-admin-writing-queue)/admin/writing/queue/admin-writing-queue';

beforeEach(() => {
  // jsdom has no modal dialogs.
  const dialog = HTMLDialogElement.prototype;
  dialog.showModal = function showModal() { this.setAttribute('open', ''); };
  dialog.close = function close() { this.removeAttribute('open'); };
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  delete (window as { api?: unknown }).api;
});

describe('WR-WORD-COUNT-RULE-1 — AdminWritingQueue short mock essay skip visibility', () => {
  it('renders 149 từ / 150 warning, "Chấm dù ngắn", and "Bỏ qua" when pending mock essay is recounted below 150 words', async () => {
    mockGetCohorts.mockResolvedValue({ cohorts: [] });
    const baseItem = {
      id: 'e-pending-stale',
      student_id: 'stu-1',
      student_full_name: 'Nguyen Van A',
      student_code: 'HV-01',
      task_type: 'task1_academic',
      status: 'pending',
      analysis_level: 3,
      selected_model: 'gemini-2.5-pro',
      word_count: 149,
      created_at: '2026-12-15T00:00:00Z',
      delivered_at: null,
      error_message: null,
      sitting_id: 'sit-1',
      is_self_practice: false,
      grading_skipped_at: null as string | null,
      band: null,
      deadline: null,
      task1_image_missing: false,
    };
    mockGetQueuePage
      .mockResolvedValueOnce({
        items: [baseItem],
        total: 1,
        limit: 25,
        offset: 0,
        total_complete: true,
      })
      .mockResolvedValueOnce({
        items: [{ ...baseItem, grading_skipped_at: '2026-12-15T00:05:00Z' }],
        total: 1,
        limit: 25,
        offset: 0,
        total_complete: true,
      });

    const post = vi.fn().mockResolvedValue({
      ok: true,
      essay_id: 'e-pending-stale',
      grading_skipped: true,
    });
    (window as unknown as { api: { post: typeof post } }).api = { post };

    render(<AdminWritingQueue />);

    await waitFor(() => {
      expect(screen.getByText('149 từ / 150')).toBeTruthy();
    });
    expect(screen.getByRole('button', { name: 'Chấm dù ngắn' })).toBeTruthy();
    const skipBtn = screen.getByRole('button', { name: 'Bỏ qua' });
    expect(skipBtn).toBeTruthy();

    fireEvent.click(skipBtn);
    const confirmBtn = await screen.findByRole('button', { name: 'Bỏ qua chấm' });
    fireEvent.click(confirmBtn);

    await waitFor(() => {
      expect(post).toHaveBeenCalledWith('/admin/mock-exams/writing/essays/e-pending-stale/skip-grading', {});
      expect(screen.getByText('Đã bỏ qua chấm bài ngắn và đồng bộ lại từ máy chủ.')).toBeTruthy();
    });
  });
});
