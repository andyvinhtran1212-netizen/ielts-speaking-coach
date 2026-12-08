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

function activeCourses(totalCredits: number, overrides: Record<string, unknown> = {}) {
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
        credits: { balance: totalCredits, carry_balance: 0, carry_expires_at: null },
      },
    ],
    credits: { total: totalCredits, by_kind: { online: totalCredits, class: 0 } },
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
  it('distinguishes guest, write, buy, no-course, and unknown offers cleanly', () => {
    expect(writingSampleWriteOffer(null)).toBe('guest');
    expect(writingSampleWriteOffer({ signedIn: false, hasWritingPermission: true, hasActiveCourse: true, creditsLeft: 3 })).toBe('guest');
    expect(writingSampleWriteOffer({ signedIn: true, hasWritingPermission: true, hasActiveCourse: true, creditsLeft: 2 })).toBe('write');
    expect(writingSampleWriteOffer({ signedIn: true, hasWritingPermission: true, hasActiveCourse: true, creditsLeft: 0 })).toBe('buy');
    expect(writingSampleWriteOffer({ signedIn: true, hasWritingPermission: false, hasActiveCourse: true, creditsLeft: 5 })).toBe('no-course');
    expect(writingSampleWriteOffer({ signedIn: true, hasWritingPermission: true, hasActiveCourse: false, creditsLeft: 5 })).toBe('no-course');
    expect(writingSampleWriteOffer({ signedIn: true, hasWritingPermission: true, hasActiveCourse: true, creditsLeft: null })).toBe('unknown');
    expect(writingSampleWriteOffer({ signedIn: true, hasWritingPermission: true, hasActiveCourse: true, creditsLeft: 3, readFailed: true })).toBe('unknown');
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

  it('shows "Viết đề này ›" (/writing/dashboard) with noRedirect:true for signed-in learner with writing permission, active course, and credits', async () => {
    authState.status = 'signed-in';
    authState.user = { id: 'learner-1', email: 'a@example.com' };
    const getWith = vi.fn(async (path: string) => {
      if (path === '/auth/me') return baseMe({ permissions: ['writing'] });
      if (path === '/api/me/courses') return activeCourses(4);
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

  it('supports wildcard "all" permission and active class courses', async () => {
    authState.status = 'signed-in';
    authState.user = { id: 'learner-cls', email: 'cls@example.com' };
    const getWith = vi.fn(async (path: string) => {
      if (path === '/auth/me') return baseMe({ id: 'learner-cls', permissions: ['all'] });
      if (path === '/api/me/courses') {
        return {
          items: [
            { course_code: 'CLS-70', title: 'Lớp Writing 7.0', kind: 'class', state: 'active', expires_at: null, days_left: 20, can_renew: false, renew_order_code: null, credits: { balance: 2, carry_balance: 0, carry_expires_at: null } },
          ],
          credits: { total: 2, by_kind: { online: 0, class: 2 } },
          content_visible_until: null,
        };
      }
      throw new Error(`Unexpected path: ${path}`);
    });
    Object.defineProperty(window, 'api', { configurable: true, value: { getWith } });

    render(<WritingSampleWriteCta />);
    const writeLink = await screen.findByRole('link', { name: 'Viết đề này ›' });
    expect(writeLink.getAttribute('href')).toBe('/writing/dashboard');
  });

  it('shows "Đăng ký thêm lượt chấm" (coursesHref) + /account without href="/" when credits reach 0', async () => {
    authState.status = 'signed-in';
    authState.user = { id: 'learner-0', email: 'zero@example.com' };
    process.env.AVER_PUBLIC_COMMERCE = '1';
    const getWith = vi.fn(async (path: string) => {
      if (path === '/auth/me') return baseMe({ id: 'learner-0', permissions: ['writing'] });
      if (path === '/api/me/courses') return activeCourses(0);
      throw new Error(`Unexpected path: ${path}`);
    });
    Object.defineProperty(window, 'api', { configurable: true, value: { getWith } });

    render(<WritingSampleWriteCta />);
    await screen.findByText(/hiện đã hết lượt chấm AI/);
    expect(screen.getByRole('link', { name: 'Đăng ký thêm lượt chấm' }).getAttribute('href')).toBe('/courses');
    expect(screen.getByRole('link', { name: 'Xem tài khoản' }).getAttribute('href')).toBe('/account');
    expect(screen.queryByRole('link', { name: 'Viết đề này ›' })).toBeNull();
    expect(document.querySelector('a[href="/"]')).toBeNull();
  });

  it('drops "Đăng ký thêm lượt chấm" (no href="/" fallback) when AVER_PUBLIC_COMMERCE is off and credits reach 0', async () => {
    authState.status = 'signed-in';
    authState.user = { id: 'learner-0', email: 'zero@example.com' };
    const getWith = vi.fn(async (path: string) => {
      if (path === '/auth/me') return baseMe({ id: 'learner-0', permissions: ['writing'] });
      if (path === '/api/me/courses') return activeCourses(0);
      throw new Error(`Unexpected path: ${path}`);
    });
    Object.defineProperty(window, 'api', { configurable: true, value: { getWith } });

    render(<WritingSampleWriteCta />);
    await screen.findByText(/hiện đã hết lượt chấm AI/);
    expect(screen.queryByRole('link', { name: 'Đăng ký thêm lượt chấm' })).toBeNull();
    expect(screen.getByRole('link', { name: 'Xem tài khoản' }).getAttribute('href')).toBe('/account');
    expect(document.querySelector('a[href="/"]')).toBeNull();
  });

  it('shows no-course state with coursesHref() + /account when active course lacks writing permission or all courses expired', async () => {
    authState.status = 'signed-in';
    authState.user = { id: 'learner-speaking', email: 'spk@example.com' };
    process.env.AVER_PUBLIC_COMMERCE = '1';
    const getWith = vi.fn(async (path: string) => {
      if (path === '/auth/me') return baseMe({ id: 'learner-speaking', permissions: [] });
      if (path === '/api/me/courses') return activeCourses(4);
      throw new Error(`Unexpected path: ${path}`);
    });
    Object.defineProperty(window, 'api', { configurable: true, value: { getWith } });

    render(<WritingSampleWriteCta />);
    await screen.findByText(/Việc nộp bài cần một khoá học có lượt chấm AI/);
    expect(screen.getByRole('link', { name: 'Xem các khoá học' }).getAttribute('href')).toBe('/courses');
    expect(screen.getByRole('link', { name: 'Xem tài khoản' }).getAttribute('href')).toBe('/account');
    expect(screen.queryByRole('link', { name: 'Viết đề này ›' })).toBeNull();
    expect(screen.queryByRole('link', { name: 'Đã có khoá? Đăng nhập' })).toBeNull();
  });

  it('treats expired-only courses as no-course even when writing permission and carry credits remain', async () => {
    authState.status = 'signed-in';
    authState.user = { id: 'learner-exp-course', email: 'expc@example.com' };
    const getWith = vi.fn(async (path: string) => {
      if (path === '/auth/me') return baseMe({ id: 'learner-exp-course', permissions: ['writing'] });
      if (path === '/api/me/courses') {
        return {
          items: [
            { course_code: 'IELTS-WRITING-65', title: 'IELTS Writing 6.5+', kind: 'online', state: 'expired', expires_at: '2026-10-01T00:00:00Z', days_left: 0, can_renew: true, renew_order_code: null, credits: { balance: 2, carry_balance: 0, carry_expires_at: null } },
          ],
          credits: { total: 2, by_kind: { online: 2, class: 0 } },
          content_visible_until: null,
        };
      }
      throw new Error(`Unexpected path: ${path}`);
    });
    Object.defineProperty(window, 'api', { configurable: true, value: { getWith } });

    render(<WritingSampleWriteCta />);
    await screen.findByText(/Việc nộp bài cần một khoá học có lượt chấm AI/);
    expect(screen.getByRole('link', { name: 'Xem tài khoản' }).getAttribute('href')).toBe('/account');
    expect(screen.queryByRole('link', { name: 'Viết đề này ›' })).toBeNull();
  });

  it('falls back to guest view without redirecting when session returns 401', async () => {
    authState.status = 'signed-in';
    authState.user = { id: 'learner-expired', email: 'exp@example.com' };
    process.env.AVER_PUBLIC_COMMERCE = '1';
    const getWith = vi.fn(async () => {
      throw Object.assign(new Error('Unauthorized'), { status: 401 });
    });
    Object.defineProperty(window, 'api', { configurable: true, value: { getWith } });

    render(<WritingSampleWriteCta />);
    await waitFor(() => expect(getWith).toHaveBeenCalled());
    expect(screen.getByRole('link', { name: 'Xem các khoá học' }).getAttribute('href')).toBe('/courses');
    expect(screen.getByRole('link', { name: 'Đã có khoá? Đăng nhập' }).getAttribute('href')).toBe('/login');
  });

  it('shows neutral /account fallback without false "hết lượt" or "cần khoá" on 500 error', async () => {
    authState.status = 'signed-in';
    authState.user = { id: 'learner-err', email: 'err@example.com' };
    const getWith = vi.fn(async (path: string) => {
      if (path === '/auth/me') return baseMe({ id: 'learner-err', permissions: ['writing'] });
      throw Object.assign(new Error('Server error'), { status: 500 });
    });
    Object.defineProperty(window, 'api', { configurable: true, value: { getWith } });

    render(<WritingSampleWriteCta />);
    const account = await screen.findByRole('link', { name: 'Xem tài khoản' });
    expect(account.getAttribute('href')).toBe('/account');
    expect(screen.queryByText(/hiện đã hết lượt chấm AI/)).toBeNull();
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
