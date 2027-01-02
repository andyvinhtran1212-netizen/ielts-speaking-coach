// READING-REVIEW-RETRY-FIRST-1 (D-751): "Thử lại câu sai trước" on the Reading review.
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const authState = vi.hoisted(() => ({ status: 'signed-in' as const, user: { id: 'review-owner' } as { id: string } }));
const v2 = vi.hoisted(() => ({ enabled: false }));

vi.mock('@/lib/auth/auth-provider', () => ({ useAuth: () => authState }));
vi.mock('@/components/ui/shell/learner-sections', () => ({ liveHref: ({ href }: { href: string }) => href }));
vi.mock('@/components/review-v2/review-v2-context', async (load) => ({
  ...(await load<typeof import('@/components/review-v2/review-v2-context')>()), useReviewV2: () => v2,
}));

import { ReadingReviewWorkspace } from '@/app/(reading-review)/reading/review/reading-review-workspace';

const OPTIONS = [{ label: 'A', text: 'a river' }, { label: 'B', text: 'a lake' }];
const SOLUTION = { steps: 'Tìm từ khoá.', source_excerpt: 'The town sits by the harbour.' };
const NOSOL = 'Câu này chưa có lời giải chi tiết.';

function buildPayload(overrides: Record<string, unknown> = {}) {
  return {
    attempt_id: 'attempt-retry', test_id: 'RD-1', title: 'Reading Retry', status: 'submitted', module: 'academic',
    retry_allowed: true, score: 1, max_score: 5,
    passages: [{ passage_order: 1, title: 'Harbour', body_markdown: 'The town sits by the harbour. It is old.' }],
    review: [
      { q_num: 1, passage_order: 1, correct: false, user_answer: 'port', expected: 'harbour', question_type: 'short_answer', prompt: 'Where?', solution: SOLUTION },
      { q_num: 2, passage_order: 1, correct: false, user_answer: '', expected: 'NOT GIVEN', question_type: 'true_false_not_given', prompt: 'It is new.' },
      { q_num: 3, passage_order: 1, correct: false, user_answer: 'A', expected: 'B', question_type: 'mcq_single', prompt: 'Which?', question_context: { options: OPTIONS }, solution: { steps: 'Lời giải câu ba.' } },
      { q_num: 4, passage_order: 1, correct: false, user_answer: 'C', expected: 'D', question_type: 'matching_information', prompt: 'Match.' },
      { q_num: 5, passage_order: 1, correct: true, user_answer: 'old', expected: 'old', question_type: 'short_answer', prompt: 'Age?', solution: SOLUTION },
    ],
    ...overrides,
  };
}

let postWith: ReturnType<typeof vi.fn>;

function install(payload = buildPayload()) {
  const getWith = vi.fn(async (path: string) => {
    if (path.startsWith('/api/review-notes')) return { notes: [{ q_num: 1, body: 'Ghi chú cũ: harbour', updated_at: '2026-12-22T00:00:00Z' }] };
    return path.includes('/review') || path.endsWith('/preview') ? payload : { items: [] };
  });
  postWith = vi.fn(async (path: string) => (path.endsWith('/recheck') ? { q_num: 1, correct: true } : { items: [] }));
  Object.defineProperty(window, 'api', { configurable: true, value: { getWith, postWith } });
}

const card = (container: HTMLElement, q: number) => container.querySelector(`#reading-review-q-${q}`) as HTMLElement;
const palette = (q: number) => screen.getByRole('button', { name: new RegExp(`^Câu ${q} — `) });
const rechecks = () => postWith.mock.calls.filter(([path]) => String(path).endsWith('/recheck'));
const TYPE_LABEL = 'Đọc lại rồi gõ đáp án (1 lần)';

async function start() {
  const view = render(<ReadingReviewWorkspace />);
  const toggle = await screen.findByRole('button', { name: 'Thử lại câu sai trước' });
  return { ...view, toggle };
}

function expectHidden(el: HTMLElement, secrets: string[]) {
  expect(within(el).queryByText('Đáp án')).toBeNull();
  expect(within(el).queryByText(/Xem lời giải|Ẩn lời giải/)).toBeNull();
  expect(within(el).queryByText(NOSOL)).toBeNull();
  expect(el.querySelector('.rr-card__detail')).toBeNull();
  expect(el.querySelector('textarea')).toBeNull();
  expect(within(el).queryByText(/Đến đoạn này/)).toBeNull();
  for (const secret of secrets) expect(el.innerHTML).not.toContain(secret);
}

describe.each([['old page', false], ['new page', true]])('Reading review "Thử lại câu sai trước": %s', (_name, enabled) => {
  beforeEach(() => {
    v2.enabled = enabled;
    window.history.replaceState(null, '', '/reading/review?attempt_id=attempt-retry');
    Object.defineProperty(window, 'AverFeedback', { configurable: true, value: { attachCardFlag: vi.fn(), mountSurvey: vi.fn() } });
    Element.prototype.scrollIntoView = vi.fn();
    Object.assign(window, { marked: { parse: (text: string) => text }, DOMPurify: { sanitize: (html: string) => html } });
    (window as any).renderMarkdown = (source: string) => `<p>${source}</p>`;
    install();
  });

  afterEach(() => {
    v2.enabled = false;
    authState.user = { id: 'review-owner' };
    cleanup();
    vi.restoreAllMocks();
    window.history.replaceState(null, '', '/');
    delete (window as any).api;
    delete (window as any).AverFeedback;
    delete (window as any).renderMarkdown;
  });

  it('keeps answers and solutions out of the DOM until a try, by every way of opening a card', async () => {
    const { container, toggle } = await start();
    expect(toggle.getAttribute('aria-pressed')).toBe('false');
    // The stored note is the new page's only; wait for it so "before" is the settled page.
    if (enabled) await vi.waitFor(() => expect(card(container, 1).textContent).toContain('Ghi chú cũ'));
    const settled = [1, 2, 4]; // card 3 lists its options once the palette selects it
    const before = settled.map((q) => card(container, q).textContent);
    expect(within(card(container, 1)).getByText('harbour')).toBeTruthy();

    fireEvent.click(toggle);
    expect(toggle.getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByText(/^Đọc lại: 0\/3\./)).toBeTruthy();
    const check = () => {
      expectHidden(card(container, 1), ['harbour', 'Tìm từ khoá', 'Ghi chú']);
      expectHidden(card(container, 2), []);
      expectHidden(card(container, 3), ['Lời giải câu ba']);
    };
    check();
    fireEvent.click(screen.getByRole('button', { name: 'Mở tất cả' }));
    check();
    for (const q of [1, 2, 3]) {
      expect(palette(q).getAttribute('aria-label')).toBe(`Câu ${q} — chưa thử lại`);
      expect(palette(q).className).not.toMatch(/is-(incorrect|blank)/);
      fireEvent.click(palette(q));
    }
    check();
    fireEvent.click(card(container, 1).querySelector('.rr-card__top') as HTMLElement);
    check();
    // Not a candidate: a matching question stays as it was.
    expect(within(card(container, 4)).getByText('Đáp án')).toBeTruthy();

    // None of those presses may have queued a hidden card to open later.
    fireEvent.click(toggle);
    expect(card(container, 1).querySelector<HTMLElement>('.rr-card__detail')?.hidden).toBe(true);
    expect(within(card(container, 1)).getByText('harbour')).toBeTruthy();
    expect(palette(1).className).toContain('is-incorrect');
    expect(settled.map((q) => card(container, q).textContent)).toEqual(before);
  });

  it('tries a typed answer once, then shows the result with everything back', async () => {
    const { container, toggle } = await start();
    fireEvent.click(toggle);
    const first = card(container, 1);
    fireEvent.change(within(first).getByLabelText(TYPE_LABEL), { target: { value: ' harbour ' } });
    fireEvent.click(within(first).getByRole('button', { name: 'Kiểm tra' }));
    const outcome = await within(first).findByText('Đọc lại: ✓ Đúng. Điểm bài làm không đổi.');
    // The page moves the focus in an effect, which can run after the text is on screen.
    await vi.waitFor(() => expect(document.activeElement).toBe(outcome));
    expect(rechecks()).toEqual([['/api/reading/test/attempts/attempt-retry/questions/1/recheck',
      { user_answer: 'harbour' }, undefined, { noRedirect: true }]]);
    expect(within(first).queryByLabelText(TYPE_LABEL)).toBeNull();
    expect(within(first).getByText('Đáp án')).toBeTruthy();
    expect(within(first).getByText('Xem lời giải')).toBeTruthy();
    expect(screen.getByText(/^Đọc lại: 1\/3 · đúng 1\./)).toBeTruthy();
    expect(palette(1).className).toContain('is-incorrect');
  });

  it('sends the exam-room value for a choice', async () => {
    const { container, toggle } = await start();
    fireEvent.click(toggle);
    fireEvent.click(within(card(container, 2)).getByLabelText('NOT GIVEN'));
    fireEvent.click(within(card(container, 2)).getByRole('button', { name: 'Kiểm tra' }));
    await within(card(container, 2)).findByText(/^Đọc lại: ✓/);
    fireEvent.click(within(card(container, 3)).getByLabelText('B a lake'));
    fireEvent.click(within(card(container, 3)).getByRole('button', { name: 'Kiểm tra' }));
    await within(card(container, 3)).findByText(/^Đọc lại: ✓/);
    expect(rechecks().map(([, body]) => body)).toEqual([{ user_answer: 'NOT GIVEN' }, { user_answer: 'B' }]);
  });

  it('keeps the answer after a network failure, and opens the card on 422 and 404', async () => {
    const { container, toggle } = await start();
    fireEvent.click(toggle);
    const first = card(container, 1);
    const input = within(first).getByLabelText(TYPE_LABEL) as HTMLInputElement;
    fireEvent.change(input, { target: { value: 'dock' } });
    postWith.mockRejectedValueOnce(Object.assign(new Error('offline'), { status: 0 }));
    fireEvent.click(within(first).getByRole('button', { name: 'Kiểm tra' }));
    await within(first).findByRole('alert');
    expect(input.value).toBe('dock');
    expectHidden(first, ['harbour']);
    postWith.mockRejectedValueOnce(Object.assign(new Error('key changed'), { status: 422 }));
    fireEvent.click(within(first).getByRole('button', { name: 'Kiểm tra' }));
    await within(first).findByText('Câu này không thử lại được. Đáp án đã mở.');
    expect(within(first).getByText('harbour')).toBeTruthy();

    postWith.mockRejectedValueOnce(Object.assign(new Error('gone'), { status: 404 }));
    fireEvent.click(within(card(container, 2)).getByLabelText('TRUE'));
    fireEvent.click(within(card(container, 2)).getByRole('button', { name: 'Kiểm tra' }));
    await within(card(container, 2)).findByText('Câu này không thử lại được. Đáp án đã mở.');
  });

  it('clears the marked sentence when the toggle goes on', async () => {
    const { container, toggle } = await start();
    fireEvent.click(within(card(container, 1)).getByText('Xem lời giải'));
    fireEvent.click(within(card(container, 1)).getByRole('button', { name: 'Đến đoạn này trong bài đọc' }));
    await vi.waitFor(() => expect(container.querySelector('.rr-src-hl')).toBeTruthy());
    fireEvent.click(toggle);
    expect(container.querySelector('.rr-src-hl')).toBeNull();
  });

  it('is not offered without the server\'s word', async () => {
    install(buildPayload({ retry_allowed: false }));
    const { container } = render(<ReadingReviewWorkspace />);
    await vi.waitFor(() => expect(card(container, 1)).toBeTruthy());
    expect(screen.queryByRole('button', { name: 'Thử lại câu sai trước' })).toBeNull();
    expect(within(card(container, 1)).getByText('harbour')).toBeTruthy();
  });

  it('drops a result that lands after the viewer changed', async () => {
    let settle: (value: unknown) => void = () => {};
    const view = await start();
    fireEvent.click(view.toggle);
    postWith.mockImplementationOnce(() => new Promise((resolve) => { settle = resolve; }));
    const first = card(view.container, 1);
    fireEvent.change(within(first).getByLabelText(TYPE_LABEL), { target: { value: 'harbour' } });
    fireEvent.click(within(first).getByRole('button', { name: 'Kiểm tra' }));
    authState.user = { id: 'someone-else' };
    view.rerender(<ReadingReviewWorkspace />);
    settle({ q_num: 1, correct: true });
    const toggle = await screen.findByRole('button', { name: 'Thử lại câu sai trước' });
    expect(toggle.getAttribute('aria-pressed')).toBe('false');
    fireEvent.click(toggle);
    expect(screen.getByText(/^Đọc lại: 0\/3\./)).toBeTruthy();
    expectHidden(card(view.container, 1), ['harbour']);
  });
});
