import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const authState = { status: 'signed-in', user: { id: 'u-1' } };
vi.mock('@/lib/auth/auth-provider', () => ({ useAuth: () => authState }));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));

import { WritingShell } from '@/app/(authed-writing)/writing/dashboard/page-shell';
import { WritingBehavior } from '@/app/(authed-writing)/writing/dashboard/writing-behavior';
import { WRITING_UNASSIGNED_PROFILE_TITLE } from '@/lib/writing-empty-profile.mjs';

beforeEach(() => {
  vi.stubGlobal('ResizeObserver', class {
    observe() {}
    unobserve() {}
    disconnect() {}
  });
  Object.defineProperty(window, 'WritingSubmitReceipt', {
    configurable: true,
    value: {
      begin: vi.fn(),
      read: () => null,
      list: () => [],
      remove: vi.fn(),
      normalizeAck: vi.fn(),
    },
  });
  Object.defineProperty(window, 'WC', {
    configurable: true,
    value: {
      escapeHtml: (value: unknown) => String(value ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;'),
    },
  });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  delete (window as any).api;
  delete (window as any).WritingSubmitReceipt;
  delete (window as any).WC;
  vi.restoreAllMocks();
});

describe('D-023 Writing dashboard unassigned profile empty state', () => {
  it('replaces inline error with empty state + activation and home links when user has no student profile', async () => {
    const err = Object.assign(new Error(WRITING_UNASSIGNED_PROFILE_TITLE), { status: 403 });
    const getWith = vi.fn(async (path: string) => {
      if (path === '/api/student/permissions') return { writing: false };
      if (path === '/api/writing/my-assignments' || path === '/api/writing/my-essays') throw err;
      return {};
    });
    Object.defineProperty(window, 'api', { configurable: true, value: { get: vi.fn(async () => ({})), getWith, post: vi.fn() } });

    render(<><WritingShell /><WritingBehavior /></>);

    const assignmentsList = document.getElementById('assignments-list')!;
    const essaysList = document.getElementById('essays-list')!;

    await waitFor(() => {
      expect(assignmentsList.querySelector('.wd-empty')).toBeTruthy();
      expect(essaysList.querySelector('.wd-empty')).toBeTruthy();
    });

    for (const host of [assignmentsList, essaysList]) {
      expect(host.querySelector('.wd-inline-error')).toBeNull();
      expect(within(host).getByText('Bạn chưa có bài Writing nào')).toBeTruthy();
      expect(within(host).queryByText(/chưa được xếp lớp/)).toBeNull();
      expect(within(host).queryByRole('link', { name: 'Nhập mã kích hoạt' })).toBeNull();
      const homeLink = within(host).getByRole('link', { name: 'Về Hôm nay' });
      const accountLink = within(host).getByRole('link', { name: 'Khoá học và lượt AI' });
      expect(homeLink.getAttribute('href')).toBe('/home');
      expect(accountLink.getAttribute('href')).toBe('/account');
      expect(fireEvent.click(homeLink)).toBe(true);
      expect(fireEvent.click(accountLink)).toBe(true);
    }
    expect(document.getElementById('error')!.classList.contains('hidden')).toBe(true);
  });

  it('keeps inline error for archived profile and other 403 refusals', async () => {
    const archived = Object.assign(new Error('Hồ sơ học viên của bạn đã được lưu trữ. Vui lòng liên hệ giáo viên.'), {
      status: 403,
      code: 'student_archived',
    });
    const getWith = vi.fn(async (path: string) => {
      if (path === '/api/student/permissions') return { writing: false };
      if (path === '/api/writing/my-assignments' || path === '/api/writing/my-essays') throw archived;
      return {};
    });
    Object.defineProperty(window, 'api', { configurable: true, value: { get: vi.fn(async () => ({})), getWith, post: vi.fn() } });

    render(<><WritingShell /><WritingBehavior /></>);

    const assignmentsList = document.getElementById('assignments-list')!;
    await waitFor(() => expect(assignmentsList.querySelector('.wd-inline-error')).toBeTruthy());
    expect(assignmentsList.querySelector('.wd-empty')).toBeNull();
    expect(screen.queryByRole('link', { name: 'Nhập mã kích hoạt' })).toBeNull();
  });
});
