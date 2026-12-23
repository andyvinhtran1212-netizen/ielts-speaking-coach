import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const navState = vi.hoisted(() => ({
  search: '',
  push: vi.fn((href: string) => {
    const [, qs = ''] = href.split('?');
    navState.search = qs;
  }),
  replace: vi.fn((href: string) => {
    const [, qs = ''] = href.split('?');
    navState.search = qs;
  }),
}));

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: navState.push, replace: navState.replace }),
  useSearchParams: () => new URLSearchParams(navState.search),
}));

vi.mock('@/components/admin-access-gate', () => ({
  useAdminProfile: () => ({ id: 'admin-726', email: 'admin@test.local', role: 'admin' }),
}));

import { AdminListeningTests } from '@/app/(authed-admin-listening)/admin/listening/tests/admin-listening-tests';
import { AdminReadingContent } from '@/app/(authed-admin-reading-content)/admin/reading/content/admin-reading-content';

const EXPECTED_TABS = ['Đang dùng', 'Nháp', 'Đã đăng', 'Đã cất', 'Bản sao kỳ thi', 'Tất cả'];

beforeEach(() => {
  navState.search = '';
  navState.push.mockClear();
  navState.replace.mockClear();
  window.history.replaceState(null, '', '/admin/reading/content');
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  delete (window as { api?: unknown }).api;
});

describe('Mục 726 PR B — 6 tabs & archived code search', () => {
  it('Reading: opens on Đang dùng, switches all 6 tabs with exact API params, and offers Tìm cả bản đã cất', async () => {
    const calls: string[] = [];
    const get = vi.fn(async (path: string) => {
      calls.push(path);
      return { items: [], total: 0, limit: 25, offset: 0 };
    });
    Object.defineProperty(window, 'api', { configurable: true, value: { get } });

    render(<AdminReadingContent embedded hideBulkImport />);

    const nav = await screen.findByRole('navigation', { name: 'Lọc trạng thái' });
    const buttons = within(nav).getAllByRole('button');
    expect(buttons.map((b) => b.textContent)).toEqual(EXPECTED_TABS);
    expect(buttons[0].getAttribute('aria-current')).toBe('page');

    await waitFor(() => expect(calls[0]).toBeTruthy());
    const initialParams = new URL(calls[0], 'http://test.local').searchParams;
    expect(initialParams.get('status')).toBe('active');
    expect(initialParams.get('include_exam_copies')).toBe('false');
    expect(initialParams.get('exam_copies_only')).toBeNull();

    // Exact-code input is disabled when library is "Tất cả" (backend requires library).
    const searchInput = screen.getByLabelText(/Tìm theo mã chính xác/) as HTMLInputElement;
    expect(searchInput.disabled).toBe(true);

    // Switch to L3 Test, type code, submit -> 0 rows shows "Tìm cả bản đã cất"
    fireEvent.click(screen.getByRole('tab', { name: 'L3 Test' }));
    await waitFor(() => expect(searchInput.disabled).toBe(false));
    fireEvent.change(searchInput, { target: { value: 'OLD-CODE-1' } });
    fireEvent.click(screen.getByRole('button', { name: 'Tìm' }));

    const fallbackBtn = await screen.findByRole('button', { name: 'Tìm cả bản đã cất' });
    fireEvent.click(fallbackBtn);

    await waitFor(() => {
      const lastUrl = new URL(calls[calls.length - 1], 'http://test.local');
      expect(lastUrl.searchParams.get('library')).toBe('l3_test');
      expect(lastUrl.searchParams.get('identity')).toBe('OLD-CODE-1');
      expect(lastUrl.searchParams.get('status')).toBeNull();
      expect(lastUrl.searchParams.get('include_exam_copies')).toBe('true');
    });

    // Check Bản sao kỳ thi & Đã cất
    fireEvent.click(within(nav).getByRole('button', { name: 'Bản sao kỳ thi' }));
    await waitFor(() => {
      const u = new URL(calls[calls.length - 1], 'http://test.local');
      expect(u.searchParams.get('exam_copies_only')).toBe('true');
      expect(u.searchParams.get('include_exam_copies')).toBe('true');
      expect(u.searchParams.get('status')).toBeNull();
    });

    fireEvent.click(within(nav).getByRole('button', { name: 'Đã cất' }));
    await waitFor(() => {
      const u = new URL(calls[calls.length - 1], 'http://test.local');
      expect(u.searchParams.get('status')).toBe('archived');
      expect(u.searchParams.get('include_exam_copies')).toBe('false');
    });
  });

  it('Listening: opens on Đang dùng, maps all 6 tabs accurately, keeps server total, and shows Tìm cả bản đã cất', async () => {
    const calls: string[] = [];
    const get = vi.fn(async (path: string) => {
      calls.push(path);
      if (path.includes('search=OLD-LIS')) {
        return { items: [], total: 0, limit: 20, offset: 0 };
      }
      return {
        items: [{
          id: 't1',
          test_id: 'LIS-ACT-1',
          title: 'Active Listening',
          status: 'draft',
          test_type: 'full',
          exam_only: false,
          is_public: false,
          section_count: 4,
          audio_ready_count: 2,
          band_target: 7,
          accent_profile: ['UK'],
        }],
        total: 42,
        limit: 20,
        offset: 0,
      };
    });
    Object.defineProperty(window, 'api', { configurable: true, value: { get, patch: vi.fn() } });

    const view = render(<AdminListeningTests embedded />);
    const nav = await screen.findByRole('navigation', { name: 'Lọc trạng thái' });
    const buttons = within(nav).getAllByRole('button');
    expect(buttons.map((b) => b.textContent)).toEqual(EXPECTED_TABS);
    expect(buttons[0].getAttribute('aria-current')).toBe('page');

    // Draft row is accepted inside status=active and server total (42) is kept intact.
    expect(await screen.findByText('LIS-ACT-1')).toBeTruthy();
    expect(screen.getByText(/Trang 1\/3 · 42 test/)).toBeTruthy();
    const firstUrl = new URL(calls[0], 'http://test.local');
    expect(firstUrl.searchParams.get('status')).toBe('active');
    expect(firstUrl.searchParams.get('include_exam_copies')).toBe('false');

    // Render with empty search result on Đang dùng -> button switches to status=all keeping search
    navState.search = 'tab=items&type=tests&search=OLD-LIS';
    view.rerender(<AdminListeningTests embedded />);
    const fallbackBtn = await screen.findByRole('button', { name: 'Tìm cả bản đã cất' });
    fireEvent.click(fallbackBtn);
    expect(navState.push).toHaveBeenCalledWith(expect.stringContaining('status=all'));
    expect(navState.push).toHaveBeenCalledWith(expect.stringContaining('search=OLD-LIS'));

    // Bản sao kỳ thi sends exam_copies_only=true&include_exam_copies=true without status
    navState.search = 'tab=items&type=tests&status=copies';
    view.rerender(<AdminListeningTests embedded />);
    await waitFor(() => {
      const u = new URL(calls[calls.length - 1], 'http://test.local');
      expect(u.searchParams.get('exam_copies_only')).toBe('true');
      expect(u.searchParams.get('include_exam_copies')).toBe('true');
      expect(u.searchParams.get('status')).toBeNull();
    });
  });
});
