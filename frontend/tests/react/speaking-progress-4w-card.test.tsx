import { act, cleanup, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const authState = vi.hoisted(() => ({
  status: 'signed-in' as 'loading' | 'signed-in' | 'signed-out',
  user: { id: 'u-1', email: 'u1@example.com' } as { id: string; email?: string } | null,
}));

vi.mock('@/lib/auth/auth-provider', () => ({
  useAuth: () => authState,
}));

import { SpeakingProgress4wCard } from '@/components/learner/speaking-progress-4w-card';
import type { ApiGetJson } from '@/lib/openapi-contract';

type Payload = ApiGetJson<'/api/speaking/progress-4w'>;

const LABELS = ['3 tuần trước', '2 tuần trước', 'Tuần trước', '7 ngày qua'];

function payload(rows: Array<Partial<Payload['weeks'] extends (infer W)[] | undefined ? W : never>>): Payload {
  return {
    min_sessions: 2,
    min_answers: 5,
    summary: {},
    weeks: rows.map((row, index) => ({
      label: LABELS[index], start: `2026-12-0${index + 1}`, end: `2026-12-0${index + 2}`,
      band_p: null, band_fc: null, wpm: null, n_sessions: 0, n_answers: 0, ...row,
    })),
  };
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

describe('SpeakingProgress4wCard (SPK-PROGRESS-4W-1)', () => {
  it('shows a line and a plain summary per metric, a gap for missing weeks and an sr-only table', async () => {
    const getWith = vi.fn(async () => payload([
      { band_p: 5.5, band_fc: 6.0, wpm: 98 },
      {},
      { band_p: 6.0, band_fc: 6.0, wpm: null },
      { band_p: 6.0, band_fc: 6.25, wpm: 112 },
    ]));
    (window as unknown as { api: unknown }).api = { getWith };

    render(<SpeakingProgress4wCard />);

    const card = await screen.findByTestId('speaking-progress-4w-card');
    expect(getWith).toHaveBeenCalledWith(
      '/api/speaking/progress-4w', undefined, expect.objectContaining({ noRedirect: true }),
    );
    expect(screen.getByRole('heading', { level: 2, name: '4 tuần qua' })).toBeTruthy();
    const metric = (key: string) => card.querySelector(`[data-metric="${key}"]`) as HTMLElement;
    expect(metric('band_p').textContent).toContain('tăng từ 5.5 lên 6.0');
    expect(metric('band_fc').textContent).toContain('giữ quanh 6.5');
    expect(metric('wpm').textContent).toContain('nói nhanh hơn (từ 98 lên 112 từ/phút)');
    // The empty week 2 is a gap: the pronunciation line is split, never drawn through 0.
    const polylines = metric('band_p').querySelectorAll('polyline');
    expect(polylines).toHaveLength(1);
    expect(metric('band_p').querySelectorAll('circle')).toHaveLength(4);
    expect(card.textContent).toContain('Chỉ tính bài tự luyện, không tính thi thử và bài giáo viên giao.');
    expect(card.textContent).toContain('thay đổi theo Part bạn luyện');

    const table = within(card).getByRole('table', { name: 'Tiến bộ Speaking 4 tuần qua' });
    // Hidden by its wrapper: srOnly on the table itself widens the page on phones.
    expect(table.className).toBe('');
    expect(table.parentElement?.className).toMatch(/srOnly/);
    const rows = within(table).getAllByRole('row');
    expect(rows).toHaveLength(5);
    expect(rows[2].textContent).toBe('2 tuần trước———');
    expect(rows[4].textContent).toBe('7 ngày qua6.06.5112 từ/phút');
  });

  it('a metric with fewer than two data weeks says "Chưa đủ bài"; pace names Part 2–3', async () => {
    const getWith = vi.fn(async () => payload([
      { band_p: 6.0, band_fc: 6.0 }, {}, {}, { band_p: 6.25, band_fc: null, wpm: 120 },
    ]));
    (window as unknown as { api: unknown }).api = { getWith };

    render(<SpeakingProgress4wCard />);
    const card = await screen.findByTestId('speaking-progress-4w-card');
    expect(card.querySelector('[data-metric="band_p"]')!.textContent).toContain('giữ quanh 6.5');
    expect(card.querySelector('[data-metric="band_fc"]')!.textContent).toContain('Chưa đủ bài');
    expect(card.querySelector('[data-metric="band_fc"] svg')).toBeNull();
    expect(card.querySelector('[data-metric="wpm"]')!.textContent).toContain('Chưa đủ bài (tính Part 2–3)');
  });

  it('without two weeks of data anywhere it shows the empty prompt and a practice link', async () => {
    const getWith = vi.fn(async () => payload([{}, {}, {}, { band_p: 6.0, wpm: 110 }]));
    (window as unknown as { api: unknown }).api = { getWith };

    render(<SpeakingProgress4wCard />);
    const card = await screen.findByTestId('speaking-progress-4w-card');
    expect(card.textContent).toContain('Cần ít nhất 2 tuần có điểm phát âm, trôi chảy hoặc tốc độ nói để thấy xu hướng.');
    expect(within(card).getByRole('link', { name: 'Luyện Speaking' }).getAttribute('href')).toBe('#catalog');
    expect(card.querySelector('svg')).toBeNull();
    expect(within(card).queryByRole('table')).toBeNull();
  });

  it('practice sessions without component scores still get the empty prompt, which names the scores it needs', async () => {
    // Staging QA 20/12: two completed self-practice sessions in "7 ngày qua"
    // with no band_p / band_fc / pace. The prompt must not read as "practise
    // for two weeks" to someone who already did.
    const getWith = vi.fn(async () => payload([
      {}, {}, { n_sessions: 1, n_answers: 3 }, { n_sessions: 2, n_answers: 6 },
    ]));
    (window as unknown as { api: unknown }).api = { getWith };

    render(<SpeakingProgress4wCard />);
    const card = await screen.findByTestId('speaking-progress-4w-card');
    expect(card.textContent).toContain('Cần ít nhất 2 tuần có điểm phát âm, trôi chảy hoặc tốc độ nói để thấy xu hướng.');
    expect(card.textContent).not.toContain('có bài tự luyện để thấy xu hướng');
    expect(card.querySelector('svg')).toBeNull();
    expect(within(card).getByRole('link', { name: 'Luyện Speaking' }).getAttribute('href')).toBe('#catalog');
  });

  it('a load failure shows an error with "Thử lại" and never a zero line; retry reloads', async () => {
    const getWith = vi.fn()
      .mockRejectedValueOnce(new Error('503'))
      .mockResolvedValueOnce(payload([{ band_p: 6.0 }, { band_p: 6.5 }, {}, {}]));
    (window as unknown as { api: unknown }).api = { getWith };

    render(<SpeakingProgress4wCard />);
    const error = await screen.findByTestId('speaking-progress-4w-error');
    expect(error.textContent).toContain('Không tải được tiến bộ Speaking.');
    expect(error.querySelector('svg')).toBeNull();
    await act(async () => {
      within(error).getByRole('button', { name: 'Thử lại' }).click();
    });
    const card = await screen.findByTestId('speaking-progress-4w-card');
    expect(card.querySelector('[data-metric="band_p"]')!.textContent).toContain('tăng từ 6.0 lên 6.5');
    expect(getWith).toHaveBeenCalledTimes(2);
  });

  it('a browser-API readiness timeout shows "Thử lại", which fetches once the API is ready', async () => {
    vi.useFakeTimers();
    const report = vi.fn();
    (window as unknown as { aver: unknown }).aver = { reportError: report };
    try {
      render(<SpeakingProgress4wCard />);
      await act(async () => { await vi.advanceTimersByTimeAsync(10_100); });
      const error = screen.getByTestId('speaking-progress-4w-error');
      expect(error.textContent).toContain('Không tải được tiến bộ Speaking.');
      expect(report).toHaveBeenCalledTimes(1);

      const getWith = vi.fn(async () => payload([{ wpm: 100 }, {}, { wpm: 120 }, {}]));
      (window as unknown as { api: unknown }).api = { getWith };
      await act(async () => {
        within(error).getByRole('button', { name: 'Thử lại' }).click();
        await vi.advanceTimersByTimeAsync(100);
      });
      const card = screen.getByTestId('speaking-progress-4w-card');
      expect(getWith).toHaveBeenCalledTimes(1);
      expect(card.querySelector('[data-metric="wpm"]')!.textContent).toContain('nói nhanh hơn (từ 100 lên 120 từ/phút)');
    } finally {
      vi.useRealTimers();
      delete (window as { aver?: unknown }).aver;
    }
  });

  it('unmounting while waiting for the browser API stays silent (no error, no fetch)', async () => {
    vi.useFakeTimers();
    try {
      const view = render(<SpeakingProgress4wCard />);
      view.unmount();
      const getWith = vi.fn();
      (window as unknown as { api: unknown }).api = { getWith };
      await act(async () => { await vi.advanceTimersByTimeAsync(10_100); });
      expect(screen.queryByTestId('speaking-progress-4w-error')).toBeNull();
      expect(getWith).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('forwards assertSessionOwner and never renders a payload fetched with another or no session owner', async () => {
    for (const owner of ['u-2', null]) {
      let seenOpts: { noRedirect?: boolean; assertSessionOwner?: (owner: string | null) => void } | undefined;
      const getWith = vi.fn(async (_path: string, _hdrs: unknown, opts?: typeof seenOpts) => {
        seenOpts = opts;
        opts?.assertSessionOwner?.(owner);
        return payload([{ band_p: 9 }, { band_p: 9 }, {}, {}]);
      });
      (window as unknown as { api: unknown }).api = { getWith };

      const view = render(<SpeakingProgress4wCard />);
      const error = await screen.findByTestId('speaking-progress-4w-error');
      expect(seenOpts?.noRedirect).toBe(true);
      expect(() => seenOpts?.assertSessionOwner?.('u-1')).not.toThrow();
      expect(screen.queryByTestId('speaking-progress-4w-card')).toBeNull();
      expect(error.textContent).not.toContain('9.0');
      view.unmount();
    }
  });
});
