import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const authState = vi.hoisted(() => ({
  status: 'signed-in' as 'loading' | 'signed-in' | 'signed-out',
  user: { id: 'u-1', email: 'u1@example.com' } as { id: string; email?: string } | null,
}));

vi.mock('@/lib/auth/auth-provider', () => ({
  useAuth: () => authState,
}));

import { SpeakingPaceTrendCard } from '@/components/learner/speaking-pace-trend-card';
import type { ApiGetJson } from '@/lib/openapi-contract';

type Payload = ApiGetJson<'/api/speaking/pace-trend'>;

beforeEach(() => {
  authState.status = 'signed-in';
  authState.user = { id: 'u-1', email: 'u1@example.com' };
});

afterEach(() => {
  cleanup();
  delete (window as { api?: unknown }).api;
  vi.restoreAllMocks();
});

describe('SpeakingPaceTrendCard (SPK-PACE-TREND-1)', () => {
  it('shows eligible Parts with neutral wording, hides Parts with < 5 current answers, and flags insufficient previous window', async () => {
    const payload: Payload = {
      current_days: 30,
      previous_days: 30,
      min_samples: 5,
      parts: [
        { part: 1, current: null, previous: { median_wpm: 112, sample_count: 6 } },
        { part: 2, current: { median_wpm: 128.4, sample_count: 7 }, previous: { median_wpm: 116.2, sample_count: 5 } },
        { part: 3, current: { median_wpm: 119.6, sample_count: 6 }, previous: null },
      ],
    };
    const getWith = vi.fn(async () => payload);
    (window as unknown as { api: unknown }).api = { getWith };

    render(<SpeakingPaceTrendCard />);

    const card = await screen.findByTestId('speaking-pace-trend-card');
    expect(getWith).toHaveBeenCalledWith(
      '/api/speaking/pace-trend',
      undefined,
      expect.objectContaining({ noRedirect: true }),
    );
    expect(screen.getByRole('heading', { level: 2, name: 'Tốc độ nói của bạn' })).toBeTruthy();
    expect(card.textContent).toContain('cả câu trả lời');
    expect(card.textContent).toContain('chỉ tính bài tự luyện');
    expect(card.textContent).toContain('nói nhanh hơn không có nghĩa là điểm cao hơn');

    // Part 1 omitted because current < 5
    expect(screen.queryByText('Part 1')).toBeNull();
    // Part 2 shows current and previous medians
    expect(screen.getByText('Part 2')).toBeTruthy();
    expect(screen.getByText('128 từ/phút (7 câu)')).toBeTruthy();
    expect(screen.getByText('30 ngày trước: 116 từ/phút (5 câu)')).toBeTruthy();
    // Part 3 shows exact insufficient-previous copy
    expect(screen.getByText('Part 3')).toBeTruthy();
    expect(screen.getByText('120 từ/phút (6 câu; 30 ngày trước chưa đủ 5 câu)')).toBeTruthy();
  });

  it('hides the card completely when no Part has >= 5 current answers', async () => {
    const getWith = vi.fn(async (): Promise<Payload> => ({
      current_days: 30,
      previous_days: 30,
      min_samples: 5,
      parts: [
        { part: 1, current: null, previous: null },
        { part: 2, current: null, previous: { median_wpm: 120, sample_count: 5 } },
        { part: 3, current: null, previous: null },
      ],
    }));
    (window as unknown as { api: unknown }).api = { getWith };

    render(<SpeakingPaceTrendCard />);

    await waitFor(() => expect(getWith).toHaveBeenCalledTimes(1));
    expect(screen.queryByTestId('speaking-pace-trend-card')).toBeNull();
  });

  it('hides the card silently when API fails', async () => {
    const getWith = vi.fn(async () => {
      throw new Error('503');
    });
    (window as unknown as { api: unknown }).api = { getWith };

    render(<SpeakingPaceTrendCard />);

    await waitFor(() => expect(getWith).toHaveBeenCalledTimes(1));
    expect(screen.queryByTestId('speaking-pace-trend-card')).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('hides stale card when switching to an account without sufficient samples', async () => {
    const getWith = vi.fn(async () => {
      if (authState.user?.id === 'u-1') {
        return {
          current_days: 30,
          previous_days: 30,
          min_samples: 5,
          parts: [{ part: 2, current: { median_wpm: 125, sample_count: 5 }, previous: null }],
        } satisfies Payload;
      }
      return {
        current_days: 30,
        previous_days: 30,
        min_samples: 5,
        parts: [{ part: 2, current: null, previous: null }],
      } satisfies Payload;
    });
    (window as unknown as { api: unknown }).api = { getWith };

    const { rerender } = render(<SpeakingPaceTrendCard />);
    expect(await screen.findByTestId('speaking-pace-trend-card')).toBeTruthy();

    await act(async () => {
      authState.user = { id: 'u-2', email: 'u2@example.com' };
      rerender(<SpeakingPaceTrendCard />);
    });

    await waitFor(() => expect(getWith).toHaveBeenCalledTimes(2));
    expect(screen.queryByTestId('speaking-pace-trend-card')).toBeNull();
  });

  it('clears stale A snapshot immediately on A -> B -> A account switch while B and A re-fetches stay pending', async () => {
    let resolveB!: (value: Payload) => void;
    let resolveSecondA!: (value: Payload) => void;
    let callCount = 0;
    const getWith = vi.fn(() => {
      callCount += 1;
      if (callCount === 1) {
        return Promise.resolve({
          current_days: 30,
          previous_days: 30,
          min_samples: 5,
          parts: [{ part: 2, current: { median_wpm: 132, sample_count: 6 }, previous: null }],
        } satisfies Payload);
      }
      if (callCount === 2) {
        return new Promise<Payload>((resolve) => {
          resolveB = resolve;
        });
      }
      return new Promise<Payload>((resolve) => {
        resolveSecondA = resolve;
      });
    });
    (window as unknown as { api: unknown }).api = { getWith };

    const { rerender } = render(<SpeakingPaceTrendCard />);
    expect(await screen.findByText('132 từ/phút (6 câu; 30 ngày trước chưa đủ 5 câu)')).toBeTruthy();

    await act(async () => {
      authState.user = { id: 'u-2', email: 'u2@example.com' };
      rerender(<SpeakingPaceTrendCard />);
    });
    await waitFor(() => expect(getWith).toHaveBeenCalledTimes(2));
    // B is still pending; old A card must already be cleared.
    expect(screen.queryByTestId('speaking-pace-trend-card')).toBeNull();

    await act(async () => {
      authState.user = { id: 'u-1', email: 'u1@example.com' };
      rerender(<SpeakingPaceTrendCard />);
    });
    await waitFor(() => expect(getWith).toHaveBeenCalledTimes(3));
    // Must stay hidden while both B and u-1 re-fetch are pending (no stale 132 từ/phút snapshot).
    expect(screen.queryByTestId('speaking-pace-trend-card')).toBeNull();

    // Even if late B resolves after switching back to u-1, it must not render B's data.
    await act(async () => {
      resolveB({
        current_days: 30,
        previous_days: 30,
        min_samples: 5,
        parts: [{ part: 1, current: { median_wpm: 99, sample_count: 7 }, previous: null }],
      });
    });
    expect(screen.queryByTestId('speaking-pace-trend-card')).toBeNull();

    await act(async () => {
      resolveSecondA({
        current_days: 30,
        previous_days: 30,
        min_samples: 5,
        parts: [{ part: 2, current: { median_wpm: 141, sample_count: 8 }, previous: null }],
      });
    });
    expect(await screen.findByText('141 từ/phút (8 câu; 30 ngày trước chưa đủ 5 câu)')).toBeTruthy();
  });

  it('forwards assertSessionOwner to window.api.getWith and hides card on session owner mismatch or null', async () => {
    let seenOpts: { noRedirect?: boolean; assertSessionOwner?: (owner: string | null) => void } | undefined;
    const getWith = vi.fn((_path: string, _hdrs: unknown, opts?: typeof seenOpts) => {
      seenOpts = opts;
      opts?.assertSessionOwner?.('u-2');
      return Promise.resolve({
        current_days: 30,
        previous_days: 30,
        min_samples: 5,
        parts: [{ part: 1, current: { median_wpm: 120, sample_count: 5 }, previous: null }],
      } satisfies Payload);
    });
    (window as unknown as { api: unknown }).api = { getWith };

    render(<SpeakingPaceTrendCard />);
    await waitFor(() => expect(getWith).toHaveBeenCalledTimes(1));
    expect(seenOpts?.noRedirect).toBe(true);
    expect(typeof seenOpts?.assertSessionOwner).toBe('function');
    expect(() => seenOpts?.assertSessionOwner?.('u-1')).not.toThrow();
    expect(() => seenOpts?.assertSessionOwner?.(null)).toThrow('session owner mismatch');
    expect(screen.queryByTestId('speaking-pace-trend-card')).toBeNull();
  });
});
