import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AdminWritingTips } from '@/app/(authed-admin-writing-tips)/admin/writing/tips/admin-writing-tips';

vi.mock('@/components/admin-access-gate', () => ({
  useAdminProfile: () => ({ id: 'admin-1315' }),
}));

const searchParams = new URLSearchParams();
vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace: vi.fn() }),
  useSearchParams: () => searchParams,
}));

let storedTip: Record<string, unknown>;
let get: ReturnType<typeof vi.fn>;
let upload: ReturnType<typeof vi.fn>;

beforeEach(() => {
  sessionStorage.clear();
  storedTip = {
    id: 'tip-1315',
    title: 'Mẹo cũ',
    slug: 'meo-1315',
    body_markdown: 'Nội dung mới.',
    task_type: 'task_2',
    content_type: 'tip',
    category: 'ideas',
    published: true,
    display_order: 7,
    type_data: {},
    created_at: '2026-10-08T00:00:00Z',
    updated_at: '2026-10-08T00:00:00Z',
  };
  get = vi.fn(async (path: string) => {
    if (path === '/admin/writing/tips/tip-1315') return storedTip;
    if (path.startsWith('/admin/writing/tips')) return { tips: [storedTip] };
    throw new Error(`unexpected GET ${path}`);
  });
  upload = vi.fn();
  Object.defineProperty(window, 'api', {
    configurable: true,
    value: { get, upload, post: vi.fn(), patch: vi.fn(), delete: vi.fn() },
  });
});

afterEach(() => {
  cleanup();
  sessionStorage.clear();
  delete (window as { api?: unknown }).api;
  vi.restoreAllMocks();
});

describe('AdminWritingTips re-import warnings & commit reconciliation (1315 PR 1)', () => {
  it('shows server warnings in preview and confirms commit for an omitted-published live tip', async () => {
    const warnText = 'Bài này đang mở cho học viên. Lưu tệp này sẽ ẩn bài.';
    upload
      .mockResolvedValueOnce({
        parsed_data: {
          content_type: 'tip',
          title: 'Mẹo mới',
          slug: 'meo-1315',
          task_type: 'task_2',
          category: 'ideas',
          published: true,
          display_order: 7,
          type_data: {},
          body_markdown: 'Nội dung mới.',
        },
        validation_errors: [],
        warnings: [warnText],
        dry_run: true,
        committed_id: null,
        action: null,
      })
      .mockImplementationOnce(async () => {
        storedTip = { ...storedTip, title: 'Mẹo mới' };
        return {
          parsed_data: {
            content_type: 'tip',
            title: 'Mẹo mới',
            slug: 'meo-1315',
            task_type: 'task_2',
            category: 'ideas',
            published: true,
            display_order: 7,
            type_data: {},
            body_markdown: 'Nội dung mới.',
          },
          validation_errors: [],
          warnings: [],
          dry_run: false,
          committed_id: 'tip-1315',
          action: 'updated',
        };
      });

    const { container } = render(<AdminWritingTips />);
    await screen.findByRole('heading', { level: 3, name: 'Mẹo cũ' });

    const fileInput = container.querySelector('.awt-drop input[type="file"]') as HTMLInputElement;
    fireEvent.change(fileInput, { target: { files: [new File(['---'], 'meo.md', { type: 'text/markdown' })] } });

    expect(await screen.findByText(warnText)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Lưu vào thư viện' }));

    await waitFor(() => expect(screen.getByText('Đã đối chiếu từ máy chủ')).toBeTruthy());
    expect(screen.queryByText('Chưa đối chiếu được thao tác')).toBeNull();
  });

  it('reconciles cleanly when published/display_order changed between preview and commit', async () => {
    upload
      .mockResolvedValueOnce({
        parsed_data: {
          content_type: 'tip',
          title: 'Mẹo mới',
          slug: 'meo-1315',
          task_type: 'task_2',
          category: 'ideas',
          published: true,
          display_order: 7,
          type_data: {},
          body_markdown: 'Nội dung mới.',
        },
        validation_errors: [],
        warnings: [],
        dry_run: true,
        committed_id: null,
        action: null,
      })
      .mockImplementationOnce(async () => {
        // Another admin hid the tip and changed order before commit ran.
        storedTip = { ...storedTip, title: 'Mẹo mới', published: false, display_order: 15 };
        return {
          parsed_data: {
            content_type: 'tip',
            title: 'Mẹo mới',
            slug: 'meo-1315',
            task_type: 'task_2',
            category: 'ideas',
            published: false,
            display_order: 15,
            type_data: {},
            body_markdown: 'Nội dung mới.',
          },
          validation_errors: [],
          warnings: [],
          dry_run: false,
          committed_id: 'tip-1315',
          action: 'updated',
        };
      });

    const { container } = render(<AdminWritingTips />);
    await screen.findByRole('heading', { level: 3, name: 'Mẹo cũ' });

    const fileInput = container.querySelector('.awt-drop input[type="file"]') as HTMLInputElement;
    fireEvent.change(fileInput, { target: { files: [new File(['---'], 'meo.md', { type: 'text/markdown' })] } });

    await screen.findByRole('button', { name: 'Lưu vào thư viện' });
    fireEvent.click(screen.getByRole('button', { name: 'Lưu vào thư viện' }));

    await waitFor(() => expect(screen.getByText('Đã đối chiếu từ máy chủ')).toBeTruthy());
    expect(screen.queryByText('Chưa đối chiếu được thao tác')).toBeNull();
  });
});
