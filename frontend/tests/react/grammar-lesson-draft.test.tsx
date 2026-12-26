// GRAMMAR-LESSON-WRITING-DRAFT-LOST-1: unsent writing in an assigned grammar
// lesson survives a reload, on the old page and under learner_v2.
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('client-only', () => ({}));
vi.mock('next/font/google', () => ({
  Source_Sans_3: () => ({ variable: '--font-sans', className: 'font-sans' }),
  Source_Serif_4: () => ({ variable: '--font-serif', className: 'font-serif' }),
}));
vi.mock('next/navigation', () => ({ useSearchParams: () => new URLSearchParams('assignment_item=item-1') }));
vi.mock('@/components/learner/learner-frame', () => ({
  LearnerFrame: ({ children }: { children: React.ReactNode }) => <main>{children}</main>,
}));
const auth = vi.hoisted(() => ({ status: 'signed-in' as string, user: { id: 'learner-1' } as { id: string } | null }));
vi.mock('@/lib/auth/auth-provider', () => ({ useAuth: () => auth }));

import { GrammarLessonV2 } from '@/app/(authed)/course/grammar-lesson/grammar-lesson-v2';
import { AssignedGrammarLesson } from '@/app/(authed)/course/grammar-lesson/workspace';
import { navigationGuardBlocks } from '@/lib/navigation-guard';

const DAY = 24 * 60 * 60 * 1000;
const writing = (id: string, answer?: string) => ({
  id, type: 'writing', prompt: `Prompt ${id}`, options: [],
  ...(answer == null ? {} : { answer_text: answer, writing_feedback: { model_answer: 'Model.', accepted_variants: [], rubric: '', detailed_rubric: '', writing_skill: '' } }),
});
const lessonWith = (questions: ReturnType<typeof writing>[], over = {}) => ({
  assignment_item_id: 'item-1', lesson_id: 'M30-B04', title: 'Articles', focus: 'Dùng mạo từ', instructions: null,
  due_at: null, status: 'in_progress', can_submit: true, answered_count: 0, correct_count: 0, question_count: 2, objective_count: 0,
  writing_count: 2, writing_answered_count: 0, attempt_id: 'at-1', article: { category: 'foundations', slug: 'articles', title: 'Articles' },
  questions, ...over,
});
const OPEN = lessonWith([writing('w1'), writing('w2')]);
const key = (question: string, user = 'learner-1', item = 'item-1') => `av-grammar-lesson-draft:${user}:${item}:${question}`;
const seed = (question: string, text: string, at = Date.now()) => localStorage.setItem(key(question), JSON.stringify({ text, at }));
const box = (n: number) => screen.getByRole('textbox', { name: `Bài viết câu ${n}` }) as HTMLTextAreaElement;
const openBox = async (n: number) => (await screen.findByRole('textbox', { name: `Bài viết câu ${n}` })) as HTMLTextAreaElement;
const type = (n: number, value: string) => fireEvent.change(box(n), { target: { value } });
const save = (index = 0) => act(async () => { fireEvent.click(screen.getAllByRole('button', { name: 'Lưu và đối chiếu' })[index]); });
const KEPT = 'Chưa lưu vào bài. Chữ đang được giữ trên máy này.';
const NOT_KEPT = 'Máy này không giữ được chữ viết dở. Hãy bấm Lưu và đối chiếu trước khi rời trang.';
const DIFFERS = 'Máy này còn giữ bản bạn viết khác với bản đã lưu.';

let get: ReturnType<typeof vi.fn>;
let post: ReturnType<typeof vi.fn>;
beforeEach(() => {
  localStorage.clear(); sessionStorage.clear();
  auth.status = 'signed-in'; auth.user = { id: 'learner-1' };
  get = vi.fn(async () => OPEN); post = vi.fn();
  Object.defineProperty(window, 'api', { configurable: true, value: { get, post } });
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

describe.each([['old page', AssignedGrammarLesson], ['learner_v2', GrammarLessonV2]] as const)('%s', (_name, Page) => {
  it('a reload brings back every unsent box, announced once, without moving focus', async () => {
    const long = 'a'.repeat(8000);
    const first = render(<Page />);
    await openBox(1);
    expect(screen.queryByText(KEPT)).toBeNull();
    type(1, long); type(2, 'Second');
    expect(screen.getAllByText(KEPT)).toHaveLength(2);
    expect(navigationGuardBlocks()).toBe(false);
    first.unmount();
    render(<Page />);
    await openBox(1);
    expect(box(1).value).toBe(long);
    expect(box(2).value).toBe('Second');
    expect(screen.getAllByText('Đã lấy lại phần bạn viết dở.')).toHaveLength(2);
    expect(document.activeElement).toBe(document.body);
    type(2, 'Second!');
    expect(screen.getAllByText('Đã lấy lại phần bạn viết dở.')).toHaveLength(1);
    type(2, '');
    expect(localStorage.getItem(key('w2'))).toBeNull();
  });

  it('saving one question drops only its own draft', async () => {
    render(<Page />);
    await openBox(1);
    type(1, 'First'); type(2, 'Second');
    post.mockResolvedValue(lessonWith([writing('w1', 'First'), writing('w2')]));
    await save();
    expect(post).toHaveBeenCalledWith('/api/grammar/lessons/items/item-1/answers', { question_id: 'w1', answer_text: 'First' });
    expect(localStorage.getItem(key('w1'))).toBeNull();
    expect(box(2).value).toBe('Second');
    expect(localStorage.getItem(key('w2'))).toContain('Second');
    expect(screen.queryByText(DIFFERS)).toBeNull();
  });

  it('a lost reply, then the same text on the server: the draft is gone and nothing is asked', async () => {
    seed('w1', 'First');
    get.mockResolvedValue(lessonWith([writing('w1', 'First'), writing('w2')]));
    render(<Page />);
    await openBox(2);
    expect(localStorage.getItem(key('w1'))).toBeNull();
    expect(screen.queryByText(DIFFERS)).toBeNull();
  });

  it('a lost reply, then more writing: the longer text stays beside the saved one until dropped', async () => {
    render(<Page />);
    await openBox(1);
    type(1, 'First and much more');
    post.mockRejectedValue(Object.assign(new Error('Câu này đã được trả lời khác trước đó.'), { status: 409 }));
    await save();
    expect(screen.getByRole('alert').textContent).toContain('Câu này đã được trả lời khác trước đó. Chữ bạn viết vẫn còn trên trang.');
    get.mockResolvedValue(lessonWith([writing('w1', 'First'), writing('w2')]));
    fireEvent.click(screen.getByRole('button', { name: /^Tải lại/ }));
    const copy = await screen.findByRole('textbox', { name: 'Bản trên máy này, câu 1' }) as HTMLTextAreaElement;
    expect(copy.value).toBe('First and much more');
    expect(copy.readOnly).toBe(true);
    expect(screen.getByText(DIFFERS)).toBeTruthy();
    expect(localStorage.getItem(key('w1'))).toContain('much more');
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Bỏ bản này' })); });
    expect(screen.queryByText(DIFFERS)).toBeNull();
    expect(localStorage.getItem(key('w1'))).toBeNull();
    expect(document.activeElement?.id).toBe('feedback-w1');
  });

  it('a network failure is told in Vietnamese and keeps the text through "Tải lại"', async () => {
    render(<Page />);
    await openBox(1);
    type(1, 'First');
    post.mockRejectedValue(new TypeError('Failed to fetch'));
    await save();
    const alert = screen.getByRole('alert');
    expect(alert.textContent).not.toContain('Failed to fetch');
    expect(alert.textContent).toContain('Chữ bạn viết vẫn còn trên trang.');
    await act(async () => { fireEvent.click(within(alert).getByRole('button', { name: /^Tải lại/ })); });
    expect((await openBox(1)).value).toBe('First');
  });

  it('storage that stops halfway: warns, guards leaving, and the older copy never replaces the page', async () => {
    render(<Page />);
    await openBox(1);
    type(1, 'Old');
    const set = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new DOMException('full', 'QuotaExceededError'); });
    type(1, 'Old and new');
    expect(screen.getByText(NOT_KEPT)).toBeTruthy();
    expect(navigationGuardBlocks()).toBe(true);
    expect(localStorage.getItem(key('w1'))).toContain('"Old"');
    post.mockRejectedValueOnce(new Error('Không lưu được'));
    await save();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /^Tải lại/ })); });
    expect((await openBox(1)).value).toBe('Old and new');
    expect(screen.getByText(NOT_KEPT)).toBeTruthy();
    post.mockResolvedValue(lessonWith([writing('w1', 'Old and new'), writing('w2')]));
    await save();
    expect(navigationGuardBlocks()).toBe(false);
    expect(screen.queryByText(DIFFERS)).toBeNull();
    set.mockRestore();
  });

  it('another tab still holds different text for the question just saved here: that text stays', async () => {
    render(<Page />);
    await openBox(1);
    type(1, 'First');
    seed('w1', 'From the other tab');
    post.mockResolvedValue(lessonWith([writing('w1', 'First'), writing('w2')]));
    await save();
    expect(screen.getByText(DIFFERS)).toBeTruthy();
    expect(screen.getByDisplayValue('From the other tab')).toBeTruthy();
  });

  it('a write that is silently dropped is not called kept', async () => {
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {});
    render(<Page />);
    await openBox(1);
    type(1, 'First');
    expect(screen.queryByText(KEPT)).toBeNull();
    expect(screen.getByText(NOT_KEPT)).toBeTruthy();
  });

  it.each(['expired', 'paused'])('%s with a draft: readable and selectable, not sendable', async (status) => {
    seed('w1', 'Half done');
    get.mockResolvedValue(lessonWith([writing('w1'), writing('w2')], { status, can_submit: false }));
    render(<Page />);
    await openBox(1);
    expect(box(1).value).toBe('Half done');
    expect(box(1).disabled).toBe(false);
    expect(box(1).readOnly).toBe(true);
    expect(box(2).disabled).toBe(true);
    expect(screen.getByText('Phần này chưa được nộp. Chữ còn giữ trên máy này, bạn có thể chép lại.')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Lưu và đối chiếu' })).toBeNull();
  });

  it('drafts are per account, and opening the page clears expired ones of anyone', async () => {
    localStorage.setItem(key('w1', 'learner-2'), JSON.stringify({ text: 'Not yours', at: Date.now() - 29 * DAY }));
    localStorage.setItem(key('w9', 'learner-3', 'item-9'), JSON.stringify({ text: 'Old', at: Date.now() - 31 * DAY }));
    localStorage.setItem('something-else', 'kept');
    render(<Page />);
    expect((await openBox(1)).value).toBe('');
    expect(localStorage.getItem(key('w9', 'learner-3', 'item-9'))).toBeNull();
    expect(localStorage.getItem(key('w1', 'learner-2'))).toContain('Not yours');
    expect(localStorage.getItem('something-else')).toBe('kept');
  });
});

it('a failed choice does not talk about written text', async () => {
  get.mockResolvedValue(lessonWith([{ id: 'q1', prompt: 'Choose.', options: ['a', 'an'] } as any]));
  post.mockRejectedValue(new Error('Không lưu được'));
  render(<AssignedGrammarLesson />);
  fireEvent.click(await screen.findByRole('radio', { name: 'B. an' }));
  fireEvent.click(screen.getByRole('button', { name: 'Kiểm tra câu này' }));
  await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('Không lưu được'));
  expect(screen.getByRole('alert').textContent).not.toContain('Chữ bạn viết');
});
