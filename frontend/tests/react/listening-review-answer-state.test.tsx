import unscored from '../fixtures/listening-review-report-only-0d14596d.json';
import blank from '../fixtures/listening-review-report-only-6561780c.json';
import revealed from '../fixtures/listening-review-report-only-26cf78cc.json';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { ListeningReviewWorkspace } from '@/app/(authed-listening-review)/listening/review/listening-review-workspace';

vi.mock('@/lib/auth/auth-provider', () => ({
  useAuth: () => ({ status: 'signed-in', user: { id: 'review-owner' } }),
}));

let getWith: ReturnType<typeof vi.fn>;
const response = (blank: unknown = '', preview = false) => ({
  attempt_id: preview ? null : 'answer-state-attempt',
  test_id: 'ILR-LIS-CAM-B13-T3',
  title: 'Listening review answer states',
  status: 'submitted', preview, score: preview ? null : 1, max_score: 3,
  band_estimate: null, audio_url: '', audio_duration: 0,
  sections: [{ section_num: 3, transcript: '', title: 'Part 3' }],
  review: [
    { q_num: 27, correct: false, user_answer: blank, expected: 'B', section: '3' },
    { q_num: 28, correct: false, user_answer: 'A', expected: 'B', section: '3' },
    { q_num: 29, correct: true, user_answer: 'C', expected: 'C', section: '3' },
  ],
});

beforeEach(() => {
  window.history.replaceState(null, '', '/listening/review?attempt_id=answer-state-attempt');
  getWith = vi.fn();
  Object.defineProperty(window, 'api', { configurable: true, value: { getWith } });
  Object.defineProperty(window, 'AverFeedback', { configurable: true, value: {
    attachCardFlag: vi.fn(), mountSurvey: vi.fn(),
  } });
});
afterEach(() => {
  cleanup(); vi.restoreAllMocks(); window.history.replaceState(null, '', '/');
});

it.each([10, 40])('opens a scoreless submitted practice review without a numeric result or invented band (max %s)', async (maxScore) => {
  const raw = { ...response(), score: null, max_score: maxScore, score_mode: 'scored',
    band_estimate: 6.5, band_conversion: [{ band: 4 }],
    sections: [{ section_num: 3, title: 'Part 3', transcript: 'A synthetic practice transcript.' }],
    review: response().review.map((item) => ({ ...item,
      solution: item.q_num === 28 ? { why_correct: 'A synthetic explanation.' } : {},
    })),
  };
  getWith.mockResolvedValue(raw);
  const view = render(<ListeningReviewWorkspace />);
  await screen.findByRole('button', { name: 'Câu 27 — bỏ trống' });
  expect(screen.getByRole('button', { name: 'Câu 28 — sai' })).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Câu 29 — đúng' })).toBeTruthy();
  const card = view.container.querySelector('#listening-review-q-28') as HTMLElement;
  expect(within(card).getByText('A')).toBeTruthy();
  expect(within(card).getByText('B')).toBeTruthy();
  fireEvent.click(card.querySelector('.lr-card__top')!);
  expect(within(card).getByText('A synthetic explanation.')).toBeTruthy();
  expect(screen.getByText('A synthetic practice transcript.')).toBeTruthy();
  const summary = view.container.querySelector('.lr-summary')!;
  expect(summary.textContent).not.toMatch(/null|NaN|\d*\/\d+ câu|Kết quả|Band \d|Dưới band/);
  expect(summary.textContent).toContain(maxScore === 40 ? 'Chưa đủ band' : 'Không quy đổi band');
  expect(screen.queryByRole('alert')).toBeNull();
});

it('renders self-check answers and Vietnamese explanation without a correct/incorrect mark, including a reload', async () => {
  const raw = { ...response(), score: null, score_mode: 'self_check_only', max_score: 0, review: [
    { q_num: 1, self_check: true, correct: null, user_answer: 'my response', expected: 'reference answer',
      alternatives: ['alternative answer'], section: '1', solution: { why_correct: 'Đây là lời giải tham khảo.', skills: 'K2' } },
  ] };
  getWith.mockResolvedValue(raw);
  for (let load = 0; load < 2; load += 1) {
    const view = render(<ListeningReviewWorkspace />);
    const nav = await screen.findByRole('button', { name: 'Câu 1 — Tự đối chiếu' });
    const card = view.container.querySelector('#listening-review-q-1') as HTMLElement;
    expect(within(card).getByText('Tự đối chiếu')).toBeTruthy();
    expect(card.dataset.correct).toBeUndefined();
    expect(card.className).not.toMatch(/is-correct|is-incorrect|is-unanswered/);
    expect(nav.className).not.toMatch(/is-correct|is-incorrect|is-unanswered/);
    expect(within(card).getByText('my response')).toBeTruthy();
    expect(within(card).getByText('reference answer')).toBeTruthy();
    expect(within(card).getByText('alternative answer')).toBeTruthy();
    expect(card.querySelector('.is-correct')).toBeNull();
    expect(card.textContent).not.toMatch(/✓|✗/);
    fireEvent.click(card.querySelector('.lr-card__top')!);
    expect(within(card).getByText('Đây là lời giải tham khảo.')).toBeTruthy();
    expect(view.container.querySelector('.lr-summary')?.textContent).not.toContain('0/0 câu');
    expect(screen.getByText('Không chấm điểm')).toBeTruthy();
    expect(screen.queryByText('Bạn đã trả lời đúng toàn bộ bài này.')).toBeNull();
    expect(view.container.querySelector('.lr-skills-panel')).toBeNull();
    view.unmount();
  }
});

it.each(['', null, undefined, ' \n '])('labels an unanswered submitted item without changing its false canonical grade: %s', async (blank) => {
  const raw = response(blank);
  const before = JSON.stringify(raw);
  getWith.mockResolvedValue(raw);
  const view = render(<ListeningReviewWorkspace />);
  const nav = await screen.findByRole('button', { name: 'Câu 27 — bỏ trống' });
  const card = view.container.querySelector('#listening-review-q-27') as HTMLElement;
  expect(within(card).getByText('Bỏ trống')).toBeTruthy();
  expect(card.dataset.correct).toBe('false');
  expect(card.classList.contains('is-incorrect')).toBe(false);
  expect(nav.classList.contains('is-incorrect')).toBe(false);
  expect(screen.getByRole('button', { name: 'Câu 28 — sai' })).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Câu 29 — đúng' })).toBeTruthy();
  expect(screen.getByText(/^1 câu sai · 1 câu bỏ trống · 1 câu đúng\./)).toBeTruthy();
  expect(view.container.querySelector('.lr-summary')?.textContent).toContain('1/3 câu');
  fireEvent.click(screen.getByRole('button', { name: 'Đúng', exact: true }));
  expect(view.container.querySelector('#listening-review-q-27')).toBeNull();
  expect(view.container.querySelector('#listening-review-q-29')?.getAttribute('data-correct')).toBe('true');
  fireEvent.click(screen.getByRole('button', { name: 'Cần xem lại', exact: true }));
  expect(view.container.querySelector('#listening-review-q-27')).toBeTruthy();
  expect(view.container.querySelector('#listening-review-q-28')).toBeTruthy();
  expect(JSON.stringify(raw)).toBe(before);
  expect(getWith.mock.calls.filter(([path]) => String(path).includes('/review'))).toHaveLength(1);
  expect(getWith.mock.calls.every(([path]) => String(path).includes('/review') || String(path).startsWith('/api/listening/tests?test_type='))).toBe(true);
});

it('keeps an admin preview scoreless and does not label its empty sample answers as outcomes', async () => {
  window.history.replaceState(null, '', '/listening/review?admin_test_id=ILR-LIS-CAM-B13-T3');
  getWith.mockResolvedValue(response('', true));
  const view = render(<ListeningReviewWorkspace />);
  const nav = await screen.findByRole('button', { name: 'Câu 27 — xem trước' });
  expect(nav.classList.contains('is-incorrect')).toBe(false);
  expect(view.container.querySelector('.lr-card__verdict')).toBeNull();
  expect(screen.queryByText('Bỏ trống')).toBeNull();
  expect(screen.queryByRole('group', { name: 'Lọc kết quả câu hỏi' })).toBeNull();
});

it('filters unanswered apart from incorrect and keeps palette jumps in the matching filter (FR-013)', async () => {
  Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', { configurable: true, value: vi.fn() });
  const raw = response('');
  const before = JSON.stringify(raw);
  getWith.mockResolvedValue(raw);
  const view = render(<ListeningReviewWorkspace />);
  await screen.findByRole('button', { name: 'Câu 27 — bỏ trống' });
  const filters = within(screen.getByRole('group', { name: 'Lọc kết quả câu hỏi' }));
  const pressed = () => filters.getAllByRole('button').filter((button) => button.getAttribute('aria-pressed') === 'true').map((button) => button.textContent);
  const shown = () => [...view.container.querySelectorAll('[id^="listening-review-q-"]')].map((card) => card.id.replace('listening-review-q-', ''));
  expect(filters.getAllByRole('button').map((button) => button.textContent)).toEqual(['Cần xem lại', 'Bỏ trống', 'Tất cả', 'Đúng']);
  expect(pressed()).toEqual(['Cần xem lại']);
  expect(shown()).toEqual(['27', '28']);

  fireEvent.click(filters.getByRole('button', { name: 'Bỏ trống' }));
  expect(shown()).toEqual(['27']);
  fireEvent.click(screen.getByRole('button', { name: 'Câu 27 — bỏ trống' }));
  expect(pressed()).toEqual(['Bỏ trống']);
  fireEvent.click(screen.getByRole('button', { name: 'Câu 28 — sai' }));
  expect(pressed()).toEqual(['Tất cả']);
  expect(shown()).toEqual(['27', '28', '29']);

  fireEvent.click(filters.getByRole('button', { name: 'Đúng' }));
  expect(shown()).toEqual(['29']);
  fireEvent.click(filters.getByRole('button', { name: 'Cần xem lại' }));
  fireEvent.click(screen.getByRole('button', { name: 'Câu 27 — bỏ trống' }));
  expect(pressed()).toEqual(['Cần xem lại']);
  expect(shown()).toEqual(['27', '28']);

  expect(JSON.stringify(raw)).toBe(before);
  expect(getWith.mock.calls.filter(([path]) => String(path).includes('/review'))).toHaveLength(1);
  expect(getWith.mock.calls.every(([path]) => String(path).includes('/review') || String(path).startsWith('/api/listening/tests?test_type='))).toBe(true);
});


it.each([unscored, blank, revealed])('renders report-only fixture $attempt_id neutrally on open and reload', async (raw) => {
  window.history.replaceState(null, '', `/listening/review?attempt_id=${raw.attempt_id}`);
  getWith.mockResolvedValue(raw);
  for (let load = 0; load < 2; load += 1) {
    const view = render(<ListeningReviewWorkspace />);
    await screen.findByRole('button', { name: 'Câu 1 — Tự đối chiếu' });
    for (const item of raw.review) {
      const card = view.container.querySelector(`#listening-review-q-${item.q_num}`) as HTMLElement;
      const nav = screen.getByRole('button', { name: `Câu ${item.q_num} — Tự đối chiếu` });
      expect(within(card).getByText('Tự đối chiếu')).toBeTruthy();
      expect(card.dataset.correct).toBeUndefined();
      expect(card.className).not.toMatch(/is-correct|is-incorrect|is-unanswered/);
      expect(nav.className).not.toMatch(/is-correct|is-incorrect|is-unanswered/);
      expect(card.querySelector('.is-correct')).toBeNull();
      expect(card.textContent).not.toMatch(/✓|✗/);
      expect(within(card).getByText('Đáp án tham khảo:')).toBeTruthy();
      if (item.user_answer) expect(within(card).getByText(item.user_answer, { selector: 'code' })).toBeTruthy();
    }
    expect(view.container.querySelector('.lr-summary')?.textContent).not.toMatch(/Kết quả|\d+\/\d+ câu|Band \d|null|NaN/);
    expect(screen.getByText('Không quy đổi band')).toBeTruthy();
    expect(screen.queryByText('Bạn đã trả lời đúng toàn bộ bài này.')).toBeNull();
    expect(view.container.querySelector('.lr-skills-panel')).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
    view.unmount();
  }
});

it.each([
  {
    name: 'only incorrect',
    review: [
      { q_num: 1, correct: false, user_answer: 'A', expected: 'B', section: '1', solution: { skills: 'K2' } },
      { q_num: 2, correct: true, user_answer: 'C', expected: 'C', section: '1' },
    ],
    expectedSummary: '1 câu sai · 0 câu bỏ trống · 1 câu đúng. Bắt đầu từ các câu sai, nghe lại rồi mở lời giải.',
    expectedEyebrow: 'TỪ CÁC CÂU SAI',
  },
  {
    name: 'only unanswered',
    review: [
      { q_num: 1, correct: false, user_answer: '', expected: 'B', section: '1', solution: { skills: 'K2' } },
      { q_num: 2, correct: true, user_answer: 'C', expected: 'C', section: '1' },
    ],
    expectedSummary: '0 câu sai · 1 câu bỏ trống · 1 câu đúng. Bắt đầu từ các câu bỏ trống, nghe lại rồi mở lời giải.',
    expectedEyebrow: 'TỪ CÁC CÂU BỎ TRỐNG',
  },
  {
    name: 'both incorrect and unanswered',
    review: [
      { q_num: 1, correct: false, user_answer: 'A', expected: 'B', section: '1', solution: { skills: 'K2' } },
      { q_num: 2, correct: false, user_answer: '', expected: 'C', section: '1', solution: { skills: 'K2' } },
    ],
    expectedSummary: '1 câu sai · 1 câu bỏ trống · 0 câu đúng. Bắt đầu từ các câu sai và câu bỏ trống, nghe lại rồi mở lời giải.',
    expectedEyebrow: 'TỪ CÁC CÂU SAI VÀ BỎ TRỐNG',
  },
])('D-133 aligns summary copy and skills panel eyebrow for $name', async ({ review, expectedSummary, expectedEyebrow }) => {
  getWith.mockResolvedValue({
    ...response(),
    score: review.filter((item) => item.correct).length,
    max_score: review.length,
    review,
  });
  const view = render(<ListeningReviewWorkspace />);
  await screen.findByText('BÀN CHỮA BÀI');
  expect(view.container.querySelector('.lr-review-header__copy')?.textContent).toBe(expectedSummary);
  expect(view.container.querySelector('.lr-skills-panel__eyebrow')?.textContent).toBe(expectedEyebrow);
  view.unmount();
});
