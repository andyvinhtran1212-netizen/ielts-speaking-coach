import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ListeningDictationSession } from '@/app/(authed-listening-dictation)/listening/dictation/session/listening-dictation-session';
import { ListeningReviewWorkspace } from '@/app/(authed-listening-review)/listening/review/listening-review-workspace';

const nav = vi.hoisted(() => ({ params: new URLSearchParams('test_id=dict-1') }));
vi.mock('next/navigation', () => ({ useSearchParams: () => nav.params }));
vi.mock('@/lib/auth/auth-provider', () => ({
  useAuth: () => ({ status: 'signed-in', user: { id: 'learner-w5c', email: 'w5c@aver.test' } }),
}));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));

let apiGet: ReturnType<typeof vi.fn>;
let apiGetWith: ReturnType<typeof vi.fn>;
let apiPost: ReturnType<typeof vi.fn>;
let apiPostWith: ReturnType<typeof vi.fn>;

beforeEach(() => {
  localStorage.clear();
  nav.params = new URLSearchParams('test_id=dict-1');
  apiGet = vi.fn();
  apiGetWith = vi.fn();
  apiPost = vi.fn();
  apiPostWith = vi.fn();
  Object.defineProperty(window, 'api', {
    configurable: true,
    value: {
      get: apiGet,
      getWith: apiGetWith,
      post: apiPost,
      postWith: apiPostWith,
      patch: vi.fn(),
      patchWith: vi.fn(),
    },
  });
  Object.defineProperty(window, 'AverFeedback', {
    configurable: true,
    value: { attachCardFlag: vi.fn(), mountSurvey: vi.fn() },
  });
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
  vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {});
  Element.prototype.scrollIntoView = vi.fn();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  document.body.className = '';
  document.body.inert = false;
  window.history.replaceState(null, '', '/');
});

describe('LEGACYJS-0075 W5c behavioral parity', () => {
  it('ListeningReviewWorkspace covers student feedback widgets, back-allowlist origins, section separators, Man/Woman labels, and neutral admin preview', async () => {
    window.history.replaceState(null, '', '/listening/review?attempt_id=att-rev-1&from=mock&sitting=S9');
    apiGetWith.mockResolvedValue({
      attempt_id: 'att-rev-1',
      status: 'submitted',
      title: 'Mock Review',
      score: 1,
      max_score: 2,
      sections: [
        { section_num: 1, theme: 'Part 1', transcript: '**Daniel:** Hello.' },
        { section_num: 2, theme: 'Part 2', transcript: '**Helen:** Next.' },
      ],
      review: [
        {
          q_num: 1,
          correct: false,
          user_answer: 'bad',
          expected: 'good',
          audio_window: { start: 1, end: 5, section: 'Section 1' },
          solution: {
            script: '[M 1]\nFirst speaker (Q1)\n[F]\nWoman line\n[M 2]\nSecond man',
            why_correct: 'Key word *focus* matters.',
          },
        },
        {
          q_num: 11,
          correct: true,
          user_answer: 'yes',
          expected: 'yes',
          audio_window: { start: 20, end: 25, section: 'Section 2' },
          prompt: 'Select *best* term',
          solution: {},
        },
      ],
    });

    const view = render(<ListeningReviewWorkspace />);
    const back = await screen.findByRole('link', { name: '← Kết quả thi thử' });
    expect(back.getAttribute('href')).toBe('/tests/mock/result?sitting=S9');

    await waitFor(() => {
      expect((window as any).AverFeedback.mountSurvey).toHaveBeenCalledWith(
        expect.any(HTMLElement),
        expect.objectContaining({ skill: 'listening', attemptId: 'att-rev-1', hasAudio: true, anonId: null, qNums: [1, 11] }),
      );
      expect((window as any).AverFeedback.attachCardFlag).toHaveBeenCalledWith(
        expect.objectContaining({ skill: 'listening', anonId: null, qNum: 1 }),
      );
    });
    expect(view.container.querySelector('.lr-palette-sep')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: /Câu 1.*Xem lời giải/ }));
    await waitFor(() => expect(view.container.textContent).toContain('Man 1:'));
    expect(view.container.textContent).toContain('Man 2:');
    expect(view.container.textContent).toContain('Woman:');
    expect(view.container.querySelector('em')?.textContent).toBe('focus');
    cleanup();

    // Verify admin_test_id neutral preview does not fabricate scores or mount student survey
    vi.clearAllMocks();
    window.history.replaceState(null, '', '/listening/review?admin_test_id=test-prev-9');
    apiGetWith.mockResolvedValue({
      preview: true,
      attempt_id: null,
      test_id: 'test-prev-9',
      title: 'Preview Paper',
      status: 'submitted',
      score: null,
      max_score: 0,
      sections: [{ section_num: 1, transcript: 'Sample.' }],
      review: [{ q_num: 1, correct: false, user_answer: '', expected: 'desk', solution: {} }],
    });
    // Item 421: same effect-set class as Reading review; prove it starts absent.
    expect(document.body.classList.contains('is-exam-preview')).toBe(false);
    const previewView = render(<ListeningReviewWorkspace />);
    const previewBanner = await screen.findByText(/XEM TRƯỚC/);
    expect(previewBanner.getAttribute('role')).toBe('status');
    await waitFor(() => expect(document.body.classList.contains('is-exam-preview')).toBe(true));
    expect(previewView.container.querySelector('.lr-summary')).toBeNull();
    expect(previewView.container.textContent).not.toContain('✗ Sai');
    expect((window as any).AverFeedback.mountSurvey).not.toHaveBeenCalled();
  });

  it('ListeningDictationSession supports multi-section picker, segment timing, inline errors, filler legend, and session completion', async () => {
    nav.params = new URLSearchParams('test_id=dict-1');
    apiGet.mockImplementation(async (path: string) => {
      if (path.includes('capabilities')) {
        return { new_start_versions: ['legacy-whitespace-v1'], readable_versions: ['legacy-whitespace-v1'] };
      }
      if (path.includes('/by-request/')) {
        throw Object.assign(new Error('404'), { status: 404 });
      }
      if (path.includes('/attempts/in-progress')) return { attempt: null };
      return {
        id: 'dict-1',
        title: 'Multi Dictation',
        audio_url: 'https://cdn.test/dict.mp3',
        sections: [
          {
            section_num: 1,
            title: 'Section 1',
            sentences: ['Hello Brighton'],
            timings: [{ start: 3, end: 9 }],
            hints: [['Brighton']],
          },
          { section_num: 2, title: 'Section 2', sentences: ['Goodbye'], timings: [{ start: 10, end: 15 }] },
        ],
      };
    });
    apiPost.mockResolvedValue({ renderer_affinity: 'next' });
    apiPostWith.mockImplementation(async (path: string) => {
      if (path.includes('/dictation/attempts?section_num=1')) {
        return {
          attempt_id: 'd-att-1',
          test_id: 'dict-1',
          section_num: 1,
          status: 'in_progress',
          renderer_affinity: 'next',
          started_at: '2026-12-06T00:00:00Z',
          created: true,
          grading_version: 'legacy-whitespace-v1',
          units: [{ text: 'Hello Brighton', start: 3, end: 9, hints: ['Brighton'] }],
          answers: [],
        };
      }
      if (path.includes('/sentences/0')) {
        return {
          attempt_id: 'd-att-1',
          sentence_idx: 0,
          score: 1,
          is_correct: true,
          correct_words: 2,
          total_words: 2,
          diff: [
            { op: 'match', expected: 'Hello', actual: 'Hello' },
            { op: 'miss', expected: 'um', filler: true },
            { op: 'match', expected: 'Brighton', actual: 'Brighton' },
          ],
          grading_version: 'legacy-whitespace-v1',
        };
      }
      return {
        session_id: 'sess-done-1',
        attempt_id: 'd-att-1',
        test_id: 'dict-1',
        section_num: 1,
        total_sentences: 1,
        correct_count: 1,
        accuracy: 1,
        correct_words: 2,
        total_words: 2,
        grading_version: 'legacy-whitespace-v1',
        results: [],
      };
    });

    const view = render(<ListeningDictationSession />);
    const pickSec1 = await screen.findByRole('button', { name: /Section 1/ });
    fireEvent.click(pickSec1);

    const input = await screen.findByLabelText('Câu trả lời câu 1');
    const player = view.container.querySelector('audio-player');
    expect(player?.getAttribute('segment-start')).toBe('3');
    expect(player?.getAttribute('segment-end')).toBe('9');
    expect(player?.getAttribute('auto-loop')).toBe('true');
    expect(screen.getByText('Brighton')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Kiểm tra câu' }));
    expect(await screen.findByText('Hãy gõ câu trả lời trước khi kiểm tra.')).toBeTruthy();
    expect(screen.getByLabelText('Câu trả lời câu 1')).toBeTruthy();

    fireEvent.change(input, { target: { value: 'Hello Brighton' } });
    fireEvent.click(screen.getByRole('button', { name: 'Kiểm tra câu' }));

    await waitFor(() => expect(view.container.querySelector('.dict-next-diff .is-filler')).toBeTruthy());
    expect(view.container.querySelector('.dict-next-diff .is-filler')?.getAttribute('title')).toBe('Từ ngập ngừng, không trừ điểm');

    fireEvent.click(screen.getByRole('button', { name: 'Xem tổng kết' }));
    await waitFor(() => expect(apiPostWith).toHaveBeenCalledWith(
      '/api/listening/tests/dictation/session',
      expect.objectContaining({ attempt_id: 'd-att-1', section_num: 1 }),
      expect.any(Object),
      { signal: expect.any(AbortSignal) },
    ));
  });
});
