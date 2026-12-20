// LIS-REVIEW-RETRY-FIRST-1 (D-178, backlog 140): "Thử lại câu sai trước" on the Listening review.
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const authState = vi.hoisted(() => ({ status: 'signed-in' as const, user: { id: 'review-owner' } as { id: string } }));

vi.mock('@/lib/auth/auth-provider', () => ({ useAuth: () => authState }));
vi.mock('@/components/ui/shell/learner-sections', () => ({ liveHref: ({ href }: { href: string }) => href }));

import { ListeningReviewWorkspace } from '@/app/(authed-listening-review)/listening/review/listening-review-workspace';

const SCRIPT = 'He said the city was (Q1) Brighton.';

function buildPayload(overrides: Record<string, unknown> = {}) {
  return {
    attempt_id: 'attempt-retry',
    test_id: 'ILR-LIS-RT01',
    title: 'Listening Retry Review',
    status: 'submitted',
    preview: false,
    scoring_policy: 'diagnostic',
    retry_allowed: true,
    score: 1,
    max_score: 3,
    band_estimate: null,
    audio_url: '',
    audio_duration: 0,
    sections: [{ section_num: 1, title: 'Part 1', transcript: 'Speaker: the city is (Q1) Brighton.\n\n(Q2) The code follows.' }],
    review: [
      { q_num: 1, correct: false, user_answer: 'Brighten', expected: 'Brighton', question_type: 'dictation_gap_fill', section: '1',
        audio_window: { start: 10, end: 20, section: 'S1' },
        solution: { why_correct: 'Nghe "Brighton".', script: SCRIPT } },
      { q_num: 2, correct: false, user_answer: '', expected: 'BN1 6QR', question_type: 'dictation_short_answer', section: '1',
        solution: { why_correct: 'Mã bưu chính.' } },
      { q_num: 3, correct: true, user_answer: 'A', expected: 'A', question_type: 'mcq_3option', section: '1',
        solution: { script: SCRIPT } },
    ],
    ...overrides,
  };
}

let getWith: ReturnType<typeof vi.fn>;
let postWith: ReturnType<typeof vi.fn>;

function install(payload = buildPayload()) {
  getWith = vi.fn(async (path: string) => (path.includes('/review') || path.endsWith('/preview') ? payload : { items: [] }));
  postWith = vi.fn(async (_path: string, body: { user_answer: string }) => ({ q_num: 1, correct: body.user_answer === 'Brighton' }));
  Object.defineProperty(window, 'api', { configurable: true, value: { getWith, postWith } });
}

const card = (container: HTMLElement, q: number) => container.querySelector(`#listening-review-q-${q}`) as HTMLElement;
const paletteButton = (q: number) => screen.getByRole('button', { name: new RegExp(`^Câu ${q} — `) });

describe('Listening review "Thử lại câu sai trước"', () => {
  beforeEach(() => {
    window.history.replaceState(null, '', '/listening/review?attempt_id=attempt-retry&from=full');
    Object.defineProperty(window, 'AverFeedback', { configurable: true, value: { attachCardFlag: vi.fn(), mountSurvey: vi.fn() } });
    install();
  });

  afterEach(() => {
    authState.user = { id: 'review-owner' };
    cleanup();
    vi.restoreAllMocks();
    window.history.replaceState(null, '', '/');
    delete (window as any).api;
    delete (window as any).AverFeedback;
  });

  it('hides answers, hints, markers and palette state until one re-try, then restores on toggle off', async () => {
    const view = render(<ListeningReviewWorkspace />);
    const toggle = await screen.findByRole('button', { name: 'Thử lại câu sai trước' });
    expect(toggle.getAttribute('aria-pressed')).toBe('false');
    // Off: answers and palette colours as before.
    expect(within(card(view.container, 1)).getByText('Đáp án:')).toBeTruthy();
    expect(paletteButton(1).className).toContain('is-incorrect');
    expect(view.container.querySelector('.lr-transcript__body')?.textContent).toContain('(Q1)');

    fireEvent.click(toggle);
    expect(toggle.getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByText(/^Nghe lại: 0\/2\./)).toBeTruthy();

    for (const q of [1, 2]) {
      const el = card(view.container, q);
      expect(within(el).queryByText('Đáp án:')).toBeNull();
      expect(within(el).queryByText(/Xem lời giải/)).toBeNull();
      expect(el.querySelector('.lr-card__detail')).toBeNull();
      expect(el.textContent).not.toContain(q === 1 ? 'Brighton' : 'BN1 6QR');
      expect(paletteButton(q).className).toContain('is-retry-pending');
      expect(paletteButton(q).className).not.toMatch(/is-(incorrect|unanswered)/);
      expect(paletteButton(q).getAttribute('aria-label')).toBe(`Câu ${q} — chưa thử lại`);
    }
    // The answered MCQ is untouched, but its script drops the "(Q1)" marker.
    fireEvent.click(screen.getByRole('button', { name: 'Tất cả' }));
    expect(within(card(view.container, 3)).getByText('Đáp án:')).toBeTruthy();
    expect(paletteButton(3).className).toContain('is-correct');
    fireEvent.click(within(card(view.container, 3)).getByText(/Xem lời giải/));
    expect(card(view.container, 3).textContent).not.toContain('(Q1)');
    // Transcript is folded and, when opened, has no answer markers.
    const body = view.container.querySelector('.lr-transcript__body') as HTMLElement;
    expect(body.hidden).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Hiện transcript' }));
    expect(body.hidden).toBe(false);
    expect(body.textContent).not.toMatch(/\(Q\d+\)/);

    fireEvent.click(toggle);
    expect(within(card(view.container, 1)).getByText('Đáp án:')).toBeTruthy();
    expect(paletteButton(1).className).toContain('is-incorrect');
    expect(body.hidden).toBe(false);
    expect(view.container.querySelector('.lr-transcript__body')?.textContent).toContain('(Q1)');
  });

  it('re-checks once through the server, then reveals; the stored score is unchanged', async () => {
    const view = render(<ListeningReviewWorkspace />);
    fireEvent.click(await screen.findByRole('button', { name: 'Thử lại câu sai trước' }));
    const first = card(view.container, 1);
    fireEvent.change(within(first).getByLabelText('Nghe lại rồi gõ đáp án (1 lần)'), { target: { value: ' Brighton ' } });
    fireEvent.click(within(first).getByRole('button', { name: 'Kiểm tra' }));
    await within(first).findByText('Nghe lại: ✓ Đúng. Điểm bài làm không đổi.');
    expect(postWith).toHaveBeenCalledTimes(1);
    expect(postWith).toHaveBeenCalledWith('/api/listening/tests/attempts/attempt-retry/questions/1/recheck',
      { user_answer: 'Brighton' }, undefined, { noRedirect: true });
    expect(within(first).queryByLabelText('Nghe lại rồi gõ đáp án (1 lần)')).toBeNull();
    expect(within(first).getByText('Đáp án:')).toBeTruthy();
    expect(paletteButton(1).className).toContain('is-incorrect');
    expect(screen.getByText(/^Nghe lại: 1\/2 · đúng 1\./)).toBeTruthy();
    expect(screen.getByText('1/3 câu')).toBeTruthy();
  });

  it('keeps the question open after a network failure and reveals it after a 422', async () => {
    const view = render(<ListeningReviewWorkspace />);
    fireEvent.click(await screen.findByRole('button', { name: 'Thử lại câu sai trước' }));
    postWith.mockRejectedValueOnce(Object.assign(new Error('offline'), { status: 0 }));
    const second = card(view.container, 2);
    fireEvent.change(within(second).getByLabelText('Nghe lại rồi gõ đáp án (1 lần)'), { target: { value: 'BN1' } });
    fireEvent.click(within(second).getByRole('button', { name: 'Kiểm tra' }));
    await within(second).findByRole('alert');
    expect(within(second).queryByText('Đáp án:')).toBeNull();
    postWith.mockRejectedValueOnce(Object.assign(new Error('not typed'), { status: 422 }));
    fireEvent.click(within(second).getByRole('button', { name: 'Kiểm tra' }));
    await within(second).findByText('Câu này không thử lại được. Đáp án và lời giải đã mở.');
    expect(within(second).getByText('Đáp án:')).toBeTruthy();
  });

  it('drops a re-try answer that lands after the page moved to another viewer or attempt', async () => {
    let resolveA: (value: unknown) => void = () => {};
    const view = render(<ListeningReviewWorkspace />);
    fireEvent.click(await screen.findByRole('button', { name: 'Thử lại câu sai trước' }));
    postWith.mockImplementationOnce(() => new Promise((resolve) => { resolveA = resolve; }));
    const firstA = card(view.container, 1);
    fireEvent.change(within(firstA).getByLabelText('Nghe lại rồi gõ đáp án (1 lần)'), { target: { value: 'Brighton' } });
    fireEvent.click(within(firstA).getByRole('button', { name: 'Kiểm tra' }));
    expect(postWith).toHaveBeenCalledTimes(1);

    // Same workspace, new owner key: the review reloads for B.
    authState.user = { id: 'second-viewer' };
    view.rerender(<ListeningReviewWorkspace />);
    await waitFor(() => expect(getWith.mock.calls.filter(([path]) => String(path).includes('/review'))).toHaveLength(2));
    const toggleB = await screen.findByRole('button', { name: 'Thử lại câu sai trước' });
    expect(toggleB.getAttribute('aria-pressed')).toBe('false');

    resolveA({ q_num: 1, correct: true });
    await Promise.resolve();
    fireEvent.click(toggleB);
    const firstB = card(view.container, 1);
    await waitFor(() => expect(screen.getByText(/^Nghe lại: 0\/2\./)).toBeTruthy());
    expect(within(firstB).queryByText('Đáp án:')).toBeNull();
    expect(within(firstB).getByLabelText('Nghe lại rồi gõ đáp án (1 lần)')).toBeTruthy();
    expect(view.container.textContent).not.toContain('Nghe lại: ✓ Đúng');
    expect(paletteButton(1).className).toContain('is-retry-pending');
  });

  it.each([
    ['the class console link', '/listening/review?attempt_id=attempt-retry&from=admin'],
    ['a bare bookmarked link', '/listening/review?attempt_id=attempt-retry'],
  ])('offers no toggle when an admin opens a learner attempt through %s', async (_label, url) => {
    window.history.replaceState(null, '', url);
    authState.user = { id: 'admin-viewer' };
    install(buildPayload({ retry_allowed: false }));
    const view = render(<ListeningReviewWorkspace />);
    await waitFor(() => expect(card(view.container, 1)).toBeTruthy());
    expect(screen.queryByRole('button', { name: 'Thử lại câu sai trước' })).toBeNull();
    expect(within(card(view.container, 1)).getByText('Đáp án:')).toBeTruthy();
    expect(postWith).not.toHaveBeenCalled();
  });

  it('offers no toggle when the review payload has no owner flag', async () => {
    const { retry_allowed: _omitted, ...older } = buildPayload();
    install(older);
    const view = render(<ListeningReviewWorkspace />);
    await waitFor(() => expect(card(view.container, 1)).toBeTruthy());
    expect(screen.queryByRole('button', { name: 'Thử lại câu sai trước' })).toBeNull();
  });

  it('offers the toggle to the learner viewing their own attempt', async () => {
    render(<ListeningReviewWorkspace />);
    expect(await screen.findByRole('button', { name: 'Thử lại câu sai trước' })).toBeTruthy();
  });

  it('offers no toggle on admin preview or a report-only attempt', async () => {
    install(buildPayload({ scoring_policy: 'report_only' }));
    const view = render(<ListeningReviewWorkspace />);
    await waitFor(() => expect(card(view.container, 1)).toBeTruthy());
    expect(screen.queryByRole('button', { name: 'Thử lại câu sai trước' })).toBeNull();
    cleanup();
    window.history.replaceState(null, '', '/listening/review?admin_test_id=t-uuid');
    install(buildPayload({ preview: true, attempt_id: null, score: null }));
    const preview = render(<ListeningReviewWorkspace />);
    await waitFor(() => expect(card(preview.container, 1)).toBeTruthy());
    expect(screen.queryByRole('button', { name: 'Thử lại câu sai trước' })).toBeNull();
  });
});
