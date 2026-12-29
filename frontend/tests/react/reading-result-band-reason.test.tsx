// D-450 READING-RESULT-BAND-DASH-REASON-1: the Reading result's band cell says
// why there is no band ("Dưới 2.5" under 4/40, short papers are not converted)
// instead of a bare "—". Model cases plus the real ResultView.
import { cleanup, render, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { ResultView } from '@/app/(authed-reading-player)/reading/exam/session/reading-exam-session';
import { readingResultBandCell } from '@/lib/reading-result-band';

vi.mock('@/lib/auth/auth-provider', () => ({ useAuth: () => ({ status: 'signed-in', user: { id: 'learner' } }) }));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));
vi.mock('next/navigation', () => ({ useSearchParams: () => new URLSearchParams() }));

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

describe('readingResultBandCell', () => {
  it('3/40 without a band reads "Dưới 2.5" and says how many are needed', () => {
    expect(readingResultBandCell({ band: null, score: 3, maxScore: 40, isGeneralTraining: false }))
      .toEqual({ label: 'Band ước lượng', value: 'Dưới 2.5', note: 'Cần đúng từ 4/40 câu để quy đổi band' });
  });

  it('a 20-question paper is not converted', () => {
    expect(readingResultBandCell({ band: null, score: 20, maxScore: 20, isGeneralTraining: false }))
      .toEqual({ label: 'Band ước lượng', value: '—', note: 'Đề rút gọn · không quy đổi band' });
  });

  it('30/40 with band 7 shows 7.0 as before', () => {
    expect(readingResultBandCell({ band: 7, score: 30, maxScore: 40, isGeneralTraining: false }))
      .toEqual({ label: 'Band ước lượng', value: '7.0', note: 'Kết quả luyện tập' });
  });

  it('General Training keeps the raw score, even under 4/40', () => {
    expect(readingResultBandCell({ band: null, score: 38, maxScore: 40, isGeneralTraining: true }))
      .toEqual({ label: 'Điểm thô', value: '38/40', note: 'General Training · chưa quy đổi band' });
    expect(readingResultBandCell({ band: null, score: 2, maxScore: 40, isGeneralTraining: true }).value).toBe('2/40');
  });

  it('a full paper with 4 or more correct but no band is never "Dưới 2.5"', () => {
    const cell = readingResultBandCell({ band: null, score: 12, maxScore: 40, isGeneralTraining: false });
    expect(cell.value).toBe('—');
    expect(cell.note).toBe('Chưa có band ước lượng cho lượt này');
    expect(readingResultBandCell({ band: null, score: 4, maxScore: 40, isGeneralTraining: false }).value).toBe('—');
  });
});

function renderResult(result: Record<string, unknown>) {
  Object.defineProperty(window, 'api', { configurable: true, value: { getWith: vi.fn(async () => null) } });
  const maxScore = Number(result.max_score);
  const score = Number(result.score);
  const view = render(
    <ResultView
      result={{ module: 'academic', ...result, per_question: Array.from({ length: maxScore }, (_, i) => ({ q_num: i + 1, correct: i < score, user_answer: 'A' })) }}
      title="Reading" attemptId="att-band" anonId={null} from={null} sittingId={null} module="academic"
    />,
  );
  return within(view.container.querySelector('.exam-result-band') as HTMLElement);
}

describe('Reading ResultView band cell', () => {
  it('a full paper under 4/40 shows "Dưới 2.5" with the reason', () => {
    const cell = renderResult({ score: 3, max_score: 40, band_estimate: null });
    expect(cell.getByText('Dưới 2.5')).toBeTruthy();
    expect(cell.getByText('Cần đúng từ 4/40 câu để quy đổi band')).toBeTruthy();
  });

  it('a mini paper keeps "—" and says it is not converted', () => {
    const cell = renderResult({ score: 2, max_score: 2, band_estimate: null });
    expect(cell.getByText('—')).toBeTruthy();
    expect(cell.getByText('Đề rút gọn · không quy đổi band')).toBeTruthy();
    expect(cell.queryByText('Kết quả luyện tập')).toBeNull();
  });
});
