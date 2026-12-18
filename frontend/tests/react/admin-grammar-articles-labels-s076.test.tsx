import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { AdminGrammarArticles } from '@/app/(authed-admin)/(grammar-articles)/admin/grammar/articles/admin-grammar-articles';

const navigation = vi.hoisted(() => ({ params: new URLSearchParams(), push: vi.fn(), replace: vi.fn() }));
vi.mock('next/navigation', () => ({ useSearchParams: () => navigation.params, useRouter: () => navigation }));
vi.mock('@/components/admin-access-gate', () => ({ useAdminProfile: () => ({ id: 'admin-1' }) }));

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

function installApi(get: ReturnType<typeof vi.fn>) {
  const api = { get, post: vi.fn(), patch: vi.fn(), delete: vi.fn() };
  Object.defineProperty(window, 'api', { configurable: true, value: api });
  return api;
}

describe('AdminGrammarArticles Vietnamese labels (K-D52-S076)', () => {
  it('renders Vietnamese labels and column headers while preserving pinned flow selectors', async () => {
    const get = vi.fn().mockResolvedValueOnce({
      total: 1,
      available_total: 2,
      categories: ['tenses'],
      analytics_status: { views: 'unavailable', saves: 'unavailable' },
      items: [{
        slug: 'past-perfect',
        title: 'Past Perfect',
        category: 'tenses',
        summary: 'Summary',
        band: 7,
        view_count: null,
        save_count: null,
        source_path: 'backend/content/tenses/past-perfect.md',
      }],
    }).mockImplementationOnce(() => new Promise(() => {}));

    installApi(get);
    const { container } = render(<AdminGrammarArticles />);

    expect(screen.getByRole('heading', { name: 'Trình duyệt bài viết', exact: true })).toBeTruthy();
    expect(screen.queryByRole('heading', { name: 'Articles browser', exact: true })).toBeNull();
    expect(screen.getByLabelText('Tìm tiêu đề hoặc slug')).toBeTruthy();
    expect(screen.getByText('backend/content/<category>/<slug>.md')).toBeTruthy();

    expect(await screen.findByText('1/2 bài viết')).toBeTruthy();
    expect(screen.getByText('Chọn một bài để xem trước')).toBeTruthy();
    expect(screen.getByText('Một phần số liệu sử dụng không khả dụng.')).toBeTruthy();
    expect(screen.getByText(/Lượt xem đang hiển thị —\./)).toBeTruthy();
    expect(screen.getByText(/Lượt lưu đang hiển thị —\./)).toBeTruthy();
    expect(screen.getByText(/Dấu — không có nghĩa là 0\./)).toBeTruthy();

    const headers = Array.from(container.querySelectorAll('thead th'), (node) => node.textContent);
    expect(headers).toEqual(['Bài viết', 'Danh mục', 'Band', 'Lượt xem', 'Lượt lưu', 'Nguồn', 'Xem trước']);
    expect(container.querySelector('td[data-label="Views"]')?.textContent).toBe('—');

    expect(screen.queryByText('Tìm title hoặc slug')).toBeNull();
    expect(screen.queryByText(/Chọn một bài để preview/)).toBeNull();
    expect(screen.queryByText(/Views đang hiển thị/)).toBeNull();
    expect(screen.queryByText(/Saves đang hiển thị/)).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Xem trước' }));
    expect(await screen.findByText('Đang tải xem trước…')).toBeTruthy();
    expect(screen.queryByText('Đang tải preview…')).toBeNull();
  });

  it('renders localized initial error and empty filter copy', async () => {
    const getError = vi.fn().mockRejectedValueOnce(new Error('503 unavailable'));
    installApi(getError);
    render(<AdminGrammarArticles />);
    expect(await screen.findByText('Không tải được bài viết.')).toBeTruthy();
    expect(screen.queryByText('Không tải được articles.')).toBeNull();

    cleanup();
    const getEmpty = vi.fn().mockResolvedValueOnce({
      total: 0,
      available_total: 0,
      categories: [],
      analytics_status: { views: 'complete', saves: 'complete' },
      items: [],
    });
    installApi(getEmpty);
    render(<AdminGrammarArticles />);
    expect(await screen.findByText('0 bài viết')).toBeTruthy();
    expect(screen.getByText('Không có bài viết khớp bộ lọc')).toBeTruthy();
    expect(screen.queryByText('0 articles')).toBeNull();
    expect(screen.queryByText('Không có article khớp bộ lọc')).toBeNull();
  });
});
