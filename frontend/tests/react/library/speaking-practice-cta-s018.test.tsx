import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const authState = vi.hoisted(() => ({
  status: 'signed-out' as 'initial-loading' | 'signed-in' | 'signed-out',
  user: null as { id: string; email: string | null } | null,
}));

vi.mock('@/lib/auth/auth-provider', () => ({
  useAuth: () => ({ status: authState.status, user: authState.user, signOut: vi.fn() }),
}));

import {
  SpeakingPracticeCta,
  speakingPracticeOffer,
} from '@/app/(public-library)/library/speaking/[slug]/speaking-practice-cta';

const NEXT_PATH = '/library/speaking/describe-a-city-part-2';

function baseMe(overrides: Record<string, unknown> = {}) {
  return {
    id: 'learner-1',
    email: 'a@example.com',
    display_name: 'An',
    avatar_url: null,
    role: 'student',
    is_active: true,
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

function activeCourses(totalCredits: number) {
  return {
    items: [
      {
        course_code: 'IELTS-SPEAKING-65',
        title: 'IELTS Speaking 6.5+',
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

describe('speakingPracticeOffer', () => {
  it('distinguishes guest, practice, buy, no-course, and unknown offers cleanly', () => {
    expect(speakingPracticeOffer(null)).toBe('guest');
    expect(speakingPracticeOffer({ signedIn: false, speakingCourseAccess: true, creditsLeft: 3 })).toBe('guest');
    expect(speakingPracticeOffer({ signedIn: true, hasLegacySpeakingPermission: true, speakingCourseAccess: false, creditsLeft: 0 })).toBe('practice');
    expect(speakingPracticeOffer({ signedIn: true, speakingCourseAccess: true, creditsLeft: 2 })).toBe('practice');
    expect(speakingPracticeOffer({ signedIn: true, speakingCourseAccess: true, creditsLeft: 0 })).toBe('buy');
    expect(speakingPracticeOffer({ signedIn: true, speakingCourseAccess: false, creditsLeft: 5 })).toBe('no-course');
    expect(speakingPracticeOffer({ signedIn: true, speakingCourseAccess: true, creditsLeft: 3, readFailed: true })).toBe('unknown');
  });
});

describe('SpeakingPracticeCta', () => {
  it('hides "Xem các khoá" for guests when AVER_PUBLIC_COMMERCE is off and keeps login link', () => {
    render(<SpeakingPracticeCta nextPath={NEXT_PATH} />);
    expect(screen.queryByRole('link', { name: 'Xem các khoá' })).toBeNull();
    expect(screen.queryByRole('link', { name: 'Luyện đề này' })).toBeNull();
    const login = screen.getByRole('link', { name: 'Đã có khoá? Đăng nhập' });
    expect(login.getAttribute('href')).toBe(`/login?next=${encodeURIComponent(NEXT_PATH)}`);
  });

  it('points "Xem các khoá" to /courses for guests when AVER_PUBLIC_COMMERCE=1 (never /)', () => {
    process.env.AVER_PUBLIC_COMMERCE = '1';
    render(<SpeakingPracticeCta nextPath={NEXT_PATH} />);
    const courses = screen.getByRole('link', { name: 'Xem các khoá' });
    expect(courses.getAttribute('href')).toBe('/courses');
    expect(screen.getByRole('link', { name: 'Đã có khoá? Đăng nhập' })).toBeTruthy();
  });

  it('shows primary "Luyện đề này" (/speaking) for signed-in learners with active course and credits', async () => {
    authState.status = 'signed-in';
    authState.user = { id: 'learner-1', email: 'a@example.com' };
    const getWith = vi.fn(async (path: string) => {
      if (path === '/auth/me') return baseMe({ speaking_course_access: true });
      if (path === '/api/me/courses') return activeCourses(4);
      throw new Error(`Unexpected path: ${path}`);
    });
    Object.defineProperty(window, 'api', { configurable: true, value: { getWith } });

    render(<SpeakingPracticeCta nextPath={NEXT_PATH} />);
    const cta = await screen.findByRole('link', { name: 'Luyện đề này' });
    expect(cta.getAttribute('href')).toBe('/speaking');
    expect(screen.queryByRole('link', { name: 'Đã có khoá? Đăng nhập' })).toBeNull();
    expect(screen.queryByRole('link', { name: 'Xem các khoá' })).toBeNull();
    expect(getWith).toHaveBeenCalledWith('/api/me/courses', undefined, expect.objectContaining({ noRedirect: true }));
  });

  it('shows primary "Luyện đề này" (/speaking) for signed-in learners with legacy Speaking permission', async () => {
    authState.status = 'signed-in';
    authState.user = { id: 'learner-legacy', email: 'b@example.com' };
    const getWith = vi.fn(async (path: string) => {
      if (path === '/auth/me') return baseMe({ id: 'learner-legacy', permissions: ['practice_single'] });
      if (path === '/api/me/courses') return { items: [], credits: { total: 0, by_kind: { online: 0, class: 0 } } };
      throw new Error(`Unexpected path: ${path}`);
    });
    Object.defineProperty(window, 'api', { configurable: true, value: { getWith } });

    render(<SpeakingPracticeCta nextPath={NEXT_PATH} />);
    const cta = await screen.findByRole('link', { name: 'Luyện đề này' });
    expect(cta.getAttribute('href')).toBe('/speaking');
    expect(screen.queryByRole('link', { name: 'Đã có khoá? Đăng nhập' })).toBeNull();
  });

  it('shows "Đăng ký thêm lượt chấm" (/courses) when commerce is on and credits are 0, and falls back to /account when off', async () => {
    authState.status = 'signed-in';
    authState.user = { id: 'learner-0', email: 'c@example.com' };
    const getWith = vi.fn(async (path: string) => {
      if (path === '/auth/me') return baseMe({ id: 'learner-0', speaking_course_access: true });
      if (path === '/api/me/courses') return activeCourses(0);
      throw new Error(`Unexpected path: ${path}`);
    });
    Object.defineProperty(window, 'api', { configurable: true, value: { getWith } });

    process.env.AVER_PUBLIC_COMMERCE = '1';
    const first = render(<SpeakingPracticeCta nextPath={NEXT_PATH} />);
    const buy = await screen.findByRole('link', { name: 'Đăng ký thêm lượt chấm' });
    expect(buy.getAttribute('href')).toBe('/courses');
    expect(screen.queryByRole('link', { name: 'Đã có khoá? Đăng nhập' })).toBeNull();
    first.unmount();

    delete process.env.AVER_PUBLIC_COMMERCE;
    render(<SpeakingPracticeCta nextPath={NEXT_PATH} />);
    await screen.findByText(/hiện đã hết lượt chấm AI/);
    expect(screen.queryByRole('link', { name: 'Đăng ký thêm lượt chấm' })).toBeNull();
    expect(screen.getByRole('link', { name: 'Xem tài khoản' }).getAttribute('href')).toBe('/account');
  });

  it('falls back to guest view without redirecting when session returns 401', async () => {
    authState.status = 'signed-in';
    authState.user = { id: 'learner-expired', email: 'd@example.com' };
    process.env.AVER_PUBLIC_COMMERCE = '1';
    const getWith = vi.fn(async () => {
      throw Object.assign(new Error('Unauthorized'), { status: 401 });
    });
    Object.defineProperty(window, 'api', { configurable: true, value: { getWith } });

    render(<SpeakingPracticeCta nextPath={NEXT_PATH} />);
    await waitFor(() => expect(getWith).toHaveBeenCalled());
    expect(screen.getByRole('link', { name: 'Xem các khoá' }).getAttribute('href')).toBe('/courses');
    expect(screen.getByRole('link', { name: 'Đã có khoá? Đăng nhập' })).toBeTruthy();
  });

  it('drops prior account access immediately when account changes', async () => {
    authState.status = 'signed-in';
    authState.user = { id: 'learner-a', email: 'a@example.com' };
    let finishB: ((value: unknown) => void) | null = null;
    const getWith = vi.fn((path: string) => {
      if (authState.user?.id === 'learner-a') {
        if (path === '/auth/me') return Promise.resolve(baseMe({ id: 'learner-a', permissions: ['practice_single'] }));
        if (path === '/api/me/courses') return Promise.resolve(activeCourses(3));
      }
      if (path === '/auth/me') return Promise.resolve(baseMe({ id: 'learner-b' }));
      return new Promise((resolve) => { finishB = resolve; });
    });
    Object.defineProperty(window, 'api', { configurable: true, value: { getWith } });

    const view = render(<SpeakingPracticeCta nextPath={NEXT_PATH} />);
    expect(await screen.findByRole('link', { name: 'Luyện đề này' })).toBeTruthy();

    authState.user = { id: 'learner-b', email: 'b@example.com' };
    view.rerender(<SpeakingPracticeCta nextPath={NEXT_PATH} />);
    expect(screen.queryByRole('link', { name: 'Luyện đề này' })).toBeNull();
    await waitFor(() => expect(finishB).not.toBeNull());
    finishB!({ items: [], credits: { total: 0, by_kind: { online: 0, class: 0 } } });
    expect(await screen.findByRole('link', { name: 'Xem tài khoản' })).toBeTruthy();
    expect(screen.queryByRole('link', { name: 'Luyện đề này' })).toBeNull();
    expect(screen.queryByRole('link', { name: 'Đã có khoá? Đăng nhập' })).toBeNull();
  });

  it('does not show "Luyện đề này" for an active non-Speaking course even when credits > 0', async () => {
    authState.status = 'signed-in';
    authState.user = { id: 'learner-writing', email: 'w@example.com' };
    process.env.AVER_PUBLIC_COMMERCE = '1';
    const getWith = vi.fn(async (path: string) => {
      if (path === '/auth/me') return baseMe({ id: 'learner-writing', speaking_course_access: false });
      if (path === '/api/me/courses') return activeCourses(4);
      throw new Error(`Unexpected path: ${path}`);
    });
    Object.defineProperty(window, 'api', { configurable: true, value: { getWith } });

    render(<SpeakingPracticeCta nextPath={NEXT_PATH} />);
    await screen.findByText(/Việc này cần một khoá học/);
    expect(screen.queryByRole('link', { name: 'Luyện đề này' })).toBeNull();
    expect(screen.getByRole('link', { name: 'Xem các khoá' }).getAttribute('href')).toBe('/courses');
    expect(screen.getByRole('link', { name: 'Xem tài khoản' }).getAttribute('href')).toBe('/account');
    expect(screen.queryByRole('link', { name: 'Đã có khoá? Đăng nhập' })).toBeNull();
  });

  it('shows failure notice, retry button, and neutral /account fallback on /api/me/courses error, then restores practice link on retry', async () => {
    authState.status = 'signed-in';
    authState.user = { id: 'learner-err', email: 'e@example.com' };
    let coursesAttempt = 0;
    const getWith = vi.fn(async (path: string) => {
      if (path === '/auth/me') return baseMe({ id: 'learner-err', speaking_course_access: true });
      if (path === '/api/me/courses') {
        coursesAttempt += 1;
        if (coursesAttempt === 1) {
          throw Object.assign(new Error('Server error'), { status: 500 });
        }
        if (coursesAttempt === 2) {
          throw new TypeError('Failed to fetch');
        }
        return activeCourses(2);
      }
      throw new Error(`Unexpected path: ${path}`);
    });
    Object.defineProperty(window, 'api', { configurable: true, value: { getWith } });

    render(<SpeakingPracticeCta nextPath={NEXT_PATH} />);
    const account = await screen.findByRole('link', { name: 'Xem tài khoản' });
    expect(account.getAttribute('href')).toBe('/account');
    const alert = screen.getByRole('alert');
    expect(alert.textContent).toContain('Chưa kiểm tra được quyền luyện tập và lượt chấm của tài khoản');
    expect(screen.queryByText(/Server error|Failed to fetch/)).toBeNull();
    expect(screen.queryByText(/hết lượt chấm AI/)).toBeNull();
    expect(screen.queryByText(/Việc này cần một khoá học/)).toBeNull();
    expect(screen.queryByRole('link', { name: 'Luyện đề này' })).toBeNull();
    expect(screen.queryByRole('link', { name: 'Đã có khoá? Đăng nhập' })).toBeNull();

    // First retry hits a network error: failure stays visible and retry remains usable.
    fireEvent.click(screen.getByRole('button', { name: 'Thử lại' }));
    await waitFor(() => expect(coursesAttempt).toBe(2));
    const retryAfterNetworkError = await screen.findByRole('button', { name: 'Thử lại' });
    expect(screen.getByRole('alert').textContent).toContain('Chưa kiểm tra được quyền luyện tập và lượt chấm của tài khoản');
    expect(screen.getByRole('link', { name: 'Xem tài khoản' }).getAttribute('href')).toBe('/account');
    expect(screen.queryByRole('link', { name: 'Luyện đề này' })).toBeNull();

    // Second retry succeeds: primary practice CTA is restored and error clears.
    fireEvent.click(retryAfterNetworkError);
    const practiceLink = await screen.findByRole('link', { name: 'Luyện đề này' });
    expect(practiceLink.getAttribute('href')).toBe('/speaking');
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Thử lại' })).toBeNull();
  });
});
