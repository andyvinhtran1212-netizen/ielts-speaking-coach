import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { AdminReadingContent } from '@/app/(authed-admin-reading-content)/admin/reading/content/admin-reading-content';

vi.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams(),
}));

vi.mock('@/components/admin-access-gate', () => ({
  useAdminProfile: () => ({ id: 'admin-1', email: 'admin@test.local', role: 'admin' }),
}));

const ROWS = [
  { id: 'r1', slug: 'draft-passage', library: 'l1_vocab', title: 'Draft Passage', status: 'draft', is_public: false, locked: false, share_active: false },
  { id: 'r2', slug: 'AVR-PUB-1', library: 'l3_test', title: 'Published Test', status: 'published', is_public: true, locked: false, share_active: false },
  { id: 'r3', slug: 'AVR-ARC-1', library: 'l3_test', title: 'Archived Test', status: 'archived', is_public: false, locked: false, share_active: false },
];

beforeEach(() => {
  window.history.replaceState(null, '', '/admin/reading/content');
  HTMLDialogElement.prototype.showModal = function showModal() { this.open = true; };
  HTMLDialogElement.prototype.close = function close() { this.open = false; };
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  delete (window as any).api;
});

it('K-D52-S082 renders Vietnamese status labels and localized readback errors', async () => {
  const get = vi.fn(async (path: string) => {
    if (path.includes('identity=AVR-PUB-1')) {
      return { items: [{ ...ROWS[1], is_public: true }], total: 1, limit: 1, offset: 0 };
    }
    return { items: ROWS, total: ROWS.length, limit: 25, offset: 0 };
  });
  const patch = vi.fn(async () => ({ test_id: 'AVR-PUB-1', is_public: false }));
  (window as unknown as { api: unknown }).api = { get, patch, post: vi.fn(), delete: vi.fn(), upload: vi.fn() };

  render(<AdminReadingContent />);

  const table = await screen.findByRole('table');
  expect(within(table).getByText('Nháp')).toBeTruthy();
  expect(within(table).getByText('Đã đăng')).toBeTruthy();
  expect(within(table).getByText('Đã lưu trữ')).toBeTruthy();
  expect(within(table).queryByText('draft')).toBeNull();
  expect(within(table).queryByText('published')).toBeNull();
  expect(within(table).queryByText('archived')).toBeNull();
  expect(screen.queryByText('02 · Canonical library')).toBeNull();

  const pubRow = within(table).getByText('Published Test').closest('tr')!;
  fireEvent.click(within(pubRow).getByRole('button', { name: 'Ẩn khỏi web' }));
  fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Xác nhận' }));

  const alert = await screen.findByRole('alert');
  expect(alert.textContent).toContain('Dữ liệu đọc lại chưa phản ánh trạng thái hiển thị.');
  expect(alert.textContent).not.toContain('Canonical readback');
});
