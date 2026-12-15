import { cleanup, createEvent, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ListeningDictationSession } from '@/app/(authed-listening-dictation)/listening/dictation/session/listening-dictation-session';

const route = vi.hoisted(() => ({ params: new URLSearchParams('test_id=test-1&section=1') }));
vi.mock('next/navigation', () => ({ useSearchParams: () => route.params }));
vi.mock('@/lib/auth/auth-provider', () => ({
  useAuth: () => ({ status: 'signed-in', user: { id: '00000000-0000-0000-0000-000000000456' } }),
}));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));

let activeAttempt: any;
const apiCalls: Array<{ method: string; path: string; body?: any }> = [];

function makeGrade(sentenceIdx: number, expected: string, actual: string, ok: boolean) {
  return {
    attempt_id: 'attempt-1',
    sentence_idx: sentenceIdx,
    user_text: actual,
    score: ok ? 1 : 0,
    is_correct: ok,
    correct_words: ok ? 2 : 1,
    total_words: 2,
    diff: [
      { op: 'match', expected: expected.split(' ')[0], actual: actual.split(' ')[0] },
      { op: ok ? 'match' : 'wrong', expected: expected.split(' ')[1] || '', actual: actual.split(' ')[1] || '' },
    ],
  };
}

function attachMockPlayer(container: HTMLElement, paused = true) {
  const player = container.querySelector('audio-player') as any;
  expect(player).toBeTruthy();
  const order: string[] = [];
  const media = { paused };
  player.reset = vi.fn(() => {
    order.push('reset');
  });
  player.play = vi.fn(async () => {
    order.push('play');
  });
  player.pause = vi.fn(() => {
    order.push('pause');
  });
  Object.defineProperty(player, 'mediaElement', {
    configurable: true,
    get: () => media,
  });
  return { player, media, order };
}

beforeEach(() => {
  localStorage.clear();
  apiCalls.length = 0;
  route.params = new URLSearchParams('test_id=test-1&section=1');
  vi.spyOn(navigator, 'platform', 'get').mockReturnValue('Win32');
  vi.stubGlobal('crypto', { randomUUID: () => '550e8400-e29b-41d4-a716-446655440000' });

  activeAttempt = {
    attempt_id: 'attempt-1',
    test_id: 'test-1',
    section_num: 1,
    status: 'in_progress',
    renderer_affinity: 'next',
    grading_version: 'legacy-whitespace-v1',
    reference_sha256: null,
    started_at: '2026-10-10T00:00:00Z',
    units: [
      { text: 'Good morning.', start: 1.5, end: 4.5 },
      { text: 'Second line.', start: 5, end: 8 },
    ],
    answers: [],
  };

  Object.assign(window, {
    api: {
      get: vi.fn(async (path: string) => {
        apiCalls.push({ method: 'GET', path });
        if (path.includes('/by-request/')) throw Object.assign(new Error('404'), { status: 404 });
        if (path.includes('/in-progress')) return { attempt: activeAttempt };
        return {
          id: 'test-1',
          title: 'Synthetic',
          audio_url: '/synthetic.wav',
          sections: [
            {
              section_num: 1,
              title: 'Section 1',
              sentences: ['Good morning.', 'Second line.'],
              timings: activeAttempt.units.map((u: any) =>
                u.start != null && u.end != null ? { start: u.start, end: u.end } : null,
              ),
            },
          ],
        };
      }),
      post: vi.fn(async () => ({ renderer_affinity: 'next' })),
      postWith: vi.fn(async (path: string, body: any) => {
        apiCalls.push({ method: 'POST', path, body });
        if (path.includes('/sentences/0')) {
          return makeGrade(0, 'Good morning.', body.user_transcript, true);
        }
        if (path.includes('/sentences/1')) {
          return makeGrade(1, 'Second line.', body.user_transcript, body.user_transcript === 'Second line.');
        }
        if (path.endsWith('/dictation/session')) {
          const rows = (body.sentences || []).map((row: any, idx: number) => ({
            sentence_idx: idx,
            ...makeGrade(
              idx,
              idx === 0 ? 'Good morning.' : 'Second line.',
              row.user_transcript,
              idx === 0 ? row.user_transcript === 'Good morning.' : row.user_transcript === 'Second line.',
            ),
            listen_count: row.listen_count ?? 0,
            time_seconds: row.time_seconds ?? 0,
          }));
          return {
            session_id: '00000000-0000-4000-8000-000000000999',
            attempt_id: 'attempt-1',
            client_request_id: body.client_request_id,
            test_id: 'test-1',
            section_num: 1,
            grading_version: 'legacy-whitespace-v1',
            reference_sha256: null,
            total_sentences: rows.length,
            correct_count: rows.filter((r: any) => r.score >= 1).length,
            accuracy: rows.reduce((s: number, r: any) => s + r.score, 0) / rows.length,
            total_words: 4,
            correct_words: 3,
            results: rows,
            error_trends: { op_counts: { miss: 0, wrong: 1, extra: 0 } },
          };
        }
        throw new Error(`Unexpected POST ${path}`);
      }),
    },
  });
});

afterEach(() => {
  cleanup();
  delete (window as { api?: unknown }).api;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('D-189 DICT-REPLAY-KEY-1 Alt/Option+R dictation replay shortcut', () => {
  it('replays current sentence segment on Alt+R when timing exists and exposes accessible shortcut metadata', async () => {
    const { container } = render(<ListeningDictationSession />);
    const textarea = (await screen.findByLabelText('Câu trả lời câu 1')) as HTMLTextAreaElement;
    expect(textarea.getAttribute('aria-keyshortcuts')).toBe('Alt+R Control+Enter Meta+Enter');
    expect(textarea.hasAttribute('aria-describedby')).toBe(false);

    const hint = container.querySelector('.dict-next-keyhint');
    expect(hint?.getAttribute('aria-hidden')).toBe('true');
    expect(hint?.textContent).toBe('Alt+R: nghe lại câu · Ctrl+Enter: kiểm tra / câu tiếp');

    const { player, order } = attachMockPlayer(container, true);
    fireEvent.change(textarea, { target: { value: 'Good morn' } });

    const event = createEvent.keyDown(textarea, { code: 'KeyR', key: 'r', altKey: true });
    fireEvent(textarea, event);

    expect(event.defaultPrevented).toBe(true);
    expect(order).toEqual(['reset', 'play']);
    expect(player.pause).not.toHaveBeenCalled();
    expect(textarea.value).toBe('Good morn');
  });

  it('toggles play/pause without reset on Alt+R when timing is missing', async () => {
    activeAttempt.units = [{ text: 'Good morning.' }];
    const { container } = render(<ListeningDictationSession />);
    const textarea = await screen.findByLabelText('Câu trả lời câu 1');

    const hint = container.querySelector('.dict-next-keyhint');
    expect(hint?.textContent).toBe('Alt+R: phát/dừng · Ctrl+Enter: kiểm tra / câu tiếp');

    const { player, media } = attachMockPlayer(container, true);

    fireEvent.keyDown(textarea, { code: 'KeyR', key: 'r', altKey: true });
    expect(player.reset).not.toHaveBeenCalled();
    expect(player.play).toHaveBeenCalledTimes(1);
    expect(player.pause).not.toHaveBeenCalled();

    media.paused = false;
    fireEvent.keyDown(textarea, { code: 'KeyR', key: 'r', altKey: true });
    expect(player.reset).not.toHaveBeenCalled();
    expect(player.play).toHaveBeenCalledTimes(1);
    expect(player.pause).toHaveBeenCalledTimes(1);
  });

  it('renders Mac shortcut symbols (⌥+R, ⌘+Enter) for timed and untimed sections', async () => {
    vi.spyOn(navigator, 'platform', 'get').mockReturnValue('MacIntel');
    const timedView = render(<ListeningDictationSession />);
    await screen.findByLabelText('Câu trả lời câu 1');
    expect(timedView.container.querySelector('.dict-next-keyhint')?.textContent).toBe(
      '⌥+R: nghe lại câu · ⌘+Enter: kiểm tra / câu tiếp',
    );
    cleanup();

    activeAttempt.units = [{ text: 'Good morning.' }];
    const untimedView = render(<ListeningDictationSession />);
    await screen.findByLabelText('Câu trả lời câu 1');
    expect(untimedView.container.querySelector('.dict-next-keyhint')?.textContent).toBe(
      '⌥+R: phát/dừng · ⌘+Enter: kiểm tra / câu tiếp',
    );
  });

  it('ignores IME composing, auto-repeat (while preventing default), extra modifiers, and other keys', async () => {
    const { container } = render(<ListeningDictationSession />);
    const textarea = await screen.findByLabelText('Câu trả lời câu 1');
    const { player } = attachMockPlayer(container, true);

    const repeatEvent = createEvent.keyDown(textarea, { code: 'KeyR', key: 'r', altKey: true, repeat: true });
    fireEvent(textarea, repeatEvent);
    expect(repeatEvent.defaultPrevented).toBe(true);

    const nonShortcutEvents = [
      createEvent.keyDown(textarea, { code: 'KeyR', key: 'r', altKey: true, isComposing: true }),
      createEvent.keyDown(textarea, { code: 'KeyR', key: 'r', altKey: true, ctrlKey: true }),
      createEvent.keyDown(textarea, { code: 'KeyR', key: 'r', altKey: true, metaKey: true }),
      createEvent.keyDown(textarea, { code: 'KeyR', key: 'r', altKey: true, shiftKey: true }),
      createEvent.keyDown(textarea, { code: 'KeyT', key: 't', altKey: true }),
    ];

    for (const event of nonShortcutEvents) {
      fireEvent(textarea, event);
      expect(event.defaultPrevented).toBe(false);
    }

    expect(player.reset).not.toHaveBeenCalled();
    expect(player.play).not.toHaveBeenCalled();
    expect(player.pause).not.toHaveBeenCalled();
  });

  it('swallows AbortError from play() without unhandled rejections and supports Alt+R in retry-wrong mode', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      const { container } = render(<ListeningDictationSession />);
      const textarea1 = await screen.findByLabelText('Câu trả lời câu 1');
      const { player } = attachMockPlayer(container, true);
      player.play = vi.fn(() => Promise.reject(Object.assign(new Error('interrupted'), { name: 'AbortError' })));

      fireEvent.keyDown(textarea1, { code: 'KeyR', key: 'r', altKey: true });
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(player.reset).toHaveBeenCalledTimes(1);
      expect(player.play).toHaveBeenCalledTimes(1);
      expect(unhandled).toEqual([]);

      fireEvent.change(textarea1, { target: { value: 'Good morning.' } });
      fireEvent.click(screen.getByRole('button', { name: 'Kiểm tra câu' }));
      await screen.findByRole('button', { name: 'Câu tiếp theo →' });
      fireEvent.click(screen.getByRole('button', { name: 'Câu tiếp theo →' }));

      const textarea2 = await screen.findByLabelText('Câu trả lời câu 2');
      fireEvent.change(textarea2, { target: { value: 'Second wrong' } });
      fireEvent.click(screen.getByRole('button', { name: 'Kiểm tra câu' }));
      await screen.findByRole('button', { name: 'Xem tổng kết' });
      fireEvent.click(screen.getByRole('button', { name: 'Xem tổng kết' }));
      await screen.findByText('✓ Đã lưu & xác nhận');

      fireEvent.click(screen.getByRole('button', { name: 'Luyện lại 1 câu còn sai' }));
      const retryTextarea = await screen.findByLabelText('Câu trả lời câu 2');
      expect(retryTextarea.getAttribute('aria-keyshortcuts')).toBe('Alt+R Control+Enter Meta+Enter');
      expect(retryTextarea.hasAttribute('aria-describedby')).toBe(false);
      expect(container.querySelector('.dict-next-keyhint')?.textContent).toBe(
        'Alt+R: nghe lại câu · Ctrl+Enter: kiểm tra / câu tiếp',
      );

      const retryPlayer = attachMockPlayer(container, true);
      const retryEvent = createEvent.keyDown(retryTextarea, { code: 'KeyR', key: 'r', altKey: true });
      fireEvent(retryTextarea, retryEvent);
      expect(retryEvent.defaultPrevented).toBe(true);
      expect(retryPlayer.order).toEqual(['reset', 'play']);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('preserves Ctrl+Enter and Meta+Enter submit/advance behavior', async () => {
    render(<ListeningDictationSession />);
    const textarea1 = await screen.findByLabelText('Câu trả lời câu 1');
    fireEvent.change(textarea1, { target: { value: 'Good morning.' } });

    fireEvent.keyDown(textarea1, { key: 'Enter', code: 'Enter', ctrlKey: true });
    await screen.findByRole('button', { name: 'Câu tiếp theo →' });
    expect(apiCalls.some((c) => c.method === 'POST' && c.path.includes('/sentences/0'))).toBe(true);

    fireEvent.keyDown(textarea1, { key: 'Enter', code: 'Enter', metaKey: true });
    await screen.findByLabelText('Câu trả lời câu 2');
  });
});
