import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const authState = vi.hoisted(() => ({
  status: 'signed-out' as 'initial-loading' | 'signed-in' | 'signed-out',
  user: null as { id: string; email: string | null } | null,
}));

vi.mock('@/lib/auth/auth-provider', () => ({
  useAuth: () => ({ status: authState.status, user: authState.user, signOut: vi.fn() }),
}));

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

beforeEach(() => {
  authState.status = 'signed-out';
  authState.user = null;
  delete process.env.AVER_PUBLIC_COMMERCE;
  delete (window as { api?: unknown }).api;
});

afterEach(() => {
  cleanup();
  if (savedCommerce === undefined) delete process.env.AVER_PUBLIC_COMMERCE;
  else process.env.AVER_PUBLIC_COMMERCE = savedCommerce;
  delete (window as { api?: unknown }).api;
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
    const view = render(<WritingSampleWriteCta />);
    expect(screen.queryByRole('link', { name: 'Xem các khoá học' })).toBeNull();
    expect(screen.getByRole('link', { name: 'Đã có khoá? Đăng nhập' }).getAttribute('href')).toBe('/login');

    process.env.AVER_PUBLIC_COMMERCE = '1';
    view.rerender(<WritingSampleWriteCta />);
    expect(screen.getByRole('link', { name: 'Xem các khoá học' }).getAttribute('href')).toBe('/courses');
    expect(screen.getByRole('link', { name: 'Đã có khoá? Đăng nhập' }).getAttribute('href')).toBe('/login');
  });

  it('shows "Viết đề này ›" (/writing/dashboard) with noRedirect:true for legacy writing code holder even with items:[] and 0 credits', async () => {
    authState.status = 'signed-in';
    authState.user = { id: 'learner-code', email: 'code@example.com' };
    const getWith = vi.fn(async (path: string) => {
      if (path === '/auth/me') return baseMe({ id: 'learner-code', permissions: ['writing'] });
      if (path === '/api/me/courses') return { items: [], credits: { total: 0, by_kind: { online: 0, class: 0 } } };
      throw new Error(`Unexpected path: ${path}`);
    });
    Object.defineProperty(window, 'api', { configurable: true, value: { getWith } });

    render(<WritingSampleWriteCta />);
    const writeLink = await screen.findByRole('link', { name: 'Viết đề này ›' });
    expect(writeLink.getAttribute('href')).toBe('/writing/dashboard');
    expect(getWith).toHaveBeenCalledWith('/auth/me', undefined, expect.objectContaining({ noRedirect: true }));
    expect(getWith).toHaveBeenCalledWith('/api/me/courses', undefined, expect.objectContaining({ noRedirect: true }));
    expect(screen.queryByRole('link', { name: 'Đã có khoá? Đăng nhập' })).toBeNull();
  });

  it('supports wildcard "all" permission even when /api/me/courses returns 500', async () => {
    authState.status = 'signed-in';
    authState.user = { id: 'learner-all', email: 'all@example.com' };
    const getWith = vi.fn(async (path: string) => {
      if (path === '/auth/me') return baseMe({ id: 'learner-all', permissions: ['all'] });
      throw Object.assign(new Error('Courses down'), { status: 500 });
    });
    Object.defineProperty(window, 'api', { configurable: true, value: { getWith } });

    render(<WritingSampleWriteCta />);
    const writeLink = await screen.findByRole('link', { name: 'Viết đề này ›' });
    expect(writeLink.getAttribute('href')).toBe('/writing/dashboard');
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

    render(<WritingSampleWriteCta />);
    await screen.findByText(/Việc nộp bài cần một khoá học có lượt chấm AI/);
    expect(screen.getByRole('link', { name: 'Xem các khoá học' }).getAttribute('href')).toBe('/courses');
    expect(screen.getByRole('link', { name: 'Xem tài khoản' }).getAttribute('href')).toBe('/account');
    expect(screen.queryByRole('link', { name: 'Viết đề này ›' })).toBeNull();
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

      render(<WritingSampleWriteCta />);
      await screen.findByText(/Việc nộp bài cần một khoá học có lượt chấm AI/);
      expect(screen.getByRole('link', { name: 'Xem tài khoản' }).getAttribute('href')).toBe('/account');
      expect(screen.queryByRole('link', { name: 'Viết đề này ›' })).toBeNull();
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

    const view = render(<WritingSampleWriteCta />);
    expect(await screen.findByRole('link', { name: 'Viết đề này ›' })).toBeTruthy();

    authState.user = { id: 'learner-expired', email: 'exp@example.com' };
    view.rerender(<WritingSampleWriteCta />);
    await waitFor(() => expect(screen.getByRole('link', { name: 'Đã có khoá? Đăng nhập' })).toBeTruthy());
    expect(screen.getByRole('link', { name: 'Xem các khoá học' }).getAttribute('href')).toBe('/courses');
    expect(screen.queryByRole('link', { name: 'Viết đề này ›' })).toBeNull();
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

    render(<WritingSampleWriteCta />);
    const account = await screen.findByRole('link', { name: 'Xem tài khoản' });
    expect(account.getAttribute('href')).toBe('/account');
    expect(screen.queryByText(/Việc nộp bài cần một khoá học/)).toBeNull();
    expect(screen.queryByRole('link', { name: 'Viết đề này ›' })).toBeNull();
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

    const view = render(<WritingSampleWriteCta />);
    expect(await screen.findByRole('link', { name: 'Viết đề này ›' })).toBeTruthy();

    authState.user = { id: 'learner-b', email: 'b@example.com' };
    view.rerender(<WritingSampleWriteCta />);
    expect(screen.queryByRole('link', { name: 'Viết đề này ›' })).toBeNull();
    await waitFor(() => expect(finishB).not.toBeNull());
    finishB!({ items: [], credits: { total: 0, by_kind: { online: 0, class: 0 } } });
    expect(await screen.findByRole('link', { name: 'Xem tài khoản' })).toBeTruthy();
    expect(screen.queryByRole('link', { name: 'Viết đề này ›' })).toBeNull();
    expect(screen.queryByRole('link', { name: 'Đã có khoá? Đăng nhập' })).toBeNull();
  });
});
