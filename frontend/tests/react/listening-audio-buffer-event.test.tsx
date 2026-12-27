// D-441 LIS-AUDIO-BUFFER-EVENT-1 (kho 80 step A): best-effort
// 'listening_audio_buffering' analytics events for a Listening attempt: one
// 'final' after the submit request, 'partial' on pagehide (keepalive) before
// it. Totals are per attempt and survive a reload of the same attempt. Real
// ListeningTestSession; only transport, auth and media are synthetic.
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { ListeningTestSession } from '@/app/(authed-listening-player)/listening/test/session/listening-test-session';
import { bufferedPercent } from '@/lib/listening-buffer-telemetry';

vi.mock('@/styles/av2/fonts', () => ({ av2FontClass: 'av2-font-test' }));
vi.mock('@/lib/auth/auth-provider', () => ({
  useAuth: () => ({ status: 'signed-in', user: { id: 'learner-a', email: 'learner@example.test' } }),
}));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));

const testData = {
  id: 'paper-a', title: 'Buffer Event Test', test_type: 'full', audio_url: 'https://fixture.test/audio.wav', audio_duration_seconds: 1800,
  sections: [{ section_num: 1, title: 'Part 1', exercises: [{ id: 'exercise-a', exercise_type: 'dictation_gap_fill', payload: {
    questions: [{ q_num: 1, prompt: 'Prompt 1' }],
    template: { heading: 'Notes', groups: [{ heading: 'Items', items: [{ q_num: 1, prefix: 'Item 1' }] }] },
  } }] }],
};
const attempt = () => ({ attempt_id: 'attempt-a', started_at: new Date().toISOString(), time_limit_minutes: 60, answers: [], renderer_affinity: 'next', attempt_purpose: 'test' });

let api: Record<string, ReturnType<typeof vi.fn>>;
let analyticsFails: boolean;

const analyticsCalls = () => api.postWith.mock.calls.filter(([path]) => path === '/api/analytics/events' );
const bufferEvents = () => analyticsCalls().filter(([, body]) => (body as any)?.event_name === 'listening_audio_buffering');

beforeAll(() => {
  const proto = HTMLDialogElement.prototype as HTMLDialogElement & { showModal: () => void; close: () => void };
  proto.showModal = vi.fn(function (this: HTMLDialogElement) { this.setAttribute('open', ''); });
  proto.close = vi.fn(function (this: HTMLDialogElement) { this.removeAttribute('open'); });
});

beforeEach(() => {
  localStorage.clear(); sessionStorage.clear();
  analyticsFails = false;
  Object.defineProperty(navigator, 'onLine', { configurable: true, get: () => true });
  vi.spyOn(HTMLMediaElement.prototype, 'play').mockImplementation(() => Promise.resolve());
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
  vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {});
  api = {
    getWith: vi.fn(async (path: string) => {
      if (path.endsWith('/review-flags')) return { attempt_id: 'attempt-a', protocol: 'question-cas-v1', review_flags: [] };
      if (path.includes('/in-progress')) return { attempt: attempt() };
      return { attempt_id: 'attempt-a', status: 'in_progress' };
    }),
    get: vi.fn(async (path: string) => (path.includes('/in-progress') ? { attempt: attempt() } : path.includes('player-preview') ? testData : testData)),
    post: vi.fn(async () => ({ renderer_affinity: 'next' })),
    postWith: vi.fn(async (path: string) => {
      if (path === '/api/analytics/events') { if (analyticsFails) throw new Error('analytics down'); return { ok: true }; }
      if (path.endsWith('/renderer-affinity')) return { renderer_affinity: 'next' };
      if (path.endsWith('/write-lease')) throw Object.assign(new Error('Not found'), { status: 404 });
      if (path.endsWith('/submit')) return { attempt_id: 'attempt-a', status: 'submitted', score: 0, max_score: 1, results: [] };
      return { ok: true };
    }),
    patchWith: vi.fn(async () => ({ ok: true })),
    putWith: vi.fn(async () => ({ ok: true })),
  };
  Object.defineProperty(window, 'api', { configurable: true, value: api });
  Object.defineProperty(window, 'MockHook', { configurable: true, value: undefined });
  (window as any).__AVER_RUNTIME_CONFIG__ = { environment: 'staging', examRoomSurfaces: [] };
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  delete (window as any).__AVER_RUNTIME_CONFIG__;
  delete (navigator as any).onLine;
  window.history.replaceState(null, '', '/');
});

async function startSession() {
  window.history.replaceState(null, '', '/listening/test/session?id=paper-a');
  const rendered = render(<ListeningTestSession />);
  fireEvent.click(await screen.findByRole('button', { name: 'Resume test' }));
  await screen.findByText(/Audio ready|Audio paused|Audio is Playing/);
  const audio = rendered.container.querySelector('audio') as HTMLAudioElement;
  act(() => { fireEvent(audio, new Event('play')); fireEvent(audio, new Event('playing')); });
  return { ...rendered, audio };
}

async function wait(audio: HTMLAudioElement, ms: number) {
  act(() => { fireEvent(audio, new Event('waiting')); });
  await act(async () => { await vi.advanceTimersByTimeAsync(ms); });
  act(() => { fireEvent(audio, new Event('playing')); });
}

async function submit() {
  fireEvent.click(screen.getByRole('button', { name: 'Submit answers' }));
  const dialog = await screen.findByRole('dialog', { name: 'Submit answers?' });
  fireEvent.click(within(dialog).getByRole('button', { name: 'Submit answers' }));
  await waitFor(() => expect(api.postWith.mock.calls.some(([path]) => String(path).endsWith('/submit'))).toBe(true));
}

describe('listening_audio_buffering event', () => {
  it('sends exactly one event after submit even with no stall, with only the agreed fields', async () => {
    await startSession();
    await submit();
    await waitFor(() => expect(bufferEvents()).toHaveLength(1));
    const [, body, , options] = bufferEvents()[0] as [string, any, unknown, any];
    expect(body.event_data).toEqual({ attempt_id: 'attempt-a', kind: 'final', mode: 'exam', stalls: 0, stall_ms: 0, buffered_pct_at_start: null, effective_type: null });
    expect(options).toEqual({ noRedirect: true });
    const submitIndex = api.postWith.mock.calls.findIndex(([path]) => String(path).endsWith('/submit'));
    const eventIndex = api.postWith.mock.calls.findIndex(([path]) => path === '/api/analytics/events');
    expect(eventIndex).toBeGreaterThan(submitIndex);
  });

  it('counts only waits of 1 s or more, and stall_ms runs from when the wait timer was set', async () => {
    const { audio } = await startSession();
    vi.useFakeTimers();
    await wait(audio, 1500);
    await wait(audio, 600);
    await wait(audio, 2500);
    vi.useRealTimers();
    await submit();
    await waitFor(() => expect(bufferEvents()).toHaveLength(1));
    const data = (bufferEvents()[0][1] as any).event_data;
    expect(data.stalls).toBe(2);
    expect(data.stall_ms).toBe(4000);
  });

  it('a pagehide after submit does not send a second event', async () => {
    await startSession();
    await submit();
    await waitFor(() => expect(bufferEvents()).toHaveLength(1));
    act(() => { window.dispatchEvent(new Event('pagehide')); });
    expect(bufferEvents()).toHaveLength(1);
  });

  it('a pagehide mid-test sends the event once with keepalive', async () => {
    Object.defineProperty(navigator, 'connection', { configurable: true, value: { effectiveType: '3g' } });
    const { audio } = await startSession();
    vi.useFakeTimers();
    await wait(audio, 1200);
    vi.useRealTimers();
    act(() => { window.dispatchEvent(new Event('pagehide')); window.dispatchEvent(new Event('pagehide')); });
    expect(bufferEvents()).toHaveLength(1);
    const [, body, , options] = bufferEvents()[0] as [string, any, unknown, any];
    expect(body.event_data.stalls).toBe(1);
    expect(body.event_data.kind).toBe('partial');
    expect(body.event_data.effective_type).toBe('3g');
    expect(options).toEqual({ noRedirect: true, keepalive: true });
    delete (navigator as any).connection;
  });

  it('a failing analytics call does not affect the submit', async () => {
    analyticsFails = true;
    await startSession();
    await submit();
    await waitFor(() => expect(bufferEvents()).toHaveLength(1));
    expect(screen.queryByText('Không thể nộp bài Listening. Kiểm tra kết nối và thử lại.')).toBeNull();
  });

  it('records buffered_pct_at_start from the buffered range when the learner presses Play', async () => {
    window.history.replaceState(null, '', '/listening/test/session?id=paper-a');
    const rendered = render(<ListeningTestSession />);
    fireEvent.click(await screen.findByRole('button', { name: 'Resume test' }));
    await screen.findByText(/Audio ready|Audio paused|Audio is Playing/);
    const audio = rendered.container.querySelector('audio') as HTMLAudioElement;
    Object.defineProperty(audio, 'duration', { configurable: true, value: 200 });
    Object.defineProperty(audio, 'buffered', { configurable: true, value: { length: 1, start: () => 0, end: () => 50 } });
    const plays = await screen.findAllByRole('button', { name: '▶ Play' });
    await act(async () => { fireEvent.click(plays[plays.length - 1]); });
    await submit();
    await waitFor(() => expect(bufferEvents()).toHaveLength(1));
    expect((bufferEvents()[0][1] as any).event_data.buffered_pct_at_start).toBe(25);
  });

  it('exam room: the room submit path sends the event once too', async () => {
    (window as any).__AVER_RUNTIME_CONFIG__ = { environment: 'staging', examRoomSurfaces: ['listening'] };
    window.history.replaceState(null, '', '/listening/test/session?id=paper-a');
    render(<ListeningTestSession />);
    fireEvent.click(await screen.findByRole('button', { name: 'Resume test' }));
    const open = await waitFor(() => {
      const button = screen.getAllByRole('button', { name: 'Submit answers', exact: true })[0] as HTMLButtonElement;
      expect(button.disabled).toBe(false);
      return button;
    });
    fireEvent.click(open);
    const dialog = await screen.findByRole('alertdialog');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Submit answers' }));
    await waitFor(() => expect(api.postWith.mock.calls.some(([path]) => String(path).endsWith('/submit'))).toBe(true));
    await waitFor(() => expect(bufferEvents()).toHaveLength(1));
    expect((bufferEvents()[0][1] as any).event_data.mode).toBe('exam');
  });

  it('admin preview never sends the event', async () => {
    window.history.replaceState(null, '', '/listening/test/session?id=paper-a&admin_preview=1');
    const rendered = render(<ListeningTestSession />);
    await screen.findByText('Admin preview');
    const audio = rendered.container.querySelector('audio');
    if (audio) {
      vi.useFakeTimers();
      await wait(audio, 1500);
      vi.useRealTimers();
    }
    act(() => { window.dispatchEvent(new Event('pagehide')); });
    expect(bufferEvents()).toHaveLength(0);
  });
  it('leaving mid-test and coming back to the same attempt keeps one running total and one final event', async () => {
    const first = await startSession();
    vi.useFakeTimers();
    await wait(first.audio, 1200);
    vi.useRealTimers();
    act(() => { window.dispatchEvent(new Event('pagehide')); });
    first.unmount();
    const second = await startSession();
    vi.useFakeTimers();
    await wait(second.audio, 1500);
    vi.useRealTimers();
    await submit();
    await waitFor(() => expect(bufferEvents()).toHaveLength(2));
    const events = bufferEvents().map(([, body]) => (body as any).event_data);
    expect(events.map((data) => data.kind)).toEqual(['partial', 'final']);
    expect(events.filter((data) => data.kind === 'final')).toHaveLength(1);
    // The final event carries both sessions: nothing double counted, nothing lost.
    expect(events[1].stalls).toBe(2);
    expect(events[1].stall_ms).toBe(2700);
    expect(events[0].stalls).toBe(1);
    act(() => { window.dispatchEvent(new Event('pagehide')); });
    expect(bufferEvents()).toHaveLength(2);
  });
});

describe('bufferedPercent', () => {
  const media = (duration: number, currentTime: number, ranges: Array<[number, number]>) => ({
    duration, currentTime,
    buffered: { length: ranges.length, start: (i: number) => ranges[i][0], end: (i: number) => ranges[i][1] } as unknown as TimeRanges,
  });

  it('counts only the stretch buffered without a gap from the play position', () => {
    expect(bufferedPercent(media(100, 0, [[0, 10], [90, 100]]))).toBe(10);
    expect(bufferedPercent(media(100, 0, [[90, 100], [0, 10]]))).toBe(10);
    expect(bufferedPercent(media(100, 0, [[5, 50]]))).toBe(0);
    expect(bufferedPercent(media(100, 0, [[0, 30], [30.2, 60]]))).toBe(60);
  });

  it('measures a resumed attempt from its resume point, against what is left to play', () => {
    expect(bufferedPercent(media(200, 150, [[150, 160]]))).toBe(20);
    expect(bufferedPercent(media(200, 150, [[0, 160]]))).toBe(20);
    expect(bufferedPercent(media(200, 150, [[0, 100]]))).toBe(0);
  });

  it('is null without a finite duration', () => {
    expect(bufferedPercent(media(Number.NaN, 0, [[0, 10]]))).toBeNull();
    expect(bufferedPercent(media(Number.POSITIVE_INFINITY, 0, [[0, 10]]))).toBeNull();
  });
});
