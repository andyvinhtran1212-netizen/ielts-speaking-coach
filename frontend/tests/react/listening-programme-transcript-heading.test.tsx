// D-443 LIS-PROGRAMME-TRANSCRIPT-HEADING-1: the post-submit transcript block
// names passages "Đoạn 1", "Đoạn 2" in order instead of the import's internal
// stimulus id, and a single passage has no heading at all.
import { cleanup, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ProgrammeResult } from '@/app/(authed-listening-review)/listening/programmes/result/[attemptId]/programme-result';

vi.mock('@/lib/auth/auth-provider', () => ({ useAuth: () => ({ status: 'signed-in', user: { id: 'transcript-learner' } }) }));
vi.mock('next/navigation', () => ({ useSearchParams: () => new URLSearchParams() }));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));

const payload = (transcripts: Record<string, Array<Record<string, unknown>>>) => async () => ({
  programme_id: 'general-listening-practice', scoring_policy: 'report_only', title: 'Transcript result',
  result_summary: { checked_count: 1, correct_count: 1, item_count: 1 }, review: [], controlled_transcripts: transcripts,
});

beforeEach(() => {
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
  vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {});
  Object.assign(window, { api: { getWith: vi.fn(), postWith: vi.fn(), patchWith: vi.fn(async () => ({})) } });
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

function transcriptBlock() {
  return screen.getByText('Transcript tham khảo sau khi nộp').closest('details') as HTMLElement;
}

it('numbers two passages in order and never shows the stimulus id', async () => {
  window.api.getWith = vi.fn(payload({
    'stimulus-1': [{ speaker_id: 'A', text: 'Good morning.' }],
    'stimulus-2': [{ text: 'The museum opens at nine.' }],
  }));
  render(<ProgrammeResult attemptId="two-passages" />);
  await screen.findByRole('heading', { name: 'Transcript result' });
  const block = transcriptBlock();
  expect(within(block).getAllByRole('heading', { level: 3 }).map((h) => h.textContent)).toEqual(['Đoạn 1', 'Đoạn 2']);
  expect(block.textContent).toContain('A: Good morning.');
  expect(block.textContent).toContain('The museum opens at nine.');
  expect(document.body.innerHTML).not.toMatch(/stimulus/i);
});

it('drops the heading for a single passage and keeps the summary', async () => {
  window.api.getWith = vi.fn(payload({ 'stimulus-1': [{ text: 'Only one passage.' }] }));
  render(<ProgrammeResult attemptId="one-passage" />);
  await screen.findByRole('heading', { name: 'Transcript result' });
  const block = transcriptBlock();
  expect(within(block).queryAllByRole('heading', { level: 3 })).toEqual([]);
  expect(block.querySelector('summary')?.textContent).toBe('Transcript tham khảo sau khi nộp');
  expect(block.textContent).toContain('Only one passage.');
  expect(document.body.innerHTML).not.toMatch(/stimulus/i);
});
