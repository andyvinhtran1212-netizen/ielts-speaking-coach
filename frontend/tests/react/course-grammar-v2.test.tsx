// The three learner grammar pages under learner_v2.
import { Activity } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

vi.mock('client-only', () => ({}));
vi.mock('next/font/google', () => ({
  Source_Sans_3: () => ({ variable: '--font-sans', className: 'font-sans' }),
  Source_Serif_4: () => ({ variable: '--font-serif', className: 'font-serif' }),
}));
const nav = vi.hoisted(() => ({ search: '', replace: vi.fn() }));
vi.mock('next/navigation', () => ({
  useParams: () => ({ routeId: 'R-1' }),
  useRouter: () => ({ replace: nav.replace }),
  useSearchParams: () => new URLSearchParams(nav.search),
}));
// Load the lazy v2 trees for real, one at a time.
vi.mock('next/dynamic', async () => {
  const { lazy, Suspense, createElement } = await import('react');
  return { default: (load: () => Promise<any>, options?: { loading?: () => any }) => {
    const Lazy = lazy(async () => ({ default: await load() }));
    return (props: any) => createElement(Suspense, { fallback: options?.loading?.() ?? null }, createElement(Lazy, props));
  } };
});
vi.mock('@/components/learner/learner-frame', () => ({
  LearnerFrame: ({ children }: { children: React.ReactNode }) => <main>{children}</main>,
}));
const auth = vi.hoisted(() => ({ status: 'signed-in' as string, user: { id: 'learner-1' } as { id: string } | null }));
vi.mock('@/lib/auth/auth-provider', () => ({ useAuth: () => auth }));
const learner = vi.hoisted(() => ({ state: 'on' as 'on' | 'off' | 'pending', account: 'learner-1' }));
vi.mock('@/components/learner/skill-hub/use-learner-v2', () => ({
  useLocationSearch: () => '',
  useLearnerV2: () => ({ state: learner.state, accountId: learner.account }),
  useLearnerV2HintWait: () => ({ state: learner.state, accountId: learner.account, waiting: false }),
}));

import { GrammarCheckup } from '@/app/(authed)/course/grammar-checkup/grammar-checkup';
import { GrammarCheckupSwitch } from '@/app/(authed)/course/grammar-checkup/grammar-checkup-switch';
import { ReviewRouteSwitch } from '@/app/(authed)/course/grammar-checkup/review/[routeId]/review-route-switch';
import { GrammarLessonSwitch } from '@/app/(authed)/course/grammar-lesson/grammar-lesson-switch';
import { AssignedGrammarLesson } from '@/app/(authed)/course/grammar-lesson/workspace';
import { clearWritingLocalDrafts } from '@/lib/auth/sign-out-state.mjs';

const SESSION = { id: 'ses-1', status: 'in_progress', test_length: 'QUICK', answered: 0, remaining: 28 };
const item = (n: number) => ({ complete: false, item: { item_id: `i${n}`, ordinal: n, total: 28, phase: 'BASELINE', prompt: `Prompt ${n}`, options: ['one', 'two'] } });
const REPORT = {
  session_id: 'ses-1', assigned: true, calibration_note: 'x', productive_note: 'y',
  priorities: [{
    attribute_id: 'M04', title: 'Mạo từ', confidence_label: 'đã xác nhận', observed_pattern: 'Nhầm a/an.', risk: 'Giảm độ chính xác.',
    next_action: 'Ôn lý thuyết.', contrast_example: 'a university', route_id: 'R-1', lesson_sources: 'B4', exit_condition: 'Đúng 80%.',
    evidence_status: { independent_items: 4, assisted_excluded: 0 },
  }],
  strengths: [{ attribute_id: 'M01', title: 'Thì hiện tại', state: 'CONFIRMED_STRENGTH', independent_items: 5 }],
  insufficient_evidence: [{ attribute_id: 'M09', title: 'Câu chẻ' }],
};
const LESSON = {
  assignment_item_id: 'item-1', lesson_id: 'M30-B04', title: 'Articles', focus: 'Dùng mạo từ', instructions: 'Đọc kỹ',
  due_at: null, status: 'in_progress', can_submit: true, answered_count: 0, correct_count: 0, question_count: 2, objective_count: 1,
  writing_count: 1, writing_answered_count: 0, attempt_id: 'at-1', article: { category: 'foundations', slug: 'articles', title: 'Articles' },
  questions: [
    { id: 'q1', prompt: 'Choose.', options: ['a', 'an'] },
    { id: 'w1', type: 'writing', prompt: 'Write a sentence.', options: [] },
  ],
};

let get: ReturnType<typeof vi.fn>;
let post: ReturnType<typeof vi.fn>;
beforeEach(() => {
  learner.state = 'on'; learner.account = 'learner-1'; nav.replace.mockReset(); auth.status = 'signed-in'; auth.user = { id: 'learner-1' }; nav.search = ''; sessionStorage.clear(); localStorage.clear();
  get = vi.fn(); post = vi.fn();
  Object.defineProperty(window, 'api', { configurable: true, value: { get, post, getWith: vi.fn(() => new Promise(() => {})) } });
  Object.defineProperty(window, 'getSupabase', { configurable: true, value: () => ({ auth: { getSession: async () => ({ data: { session: { access_token: 't' } } }) } }) });
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

const checkup = () => <GrammarCheckupSwitch><GrammarCheckup /></GrammarCheckupSwitch>;
const draftOf = (user: string, item = 'item-1', question = 'w1') => JSON.parse(localStorage.getItem(`av-grammar-lesson-draft:${user}:${item}:${question}`) || 'null')?.text ?? null;
const lesson = () => <GrammarLessonSwitch><AssignedGrammarLesson /></GrammarLessonSwitch>;

it('check-up: one session from start, answers saved one by one, then the report', async () => {
  get.mockImplementation(async (path: string) => (path.endsWith('/availability') ? { assigned_only: false } : REPORT));
  let next = 0;
  post.mockImplementation(async (path: string) => {
    if (path.endsWith('/sessions')) return SESSION;
    if (path.endsWith('/next')) return item(++next);
    return { answered: next, remaining: 28 - next, complete: next === 2 };
  });
  render(checkup());
  fireEvent.click(await screen.findByRole('radio', { name: /Chẩn đoán đầy đủ/ }));
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Bắt đầu Check-up' })); });
  expect(post.mock.calls[0]).toEqual(['/api/grammar/diagnostics/sessions', { mode: 'ENTRY', module: 'GENERAL', test_length: 'FULL' }]);
  const save = await screen.findByRole('button', { name: 'Lưu và tiếp tục' }) as HTMLButtonElement;
  expect(save.disabled).toBe(true);
  fireEvent.click(screen.getByRole('radio', { name: 'B. two' }));
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Lưu và tiếp tục' })); });
  const second = await screen.findByRole('group', { name: 'Câu 2 trên 28' });
  expect(document.activeElement).toBe(second);
  expect(within(second).getAllByRole('radio').some((radio) => (radio as HTMLInputElement).checked)).toBe(false);
  fireEvent.click(screen.getByRole('radio', { name: 'A. one' }));
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Lưu và tiếp tục' })); });
  expect(await screen.findByRole('heading', { level: 1, name: 'Bản đồ ngữ pháp của bạn' })).toBeTruthy();
  const sent = post.mock.calls.filter(([path]) => path.endsWith('/responses')).map(([, body]) => [body.item_id, body.selected_option]);
  expect(sent).toEqual([['i1', 1], ['i2', 0]]);
  expect(post.mock.calls.filter(([path]) => path.endsWith('/sessions'))).toHaveLength(1);
  expect(screen.getByRole('link', { name: 'Mở tuyến ôn: Mạo từ' }).getAttribute('href')).toBe('/course/grammar-checkup/review/R-1?session=ses-1');
  expect(screen.getByText('Vững')).toBeTruthy();
  expect(screen.getByText('Chưa đủ dữ liệu')).toBeTruthy();
});

it('check-up: a failed save keeps the choice and sends the same answer again', async () => {
  nav.search = 'session=ses-1';
  get.mockResolvedValue(SESSION);
  let fail = true;
  post.mockImplementation(async (path: string) => {
    if (path.endsWith('/next')) return item(12);
    if (fail) throw new Error('Mất kết nối');
    return new Promise(() => {});
  });
  render(checkup());
  fireEvent.click(await screen.findByRole('radio', { name: 'B. two' }));
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Lưu và tiếp tục' })); });
  expect((await screen.findByRole('alert')).textContent).toContain('Mất kết nối');
  expect((screen.getByRole('radio', { name: 'B. two' }) as HTMLInputElement).checked).toBe(true);
  fail = false;
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Lưu lại' })); });
  const bodies = post.mock.calls.filter(([path]) => path.endsWith('/responses')).map(([, body]) => body.selected_option);
  expect(bodies).toEqual([1, 1]);
});

it('check-up: class-only and failed opening, with a retry', async () => {
  get.mockRejectedValueOnce(new Error('down')).mockResolvedValue({ assigned_only: true });
  render(checkup());
  fireEvent.click(await screen.findByRole('button', { name: 'Thử lại' }));
  expect(await screen.findByText('Grammar Check-up mở khi giáo viên giao cho lớp của bạn.')).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Bắt đầu Check-up' })).toBeNull();
});

it('an assigned check-up opens nothing while the profile is late, then exactly one session', async () => {
  nav.search = 'assignment_item=as-1';
  learner.state = 'pending';
  get.mockResolvedValue(SESSION);
  post.mockImplementation(async (path: string) => (path.endsWith('/next') ? item(1) : SESSION));
  const view = render(checkup());
  await act(async () => {});
  expect(post).not.toHaveBeenCalled();
  learner.state = 'on';
  view.rerender(checkup());
  fireEvent.click(await screen.findByRole('radio', { name: 'B. two' }));
  learner.state = 'off';
  view.rerender(checkup());
  expect((screen.getByRole('radio', { name: 'B. two' }) as HTMLInputElement).checked).toBe(true);
  expect(post.mock.calls.filter(([path]) => path.endsWith('/sessions'))).toHaveLength(1);
});

it.each(['on', 'off'] as const)('another account never reopens the session of the previous one (learner_v2 %s)', async (state) => {
  learner.state = state;
  nav.search = 'session=ses-1';
  get.mockImplementation(async (path: string) => (path.endsWith('/availability') ? { assigned_only: true } : SESSION));
  post.mockResolvedValue(item(3));
  const view = render(checkup());
  await screen.findByText('Prompt 3');
  // The real page switch remounts for another account.
  auth.user = { id: 'learner-2' }; learner.account = 'learner-2';
  view.rerender(checkup());
  await waitFor(() => expect(nav.replace).toHaveBeenCalledWith('/course/grammar-checkup'));
  expect(screen.queryByText('Prompt 3')).toBeNull();
  expect(get.mock.calls.map(([path]) => path)).toEqual(['/api/grammar/diagnostics/sessions/ses-1', '/api/grammar/diagnostics/availability']);
});

it('lesson: a late profile change keeps the typed text', async () => {
  nav.search = 'assignment_item=item-1';
  get.mockResolvedValue(LESSON);
  const view = render(lesson());
  fireEvent.change(await screen.findByLabelText('Bài viết câu 2'), { target: { value: 'I ate an apple.' } });
  for (const state of ['pending', 'off'] as const) {
    learner.state = state;
    view.rerender(lesson());
    expect((screen.getByLabelText('Bài viết câu 2') as HTMLTextAreaElement).value).toBe('I ate an apple.');
  }
  expect(get).toHaveBeenCalledTimes(1);
});

it('lesson: unsent answers survive a reload, sent ones come from the server', async () => {
  nav.search = 'assignment_item=item-1';
  get.mockResolvedValue(LESSON);
  const first = render(lesson());
  fireEvent.change(await screen.findByLabelText('Bài viết câu 2'), { target: { value: 'Draft text' } });
  fireEvent.click(screen.getByRole('radio', { name: 'B. an' }));
  first.unmount();

  render(lesson());
  await waitFor(() => expect((screen.getByLabelText('Bài viết câu 2') as HTMLTextAreaElement).value).toBe('Draft text'));
  await waitFor(() => expect((screen.getByRole('radio', { name: 'B. an' }) as HTMLInputElement).checked).toBe(true));
  const graded = { ...LESSON, answered_count: 1, correct_count: 1, questions: [
    { ...LESSON.questions[0], selected_index: 1, is_correct: true, correct_index: 1, explanation: 'Vowel sound.' }, LESSON.questions[1],
  ] };
  post.mockResolvedValue(graded);
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Kiểm tra câu này' })); });
  expect(post).toHaveBeenCalledWith('/api/grammar/lessons/items/item-1/answers', { question_id: 'q1', selected_index: 1 });
  expect(await screen.findByText('Vowel sound.')).toBeTruthy();
  expect(document.activeElement?.id).toBe('feedback-q1');
  const stored = sessionStorage.getItem('av-grammar-lesson-unsent:learner-1:item-1');
  expect(stored).toBeNull();
  expect(draftOf('learner-1')).toBe('Draft text');
});

it('lesson: another account never sees the draft, and a session that ends keeps it for its owner only', async () => {
  nav.search = 'assignment_item=item-1';
  get.mockResolvedValue(LESSON);
  const view = render(lesson());
  fireEvent.change(await screen.findByLabelText('Bài viết câu 2'), { target: { value: 'Private' } });
  auth.user = { id: 'learner-2' };
  view.rerender(lesson());
  await waitFor(() => expect((screen.getByLabelText('Bài viết câu 2') as HTMLTextAreaElement).value).toBe(''));
  expect(draftOf('learner-2')).toBeNull();
  auth.status = 'signed-out'; auth.user = null;
  view.rerender(lesson());
  expect(await screen.findByRole('link', { name: 'Đăng nhập' })).toBeTruthy();
  expect(draftOf('learner-1')).toBe('Private');
});

it('lesson: a draft is not kept for the next account while its lesson is still loading', async () => {
  nav.search = 'assignment_item=item-1';
  localStorage.setItem('av-grammar-lesson-draft:learner-2:item-1:w1', JSON.stringify({ text: 'Second learner', at: Date.now() }));
  get.mockResolvedValueOnce(LESSON).mockReturnValueOnce(new Promise(() => {})).mockResolvedValue(LESSON);
  const view = render(lesson());
  fireEvent.change(await screen.findByLabelText('Bài viết câu 2'), { target: { value: 'Private' } });
  auth.user = { id: 'learner-2' };
  view.rerender(lesson());
  await waitFor(() => expect(screen.queryByLabelText('Bài viết câu 2')).toBeNull());
  expect(draftOf('learner-2')).toBe('Second learner');
  view.unmount();
  render(lesson());
  await waitFor(() => expect((screen.getByLabelText('Bài viết câu 2') as HTMLTextAreaElement).value).toBe('Second learner'));
});

it('lesson: a draft never lands in an empty store of the next account', async () => {
  nav.search = 'assignment_item=item-1';
  get.mockResolvedValueOnce(LESSON).mockReturnValue(new Promise(() => {}));
  const view = render(lesson());
  fireEvent.change(await screen.findByLabelText('Bài viết câu 2'), { target: { value: 'Private' } });
  auth.user = { id: 'learner-2' };
  view.rerender(lesson());
  await waitFor(() => expect(screen.queryByLabelText('Bài viết câu 2')).toBeNull());
  expect(draftOf('learner-2')).toBeNull();
});

it('lesson: finished lesson shows the count and the corrections, a paused one cannot be sent', async () => {
  nav.search = 'assignment_item=item-1';
  get.mockResolvedValue({ ...LESSON, status: 'completed', can_submit: false, answered_count: 1, question_count: 1, correct_count: 0, writing_count: 0,
    questions: [{ ...LESSON.questions[0], selected_index: 0, is_correct: false, correct_index: 1, explanation: 'Vowel sound.' }] });
  const view = render(lesson());
  expect(await screen.findByText(/Đã hoàn thành: đúng 0 trên 1 câu/)).toBeTruthy();
  expect(screen.getByText('Cần sửa')).toBeTruthy();
  view.unmount();
  get.mockResolvedValue({ ...LESSON, status: 'paused', can_submit: false });
  render(lesson());
  expect(await screen.findByText(/Bài đang tạm khoá/)).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Kiểm tra câu này' })).toBeNull();
});

it('review route: the priority of the saved report, and a retry when it fails', async () => {
  nav.search = 'session=ses-1';
  get.mockRejectedValueOnce(new Error('down')).mockResolvedValue(REPORT);
  render(<ReviewRouteSwitch><p>old page</p></ReviewRouteSwitch>);
  fireEvent.click(await screen.findByRole('button', { name: 'Thử lại' }));
  expect(await screen.findByRole('heading', { level: 1, name: 'Mạo từ' })).toBeTruthy();
  expect(screen.getByText('Đúng 80%.', { exact: false })).toBeTruthy();
  expect(screen.getByRole('link', { name: 'Kết quả Check-up' }).getAttribute('href')).toBe('/course/grammar-checkup?session=ses-1&view=report');
});

it('flag off keeps the old pages', async () => {
  learner.state = 'off';
  nav.search = 'assignment_item=item-1';
  get.mockResolvedValue(LESSON);
  render(lesson());
  expect(await screen.findByText('BÀI NGỮ PHÁP ĐƯỢC GIAO')).toBeTruthy();
  cleanup();
  render(<ReviewRouteSwitch><p>old page</p></ReviewRouteSwitch>);
  expect(screen.getByText('old page')).toBeTruthy();
});

it('lesson: the draft is still there after a visit to another assignment that fails to load', async () => {
  nav.search = 'assignment_item=item-1';
  get.mockResolvedValueOnce(LESSON).mockRejectedValueOnce(new Error('down')).mockResolvedValue(LESSON);
  const stored = () => draftOf('learner-1');
  const view = render(lesson());
  fireEvent.change(await screen.findByLabelText('Bài viết câu 2'), { target: { value: 'Private' } });
  nav.search = 'assignment_item=item-2';
  view.rerender(lesson());
  await waitFor(() => expect(get).toHaveBeenCalledTimes(2));
  await waitFor(() => expect(screen.queryByLabelText('Bài viết câu 2')).toBeNull());
  expect(stored()).toBe('Private');
  nav.search = 'assignment_item=item-1';
  view.rerender(lesson());
  await waitFor(() => expect((screen.getByLabelText('Bài viết câu 2') as HTMLTextAreaElement).value).toBe('Private'));
  await act(async () => {});
  expect(stored()).toBe('Private');
});

it('lesson: another account signing in drops the choices, and Back re-checking the same one keeps everything', async () => {
  nav.search = 'assignment_item=item-1';
  get.mockResolvedValue(LESSON);
  const first = auth.user;
  const field = () => screen.findByLabelText('Bài viết câu 2') as Promise<HTMLTextAreaElement>;
  const view = render(lesson());
  fireEvent.change(await field(), { target: { value: 'Private' } });
  const choice = () => screen.getByRole('radio', { name: 'B. an' }) as HTMLInputElement;
  fireEvent.click(choice());
  auth.status = 'initial-loading'; auth.user = null;
  view.rerender(lesson());
  await waitFor(() => expect(screen.queryByLabelText('Bài viết câu 2')).toBeNull());
  auth.status = 'signed-in'; auth.user = first;
  view.rerender(lesson());
  await waitFor(async () => expect((await field()).value).toBe('Private'));
  await waitFor(() => expect(choice().checked).toBe(true));

  auth.user = { id: 'learner-2' };
  view.rerender(lesson());
  await waitFor(() => expect(get).toHaveBeenCalledTimes(3));
  auth.user = first;
  view.rerender(lesson());
  await waitFor(() => expect(get).toHaveBeenCalledTimes(4));
  expect((await field()).value).toBe('Private');
  expect(choice().checked).toBe(false);
  expect(sessionStorage.getItem('av-grammar-lesson-unsent:learner-1:item-1')).toBeNull();
});

it('lesson: a logout button removes the writing from the device, so signing in again starts empty', async () => {
  nav.search = 'assignment_item=item-1';
  get.mockResolvedValue(LESSON);
  const first = auth.user;
  const view = render(lesson());
  fireEvent.change(await screen.findByLabelText('Bài viết câu 2'), { target: { value: 'Private' } });
  clearWritingLocalDrafts();
  auth.status = 'signed-out'; auth.user = null;
  view.rerender(lesson());
  await screen.findByRole('link', { name: 'Đăng nhập' });
  expect(draftOf('learner-1')).toBeNull();
  auth.status = 'signed-in'; auth.user = first;
  view.rerender(lesson());
  expect((await screen.findByLabelText('Bài viết câu 2') as HTMLTextAreaElement).value).toBe('');
});

it('lesson: text and choices not sent yet are still there when Back shows the hidden page again', async () => {
  nav.search = 'assignment_item=item-1';
  get.mockResolvedValue(LESSON);
  const page = (mode: 'visible' | 'hidden') => <Activity mode={mode}>{lesson()}</Activity>; // how Next keeps a page left by a link
  const view = render(page('visible'));
  fireEvent.change(await screen.findByLabelText('Bài viết câu 2'), { target: { value: 'Draft text' } });
  fireEvent.click(screen.getByRole('radio', { name: 'B. an' }));
  view.rerender(page('hidden'));
  view.rerender(page('visible'));
  await waitFor(() => expect(get).toHaveBeenCalledTimes(2));
  expect((await screen.findByRole('radio', { name: 'B. an' }) as HTMLInputElement).checked).toBe(true);
  expect((screen.getByLabelText('Bài viết câu 2') as HTMLTextAreaElement).value).toBe('Draft text');
  expect(draftOf('learner-1')).toBe('Draft text');
  expect(JSON.parse(sessionStorage.getItem('av-grammar-lesson-unsent:learner-1:item-1')!)).toEqual({ choices: { q1: 1 } });
});
