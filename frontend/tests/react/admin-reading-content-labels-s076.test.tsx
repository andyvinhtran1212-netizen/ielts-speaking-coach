import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { AdminReadingContent } from '@/app/(authed-admin-reading-content)/admin/reading/content/admin-reading-content';

beforeEach(() => {
  HTMLDialogElement.prototype.showModal = function showModal() { this.open = true; };
  HTMLDialogElement.prototype.close = function close() { this.open = false; };
});

vi.mock('next/navigation', () => ({ useSearchParams: () => new URLSearchParams() }));
vi.mock('@/components/admin-access-gate', () => ({ useAdminProfile: () => ({ id: 'admin-a' }) }));

function setApi(overrides: Partial<{ get: (p: string) => Promise<unknown>; upload: (p: string, b: FormData) => Promise<unknown> }>) {
  Object.defineProperty(window, 'api', {
    configurable: true,
    value: {
      get: vi.fn(overrides.get || (async () => ({ items: [], total: 0, limit: 25, offset: 0 }))),
      upload: vi.fn(overrides.upload || (async () => ({}))),
    },
  });
}

afterEach(() => {
  cleanup();
  delete (window as { api?: unknown }).api;
  vi.restoreAllMocks();
});

it('renders Vietnamese reading content headings, status pills, malformed warning, delete confirmation, and dry-run result', async () => {
  setApi({
    get: async () => ({
      items: [
        {
          id: 'r1',
          slug: 'AVR-READ-001',
          library: 'l3_test',
          title: 'Academic Test 1',
          status: 'published',
          content_audit_status: 'passed',
          updated_at: '2026-08-13T08:00:00Z',
        },
        {
          id: 'r2',
          slug: 'AVR-READ-OLD',
          library: 'l3_test',
          title: 'Historical Test 2',
          status: 'archived',
          updated_at: '2026-08-10T08:00:00Z',
        },
        { id: 'broken-row' },
      ],
      total: 3,
      limit: 25,
      offset: 0,
    }),
    upload: async () => ({
      dry_run: true,
      parsed_data: { content_type: 'reading_full_test', test_id: 'AVR-READ-002', title: 'New Test', total_questions: 40 },
      validation_errors: [],
      warnings: [],
    }),
  });

  render(<AdminReadingContent />);
  expect(screen.getByText('Reading · Quản lý nội dung')).toBeTruthy();
  expect(screen.getByRole('link', { name: '← Khu vực Reading' }).getAttribute('href')).toBe('/admin/reading');
  expect(screen.getByRole('heading', { name: 'Kiểm tra thử trước, lưu sau' })).toBeTruthy();
  expect(screen.getByText('02 · Thư viện chuẩn')).toBeTruthy();
  expect(screen.queryByText(/Content operations|Reading workspace|Dry-run trước|Canonical library/)).toBeNull();

  expect(await screen.findByText('Đã đăng')).toBeTruthy();
  expect(screen.getByText('Đã lưu trữ')).toBeTruthy();
  expect(screen.getByText('✓ Nội dung đã audit')).toBeTruthy();
  expect(screen.getByText('Đã loại 1 dòng không đúng định dạng; tổng từ máy chủ vẫn giữ nguyên.')).toBeTruthy();
  expect(screen.queryByText(/sai contract/i)).toBeNull();

  fireEvent.click(screen.getAllByRole('button', { name: 'Xóa' })[0]);
  const dialog = await screen.findByRole('dialog');
  expect(within(dialog).getByText(/Đề sẽ được chuyển lưu trữ: ẩn khỏi học viên/)).toBeTruthy();
  expect(within(dialog).queryByText(/archive/i)).toBeNull();
  fireEvent.click(within(dialog).getByRole('button', { name: 'Hủy' }));

  const fileInput = screen.getByLabelText(/Chọn tệp Markdown/) as HTMLInputElement;
  fireEvent.change(fileInput, { target: { files: [new File(['# test'], 'sample.md', { type: 'text/markdown' })] } });
  expect(await screen.findByText('KẾT QUẢ KIỂM TRA THỬ')).toBeTruthy();
  expect(screen.getByText('HỢP LỆ')).toBeTruthy();
  expect(screen.queryByText('DRY-RUN')).toBeNull();
  expect(screen.queryByText('VALID')).toBeNull();
});

it('shows Vietnamese malformed-list error without contract jargon', async () => {
  setApi({ get: async () => ({ unexpected: true }) });
  render(<AdminReadingContent />);
  await waitFor(() => {
    const alert = screen.getByRole('alert');
    expect(alert.textContent).toContain('Phản hồi danh sách không đúng định dạng.');
    expect(alert.textContent).not.toContain('contract');
  });
});
