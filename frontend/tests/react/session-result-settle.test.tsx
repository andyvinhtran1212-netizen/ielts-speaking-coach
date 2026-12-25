// SPEAKING-PART-RESULT-RACE-1 (mục 1030): `/result` opened before the server has
// closed an answered session re-reads it quietly, in both trees.
import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('client-only', () => ({}));
vi.mock('next/font/google', () => ({
  Source_Sans_3: () => ({ variable: '--font-sans', className: 'font-sans' }),
  Source_Serif_4: () => ({ variable: '--font-serif', className: 'font-serif' }),
}));
vi.mock('next/navigation', () => ({ useSearchParams: () => new URLSearchParams('id=s1') }));
vi.mock('next/dynamic', () => ({ default: () => () => <p>v2 page</p> }));
vi.mock('@/components/learner/learner-frame', () => ({
  LearnerFrame: ({ children }: { children: React.ReactNode }) => <main>{children}</main>,
}));
const auth = vi.hoisted(() => ({ status: 'signed-in', user: { id: 'learner-1' } }));
vi.mock('@/lib/auth/auth-provider', () => ({ useAuth: () => auth }));
const profile = vi.hoisted(() => ({ current: null as Record<string, unknown> | null }));
vi.mock('@/lib/auth/auth-me-single-flight.mjs', () => ({
  getAuthMeProfile: () => profile.current,
  subscribeAuthMeProfile: () => () => {},
  sharedAuthMe: vi.fn(),
}));
const saved = vi.hoisted(() => ({ detail: null as any, audio: null as any }));
vi.mock('@/lib/session-api', () => ({
  getSessionDetail: (...args: unknown[]) => saved.detail(...args),
  getSessionAudioUrls: (...args: unknown[]) => saved.audio(...args),
}));

import { SessionResultPageV2 } from '@/app/(authed-session-result)/result/session-result-page-v2';
import { SessionResultBehavior } from '@/app/(authed-session-result)/result/session-result-behavior';

const NOW = Date.parse('2026-12-26T05:00:00Z');
const OPEN = {
  id: 's1', status: 'in_progress', part: 1, mode: 'test_part', topic: 'Hobbies', started_at: '2026-12-26T04:50:00Z',
  questions: [{ id: 'q1', question_text: 'Q1' }, { id: 'q2', question_text: 'Q2' }],
  responses: ['q1', 'q2'].map((id) => ({ id: `r-${id}`, question_id: id, grading_status: 'completed', transcript: 'I like paper.', feedback: { overall_band: 5 } })),
};
const CLOSED = { ...OPEN, status: 'completed', overall_band: 6.5, band_fc: 6.5, band_lr: 6.5, band_gra: 6.5, band_p: 6.5 };
const WAITING = 'Đang tổng hợp kết quả…';
const WARNING = /Phiên này chưa hoàn tất trên máy chủ\. Điểm tổng hợp chỉ hiện khi phiên đã hoàn tất\./;

const settle = (ms = 0) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const reads = () => saved.detail.mock.calls.length;

beforeEach(() => {
  vi.useFakeTimers({ now: NOW });
  saved.detail = vi.fn(async () => OPEN);
  saved.audio = vi.fn(async () => []);
  Object.defineProperty(document, 'hidden', { configurable: true, value: false });
  const read = vi.fn(async () => ({}));
  Object.defineProperty(window, 'api', { configurable: true, value: { base: '', get: read, getWith: read, post: read, postWith: read, patch: read } });
  Object.defineProperty(window, 'getSupabase', { configurable: true, value: () => ({
    auth: { getSession: async () => ({ data: { session: { access_token: 'tok', user: { id: 'learner-1' } } } }) },
  }) });
  vi.stubGlobal('fetch', vi.fn(async () => new Response('[]', { status: 200 })));
});
afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); });

const TREES = [['new page', SessionResultPageV2], ['old page', SessionResultBehavior]] as const;

describe.each(TREES)('%s', (_name, Page) => {
  const bandShown = () => screen.queryAllByText('6.5').length > 0;
  const mount = async () => { render(<Page />); await settle(); await settle(); };

  it('closed at the second read: the band appears, nothing is blanked, recordings are read once more', async () => {
    saved.detail.mockResolvedValueOnce(OPEN).mockResolvedValueOnce(CLOSED);
    await mount();
    expect(screen.getByText(WAITING)).toBeTruthy();
    expect(screen.queryByText(WARNING)).toBeNull();
    expect(bandShown()).toBe(false);
    const kept = screen.getAllByText(/I like paper/)[0];
    await settle(1999);
    expect(reads()).toBe(1);
    await settle(1);
    expect(reads()).toBe(2);
    expect(bandShown()).toBe(true);
    expect(kept.isConnected).toBe(true);
    expect(screen.queryByText(WAITING)).toBeNull();
    expect(saved.audio).toHaveBeenCalledTimes(2);
    await settle(60_000);
    expect(reads()).toBe(2);
  });

  it('still open after 2, 4 and 8 seconds: the warning and the way to finish, no fourth read', async () => {
    await mount();
    await settle(2000); await settle(4000);
    expect(screen.getByText(WAITING)).toBeTruthy();
    await settle(8000);
    expect(reads()).toBe(4);
    expect(saved.audio).toHaveBeenCalledTimes(1);
    expect(screen.getByText(WARNING)).toBeTruthy();
    expect(bandShown()).toBe(false);
    expect(screen.getByRole('link', { name: 'Hoàn tất bài nói' }).getAttribute('href')).toBe('/practice/session?session_id=s1');
    await settle(60_000);
    expect(reads()).toBe(4);
  });

  it('a failed re-read keeps the page and the next one still counts', async () => {
    saved.detail.mockResolvedValueOnce(OPEN).mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(CLOSED);
    await mount();
    await settle(2000);
    expect(screen.getAllByText(/I like paper/).length).toBeGreaterThan(0);
    expect(screen.getByText(WAITING)).toBeTruthy();
    await settle(4000);
    expect(bandShown()).toBe(true);
  });

  it('re-reads that never answer: the page stops waiting and offers the way to finish', async () => {
    saved.detail.mockResolvedValueOnce(OPEN).mockImplementation(() => new Promise(() => {}));
    await mount();
    await settle(2000 + 15_000); await settle(4000 + 15_000); await settle(8000 + 15_000);
    expect(screen.queryByText(WAITING)).toBeNull();
    expect(screen.getByText(WARNING)).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Hoàn tất bài nói' })).toBeTruthy();
  });

  it('recordings that never answer do not hold back the band', async () => {
    saved.detail.mockResolvedValueOnce(OPEN).mockResolvedValueOnce(CLOSED);
    saved.audio.mockResolvedValueOnce([]).mockImplementation(() => new Promise(() => {}));
    await mount();
    await settle(2000); await settle(15_000);
    expect(bandShown()).toBe(true);
    expect(screen.queryByText(WAITING)).toBeNull();
  });

  it('an unanswered question: the warning at once, no re-read and no link', async () => {
    saved.detail.mockResolvedValue({ ...OPEN, responses: OPEN.responses.slice(0, 1) });
    await mount();
    expect(screen.getByText(WARNING)).toBeTruthy();
    expect(screen.queryByRole('link', { name: 'Hoàn tất bài nói' })).toBeNull();
    await settle(60_000);
    expect(reads()).toBe(1);
  });

  it('more than 24 hours after the start the session cannot be finished: no link', async () => {
    saved.detail.mockResolvedValue({ ...OPEN, started_at: '2026-12-25T04:59:00Z' });
    await mount();
    await settle(2000); await settle(4000); await settle(8000);
    expect(screen.getByText(WARNING)).toBeTruthy();
    expect(screen.queryByRole('link', { name: 'Hoàn tất bài nói' })).toBeNull();
  });

  it('a hidden tab does not read; it reads when it is shown again', async () => {
    await mount();
    Object.defineProperty(document, 'hidden', { configurable: true, value: true });
    await settle(30_000);
    expect(reads()).toBe(1);
    saved.detail.mockResolvedValue(CLOSED);
    Object.defineProperty(document, 'hidden', { configurable: true, value: false });
    await act(async () => { document.dispatchEvent(new Event('visibilitychange')); await vi.advanceTimersByTimeAsync(0); });
    expect(reads()).toBe(2);
    expect(bandShown()).toBe(true);
  });

  it('leaving the page stops the reads', async () => {
    await mount();
    cleanup();
    await settle(60_000);
    expect(reads()).toBe(1);
  });
});
