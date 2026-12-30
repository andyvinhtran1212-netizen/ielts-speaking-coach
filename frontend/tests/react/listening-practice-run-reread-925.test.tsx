// Mục 925 · D-1198 — đọc lại lượt Listening dùng chung cách trả với lúc nộp.
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { ListeningPracticeRun } from '@/app/(authed-listening-practice-run)/listening/practice-run/practice-run-player';

vi.mock('@/lib/auth/auth-provider', () => ({
  useAuth: () => ({ status: 'signed-in', user: { id: 'learner-925', email: 'learner@example.test' } }),
}));
vi.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams(window.location.search),
}));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));
vi.mock('@/styles/av2/fonts', () => ({ av2FontClass: 'av2-fonts' }));

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  localStorage.clear();
  sessionStorage.clear();
  window.history.replaceState(null, '', '/');
});

const practiceTestPayload = {
  id: 'pr-925',
  title: 'Practice 925',
  test_type: 'practice',
  audio_url: 'https://fixture.test/pr925.mp3',
  sections: [{
    section_num: 1,
    exercises: [{
      payload: {
        questions: [{ q_num: 1, prompt: 'Pick one', options: [{ letter: 'A', text: 'Alpha' }] }],
      },
    }],
  }],
};

const submitServerPayload = {
  attempt_id: 'pr-att-925',
  score: 1,
  max_score: 1,
  score_mode: 'exact',
  self_check_count: 0,
  band_estimate: 5,
  section_breakdown: [{ section_num: 1, correct: 1, total: 1 }],
  trap_analytics: {},
  per_question: [{ q_num: 1, correct: true, user_answer: 'A', expected: 'A', section_num: 1 }],
  performance_finalized: true,
};

const rereadServerPayload = {
  attempt_id: 'pr-att-925',
  test_id: 'pr-925',
  status: 'submitted',
  score: 1,
  max_score: 1,
  score_mode: 'exact',
  self_check_count: 0,
  band_estimate: 5,
  answers: [{ q_num: 1, user_answer: 'A' }],
  grading_details: [{ q_num: 1, correct: true, user_answer: 'A', expected: 'A', section_num: 1 }],
  trap_analytics: {},
  scoring_policy: 'diagnostic',
  result_summary: {},
  started_at: '2026-12-25T01:00:00Z',
  submitted_at: '2026-12-25T01:02:00Z',
};

describe('Mục 925: Listening practice-run submit and reread', () => {
  it('shows summary on normal submit without calling the reread route', async () => {
    window.history.replaceState(null, '', '/listening/practice-run?id=pr-925');
    const getWith = vi.fn(async (url: string) => {
      if (url === '/api/listening/tests/pr-925') return practiceTestPayload;
      if (url === '/api/listening/tests/pr-925/practice-windows') {
        return { test_id: 'pr-925', windows: { 1: { start: 0, end: 5 } } };
      }
      if (url === '/api/listening/tests/pr-925/attempts/in-progress') return { attempt: null };
      if (url.startsWith('/api/listening/tests?test_type=practice')) return { items: [] };
      throw new Error(`Unexpected GET ${url}`);
    });
    const postWith = vi.fn(async (url: string) => {
      if (url === '/api/listening/tests/pr-925/attempts') {
        return { attempt_id: 'pr-att-925', status: 'in_progress' };
      }
      if (url.endsWith('/check')) {
        return { q_num: 1, correct: true, canonical_correct: true, recorded: true, answered_before: false };
      }
      if (url.endsWith('/submit')) return submitServerPayload;
      throw new Error(`Unexpected POST ${url}`);
    });
    Object.assign(window, { api: { getWith, postWith } });

    render(<ListeningPracticeRun />);
    fireEvent.click(await screen.findByLabelText(/Alpha/));
    fireEvent.click(screen.getByRole('button', { name: 'Kiểm tra' }));
    await screen.findByText('Chính xác.');
    fireEvent.click(screen.getByRole('button', { name: /Xem tổng kết/ }));

    await screen.findByRole('heading', { level: 2, name: 'Làm gì tiếp' });
    expect(getWith.mock.calls.some(([url]) => url === '/api/listening/tests/attempts/pr-att-925')).toBe(false);
  });

  it('rereads after a network-cut submit and shows the summary', async () => {
    window.history.replaceState(null, '', '/listening/practice-run?id=pr-925');
    const getWith = vi.fn(async (url: string) => {
      if (url === '/api/listening/tests/pr-925') return practiceTestPayload;
      if (url === '/api/listening/tests/pr-925/practice-windows') {
        return { test_id: 'pr-925', windows: { 1: { start: 0, end: 5 } } };
      }
      if (url === '/api/listening/tests/pr-925/attempts/in-progress') return { attempt: null };
      if (url === '/api/listening/tests/attempts/pr-att-925') return rereadServerPayload;
      if (url.startsWith('/api/listening/tests?test_type=practice')) return { items: [] };
      throw new Error(`Unexpected GET ${url}`);
    });
    const postWith = vi.fn(async (url: string) => {
      if (url === '/api/listening/tests/pr-925/attempts') {
        return { attempt_id: 'pr-att-925', status: 'in_progress' };
      }
      if (url.endsWith('/check')) {
        return { q_num: 1, correct: true, canonical_correct: true, recorded: true, answered_before: false };
      }
      if (url.endsWith('/submit')) throw new TypeError('Failed to fetch');
      throw new Error(`Unexpected POST ${url}`);
    });
    Object.assign(window, { api: { getWith, postWith } });

    render(<ListeningPracticeRun />);
    fireEvent.click(await screen.findByLabelText(/Alpha/));
    fireEvent.click(screen.getByRole('button', { name: 'Kiểm tra' }));
    await screen.findByText('Chính xác.');
    fireEvent.click(screen.getByRole('button', { name: /Xem tổng kết/ }));

    await screen.findByRole('heading', { level: 2, name: 'Làm gì tiếp' });
    await waitFor(() => {
      expect(getWith.mock.calls.some(([url]) => url === '/api/listening/tests/attempts/pr-att-925')).toBe(true);
    });
  });
});
