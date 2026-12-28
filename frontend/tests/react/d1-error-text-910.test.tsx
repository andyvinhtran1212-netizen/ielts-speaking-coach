// Mục 910 đợt 2 (D-1196): rendered DOM check that D1 fill-in player renders
// its Vietnamese lead-in + new server message with zero English copy.
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const auth = vi.hoisted(() => ({
  status: 'signed-in' as 'signed-in' | 'signed-out',
  user: { id: 'learner-910' } as { id: string } | null,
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
        data: { session: { access_token: 'tok', user: { id: 'learner-910' } } },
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

describe('D1ExercisePlayer Vietnamese server errors (910 dot 2)', () => {
  it('renders lead-in plus new Vietnamese completion conflict message with zero English', async () => {
    const serverMsg = 'Còn câu chưa được lưu. Tải lại trang để làm nốt.';
    stubRuntime(async (url) => {
      if (url.endsWith('/auth/me')) {
        return new Response(JSON.stringify({ id: 'learner-910', d1_enabled: true }), { status: 200 });
      }
      if (url.endsWith('/api/exercises/d1/sessions')) {
        return new Response(
          JSON.stringify({ session_id: SESSION_ID, total: 1, exercises: [EXERCISE] }),
          { status: 201, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.includes(`/api/exercises/d1/${EX_ID}/attempt`)) {
        return new Response(
          JSON.stringify({
            attempt_id: ATTEMPT_ID,
            persisted: true,
            replayed: false,
            is_correct: true,
            correct_answer: 'adapt',
            score: 1,
            srs_updated: false,
            srs_rating: null,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.endsWith(`/api/exercises/d1/sessions/${SESSION_ID}/complete`)) {
        return new Response(
          JSON.stringify({ detail: { error: 'session_incomplete', message: serverMsg } }),
          { status: 409, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response('{}', { status: 404 });
    });

    render(<D1ExercisePlayer />);
    fireEvent.click(await screen.findByRole('button', { name: 'Bắt đầu phiên mới' }));
    fireEvent.click(await screen.findByRole('button', { name: 'adapt' }));
    const finishBtn = await screen.findByRole('button', { name: 'Xem kết quả' });
    await vi.waitFor(() => expect(finishBtn.hasAttribute('disabled')).toBe(false));
    fireEvent.click(finishBtn);

    const shown = await screen.findByText(/Chưa xác nhận được tổng kết: Còn câu chưa được lưu\. Tải lại trang để làm nốt\./);
    expect(shown.textContent).not.toMatch(/Every exercise|Session not found|HTTP 409/i);
  });
});
