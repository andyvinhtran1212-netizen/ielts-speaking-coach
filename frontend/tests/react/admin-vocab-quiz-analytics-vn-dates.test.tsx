import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

beforeAll(() => {
  const proto = HTMLDialogElement.prototype as HTMLDialogElement & { showModal: () => void; close: () => void };
  proto.showModal = vi.fn(function (this: HTMLDialogElement) { this.setAttribute('open', ''); });
  proto.close = vi.fn(function (this: HTMLDialogElement) { this.removeAttribute('open'); });
});

import { AdminVocabQuizAnalytics } from '@/app/(authed-admin)/(vocab)/admin/vocab/quiz-analytics/admin-vocab-quiz-analytics';

vi.mock('@/components/admin-access-gate', () => ({ useAdminProfile: () => ({ id: 'admin-vn-dates' }) }));
vi.mock('next/navigation', () => ({ useSearchParams: () => new URLSearchParams() }));

const LATE = '11111111-1111-4111-8111-111111111201';
const NEVER = '11111111-1111-4111-8111-111111111202';
const student = (user_id: string, name: string, last_active: string | null) => ({
  user_id, name, email: `${name}@example.com`, sessions: 2, graded_sessions: 2, time_sec: 60,
  avg_accuracy: 0.5, words_mastered: 3, last_active,
});
const session = (ended_at: string | null, ended_by: string | null) => ({
  code: 'L02', accuracy: 0.5, words_mastered: 1, total_questions: 4, total_correct: 2, duration_sec: 30, ended_at, ended_by,
});

beforeEach(() => {
  const get = vi.fn(async (path: string) => {
    if (path.startsWith('/admin/quiz/students?')) {
      return {
        overview: { active_learners: 2, total_sessions: 4, total_time_sec: 120, total_words_mastered: 6, avg_accuracy: 0.5 },
        students: [student(LATE, 'Muon', '2026-12-18T23:30:00Z'), student(NEVER, 'Trong', null)],
      };
    }
    if (path.startsWith(`/admin/quiz/students/${LATE}?`)) {
      return {
        user: { user_id: LATE, name: 'Muon', email: 'Muon@example.com' },
        banks: [],
        recent_sessions: [session('2026-12-18T17:05:00+00:00', 'paused'), session(null, null)],
      };
    }
    if (path.startsWith('/admin/quiz/banks?')) return [];
    throw new Error(`unexpected GET ${path}`);
  });
  Object.defineProperty(window, 'api', { configurable: true, value: { get } });
});

afterEach(() => {
  cleanup();
  delete (window as { api?: unknown }).api;
  vi.restoreAllMocks();
});

describe('AdminVocabQuizAnalytics dates in Vietnam time (D-415)', () => {
  it('"Hoạt động" shows the Vietnam calendar day and "—" when the learner has no activity time', async () => {
    render(<AdminVocabQuizAnalytics />);
    await screen.findByText('Muon', { exact: true });
    const cells = document.querySelectorAll('td[data-label="Hoạt động"]');
    expect(Array.from(cells, (cell) => cell.textContent)).toEqual(['19/12/2026', '—']);
  });

  it('"Kết thúc" in the learner detail shows the Vietnam calendar day, keeps the paused tag, and "—" when not ended', async () => {
    render(<AdminVocabQuizAnalytics />);
    await screen.findByText('Muon', { exact: true });
    fireEvent.click(screen.getAllByRole('button', { name: 'Xem chi tiết' })[0]);
    const dialog = await screen.findByRole('dialog');
    await within(dialog).findByText('Phiên gần đây', { exact: true });
    const cells = dialog.querySelectorAll('td[data-label="Kết thúc"]');
    expect(Array.from(cells, (cell) => cell.textContent)).toEqual(['19/12/2026 · tạm dừng', '—']);
  });
});
