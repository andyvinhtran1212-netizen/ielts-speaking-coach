// Mục 674 · D-820: /admin/library on the v2 admin kit.
// UI-only change: reads, write payloads and error states stay as they were.
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

const nav = { params: new URLSearchParams(), replace: vi.fn() };

vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace: nav.replace }),
  useSearchParams: () => nav.params,
}));
vi.mock('@/styles/av2/fonts', () => ({ av2FontClass: 'av2-font-test' }));

import { AdminLibrary } from '@/app/(authed-admin)/(library)/admin/library/admin-library';
import AdminLibraryLayout from '@/app/(authed-admin)/(library)/layout';

const row = (id: string, over: Record<string, unknown> = {}) => ({
  id, slug: `slug-${id}`, title_en: `Title ${id}`, task_type: 'task2', question_type: 'opinion', task1_subtype: null,
  topic_slug: 'cities', published: false, published_at: null, updated_at: '2026-11-01T00:00:00+00:00', blockers: [], ...over,
});
const list = (items: unknown[]) => ({
  items, total: items.length, page: 1, page_size: 50, counts: { all: items.length, published: 0, draft: items.length },
  topics: [{ slug: 'cities', label_vi: 'Đô thị' }, { slug: 'work', label_vi: 'Công việc' }],
});

function mockApi(api: Record<string, unknown>) {
  Object.defineProperty(window, 'api', { configurable: true, value: api });
}

afterEach(() => {
  cleanup();
  nav.params = new URLSearchParams();
  nav.replace.mockReset();
  delete (window as { api?: unknown }).api;
  vi.restoreAllMocks();
});

describe('/admin/library', () => {
  it('shows a failed read as an error with retry, never as an empty shelf', async () => {
    const getWith = vi.fn<(...args: unknown[]) => Promise<unknown>>()
      .mockRejectedValueOnce(new Error('máy chủ bận')).mockResolvedValueOnce(list([row('a')]));
    mockApi({ getWith });
    render(<AdminLibrary />);
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('Chưa tải được danh sách: máy chủ bận');
    expect(screen.queryByText('Chưa có mục nào được nhập vào kệ này.')).toBeNull();
    fireEvent.click(within(alert).getByRole('button', { name: 'Tải lại' }));
    expect(await screen.findByText('Title a')).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(getWith).toHaveBeenCalledTimes(2);
  });

  it('exposes the rows as a table and keeps one h1', async () => {
    mockApi({ getWith: vi.fn(async () => list([row('a')])) });
    render(<AdminLibrary />);
    const table = await screen.findByRole('table', { name: 'Bài mẫu Writing' });
    expect(within(table).getAllByRole('columnheader').map((cell) => cell.textContent)).toEqual(['Chọn', 'Tiêu đề', 'Loại', 'Chủ đề', 'Tình trạng', 'Thao tác']);
    expect(within(table).getAllByRole('cell')).toHaveLength(6);
    expect(screen.getAllByRole('heading', { level: 1 })).toHaveLength(1);
  });

  it('publishes the selected ids and lists every refusal with its reason', async () => {
    const getWith = vi.fn(async () => list([row('a'), row('b')]));
    const postWith = vi.fn<(...args: unknown[]) => Promise<unknown>>(async () => ({ changed: ['a'], unchanged: [], audit_logged: true, rejected: [{ id: 'b', slug: 'slug-b', reasons: [{ code: 'E', message: 'Chưa duyệt nội dung.' }] }] }));
    mockApi({ getWith, postWith, post: postWith });
    render(<AdminLibrary />);
    fireEvent.click(await screen.findByRole('checkbox', { name: 'Chọn slug-a' }));
    fireEvent.click(screen.getByRole('checkbox', { name: 'Chọn slug-b' }));
    fireEvent.click(screen.getByRole('button', { name: 'Đăng mục đã chọn' }));
    expect(await screen.findByText(/Chưa duyệt nội dung\./)).toBeTruthy();
    expect(postWith).toHaveBeenCalledTimes(1);
    expect(postWith.mock.calls[0].slice(0, 2)).toEqual(['/admin/library/writing-samples/publish', { ids: ['a', 'b'], published: true }]);
    await waitFor(() => expect(getWith).toHaveBeenCalledTimes(2));
  });

  it('saves only the changed fields of a row', async () => {
    const patch = vi.fn<(...args: unknown[]) => Promise<unknown>>(async () => ({ changed: ['topic_slug'], audit_logged: true }));
    mockApi({ getWith: vi.fn(async () => list([row('a')])), patchWith: patch, patch });
    render(<AdminLibrary />);
    fireEvent.click(await screen.findByRole('button', { name: 'Sửa' }));
    const form = screen.getByRole('group', { name: 'Sửa slug-a' });
    fireEvent.change(within(form).getByLabelText('Chủ đề'), { target: { value: 'work' } });
    fireEvent.click(within(form).getByRole('button', { name: 'Lưu' }));
    expect(await screen.findByText('Đã lưu “slug-a”.')).toBeTruthy();
    expect(patch.mock.calls[0].slice(0, 2)).toEqual(['/admin/library/writing-samples/a', { topic_slug: 'work' }]);
  });

  it('switches shelf through the URL', async () => {
    mockApi({ getWith: vi.fn(async () => list([])) });
    render(<AdminLibrary />);
    fireEvent.click(screen.getByRole('tab', { name: 'Đề Speaking' }));
    expect(nav.replace).toHaveBeenCalledWith('/admin/library?tab=speaking');
    expect(await screen.findByText('Chưa có mục nào được nhập vào kệ này.')).toBeTruthy();
  });
});

it('the layout provides the v2 fonts and no longer loads the old page stylesheet', () => {
  render(<AdminLibraryLayout><p>nội dung</p></AdminLibraryLayout>);
  expect(screen.getByText('nội dung').closest('.av2-font-test')).toBeTruthy();
  expect(document.querySelector('link[rel="stylesheet"]')).toBeNull();
});
