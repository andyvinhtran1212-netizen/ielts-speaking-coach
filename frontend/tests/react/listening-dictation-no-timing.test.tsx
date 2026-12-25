import { cleanup, fireEvent, render, screen } from '@testing-library/react';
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
      { text: 'Good morning.', start: null, end: null },
      { text: 'Second line.', start: null, end: null },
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

describe('ListeningDictationSession without per-sentence timing', () => {
  it('says the audio is the whole passage and never invents a start time', async () => {
    const { container } = render(<ListeningDictationSession />);
    await screen.findByLabelText('Câu trả lời câu 1');
    const listen = container.querySelector('.is-listen')!;
    expect(listen.textContent).toContain('Audio phát cả đoạn, chưa tự cắt từng câu.');
    expect(listen.textContent).toContain('Nghe hết câu 1 thì bấm dừng');
    expect(listen.textContent).not.toContain('0:00');
    expect(listen.querySelector('.dict-next-previous')).toBeNull();
    expect(container.querySelector('audio-player')!.hasAttribute('segment-start')).toBe(false);
  });

  it('keeps the audio position and shows the graded sentence as the anchor for the next one', async () => {
    const { container } = render(<ListeningDictationSession />);
    const input = await screen.findByLabelText('Câu trả lời câu 1');
    const { player } = attachMockPlayer(container, false);
    expect(container.textContent).not.toContain('Good morning.');
    fireEvent.change(input, { target: { value: 'Good morning.' } });
    fireEvent.click(screen.getByRole('button', { name: 'Kiểm tra câu' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Câu tiếp theo →' }));

    await screen.findByLabelText('Câu trả lời câu 2');
    expect(container.querySelector('.dict-next-previous')!.textContent)
      .toBe('Câu cần chép nằm ngay sau câu 1: Good morning.');
    expect(container.textContent).not.toContain('Second line.');
    expect(container.querySelector('audio-player')).toBe(player);
    expect(player.pause).toHaveBeenCalled();
    expect(player.reset).not.toHaveBeenCalled();
  });

  it('drops the whole-passage notice when the sentence has its own clip', async () => {
    activeAttempt.units = [
      { text: 'Good morning.', start: 1.5, end: 4.5 },
      { text: 'Second line.', start: 5, end: 8 },
    ];
    const { container } = render(<ListeningDictationSession />);
    await screen.findByLabelText('Câu trả lời câu 1');
    expect(container.textContent).toContain('Audio tự lặp đúng đoạn của câu hiện tại.');
    expect(container.textContent).not.toContain('Audio phát cả đoạn');
  });

  it('keeps the section start in view after the first sentence', async () => {
    activeAttempt.answers = [{ ...makeGrade(0, 'Good morning.', 'Good morning.', true), user_transcript: 'Good morning.' }];
    const get = (window as any).api.get;
    (window as any).api.get = vi.fn(async (path: string) => {
      const payload = await get(path);
      if (payload.sections) payload.sections[0].cue_start = 452.6;
      return payload;
    });
    const { container } = render(<ListeningDictationSession />);
    await screen.findByLabelText('Câu trả lời câu 2');
    expect(container.querySelector('.is-listen')!.textContent).toContain('Phần này bắt đầu khoảng 7:32.');
  });

  it('explains a test that has no transcript instead of showing an error code', async () => {
    (window as any).api.get = vi.fn(async () => ({
      id: 'test-1', title: 'Synthetic', audio_url: '/synthetic.wav',
      sections: [{ section_num: 1, title: 'Section 1', sentences: [], timings: null }],
    }));
    const { container } = render(<ListeningDictationSession />);
    await screen.findByText(/Bài này chưa có lời bài nghe/);
    expect(container.textContent).not.toContain('empty-dictation-sections');
  });
});
