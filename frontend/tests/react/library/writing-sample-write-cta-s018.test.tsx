import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const authState = vi.hoisted(() => ({
  status: 'signed-out' as 'initial-loading' | 'signed-in' | 'signed-out',
  user: null as { id: string; email: string | null } | null,
}));

vi.mock('@/lib/auth/auth-provider', () => ({
  useAuth: () => ({ status: authState.status, user: authState.user, signOut: vi.fn() }),
}));

import { WritingShell } from '@/app/(authed-writing)/writing/dashboard/page-shell';
import { WritingBehavior } from '@/app/(authed-writing)/writing/dashboard/writing-behavior';
import {
  WritingSampleWriteCta,
  writingSampleWriteOffer,
} from '@/app/(public-library)/library/writing-samples/[slug]/writing-sample-write-cta';

function baseMe(overrides: Record<string, unknown> = {}) {
  return {
    id: 'learner-1',
    email: 'a@example.com',
    display_name: 'An',
    avatar_url: null,
    role: 'student',
    is_active: true,
    suspended: false,
    onboarding_completed: true,
    target_band: 7,
    exam_date: null,
    self_level: null,
    preferred_topics: [],
    permissions: [],
    vocab_bank_enabled: false,
    d1_enabled: false,
    d3_enabled: false,
    flashcard_enabled: false,
    vocab_curated_enabled: false,
    speaking_course_access: false,
    ...overrides,
  };
}

function activeCourses(totalCredits: number | null, overrides: Record<string, unknown> = {}) {
  return {
    items: [
      {
        course_code: 'IELTS-WRITING-65',
        title: 'IELTS Writing 6.5+',
        kind: 'online',
        state: 'active',
        expires_at: null,
        days_left: 30,
        can_renew: false,
        renew_order_code: null,
        credits: { balance: totalCredits ?? 0, carry_balance: 0, carry_expires_at: null },
      },
    ],
    credits: { total: totalCredits, by_kind: { online: totalCredits ?? 0, class: 0 } },
    content_visible_until: null,
    ...overrides,
  };
}

const savedCommerce = process.env.AVER_PUBLIC_COMMERCE;
const savedResizeObserver = globalThis.ResizeObserver;

beforeEach(() => {
  authState.status = 'signed-out';
  authState.user = null;
  delete process.env.AVER_PUBLIC_COMMERCE;
  delete (window as { api?: unknown }).api;
  delete (window as { WritingSubmitReceipt?: unknown }).WritingSubmitReceipt;
  window.sessionStorage.clear();
  window.history.replaceState({}, '', '/');
});

afterEach(() => {
  cleanup();
  if (savedCommerce === undefined) delete process.env.AVER_PUBLIC_COMMERCE;
  else process.env.AVER_PUBLIC_COMMERCE = savedCommerce;
  if (savedResizeObserver === undefined) delete (globalThis as { ResizeObserver?: unknown }).ResizeObserver;
  else globalThis.ResizeObserver = savedResizeObserver;
  delete (window as { api?: unknown }).api;
  delete (window as { WritingSubmitReceipt?: unknown }).WritingSubmitReceipt;
  window.sessionStorage.clear();
  window.history.replaceState({}, '', '/');
  vi.clearAllMocks();
});

describe('writingSampleWriteOffer', () => {
  it('distinguishes guest, write, no-course, and unknown offers cleanly', () => {
    expect(writingSampleWriteOffer(null)).toBe('guest');
    expect(writingSampleWriteOffer({ signedIn: false, hasWritingPermission: true })).toBe('guest');
    expect(writingSampleWriteOffer({ signedIn: true, hasWritingPermission: true })).toBe('write');
    expect(writingSampleWriteOffer({ signedIn: true, hasWritingPermission: true, readFailed: true })).toBe('write');
    expect(writingSampleWriteOffer({ signedIn: true, hasWritingPermission: false })).toBe('no-course');
    expect(writingSampleWriteOffer({ signedIn: true, hasWritingPermission: false, readFailed: true })).toBe('unknown');
  });
});

describe('WritingSampleWriteCta', () => {
  it('keeps guest markup when signed out (commerce off vs AVER_PUBLIC_COMMERCE=1)', () => {
    const view = render(<WritingSampleWriteCta sampleSlug="remote-work" />);
    expect(screen.queryByRole('link', { name: 'Xem các khoá học' })).toBeNull();
    expect(screen.getByRole('link', { name: 'Đã có khoá? Đăng nhập' }).getAttribute('href')).toBe('/login');

    process.env.AVER_PUBLIC_COMMERCE = '1';
    view.rerender(<WritingSampleWriteCta sampleSlug="remote-work" />);
    expect(screen.getByRole('link', { name: 'Xem các khoá học' }).getAttribute('href')).toBe('/courses');
    expect(screen.getByRole('link', { name: 'Đã có khoá? Đăng nhập' }).getAttribute('href')).toBe('/login');
  });

  it('shows a composer link that says the essay is not graded, with sample slug for legacy writing code holder even with items:[] and 0 credits', async () => {
    authState.status = 'signed-in';
    authState.user = { id: 'learner-code', email: 'code@example.com' };
    const getWith = vi.fn(async (path: string) => {
      if (path === '/auth/me') return baseMe({ id: 'learner-code', permissions: ['writing'] });
      if (path === '/api/me/courses') return { items: [], credits: { total: 0, by_kind: { online: 0, class: 0 } } };
      throw new Error(`Unexpected path: ${path}`);
    });
    Object.defineProperty(window, 'api', { configurable: true, value: { getWith } });

    const view = render(<WritingSampleWriteCta sampleSlug="remote-work" />);
    const writeLink = await screen.findByRole('link', { name: 'Mở trình soạn Writing ›' });
    expect(writeLink.getAttribute('href')).toBe('/writing/dashboard?compose=1&sample=remote-work');
    expect(screen.getByTestId('write-block').textContent).toBe(
      'Thử viết bài của bạn rồi so với bài 7.0. Trình soạn mở trống, bạn chép đề vào nếu cần; bài không được chấm. Mở trình soạn Writing ›',
    );
    expect(screen.queryByRole('link', { name: /Viết đề này/ })).toBeNull();
    expect(getWith).toHaveBeenCalledWith('/auth/me', undefined, expect.objectContaining({ noRedirect: true }));
    expect(getWith).toHaveBeenCalledWith('/api/me/courses', undefined, expect.objectContaining({ noRedirect: true }));
    expect(screen.queryByRole('link', { name: 'Đã có khoá? Đăng nhập' })).toBeNull();

    view.rerender(<WritingSampleWriteCta sampleSlug="urban-parks" />);
    expect(screen.getByRole('link', { name: 'Mở trình soạn Writing ›' }).getAttribute('href')).toBe(
      '/writing/dashboard?compose=1&sample=urban-parks',
    );
  });

  it('clicking CTA opens the /writing/dashboard composer as an ungraded scratchpad when permitted', async () => {
    authState.status = 'signed-in';
    authState.user = { id: 'learner-compose', email: 'compose@example.com' };
    const getWith = vi.fn(async (path: string) => {
      if (path === '/auth/me') return baseMe({ id: 'learner-compose', permissions: ['writing'] });
      if (path === '/api/me/courses') return activeCourses(3);
      if (path.startsWith('/api/student/permissions')) return { writing: true };
      if (path.startsWith('/api/writing/my-assignments')) return [];
      if (path.startsWith('/api/writing/my-essays')) return [];
      if (path.startsWith('/api/writing/prompt-bank')) return { items: [], enabled: false };
      throw new Error(`Unexpected getWith path: ${path}`);
    });
    const get = vi.fn(async (path: string) => getWith(path));
    const post = vi.fn(async () => ({}));
    const patchWith = vi.fn(async () => ({}));
    Object.defineProperty(window, 'api', { configurable: true, value: { get, getWith, post, patchWith } });
    Object.defineProperty(window, 'WritingSubmitReceipt', {
      configurable: true,
      value: { begin: vi.fn(), list: vi.fn(() => []), read: vi.fn(() => null), normalizeAck: vi.fn(), remove: vi.fn() },
    });
    globalThis.ResizeObserver = class {
      observe() {}
      disconnect() {}
      unobserve() {}
    } as unknown as typeof ResizeObserver;

    const ctaView = render(<WritingSampleWriteCta sampleSlug="remote-work" />);
    const writeLink = await screen.findByRole('link', { name: 'Mở trình soạn Writing ›' });
    const targetHref = writeLink.getAttribute('href')!;
    expect(targetHref).toBe('/writing/dashboard?compose=1&sample=remote-work');
    ctaView.unmount();

    window.history.replaceState({}, '', targetHref);
    const dashView = render(
      <>
        <WritingShell />
        <WritingBehavior />
      </>,
    );

    const modal = document.getElementById('submit-modal')!;
    await waitFor(() => expect(modal.classList.contains('hidden')).toBe(false));
    expect(document.getElementById('modal-content')!.classList.contains('hidden')).toBe(false);
    expect(document.getElementById('modal-title')!.textContent).toBe('Trình soạn bài viết');
    expect(document.getElementById('modal-prompt-meta')!.textContent).toBe('Tự viết tự do');
    expect(document.getElementById('modal-prompt-title')!.textContent).toBe('Trình soạn mở trống (chưa điền sẵn đề)');
    expect(document.getElementById('modal-prompt-text')!.textContent).toBe(
      'Đề của bài mẫu chưa được điền sẵn. Bạn viết nháp ở đây, hoặc đóng hộp này rồi chọn đề trong Bài giao hay Kho đề nếu muốn bài được chấm.',
    );
    expect(document.getElementById('modal-notice')!.textContent).toBe(
      'Đây là bản nháp tự do: không được chấm và chỉ lưu trên trình duyệt này.',
    );
    expect(document.body.textContent).not.toContain('G08');
    expect(document.getElementById('modal-btn-submit')!.classList.contains('hidden')).toBe(true);

    const textarea = document.getElementById('modal-essay-textarea') as HTMLTextAreaElement;
    expect(textarea.readOnly).toBe(false);
    fireEvent.input(textarea, { target: { value: 'Practice writing essay draft' } });
    expect(document.getElementById('modal-word-counter')!.textContent).toBe('4');

    fireEvent.click(document.getElementById('modal-btn-save')!);
    expect(document.getElementById('modal-save-status')!.classList.contains('hidden')).toBe(false);
    expect(document.getElementById('modal-save-status')!.textContent).toBe('Đã lưu bản nháp trên máy');
    expect(patchWith).not.toHaveBeenCalled();

    // Closing cleans ?compose & ?sample from URL and never leaks scratchpad into #retained-drafts.
    fireEvent.click(document.getElementById('modal-close')!);
    expect(modal.classList.contains('hidden')).toBe(true);
    expect(window.location.pathname).toBe('/writing/dashboard');
    expect(window.location.search).toBe('');
    expect(document.getElementById('retained-drafts')).toBeNull();
    dashView.unmount();

    // Reloading /writing/dashboard after closing keeps modal closed and #retained-drafts absent.
    const reloadView = render(
      <>
        <WritingShell />
        <WritingBehavior />
      </>,
    );
    await waitFor(() => expect(document.getElementById('assignments-empty')!.classList.contains('hidden')).toBe(false));
    expect(document.getElementById('submit-modal')!.classList.contains('hidden')).toBe(true);
    expect(document.getElementById('retained-drafts')).toBeNull();
    reloadView.unmount();

    // Re-opening via ?compose=1 restores the local scratchpad draft cleanly.
    window.history.replaceState({}, '', targetHref);
    render(
      <>
        <WritingShell />
        <WritingBehavior />
      </>,
    );
    await waitFor(() => expect(document.getElementById('submit-modal')!.classList.contains('hidden')).toBe(false));
    expect((document.getElementById('modal-essay-textarea') as HTMLTextAreaElement).value).toBe(
      'Practice writing essay draft',
    );
  });

  it('refuses to open the composer on ?compose=1 when writing permission is false', async () => {
    authState.status = 'signed-in';
    authState.user = { id: 'learner-no-write', email: 'nowrite@example.com' };
    const getWith = vi.fn(async (path: string) => {
      if (path.startsWith('/api/student/permissions')) return { writing: false };
      if (path.startsWith('/api/writing/my-assignments')) return [];
      if (path.startsWith('/api/writing/my-essays')) return [];
      if (path.startsWith('/api/writing/prompt-bank')) return { items: [], enabled: false };
      throw new Error(`Unexpected getWith path: ${path}`);
    });
    const get = vi.fn(async (path: string) => getWith(path));
    Object.defineProperty(window, 'api', { configurable: true, value: { get, getWith } });
    Object.defineProperty(window, 'WritingSubmitReceipt', {
      configurable: true,
      value: { begin: vi.fn(), list: vi.fn(() => []), read: vi.fn(() => null), normalizeAck: vi.fn(), remove: vi.fn() },
    });
    globalThis.ResizeObserver = class {
      observe() {}
      disconnect() {}
      unobserve() {}
    } as unknown as typeof ResizeObserver;

    window.history.replaceState({}, '', '/writing/dashboard?compose=1&sample=remote-work');
    render(
      <>
        <WritingShell />
        <WritingBehavior />
      </>,
    );

    const notice = await screen.findByText('Quyền Writing chưa được kích hoạt để mở trình soạn bài.');
    expect(notice).toBeTruthy();
    expect(document.getElementById('submit-modal')!.classList.contains('hidden')).toBe(true);
    expect((document.getElementById('modal-btn-submit') as HTMLButtonElement).disabled).toBe(true);
  });

  it('supports wildcard "all" permission even when /api/me/courses returns 500', async () => {
    authState.status = 'signed-in';
    authState.user = { id: 'learner-all', email: 'all@example.com' };
    const getWith = vi.fn(async (path: string) => {
      if (path === '/auth/me') return baseMe({ id: 'learner-all', permissions: ['all'] });
      throw Object.assign(new Error('Courses down'), { status: 500 });
    });
    Object.defineProperty(window, 'api', { configurable: true, value: { getWith } });

    render(<WritingSampleWriteCta sampleSlug="remote-work" />);
    const writeLink = await screen.findByRole('link', { name: 'Mở trình soạn Writing ›' });
    expect(writeLink.getAttribute('href')).toBe('/writing/dashboard?compose=1&sample=remote-work');
  });

  it('shows no-course state with coursesHref() + /account for course-only user without writing permission (including total: null)', async () => {
    authState.status = 'signed-in';
    authState.user = { id: 'learner-course-only', email: 'course@example.com' };
    process.env.AVER_PUBLIC_COMMERCE = '1';
    const getWith = vi.fn(async (path: string) => {
      if (path === '/auth/me') return baseMe({ id: 'learner-course-only', permissions: [] });
      if (path === '/api/me/courses') return activeCourses(null);
      throw new Error(`Unexpected path: ${path}`);
    });
    Object.defineProperty(window, 'api', { configurable: true, value: { getWith } });

    render(<WritingSampleWriteCta sampleSlug="remote-work" />);
    await screen.findByText(/Việc nộp bài cần một khoá học có lượt chấm AI/);
    expect(screen.getByRole('link', { name: 'Xem các khoá học' }).getAttribute('href')).toBe('/courses');
    expect(screen.getByRole('link', { name: 'Xem tài khoản' }).getAttribute('href')).toBe('/account');
    expect(screen.queryByRole('link', { name: /Mở trình soạn Writing/ })).toBeNull();
    expect(screen.queryByRole('link', { name: 'Đã có khoá? Đăng nhập' })).toBeNull();
    expect(document.querySelector('a[href="/"]')).toBeNull();
  });

  it('denies write CTA when account is inactive or suspended even with writing permission', async () => {
    for (const override of [{ is_active: false }, { suspended: true }]) {
      authState.status = 'signed-in';
      authState.user = { id: 'learner-blocked', email: 'blocked@example.com' };
      const getWith = vi.fn(async (path: string) => {
        if (path === '/auth/me') return baseMe({ id: 'learner-blocked', permissions: ['writing'], ...override });
        if (path === '/api/me/courses') return activeCourses(4);
        throw new Error(`Unexpected path: ${path}`);
      });
      Object.defineProperty(window, 'api', { configurable: true, value: { getWith } });

      render(<WritingSampleWriteCta sampleSlug="remote-work" />);
      await screen.findByText(/Việc nộp bài cần một khoá học có lượt chấm AI/);
      expect(screen.getByRole('link', { name: 'Xem tài khoản' }).getAttribute('href')).toBe('/account');
      expect(screen.queryByRole('link', { name: /Mở trình soạn Writing/ })).toBeNull();
      cleanup();
    }
  });

  it('transitions back to guest view without redirecting when session returns 401 after resolution', async () => {
    authState.status = 'signed-in';
    authState.user = { id: 'learner-ok', email: 'ok@example.com' };
    process.env.AVER_PUBLIC_COMMERCE = '1';
    const getWith = vi.fn(async (path: string) => {
      if (authState.user?.id === 'learner-ok') {
        if (path === '/auth/me') return baseMe({ id: 'learner-ok', permissions: ['writing'] });
        if (path === '/api/me/courses') return { items: [], credits: { total: 0, by_kind: { online: 0, class: 0 } } };
      }
      throw Object.assign(new Error('Unauthorized'), { status: 401 });
    });
    Object.defineProperty(window, 'api', { configurable: true, value: { getWith } });

    const view = render(<WritingSampleWriteCta sampleSlug="remote-work" />);
    expect(await screen.findByRole('link', { name: 'Mở trình soạn Writing ›' })).toBeTruthy();

    authState.user = { id: 'learner-expired', email: 'exp@example.com' };
    view.rerender(<WritingSampleWriteCta sampleSlug="remote-work" />);
    await waitFor(() => expect(screen.getByRole('link', { name: 'Đã có khoá? Đăng nhập' })).toBeTruthy());
    expect(screen.getByRole('link', { name: 'Xem các khoá học' }).getAttribute('href')).toBe('/courses');
    expect(screen.queryByRole('link', { name: /Mở trình soạn Writing/ })).toBeNull();
  });

  it('shows neutral /account fallback on 500 error or mismatched me.id !== accountId', async () => {
    authState.status = 'signed-in';
    authState.user = { id: 'learner-err', email: 'err@example.com' };
    const getWith = vi.fn(async (path: string) => {
      if (path === '/auth/me') return baseMe({ id: 'other-learner', permissions: ['writing'] });
      if (path === '/api/me/courses') return activeCourses(3);
      throw Object.assign(new Error('Server error'), { status: 500 });
    });
    Object.defineProperty(window, 'api', { configurable: true, value: { getWith } });

    render(<WritingSampleWriteCta sampleSlug="remote-work" />);
    const account = await screen.findByRole('link', { name: 'Xem tài khoản' });
    expect(account.getAttribute('href')).toBe('/account');
    expect(screen.queryByText(/Việc nộp bài cần một khoá học/)).toBeNull();
    expect(screen.queryByRole('link', { name: /Mở trình soạn Writing/ })).toBeNull();
    expect(screen.queryByRole('link', { name: 'Đã có khoá? Đăng nhập' })).toBeNull();
  });

  it('drops prior account write access immediately when account changes', async () => {
    authState.status = 'signed-in';
    authState.user = { id: 'learner-a', email: 'a@example.com' };
    let finishB: ((value: unknown) => void) | null = null;
    const getWith = vi.fn((path: string) => {
      if (authState.user?.id === 'learner-a') {
        if (path === '/auth/me') return Promise.resolve(baseMe({ id: 'learner-a', permissions: ['writing'] }));
        if (path === '/api/me/courses') return Promise.resolve(activeCourses(3));
      }
      if (path === '/auth/me') return Promise.resolve(baseMe({ id: 'learner-b', permissions: [] }));
      return new Promise((resolve) => { finishB = resolve; });
    });
    Object.defineProperty(window, 'api', { configurable: true, value: { getWith } });

    const view = render(<WritingSampleWriteCta sampleSlug="remote-work" />);
    expect(await screen.findByRole('link', { name: 'Mở trình soạn Writing ›' })).toBeTruthy();

    authState.user = { id: 'learner-b', email: 'b@example.com' };
    view.rerender(<WritingSampleWriteCta sampleSlug="remote-work" />);
    expect(screen.queryByRole('link', { name: /Mở trình soạn Writing/ })).toBeNull();
    await waitFor(() => expect(finishB).not.toBeNull());
    finishB!({ items: [], credits: { total: 0, by_kind: { online: 0, class: 0 } } });
    expect(await screen.findByRole('link', { name: 'Xem tài khoản' })).toBeTruthy();
    expect(screen.queryByRole('link', { name: /Mở trình soạn Writing/ })).toBeNull();
    expect(screen.queryByRole('link', { name: 'Đã có khoá? Đăng nhập' })).toBeNull();
  });
});
