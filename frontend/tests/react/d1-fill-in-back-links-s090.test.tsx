// K-D52-S090 (58-danh-sach-sua-trang-va-nut.md:117, TESTPOLICY-0057): rendered React DOM
// coverage for /vocabulary/fill-in exit/back links targeting /vocabulary/hub?view=review
// directly with "Về Từ vựng" / "Rời phiên" instead of hopping through /exercises.
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const auth = vi.hoisted(() => ({
  status: 'signed-in' as 'signed-in' | 'signed-out',
  user: { id: 'learner-s090' } as { id: string } | null,
}));

vi.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams(),
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
}));
vi.mock('@/lib/auth/auth-provider', () => ({ useAuth: () => auth }));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));

import { D1ExercisePlayer } from '@/app/(authed-d1-exercise)/vocabulary/fill-in/d1-exercise-player';

const SESSION_ID = '11111111-1111-4111-8111-111111111111';
const EX_ID = '22222222-2222-4222-8222-222222222222';
const ATTEMPT_ID = '33333333-3333-4333-8333-333333333333';

const EXERCISE = {
  id: EX_ID,
  sentence: 'We must ___ to rapid climate changes.',
  answer: 'adapt',
  options: ['adapt', 'adopt', 'adept', 'avoid'],
  source: 'admin_fallback',
};

function stubRuntime(handler: (url: string, init?: RequestInit) => Promise<Response>) {
  (window as any).api = { base: 'https://api.test' };
  (window as any).getSupabase = () => ({
    auth: {
      getSession: async () => ({
        data: { session: { access_token: 'tok', user: { id: 'learner-s090' } } },
        error: null,
      }),
    },
  });
  vi.stubGlobal('fetch', vi.fn(handler));
}

beforeEach(() => {
  localStorage.clear();
  window.history.replaceState(null, '', '/vocabulary/fill-in');
  delete (window as any).__averAuthMeSingleFlight;
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  localStorage.clear();
  delete (window as any).api;
  delete (window as any).getSupabase;
  delete (window as any).__averAuthMeSingleFlight;
  window.history.replaceState(null, '', '/');
});

describe('K-D52-S090 /vocabulary/fill-in return links go directly to /vocabulary/hub?view=review', () => {
  it('disabled phase links "Về Từ vựng" straight to /vocabulary/hub?view=review', async () => {
    stubRuntime(async (url) => {
      if (url.endsWith('/auth/me')) {
        return new Response(JSON.stringify({ id: 'learner-s090', d1_enabled: false }), { status: 200 });
      }
      throw new Error(`unexpected ${url}`);
    });

    const { container } = render(<D1ExercisePlayer />);
    const link = await screen.findByRole('link', { name: 'Về Từ vựng' });
    expect(link.getAttribute('href')).toBe('/vocabulary/hub?view=review');
    expect(container.querySelector('a[href="/exercises"]')).toBeNull();
    expect(container.textContent).not.toContain('Về trang bài luyện');
  });

  it('rate_limited start phase links "Về Từ vựng" straight to /vocabulary/hub?view=review', async () => {
    stubRuntime(async (url) => {
      if (url.endsWith('/auth/me')) {
        return new Response(JSON.stringify({ id: 'learner-s090', d1_enabled: true }), { status: 200 });
      }
      if (url.endsWith('/api/exercises/d1/sessions')) {
        return new Response(JSON.stringify({ detail: { message: 'Hết lượt hôm nay' } }), { status: 429 });
      }
      throw new Error(`unexpected ${url}`);
    });

    const { container } = render(<D1ExercisePlayer />);
    fireEvent.click(await screen.findByRole('button', { name: 'Bắt đầu phiên mới' }));
    const link = await screen.findByRole('link', { name: 'Về Từ vựng' });
    expect(link.getAttribute('href')).toBe('/vocabulary/hub?view=review');
    expect(container.querySelector('a[href="/exercises"]')).toBeNull();
    expect(container.textContent).not.toContain('Về trang bài luyện');
  });

  it('attemptRateLimited during active play links "Rời phiên" straight to /vocabulary/hub?view=review and stops retrying 429', async () => {
    let attemptPosts = 0;
    stubRuntime(async (url) => {
      if (url.endsWith('/auth/me')) {
        return new Response(JSON.stringify({ id: 'learner-s090', d1_enabled: true }), { status: 200 });
      }
      if (url.endsWith('/api/exercises/d1/sessions')) {
        return new Response(JSON.stringify({ session_id: SESSION_ID, exercises: [EXERCISE], total: 1 }), { status: 201 });
      }
      if (url.endsWith(`/api/exercises/d1/${EX_ID}/attempt`)) {
        attemptPosts += 1;
        return new Response(JSON.stringify({ detail: 'Hết lượt trả lời' }), { status: 429 });
      }
      throw new Error(`unexpected ${url}`);
    });

    const { container } = render(<D1ExercisePlayer />);
    fireEvent.click(await screen.findByRole('button', { name: 'Bắt đầu phiên mới' }));
    fireEvent.click(await screen.findByRole('button', { name: 'adapt' }));
    const leave = await screen.findByRole('link', { name: 'Rời phiên' });
    expect(leave.getAttribute('href')).toBe('/vocabulary/hub?view=review');
    expect(container.querySelector('a[href="/exercises"]')).toBeNull();
    expect(attemptPosts).toBe(1);
  });

  it('summary phase links "Về Từ vựng" straight to /vocabulary/hub?view=review', async () => {
    stubRuntime(async (url) => {
      if (url.endsWith('/auth/me')) {
        return new Response(JSON.stringify({ id: 'learner-s090', d1_enabled: true }), { status: 200 });
      }
      if (url.endsWith('/api/exercises/d1/sessions')) {
        return new Response(JSON.stringify({ session_id: SESSION_ID, exercises: [EXERCISE], total: 1 }), { status: 201 });
      }
      if (url.endsWith(`/api/exercises/d1/${EX_ID}/attempt`)) {
        return new Response(JSON.stringify({
          attempt_id: ATTEMPT_ID,
          persisted: true,
          replayed: false,
          is_correct: true,
          correct_answer: 'adapt',
          score: 1,
          srs_updated: true,
          srs_rating: 'good',
        }), { status: 200 });
      }
      if (url.endsWith(`/api/exercises/d1/sessions/${SESSION_ID}/complete`)) {
        return new Response(JSON.stringify({
          session_id: SESSION_ID,
          correct_count: 1,
          total_count: 1,
          correct: [{ exercise_id: EX_ID, sentence: EXERCISE.sentence, answer: 'adapt' }],
          wrong: [],
        }), { status: 200 });
      }
      throw new Error(`unexpected ${url}`);
    });

    const { container } = render(<D1ExercisePlayer />);
    fireEvent.click(await screen.findByRole('button', { name: 'Bắt đầu phiên mới' }));
    fireEvent.click(await screen.findByRole('button', { name: 'adapt' }));
    await waitFor(() => expect((screen.getByRole('button', { name: 'Xem kết quả' }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByRole('button', { name: 'Xem kết quả' }));

    const link = await screen.findByRole('link', { name: 'Về Từ vựng' });
    expect(link.getAttribute('href')).toBe('/vocabulary/hub?view=review');
    expect(container.querySelector('a[href="/exercises"]')).toBeNull();
    expect(container.textContent).not.toContain('Về trang bài luyện');
  });
});
