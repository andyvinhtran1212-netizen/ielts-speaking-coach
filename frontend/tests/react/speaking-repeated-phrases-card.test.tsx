import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const authState = vi.hoisted(() => ({
  status: 'signed-in' as 'loading' | 'signed-in' | 'signed-out',
  user: { id: 'u-1', email: 'u1@example.com' } as { id: string; email?: string } | null,
}));

vi.mock('@/lib/auth/auth-provider', () => ({
  useAuth: () => authState,
}));

import { SpeakingRepeatedPhrasesCard } from '@/components/learner/speaking-repeated-phrases-card';
import type { ApiGetJson } from '@/lib/openapi-contract';

type Payload = ApiGetJson<'/api/speaking/repeated-phrases'>;

const ADVICE =
  'Lặp một cụm cố định nhiều lần có thể khiến câu trả lời nghe như soạn sẵn và vốn từ có vẻ hẹp. Lần tới thử diễn đạt khác.';

function item(phrase: string, answers: number, topics: number, example = `… ${phrase} …`) {
  return { phrase, answer_count: answers, topic_count: topics, example };
}

function mountWith(payload: Payload | Error) {
  const getWith = vi.fn(async () => {
    if (payload instanceof Error) throw payload;
    return payload;
  });
  (window as unknown as { api: unknown }).api = { getWith };
  render(<SpeakingRepeatedPhrasesCard />);
  return getWith;
}

beforeEach(() => {
  authState.status = 'signed-in';
  authState.user = { id: 'u-1', email: 'u1@example.com' };
});

afterEach(() => {
  cleanup();
  delete (window as { api?: unknown }).api;
  vi.restoreAllMocks();
});

describe('SpeakingRepeatedPhrasesCard (SPK-REPEATED-PHRASES-1, D-416)', () => {
  it('shows each phrase with its answer and topic counts, an example and the honest note', async () => {
    const getWith = mountWith({
      window_days: 30,
      sample_count: 24,
      items: [
        item('to be honest with you', 5, 3, '… well to be honest with you my hometown is quiet'),
        item('in terms of the', 4, 2),
      ],
    });

    const card = await screen.findByTestId('speaking-repeated-phrases-card');
    expect(getWith).toHaveBeenCalledWith(
      '/api/speaking/repeated-phrases',
      undefined,
      expect.objectContaining({ noRedirect: true }),
    );
    expect(screen.getByRole('heading', { level: 2, name: 'Cụm bạn lặp ở nhiều câu (30 ngày)' })).toBeTruthy();
    const rows = screen.getAllByRole('listitem');
    expect(rows.map((row) => row.querySelector('p')?.textContent)).toEqual([
      'Bạn dùng “to be honest with you” ở 5 câu thuộc 3 chủ đề.',
      'Bạn dùng “in terms of the” ở 4 câu thuộc 2 chủ đề.',
    ]);
    expect(screen.getByText('Ví dụ: “… well to be honest with you my hometown is quiet”')).toBeTruthy();
    expect(card.textContent).toContain(ADVICE);
    expect(card.textContent).not.toMatch(/học thuộc|giám khảo/);
  });

  it('shows at most 3 phrases even when the payload carries more', async () => {
    mountWith({
      window_days: 30,
      sample_count: 40,
      items: [item('one two three', 6, 3), item('four five six', 5, 3), item('seven eight nine', 4, 2), item('ten eleven twelve', 3, 2)],
    });
    await screen.findByTestId('speaking-repeated-phrases-card');
    expect(screen.getAllByRole('listitem')).toHaveLength(3);
    expect(screen.queryByText(/ten eleven twelve/)).toBeNull();
  });

  it('stays hidden when there is nothing to show', async () => {
    const getWith = mountWith({ window_days: 30, sample_count: 4, items: [] });
    await waitFor(() => expect(getWith).toHaveBeenCalled());
    await Promise.resolve();
    expect(screen.queryByTestId('speaking-repeated-phrases-card')).toBeNull();
  });

  it('stays hidden when loading fails', async () => {
    const getWith = mountWith(new Error('503'));
    await waitFor(() => expect(getWith).toHaveBeenCalled());
    await Promise.resolve();
    expect(screen.queryByTestId('speaking-repeated-phrases-card')).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('renders nothing and asks nothing while signed out', () => {
    authState.status = 'signed-out';
    authState.user = null;
    const getWith = mountWith({ window_days: 30, sample_count: 0, items: [] });
    expect(getWith).not.toHaveBeenCalled();
    expect(screen.queryByTestId('speaking-repeated-phrases-card')).toBeNull();
  });

  it('omits the example line when the example is empty', async () => {
    mountWith({ window_days: 30, sample_count: 12, items: [item('take the bus downtown', 3, 2, '  ')] });
    await screen.findByTestId('speaking-repeated-phrases-card');
    expect(screen.queryByText(/^Ví dụ:/)).toBeNull();
  });
});
