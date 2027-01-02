import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ResultView as ReadingResult } from '@/app/(authed-reading-player)/reading/exam/session/reading-exam-session';
import { ResultView as ListeningResult } from '@/app/(authed-listening-player)/listening/test/session/listening-test-session';

vi.mock('@/lib/auth/auth-provider', () => ({
  useAuth: () => ({ status: 'signed-in', user: { id: 'learner-1269' } }),
}));

const NOTE = 'Làm lại chỉ để luyện thêm, không đổi điểm ở lớp.';
const result = { score: 1, max_score: 1, per_question: [{ q_num: 1, correct: true, user_answer: 'yes' }] };

type Case = { classItem?: string | null; sittingId?: string | null; from?: string | null; onRetry?: () => void; drill?: boolean };

const screens = {
  Reading: ({ classItem = null, sittingId = null, from = null, onRetry }: Case) => (
    <ReadingResult
      result={result} title="Đề giả" attemptId="att-1" anonId={null} from={from} sittingId={sittingId}
      testId="r-1" testType="full" module={undefined} classItem={classItem} onRetry={onRetry}
    />
  ),
  Listening: ({ classItem = null, sittingId = null, from = null, onRetry, drill }: Case) => (
    <ListeningResult
      result={result} attempt={{ attempt_id: 'att-1' } as never} from={from} sittingId={sittingId}
      test={{ id: 'l-1', title: 'Đề giả', test_type: 'full', sections: [], ...(drill ? { skill_drill_homework: { dictation_required: false } } : {}) } as never}
      classItem={classItem} onRetry={onRetry}
    />
  ),
};

beforeEach(() => {
  Object.assign(window, { api: { getWith: vi.fn(async () => ({ items: [], total: 0 })), get: vi.fn(async () => ({ items: [] })) } });
});
afterEach(cleanup);

describe.each(Object.entries(screens))('%s result: retry note for assigned work', (skill, view) => {
  it('follows the buttons of assigned work', () => {
    render(view({ classItem: 'item-1', from: 'my-class', onRetry: () => {} }));
    const actions = screen.getByRole('button', { name: 'Làm lại đề này' }).parentElement!;
    expect(actions.lastElementChild).toBe(screen.getByText(NOTE));
  });

  it('is absent from self-chosen practice, which keeps the button', () => {
    render(view({ onRetry: () => {} }));
    expect(screen.getByRole('button', { name: 'Làm lại đề này' })).toBeTruthy();
    expect(screen.queryByText(NOTE)).toBeNull();
  });

  it('is absent when there is no retry button, assigned or mock', () => {
    const { unmount } = render(view({ classItem: 'item-1', from: 'my-class' }));
    expect(screen.queryByRole('button', { name: 'Làm lại đề này' })).toBeNull();
    expect(screen.queryByText(NOTE)).toBeNull();
    unmount();
    render(view({ sittingId: 'sit-1', from: 'mock' }));
    expect(screen.queryByText(NOTE)).toBeNull();
  });

  if (skill === 'Listening') {
    it('also shows on an assigned skill drill', () => {
      render(view({ classItem: 'item-1', from: 'my-class', onRetry: () => {}, drill: true }));
      expect(screen.getByText(NOTE)).toBeTruthy();
    });
  }
});
