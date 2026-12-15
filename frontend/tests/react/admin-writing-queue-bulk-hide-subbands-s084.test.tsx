import { StrictMode } from 'react';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { AdminWritingQueue } from '@/app/(authed-admin-writing-queue)/admin/writing/queue/admin-writing-queue';

const mockState = vi.hoisted(() => ({
  params: new URLSearchParams({ status: 'reviewed' }),
  router: { push: vi.fn(), replace: vi.fn() },
  getQueuePage: vi.fn(),
  getCohorts: vi.fn(),
}));

vi.mock('next/navigation', () => ({
  useRouter: () => mockState.router,
  useSearchParams: () => mockState.params,
}));

vi.mock('@/components/admin-access-gate', () => ({
  useAdminProfile: () => ({ id: 'admin-1', email: 'admin@example.test' }),
}));

vi.mock('@/lib/admin-writing-queue-api', () => ({
  getAdminWritingQueuePage: (query: URLSearchParams) => mockState.getQueuePage(query),
}));

vi.mock('@/lib/admin-cohorts-api', () => ({
  getAdminCohorts: (opts: unknown) => mockState.getCohorts(opts),
}));

function makeRow(id: string, name: string) {
  return {
    id,
    status: 'reviewed',
    task_type: 'task2',
    analysis_level: 3,
    word_count: 280,
    band: 6.5,
    created_at: '2026-12-01T00:00:00Z',
    student_id: `stu-${id}`,
    student_full_name: name,
    student_code: `AV-${id}`,
    task1_image_missing: false,
    is_self_practice: false,
  };
}

function makePage(rows: ReturnType<typeof makeRow>[]) {
  return {
    items: rows,
    total: rows.length,
    limit: 25,
    offset: 0,
    total_complete: true,
  };
}

beforeEach(() => {
  mockState.params = new URLSearchParams({ status: 'reviewed' });
  mockState.router.push.mockReset();
  mockState.router.replace.mockReset();
  mockState.getCohorts.mockReset().mockResolvedValue({ cohorts: [] });
  mockState.getQueuePage.mockReset();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

it('K-D52-S084 sends hide_subbands=false by default, resets on cancel, and sends hide_subbands=true when checked', async () => {
  const row1 = makeRow('e1', 'Học viên Một');
  const row2 = makeRow('e2', 'Học viên Hai');
  const row3 = makeRow('e3', 'Học viên Ba');
  let currentRows = [row1, row2];

  mockState.getQueuePage.mockImplementation(() => Promise.resolve(makePage(currentRows)));

  const post = vi.fn((path: string, body: { essay_ids: string[]; hide_subbands: boolean }) => {
    if (body.essay_ids.includes('e1')) {
      currentRows = [row3];
      return Promise.resolve({
        delivered: ['e1', 'e2'],
        skipped: [],
        delivered_count: 2,
        skipped_count: 0,
        hide_subbands: body.hide_subbands,
      });
    }
    currentRows = [];
    return Promise.resolve({
      delivered: ['e3'],
      skipped: [],
      delivered_count: 1,
      skipped_count: 0,
      hide_subbands: body.hide_subbands,
    });
  });
  Object.defineProperty(window, 'api', { configurable: true, value: { post } });

  render(<StrictMode><AdminWritingQueue /></StrictMode>);

  await screen.findByText('Học viên Một');
  fireEvent.click(screen.getByLabelText('Chọn tất cả bài đang hiển thị'));
  fireEvent.click(screen.getByRole('button', { name: 'Trả bài đã chọn' }));

  const firstDialog = await screen.findByRole('dialog', { name: 'Trả 2 bài cho học viên?' });
  const firstCheckbox = within(firstDialog).getByRole('checkbox', { name: /Ẩn điểm/ }) as HTMLInputElement;
  expect(firstCheckbox.checked).toBe(false);

  fireEvent.click(within(firstDialog).getByRole('button', { name: 'Trả bài đã chọn' }));

  await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
  expect(post).toHaveBeenNthCalledWith(1, '/admin/writing/essays/bulk-mark-delivered', {
    essay_ids: ['e1', 'e2'],
    hide_subbands: false,
  });
  await screen.findByText('Đã trả 2 bài và đồng bộ lại từ máy chủ.');

  // Next batch: check "Ẩn điểm", cancel, reopen -> resets to unchecked.
  await screen.findByText('Học viên Ba');
  fireEvent.click(screen.getByLabelText('Chọn bài của Học viên Ba'));
  fireEvent.click(screen.getByRole('button', { name: 'Trả bài đã chọn' }));

  const secondDialog = await screen.findByRole('dialog', { name: 'Trả 1 bài cho học viên?' });
  const secondCheckbox = within(secondDialog).getByRole('checkbox', { name: /Ẩn điểm/ }) as HTMLInputElement;
  expect(secondCheckbox.checked).toBe(false);
  fireEvent.click(secondCheckbox);
  expect(secondCheckbox.checked).toBe(true);
  fireEvent.click(within(secondDialog).getByRole('button', { name: 'Hủy' }));

  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());

  fireEvent.click(screen.getByRole('button', { name: 'Trả bài đã chọn' }));
  const reopenedDialog = await screen.findByRole('dialog', { name: 'Trả 1 bài cho học viên?' });
  const reopenedCheckbox = within(reopenedDialog).getByRole('checkbox', { name: /Ẩn điểm/ }) as HTMLInputElement;
  expect(reopenedCheckbox.checked).toBe(false);

  fireEvent.click(reopenedCheckbox);
  expect(reopenedCheckbox.checked).toBe(true);
  fireEvent.click(within(reopenedDialog).getByRole('button', { name: 'Trả bài đã chọn' }));

  await waitFor(() => expect(post).toHaveBeenCalledTimes(2));
  expect(post).toHaveBeenNthCalledWith(2, '/admin/writing/essays/bulk-mark-delivered', {
    essay_ids: ['e3'],
    hide_subbands: true,
  });
  await screen.findByText('Đã trả 1 bài (đã ẩn điểm) và đồng bộ lại từ máy chủ.');
});

it('K-D52-S084 does not claim scores are hidden when the backend does not echo hide_subbands=true', async () => {
  const row1 = makeRow('e1', 'Học viên Một');
  let currentRows = [row1];
  mockState.getQueuePage.mockImplementation(() => Promise.resolve(makePage(currentRows)));

  // An older backend ignores the unknown field and never echoes it back.
  const post = vi.fn(() => {
    currentRows = [];
    return Promise.resolve({ delivered: ['e1'], skipped: [], delivered_count: 1, skipped_count: 0 });
  });
  Object.defineProperty(window, 'api', { configurable: true, value: { post } });

  render(<AdminWritingQueue />);

  await screen.findByText('Học viên Một');
  fireEvent.click(screen.getByLabelText('Chọn bài của Học viên Một'));
  fireEvent.click(screen.getByRole('button', { name: 'Trả bài đã chọn' }));

  const dialog = await screen.findByRole('dialog', { name: 'Trả 1 bài cho học viên?' });
  fireEvent.click(within(dialog).getByRole('checkbox', { name: /Ẩn điểm/ }));
  fireEvent.click(within(dialog).getByRole('button', { name: 'Trả bài đã chọn' }));

  await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
  expect(post).toHaveBeenCalledWith('/admin/writing/essays/bulk-mark-delivered', { essay_ids: ['e1'], hide_subbands: true });
  const alert = await screen.findByText(/máy chủ chưa xác nhận đã ẩn điểm/);
  expect(alert.textContent).toContain('Đã trả 1 bài');
  expect(screen.queryByText(/đã ẩn điểm\) và đồng bộ lại/)).toBeNull();
});

it('K-D52-S084 surfaces skipped count alongside explicit hide_subbands=false mismatch', async () => {
  const row1 = makeRow('e1', 'Học viên Một');
  const row2 = makeRow('e2', 'Học viên Hai');
  let currentRows = [row1, row2];
  mockState.getQueuePage.mockImplementation(() => Promise.resolve(makePage(currentRows)));

  const post = vi.fn(() => {
    currentRows = [row2];
    return Promise.resolve({
      delivered: ['e1'],
      skipped: [{ id: 'e2', status: 'graded', reason: 'not_reviewed' }],
      delivered_count: 1,
      skipped_count: 1,
      hide_subbands: false,
    });
  });
  Object.defineProperty(window, 'api', { configurable: true, value: { post } });

  render(<AdminWritingQueue />);

  await screen.findByText('Học viên Một');
  fireEvent.click(screen.getByLabelText('Chọn tất cả bài đang hiển thị'));
  fireEvent.click(screen.getByRole('button', { name: 'Trả bài đã chọn' }));

  const dialog = await screen.findByRole('dialog', { name: 'Trả 2 bài cho học viên?' });
  fireEvent.click(within(dialog).getByRole('checkbox', { name: /Ẩn điểm/ }));
  fireEvent.click(within(dialog).getByRole('button', { name: 'Trả bài đã chọn' }));

  const alert = await screen.findByText(/máy chủ trả về tắt ẩn điểm/);
  expect(alert.textContent).toContain('Đã trả 1 bài');
  expect(alert.textContent).toContain('1 bài bị backend bỏ qua');
});

it('K-D52-S084 surfaces unexpected hide_subbands=true reverse mismatch alongside skipped count', async () => {
  const row1 = makeRow('e1', 'Học viên Một');
  const row2 = makeRow('e2', 'Học viên Hai');
  let currentRows = [row1, row2];
  mockState.getQueuePage.mockImplementation(() => Promise.resolve(makePage(currentRows)));

  const post = vi.fn(() => {
    currentRows = [row2];
    return Promise.resolve({
      delivered: ['e1'],
      skipped: [{ id: 'e2', status: 'graded', reason: 'not_reviewed' }],
      delivered_count: 1,
      skipped_count: 1,
      hide_subbands: true,
    });
  });
  Object.defineProperty(window, 'api', { configurable: true, value: { post } });

  render(<AdminWritingQueue />);

  await screen.findByText('Học viên Một');
  fireEvent.click(screen.getByLabelText('Chọn tất cả bài đang hiển thị'));
  fireEvent.click(screen.getByRole('button', { name: 'Trả bài đã chọn' }));

  const dialog = await screen.findByRole('dialog', { name: 'Trả 2 bài cho học viên?' });
  fireEvent.click(within(dialog).getByRole('button', { name: 'Trả bài đã chọn' }));

  expect(post).toHaveBeenCalledWith('/admin/writing/essays/bulk-mark-delivered', {
    essay_ids: ['e1', 'e2'],
    hide_subbands: false,
  });
  const alert = await screen.findByText(/máy chủ phản hồi đã bật ẩn điểm ngoài dự kiến/);
  expect(alert.textContent).toContain('Đã trả 1 bài');
  expect(alert.textContent).toContain('1 bài bị backend bỏ qua');
});
