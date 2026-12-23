import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AdminWritingTips } from '@/app/(authed-admin-writing-tips)/admin/writing/tips/admin-writing-tips';

vi.mock('@/components/admin-access-gate', () => ({
  useAdminProfile: () => ({ id: 'admin-writing-tips' }),
}));

const searchParams = new URLSearchParams();
vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace: vi.fn() }),
  useSearchParams: () => searchParams,
}));

let get: ReturnType<typeof vi.fn>;
let upload: ReturnType<typeof vi.fn>;

beforeEach(() => {
  sessionStorage.clear();
  HTMLDialogElement.prototype.showModal = function showModal() { this.open = true; };
  HTMLDialogElement.prototype.close = function close() { this.open = false; };
  get = vi.fn(async (path: string) => {
    if (path.startsWith('/admin/writing/tips')) {
      return {
        tips: [
          {
            id: 'tip-1',
            title: 'Mở bài Task 2',
            slug: 'mo-bai-task-2',
            body_markdown: '# Mở bài',
            task_type: 'task_2',
            content_type: 'tip',
            category: 'ideas',
            published: true,
            display_order: 1,
            type_data: {},
            created_at: '2026-10-08T00:00:00Z',
            updated_at: '2026-10-08T00:00:00Z',
          },
        ],
      };
    }
    throw new Error(`unexpected GET ${path}`);
  });
  upload = vi.fn();
  Object.defineProperty(window, 'api', { configurable: true, value: { get, upload, post: vi.fn(), patch: vi.fn(), delete: vi.fn() } });
});

afterEach(() => {
  cleanup();
  sessionStorage.clear();
  delete (window as { api?: unknown }).api;
  vi.restoreAllMocks();
});

describe('AdminWritingTips localization (K-D52-S076)', () => {
  it('localizes hero, import preview/errors, card, and modal labels while keeping pinned controls', async () => {
    const { container } = render(<AdminWritingTips />);
    await screen.findByRole('heading', { level: 3, name: 'Mở bài Task 2' });

    // Hero + overview + pinned controls
    expect(screen.getByText('Writing · Kho nội dung', { exact: true })).toBeTruthy();
    expect(screen.getByRole('heading', { level: 1, name: 'Mẹo viết' })).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Không gian Writing' }).getAttribute('href')).toBe('/admin/writing');
    expect(screen.getByRole('button', { name: 'Thêm nội dung' })).toBeTruthy();
    expect(screen.getByText('chỉ quản trị viên nhìn thấy', { exact: true })).toBeTruthy();

    // Controls + card
    expect(screen.getByPlaceholderText('Tiêu đề, slug, danh mục…')).toBeTruthy();
    expect(screen.getByText('Danh mục', { exact: true })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Ẩn khỏi học viên' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Sửa' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Xóa' })).toBeTruthy();

    // Import section initial copy
    expect(screen.getByText('Nhập tệp có kiểm soát', { exact: true })).toBeTruthy();
    expect(screen.getByText('Chạy thử để kiểm tra siêu dữ liệu và xem trước nội dung; chỉ cho phép lưu khi tệp hợp lệ.')).toBeTruthy();
    expect(screen.getByText('Chọn tệp .md', { exact: true })).toBeTruthy();

    // Replaced strings absent
    for (const oldText of [
      'Writing · Content library',
      'Writing workspace',
      'Import có kiểm soát',
      'Dry-run để kiểm tra metadata và xem trước nội dung; commit chỉ mở khi file hợp lệ.',
      'Chọn file .md',
      'chỉ admin nhìn thấy',
      'Category',
    ]) {
      expect(screen.queryByText(oldText, { exact: true })).toBeNull();
    }

    // Import error state
    upload.mockResolvedValueOnce({
      parsed_data: null,
      validation_errors: [{ field: 'frontmatter', message: 'Thiếu YAML frontmatter' }],
      dry_run: true,
      committed_id: null,
      action: null,
    });
    const fileInput = screen.getByLabelText(/Chọn tệp \.md/) as HTMLInputElement;
    fireEvent.change(fileInput, { target: { files: [new File(['# broken'], 'broken.md', { type: 'text/markdown' })] } });
    expect(await screen.findByRole('heading', { level: 3, name: 'Tệp chưa hợp lệ' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Chọn tệp khác' })).toBeTruthy();
    expect(screen.queryByText('File chưa hợp lệ', { exact: true })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Chọn file khác' })).toBeNull();

    // Import valid preview state
    upload.mockResolvedValueOnce({
      parsed_data: {
        content_type: 'tip',
        title: 'Mẹo hợp lệ',
        slug: 'meo-hop-le',
        task_type: 'task_2',
        category: 'ideas',
        published: true,
        display_order: 1,
        type_data: {},
        body_markdown: '# Preview',
      },
      validation_errors: [],
      dry_run: true,
      committed_id: null,
      action: null,
    });
    fireEvent.change(fileInput, { target: { files: [new File(['# valid'], 'valid.md', { type: 'text/markdown' })] } });
    expect(await screen.findByRole('heading', { level: 3, name: 'Mẹo hợp lệ' })).toBeTruthy();
    expect(screen.getByText('Sẽ phát hành', { exact: true })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Xóa xem trước' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Lưu vào thư viện' })).toBeTruthy();
    expect(screen.queryByText('Sẽ publish', { exact: true })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Xóa preview' })).toBeNull();

    // Editor dialog labels
    fireEvent.click(screen.getByRole('button', { name: 'Thêm nội dung' }));
    const dialog = await screen.findByRole('dialog', { name: 'Tạo nội dung mới' });
    expect(within(dialog).getByLabelText('Danh mục')).toBeTruthy();
    expect(within(dialog).getByText('Xem trước đã khử mã độc', { exact: true })).toBeTruthy();
    expect(within(dialog).getByRole('button', { name: 'Lưu & đối chiếu' })).toBeTruthy();
    expect(within(dialog).queryByLabelText('Category')).toBeNull();
    expect(within(dialog).queryByText('Preview đã khử độc', { exact: true })).toBeNull();
  });
});
