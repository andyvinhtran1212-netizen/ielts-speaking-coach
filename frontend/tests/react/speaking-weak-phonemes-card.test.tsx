import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const authState = vi.hoisted(() => ({
  status: 'signed-in' as 'loading' | 'signed-in' | 'signed-out',
  user: { id: 'u-1', email: 'u1@example.com' } as { id: string; email?: string } | null,
}));

vi.mock('@/lib/auth/auth-provider', () => ({
  useAuth: () => authState,
}));

import { SpeakingWeakPhonemesCard } from '@/components/learner/speaking-weak-phonemes-card';
import type { ApiGetJson } from '@/lib/openapi-contract';

type Payload = ApiGetJson<'/api/speaking/weak-phonemes'>;

beforeEach(() => {
  authState.status = 'signed-in';
  authState.user = { id: 'u-1', email: 'u1@example.com' };
});

afterEach(() => {
  cleanup();
  delete (window as any).api;
  vi.restoreAllMocks();
});

describe('SpeakingWeakPhonemesCard (SPK-WEAK-PHONEME-1)', () => {
  it('renders up to 3 weak phonemes with IPA, 2 examples, counts, and Vietnamese tip when >= 10 sentences exist', async () => {
    const payload: Payload = {
      window_days: 30,
      sample_count: 24,
      items: [
        {
          symbol: 'th',
          ipa: 'θ',
          examples: ['think', 'bath', 'three'],
          tip_vn: 'Lưỡi chạm răng trên, thổi hơi — không thành "t"/"s".',
          count: 9,
        },
        {
          symbol: 'ih',
          ipa: 'ɪ',
          examples: ['sit', 'bit', 'ship'],
          tip_vn: 'Âm "i" ngắn, lưỡi thấp hơn /iy/ — khác "ee".',
          count: 7,
        },
        {
          symbol: 'z',
          ipa: 'z',
          examples: ['zoo', 'is', 'busy'],
          tip_vn: 'Như "s" nhưng có rung.',
          count: 6,
        },
      ],
    };

    const getWith = vi.fn(async () => payload);
    (window as any).api = { getWith };

    render(<SpeakingWeakPhonemesCard />);

    const card = await screen.findByTestId('speaking-weak-phonemes-card');
    expect(card).toBeTruthy();
    expect(getWith).toHaveBeenCalledWith(
      '/api/speaking/weak-phonemes',
      undefined,
      expect.objectContaining({ noRedirect: true }),
    );
    expect(screen.getByRole('heading', { level: 2, name: 'Âm cần luyện' })).toBeTruthy();
    expect(screen.getByText('Gộp 24 câu Speaking trong 30 ngày')).toBeTruthy();
    expect(screen.getByText('/θ/')).toBeTruthy();
    expect(screen.getByText('think, bath')).toBeTruthy();
    expect(screen.getByText('gặp ở 9/24 câu')).toBeTruthy();
    expect(screen.getByText('Lưỡi chạm răng trên, thổi hơi — không thành "t"/"s".')).toBeTruthy();
    expect(screen.getByText('/ɪ/')).toBeTruthy();
    expect(screen.getByText('/z/')).toBeTruthy();
  });

  it('stays hidden when sample_count < 10 or items is empty', async () => {
    const getWith = vi.fn(async (): Promise<Payload> => ({
      window_days: 30,
      sample_count: 9,
      items: [],
    }));
    (window as any).api = { getWith };

    render(<SpeakingWeakPhonemesCard />);

    await waitFor(() => expect(getWith).toHaveBeenCalledTimes(1));
    expect(screen.queryByTestId('speaking-weak-phonemes-card')).toBeNull();
  });

  // PR #3153 P1 fix: non-abort API failures show a compact retryable error
  // card instead of disappearing silently; clicking "Thử lại" re-fetches.
  it('shows a retryable Vietnamese error state on API failure and recovers on retry', async () => {
    const recoveredPayload: Payload = {
      window_days: 30,
      sample_count: 12,
      items: [
        {
          symbol: 'th',
          ipa: 'θ',
          examples: ['think', 'bath'],
          tip_vn: 'Lưỡi chạm răng trên.',
          count: 5,
        },
      ],
    };
    const getWith = vi.fn()
      .mockRejectedValueOnce(new Error('503'))
      .mockResolvedValueOnce(recoveredPayload);
    (window as any).api = { getWith };

    render(<SpeakingWeakPhonemesCard />);

    const errorBox = await screen.findByTestId('speaking-weak-phonemes-error');
    expect(errorBox.getAttribute('role')).toBe('alert');
    expect(screen.getByText('Không tải được dữ liệu phát âm. Vui lòng thử lại.')).toBeTruthy();
    expect(screen.queryByTestId('speaking-weak-phonemes-card')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Thử lại' }));

    expect(await screen.findByTestId('speaking-weak-phonemes-card')).toBeTruthy();
    expect(screen.queryByTestId('speaking-weak-phonemes-error')).toBeNull();
    expect(getWith).toHaveBeenCalledTimes(2);
    expect(screen.getByText('/θ/')).toBeTruthy();
  });

  it('does not show the error state when the request fails with AbortError', async () => {
    const getWith = vi.fn(async () => {
      throw new DOMException('Aborted', 'AbortError');
    });
    (window as any).api = { getWith };

    render(<SpeakingWeakPhonemesCard />);

    await waitFor(() => expect(getWith).toHaveBeenCalledTimes(1));
    expect(screen.queryByTestId('speaking-weak-phonemes-error')).toBeNull();
    expect(screen.queryByTestId('speaking-weak-phonemes-card')).toBeNull();
  });

  it('hides stale card immediately when signed out or switching to an account under threshold', async () => {
    const getWith = vi.fn(async () => {
      if (authState.user?.id === 'u-1') {
        return {
          window_days: 30,
          sample_count: 10,
          items: [
            {
              symbol: 'th',
              ipa: 'θ',
              examples: ['think', 'bath'],
              tip_vn: 'Lưỡi chạm răng trên.',
              count: 4,
            },
          ],
        } satisfies Payload;
      }
      return { window_days: 30, sample_count: 0, items: [] } satisfies Payload;
    });
    (window as any).api = { getWith };

    const { rerender } = render(<SpeakingWeakPhonemesCard />);
    expect(await screen.findByTestId('speaking-weak-phonemes-card')).toBeTruthy();

    await act(async () => {
      authState.user = { id: 'u-2', email: 'u2@example.com' };
      rerender(<SpeakingWeakPhonemesCard />);
    });

    await waitFor(() => expect(getWith).toHaveBeenCalledTimes(2));
    expect(screen.queryByTestId('speaking-weak-phonemes-card')).toBeNull();
  });
});
