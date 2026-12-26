import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const authState = vi.hoisted(() => ({
  status: 'signed-in' as 'loading' | 'signed-in' | 'signed-out',
  user: { id: 'u-1', email: 'u1@example.com' } as { id: string; email?: string } | null,
}));

vi.mock('@/lib/auth/auth-provider', () => ({
  useAuth: () => authState,
}));

import { SpeakingShortAnswersCard } from '@/components/learner/speaking-short-answers-card';
import type { ApiGetJson } from '@/lib/openapi-contract';

type Payload = ApiGetJson<'/api/speaking/short-answers'>;

beforeEach(() => {
  authState.status = 'signed-in';
  authState.user = { id: 'u-1', email: 'u1@example.com' };
});

afterEach(() => {
  cleanup();
  delete (window as { api?: unknown }).api;
  vi.restoreAllMocks();
});

describe('SpeakingShortAnswersCard (SPK-SHORT-ANSWERS-1)', () => {
  it('renders up to 3 shortest answers with /result?id= links and neutral wording', async () => {
    const payload: Payload = {
      window_days: 30,
      items: [
        {
          part: 3,
          seconds: 18,
          threshold: 50,
          question_text: 'Why do people prefer living in cities?',
          session_id: 'sess-3',
          recorded_at: '2026-12-10T10:00:00+00:00',
        },
        {
          part: 1,
          seconds: 19,
          threshold: 30,
          question_text: 'Do you enjoy cooking at home?',
          session_id: 'sess-1',
          recorded_at: '2026-12-09T10:00:00+00:00',
        },
        {
          part: 3,
          seconds: 32,
          threshold: 50,
          question_text: 'How has transport changed in your area?',
          session_id: 'sess-2',
          recorded_at: '2026-12-08T10:00:00+00:00',
        },
      ],
    };
    const getWith = vi.fn(async () => payload);
    (window as unknown as { api: unknown }).api = { getWith };

    render(<SpeakingShortAnswersCard />);

    const card = await screen.findByTestId('speaking-short-answers-card');
    expect(getWith).toHaveBeenCalledWith(
      '/api/speaking/short-answers',
      undefined,
      expect.objectContaining({ noRedirect: true }),
    );
    expect(
      screen.getByRole('heading', { level: 2, name: 'Câu bạn trả lời ngắn nhất (30 ngày)' }),
    ).toBeTruthy();
    expect(card.textContent).toContain('Tính cả lúc im lặng đầu và cuối; chỉ bài tự luyện');
    expect(screen.queryByRole('alert')).toBeNull();

    expect(screen.getByText('Part 3 · 18 giây (ngưỡng tham khảo 50 giây)')).toBeTruthy();
    expect(screen.getByText('Why do people prefer living in cities?')).toBeTruthy();
    expect(screen.getByText('Part 1 · 19 giây (ngưỡng tham khảo 30 giây)')).toBeTruthy();
    expect(screen.getByText('Do you enjoy cooking at home?')).toBeTruthy();
    expect(screen.getByText('Part 3 · 32 giây (ngưỡng tham khảo 50 giây)')).toBeTruthy();

    const links = screen.getAllByRole('link', { name: 'Mở lại phiếu' });
    expect(links.map((a) => a.getAttribute('href'))).toEqual([
      '/result?id=sess-3',
      '/result?id=sess-1',
      '/result?id=sess-2',
    ]);
  });

  it('renders 1 item and shows fallback copy when question_text is null', async () => {
    const payload: Payload = {
      window_days: 30,
      items: [
        {
          part: 1,
          seconds: 15,
          threshold: 30,
          question_text: null,
          session_id: 'sess-missing-q',
          recorded_at: '2026-12-10T10:00:00+00:00',
        },
      ],
    };
    const getWith = vi.fn(async () => payload);
    (window as unknown as { api: unknown }).api = { getWith };

    render(<SpeakingShortAnswersCard />);

    await screen.findByTestId('speaking-short-answers-card');
    expect(screen.getByText('Part 1 · 15 giây (ngưỡng tham khảo 30 giây)')).toBeTruthy();
    expect(screen.getByText('Câu hỏi không còn trong kho')).toBeTruthy();
    const link = screen.getByRole('link', { name: 'Mở lại phiếu' });
    expect(link.getAttribute('href')).toBe('/result?id=sess-missing-q');
  });

  it('hides completely when items array is empty', async () => {
    const getWith = vi.fn(async (): Promise<Payload> => ({
      window_days: 30,
      items: [],
    }));
    (window as unknown as { api: unknown }).api = { getWith };

    render(<SpeakingShortAnswersCard />);

    await waitFor(() => expect(getWith).toHaveBeenCalledTimes(1));
    expect(screen.queryByTestId('speaking-short-answers-card')).toBeNull();
  });

  it('hides silently when API request fails', async () => {
    const getWith = vi.fn(async () => {
      throw new Error('503');
    });
    (window as unknown as { api: unknown }).api = { getWith };

    render(<SpeakingShortAnswersCard />);

    await waitFor(() => expect(getWith).toHaveBeenCalledTimes(1));
    expect(screen.queryByTestId('speaking-short-answers-card')).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('clears stale items on account switch and rejects mismatched session owner', async () => {
    const getWith = vi.fn(async (_url: string, _params: unknown, opts?: { assertSessionOwner?: (id: string | null) => void }) => {
      if (authState.user?.id === 'u-1') {
        opts?.assertSessionOwner?.('u-1');
        return {
          window_days: 30,
          items: [
            {
              part: 1,
              seconds: 12,
              threshold: 30,
              question_text: 'Account 1 question',
              session_id: 's-u1',
              recorded_at: '2026-12-10T10:00:00+00:00',
            },
          ],
        } satisfies Payload;
      }
      // Simulate stale response claiming u-1 while u-2 is mounted
      opts?.assertSessionOwner?.('u-1');
      return { window_days: 30, items: [] } satisfies Payload;
    });
    (window as unknown as { api: unknown }).api = { getWith };

    const { rerender } = render(<SpeakingShortAnswersCard />);
    expect(await screen.findByText('Account 1 question')).toBeTruthy();

    await act(async () => {
      authState.user = { id: 'u-2', email: 'u2@example.com' };
      rerender(<SpeakingShortAnswersCard />);
    });

    await waitFor(() => expect(getWith).toHaveBeenCalledTimes(2));
    expect(screen.queryByTestId('speaking-short-answers-card')).toBeNull();
  });
});
