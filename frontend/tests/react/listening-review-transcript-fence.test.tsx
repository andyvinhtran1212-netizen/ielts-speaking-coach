// Item 1292: a Listening paper without a full transcript stores the extracts of
// its answer notes, each inside a ``` block. The transcript column showed the
// marks to the learner.
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const authState = vi.hoisted(() => ({ status: 'signed-in' as const, user: { id: 'review-owner' } }));

vi.mock('@/lib/auth/auth-provider', () => ({ useAuth: () => authState }));
vi.mock('@/components/ui/shell/learner-sections', () => ({ liveHref: ({ href }: { href: string }) => href }));

import { ListeningReviewWorkspace } from '@/app/(authed-listening-review)/listening/review/listening-review-workspace';

async function open(transcript: string) {
  const payload = {
    attempt_id: 'attempt-1', test_id: 'FAKE-LIS-01', title: 'Invented paper', status: 'submitted', preview: false,
    scoring_policy: 'diagnostic', retry_allowed: true, score: 0, max_score: 1, band_estimate: null,
    audio_url: '', audio_duration: 0,
    sections: [{ section_num: 1, title: 'Part 1', transcript }],
    review: [{ q_num: 1, correct: false, user_answer: 'bus', expected: 'kite', question_type: 'dictation_gap_fill', section: '1', solution: {} }],
  };
  Object.defineProperty(window, 'api', { configurable: true, value: {
    getWith: vi.fn(async (path: string) => (path.includes('/review') ? payload : { items: [] })), postWith: vi.fn(),
  } });
  const { container } = render(<ListeningReviewWorkspace />);
  await waitFor(() => expect(container.querySelector('.lr-tx-line')).not.toBeNull());
  return () => [...container.querySelectorAll('.lr-tx-line')].map((line) => line.textContent);
}

beforeEach(() => {
  window.history.replaceState(null, '', '/listening/review?attempt_id=attempt-1&from=full');
  Object.defineProperty(window, 'AverFeedback', { configurable: true, value: { attachCardFlag: vi.fn(), mountSurvey: vi.fn() } });
});
afterEach(() => {
  cleanup();
  window.history.replaceState(null, '', '/');
  delete (window as any).api;
  delete (window as any).AverFeedback;
});

const EXTRACTS = '```\nShe bought a (Q1) kite.\n```\n\n```\nThe shop shuts at six.\n```';

describe('transcript column', () => {
  it('extracts only: the words without the marks around them', async () => {
    const lines = await open(EXTRACTS);
    expect(lines()).toEqual(['She bought a (Q1) kite.', 'The shop shuts at six.']);
  });

  it('an extract that names its speaker: the name is still set apart', async () => {
    const lines = await open('```\n**Mina:** She bought a kite.\n```');
    expect(lines()).toEqual(['Mina:She bought a kite.']);
    expect(document.querySelector('.lr-tx-speaker')?.textContent).toBe('Mina:');
  });

  it('while trying the wrong answers again: no marks and no answer marker', async () => {
    const lines = await open(EXTRACTS);
    fireEvent.click(screen.getByRole('button', { name: 'Thử lại câu sai trước' }));
    fireEvent.click(screen.getByRole('button', { name: 'Hiện transcript' }));
    expect(lines()).toEqual(['She bought a kite.', 'The shop shuts at six.']);
  });

  it('a full transcript is shown as it was', async () => {
    const lines = await open('**Host:** Welcome.\n\n**Mina:** Thank you (Q1).');
    expect(lines()).toEqual(['Host:Welcome.', 'Mina:Thank you (Q1).']);
  });
});
