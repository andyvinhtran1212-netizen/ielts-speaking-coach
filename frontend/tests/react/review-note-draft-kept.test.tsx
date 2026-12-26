// REVIEW-NOTE-DRAFT-LOST-1 (D-760): a note being written on a review page
// outlives its card (filter, passage, "Thử lại câu sai trước") and is never
// shown to another account.
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const auth = vi.hoisted(() => ({ value: {} as any }));
const v2 = vi.hoisted(() => ({ enabled: true }));
const drawn = vi.hoisted(() => ({ boxes: 0 }));

vi.mock('@/lib/auth/auth-provider', () => ({ useAuth: () => auth.value }));
vi.mock('@/components/ui/shell/learner-sections', () => ({ liveHref: ({ href }: { href: string }) => href }));
vi.mock('@/components/review-v2/review-v2-context', async (load) => ({
  ...(await load<typeof import('@/components/review-v2/review-v2-context')>()), useReviewV2: () => v2,
}));
// Each box counts its characters once per render, so this counts box renders.
vi.mock('@/lib/review-v2-model.mjs', async (load) => {
  const real = await load<typeof import('@/lib/review-v2-model.mjs')>();
  return { ...real, noteLength: (text: string) => { drawn.boxes += 1; return real.noteLength(text); } };
});

import { ListeningReviewWorkspace } from '@/app/(authed-listening-review)/listening/review/listening-review-workspace';
import { ReadingReviewWorkspace } from '@/app/(reading-review)/reading/review/reading-review-workspace';

const signedIn = (id: string) => ({ status: 'signed-in', user: { id } });
const part = (q: number) => (q === 4 ? 2 : 1);

function payload(overrides: Record<string, unknown> = {}) {
  return {
    attempt_id: 'att-1', test_id: 'T-1', title: 'Bài chữa', status: 'submitted', preview: false, module: 'academic',
    scoring_policy: 'diagnostic', retry_allowed: true, score: 1, max_score: 4, audio_url: '', audio_duration: 0,
    passages: [1, 2].map((n) => ({ passage_order: n, title: `Passage ${n}`, body_markdown: 'Text.' })),
    sections: [1, 2].map((n) => ({ section_num: n, title: `Part ${n}`, transcript: 'Speaker: hello.' })),
    review: [
      { q_num: 1, correct: false, user_answer: 'port' }, { q_num: 2, correct: false, user_answer: 'lake' },
      { q_num: 3, correct: true, user_answer: 'old' }, { q_num: 4, correct: false, user_answer: 'x' },
    ].map((row) => ({ ...row, expected: 'old', question_type: 'short_answer', prompt: `Câu ${row.q_num}?`,
      passage_order: part(row.q_num), section: String(part(row.q_num)), solution: { steps: 'Đọc lại.', why_correct: 'Vì vậy.' } })),
    ...overrides,
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void; let reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

/** True when the browser would ask before leaving. */
const leaveIsHeld = () => !window.dispatchEvent(new Event('beforeunload', { cancelable: true }));
const filter = (name: string) => fireEvent.click(
  within(screen.getByRole('group', { name: 'Lọc kết quả câu hỏi' })).getByRole('button', { name }));

describe.each([
  ['listening', ListeningReviewWorkspace], ['reading', ReadingReviewWorkspace],
] as const)('%s review: the note being written', (skill, Workspace) => {
  let patchWith: ReturnType<typeof vi.fn>;
  let review: any; let notes: any;
  // A folded solution keeps its box in the page, hidden; the queries below allow that.
  const card = (q: number) => document.querySelector(`#${skill}-review-q-${q}`) as HTMLElement | null;
  const box = (q: number) => within(card(q)!).getByLabelText('Ghi chú của bạn') as HTMLTextAreaElement;
  const status = (q: number) => card(q)!.querySelector('.rv-note__status') as HTMLElement;
  const type = (q: number, value: string) => fireEvent.change(box(q), { target: { value } });
  const save = (q: number) => fireEvent.click(within(card(q)!).getByRole('button', { name: 'Lưu ghi chú', hidden: true }));
  const boxReady = (q: number) => waitFor(() => expect(box(q).disabled).toBe(false));

  async function open() {
    const view = render(<Workspace />);
    await waitFor(() => expect(card(1)).not.toBeNull());
    await boxReady(1);
    return view;
  }

  beforeEach(() => {
    auth.value = signedIn('learner-a'); v2.enabled = true; review = payload();
    notes = { notes: [{ q_num: 2, body: 'đã lưu từ trước', updated_at: null }] };
    window.history.replaceState(null, '', `/${skill}/review?attempt_id=att-1`);
    patchWith = vi.fn();
    const getWith = vi.fn(async (path: string) => {
      if (path.startsWith('/api/review-notes')) return structuredClone(notes);
      return path.includes('/review') || path.endsWith('/preview') ? structuredClone(review) : { items: [] };
    });
    Object.defineProperty(window, 'api', { configurable: true, value: { getWith, patchWith, postWith: vi.fn(async () => ({})) } });
    Object.defineProperty(window, 'AverFeedback', { configurable: true, value: { attachCardFlag: vi.fn(), mountSurvey: vi.fn() } });
    Element.prototype.scrollIntoView = vi.fn();
    (window as any).renderMarkdown = (text: string) => `<p>${text}</p>`;
  });
  afterEach(() => { cleanup(); vi.restoreAllMocks(); window.history.replaceState(null, '', '/'); delete (window as any).api; });

  it('comes back after a filter change, still marked as not saved, one text per question', async () => {
    await open();
    type(1, 'nháp câu một'); type(2, 'nháp câu hai');
    expect(status(1).textContent).toBe('Chưa lưu.');
    filter('Đúng');
    expect(card(1)).toBeNull();
    filter('Tất cả');
    expect(box(1).value).toBe('nháp câu một');
    expect(box(2).value).toBe('nháp câu hai');
    expect(box(3).value).toBe('');
    expect(status(1).textContent).toBe('Chưa lưu.');
    expect(status(3).textContent).toBe('');
  });

  it('comes back after a visit to a question of the other passage or section', async () => {
    await open();
    type(1, 'nháp câu một');
    const palette = (q: number) => fireEvent.click(screen.getByRole('button', { name: new RegExp(`^Câu ${q} — `) }));
    palette(4);
    // Reading shows one passage at a time; Listening keeps every card.
    if (skill === 'reading') expect(card(1)).toBeNull();
    palette(1);
    expect(box(1).value).toBe('nháp câu một');
    expect(status(1).textContent).toBe('Chưa lưu.');
  });

  it('comes back after "Thử lại câu sai trước" is switched on and off', async () => {
    await open();
    type(1, 'nháp câu một');
    const toggle = screen.getByRole('button', { name: 'Thử lại câu sai trước' });
    fireEvent.click(toggle);
    expect(card(1)!.querySelector('textarea')).toBeNull();
    fireEvent.click(toggle);
    expect(box(1).value).toBe('nháp câu một');
    expect(status(1).textContent).toBe('Chưa lưu.');
  });

  it('an emptied box stays empty after its card was taken away', async () => {
    await open();
    type(2, '');
    filter('Đúng'); filter('Tất cả');
    expect(box(2).value).toBe('');
    expect(status(2).textContent).toBe('Chưa lưu.');
  });

  it('a save that finishes while the card is away shows the text of the server, with one request', async () => {
    const answer = deferred<unknown>();
    patchWith.mockReturnValue(answer.promise);
    await open();
    type(1, '  nháp  '); save(1);
    filter('Đúng'); filter('Tất cả');
    expect(within(card(1)!).getByRole('button', { name: 'Đang lưu…', hidden: true })).toHaveProperty('disabled', true);
    expect(box(1).readOnly).toBe(true);
    filter('Đúng');
    await act(async () => { answer.resolve({ q_num: 1, body: 'nháp', updated_at: null }); });
    filter('Tất cả');
    expect(box(1).value).toBe('nháp');
    expect(status(1).textContent).toBe('Đã lưu ghi chú.');
    expect(patchWith).toHaveBeenCalledTimes(1);
  });

  it('a save that fails while the card is away shows the reason and the text; typing clears the reason', async () => {
    const answer = deferred<unknown>();
    patchWith.mockReturnValue(answer.promise);
    await open();
    type(1, 'nháp'); save(1); filter('Đúng');
    await act(async () => { answer.reject(Object.assign(new Error('500'), { status: 500 })); });
    filter('Tất cả');
    expect(box(1).value).toBe('nháp');
    expect(within(card(1)!).getByRole('alert', { hidden: true }).textContent).toBe('Chưa lưu được ghi chú. Thử lại sau.');
    type(1, 'nháp hai');
    expect(status(1).textContent).toBe('Chưa lưu.');
    expect(status(1).getAttribute('role')).toBe('status');
  });

  it('typing renders only its own box and leaves the status text node alone', async () => {
    await open();
    drawn.boxes = 0;
    type(1, 'a');
    const line = status(1).firstChild;
    for (const text of ['ab', 'abc', 'abcd', 'abcde']) type(1, text);
    expect(drawn.boxes).toBe(5);
    expect(status(1).firstChild).toBe(line);
    expect(line?.textContent).toBe('Chưa lưu.');
  });

  it('asks before leaving only while something is not saved', async () => {
    await open();
    expect(leaveIsHeld()).toBe(false);
    type(1, 'nháp');
    expect(leaveIsHeld()).toBe(true);
    filter('Đúng');
    expect(leaveIsHeld()).toBe(true);
    filter('Tất cả');
    const answer = deferred<unknown>();
    patchWith.mockReturnValue(answer.promise);
    save(1);
    expect(leaveIsHeld()).toBe(true);
    await act(async () => { answer.resolve({ q_num: 1, body: 'nháp', updated_at: null }); });
    expect(leaveIsHeld()).toBe(false);
    type(1, 'nháp thêm'); type(1, 'nháp');
    expect(leaveIsHeld()).toBe(false);
  });

  it('a session read again hides the text without dropping it, and does not hold the page', async () => {
    const view = await open();
    type(1, 'nháp');
    auth.value = { status: 'signed-out', user: null };
    view.rerender(<Workspace />);
    expect(screen.queryByLabelText('Ghi chú của bạn')).toBeNull();
    expect(leaveIsHeld()).toBe(false);
    auth.value = signedIn('learner-a');
    view.rerender(<Workspace />);
    await waitFor(() => expect(card(1)).not.toBeNull());
    await boxReady(1);
    expect(box(1).value).toBe('nháp');
    expect(status(1).textContent).toBe('Chưa lưu.');
    expect(leaveIsHeld()).toBe(true);
  });

  it('a save answered while the session is read again is kept for its owner', async () => {
    const answer = deferred<unknown>();
    patchWith.mockReturnValue(answer.promise);
    const view = await open();
    type(1, 'nháp'); save(1);
    auth.value = { status: 'loading', user: null };
    view.rerender(<Workspace />);
    await act(async () => { answer.resolve({ q_num: 1, body: 'nháp', updated_at: null }); });
    auth.value = signedIn('learner-a');
    view.rerender(<Workspace />);
    await waitFor(() => expect(card(1)).not.toBeNull());
    await boxReady(1);
    expect(box(1).value).toBe('nháp');
    expect(leaveIsHeld()).toBe(false);
  });

  it('another account never sees the text or a late answer, and going back does not revive it', async () => {
    const answer = deferred<unknown>();
    patchWith.mockReturnValue(answer.promise);
    const view = await open();
    type(1, 'của người A'); save(1);
    type(2, 'nháp của A');
    auth.value = signedIn('learner-b');
    view.rerender(<Workspace />);
    await waitFor(() => expect(card(1)).not.toBeNull());
    await boxReady(1);
    await act(async () => { answer.resolve({ q_num: 1, body: 'của người A', updated_at: null }); });
    expect(box(1).value).toBe('');
    expect(status(1).textContent).toBe('');
    expect(box(2).value).toBe('đã lưu từ trước');
    expect(leaveIsHeld()).toBe(false);
    auth.value = signedIn('learner-a');
    view.rerender(<Workspace />);
    await waitFor(() => expect(card(2)).not.toBeNull());
    await boxReady(2);
    expect(box(2).value).toBe('đã lưu từ trước');
  });

  it('the old page and a preview have no box and never hold the page', async () => {
    v2.enabled = false;
    render(<Workspace />);
    await waitFor(() => expect(card(1)).not.toBeNull());
    expect(screen.queryByLabelText('Ghi chú của bạn')).toBeNull();
    expect(leaveIsHeld()).toBe(false);
    cleanup();
    v2.enabled = true; review = payload({ preview: true });
    render(<Workspace />);
    await waitFor(() => expect(card(1)).not.toBeNull());
    expect(screen.queryByLabelText('Ghi chú của bạn')).toBeNull();
    expect(leaveIsHeld()).toBe(false);
  });
});
