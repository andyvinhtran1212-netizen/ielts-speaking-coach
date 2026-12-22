// `/writing/result` with learner_v2 (mục 492): the whole sheet in the new
// frame, from the same requests as the old page.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { runInNewContext } from 'node:vm';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const nav = vi.hoisted(() => ({ params: new URLSearchParams() }));
const auth = vi.hoisted(() => ({ value: { status: 'signed-in', user: { id: 'learner-1' } } as any }));
vi.mock('next/navigation', () => ({ useSearchParams: () => nav.params, usePathname: () => '/writing/result' }));
vi.mock('@/lib/auth/auth-provider', () => ({ useAuth: () => auth.value }));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async (check: () => boolean) => check() }));
vi.mock('@/styles/av2/fonts', () => ({ av2FontClass: '' }));
vi.mock('@/components/learner/learner-frame', () => ({ LearnerFrame: ({ children }: { children: ReactNode }) => <main>{children}</main> }));

import { WritingResultPageV2 } from '@/app/(authed-writing-result)/writing/result/writing-result-page-v2';

const ESSAY_PATH = '/api/writing/my-essays/essay-1';
const REGRADE_PATH = '/api/writing/essays/essay-1/regrade-request';
const JSON_FB = {
  overallBandScoreSummary: 'Bài viết rõ ý.',
  criteriaFeedback: {
    mainCriterion: { title: 'Task Response', explanation: 'Mới bàn một vế', feedback: 'Thêm vế còn lại', bandScore: 6 },
    coherenceCohesion: { title: 'Coherence & Cohesion', bandScore: 6.5 },
    lexicalResource: { title: 'Lexical Resource', bandScore: 6 },
    grammaticalRange: { title: 'Grammatical Range', bandScore: 5.5 },
  },
  mistakeAnalysis: [
    { original: 'He go', mistakeType: 'Subject-verb agreement', explanation: 'Chủ ngữ số ít.', suggestion: 'He goes', criterion: 'Grammatical Range', severity: 'high' },
    { original: 'make a research', mistakeType: 'Collocation', explanation: 'Sai kết hợp từ.', suggestion: 'do research', criterion: 'Lexical Resource' },
    { original: 'not in the essay', mistakeType: 'Article', explanation: 'Thiếu mạo từ.', suggestion: 'an essay', criterion: 'Grammatical Range' },
  ],
  bandTrajectoryAnalysis: { current_band: 6, average_last_5: 5.5, trend: 'improving' },
  lexicalAnalysis: [{ originalWord: 'good', suggestedUpgrade: 'beneficial', explanation: '<b>x</b>' }],
  keyTakeaways: { strengths: [], areasForImprovement: [] },
  improvedEssay: 'He goes to school and does research daily.',
};

function delivered(essay: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) {
  return {
    essay: { id: 'essay-1', status: 'delivered', task_type: 'task2', prompt_text: 'Discuss both views.', essay_text: 'He go to school and make a research daily.', created_at: '2026-10-30T05:00:00Z', review_mode: 'ai_instant', ...essay },
    feedback: { overall_band_score: 6, band_source: 'ai', feedback_json: JSON_FB },
    instructor_note: null,
    ...extra,
  };
}

let get: ReturnType<typeof vi.fn>;
let post: ReturnType<typeof vi.fn>;
let replies: Record<string, unknown>;

async function mount(body: unknown, query = 'id=essay-1') {
  nav.params = new URLSearchParams(query);
  replies[ESSAY_PATH] = body;
  let view!: ReturnType<typeof render>;
  await act(async () => { view = render(<WritingResultPageV2 accountId="learner-1" />); });
  return view;
}

beforeEach(() => {
  auth.value = { status: 'signed-in', user: { id: 'learner-1' } };
  replies = { [REGRADE_PATH]: { request: null }, '/api/writing/tips': { tips: [] } };
  const reply = (path: string) => {
    const value = path in replies ? replies[path] : {};
    return value instanceof Error ? Promise.reject(value) : Promise.resolve(value);
  };
  get = vi.fn(reply);
  post = vi.fn(async () => ({}));
  const sandbox: any = { window: {} };
  for (const file of ['writing-renderers', 'writing-highlight']) {
    runInNewContext(readFileSync(resolve(process.cwd(), `public/js/${file}.js`), 'utf8'), sandbox);
  }
  const set = (key: string, value: unknown) => Object.defineProperty(window, key, { configurable: true, writable: true, value });
  set('api', { base: 'http://api.test', get, getWith: vi.fn(reply), post });
  set('WritingRenderers', sandbox.window.WritingRenderers);
  set('WritingHighlight', sandbox.window.WritingHighlight);
  set('matchMedia', () => ({ matches: false }));
  set('print', vi.fn());
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

it('draws the whole sheet: source, band, criteria, fixes with a learn link, one h1', async () => {
  await mount(delivered());
  expect(screen.getAllByRole('heading', { level: 1 }).map((node) => node.textContent)).toEqual(['Kết quả Writing Task 2']);
  expect(screen.getByText('Phiếu nhận xét · nộp 30/10/2026')).toBeTruthy();
  expect(screen.getByText('AI chấm, trả ngay')).toBeTruthy();
  expect(screen.getByTestId('overall').textContent).toBe('6.0');
  const criteria = screen.getByRole('region', { name: 'Band theo tiêu chí' });
  expect(within(criteria).getByText('5.5')).toBeTruthy();
  expect(within(criteria).getByText('Mới bàn một vế')).toBeTruthy();
  const fixes = screen.getByRole('region', { name: '2 việc nên sửa trước' });
  expect(within(fixes).getAllByRole('link').map((link) => link.getAttribute('href'))).toEqual(['/grammar/error-clinic/subject-verb-agreement', '/vocabulary/hub']);
  expect(document.title).toBe('Phân tích bài viết — Band 6');
});

it('numbers only the mistakes found in the essay, keeps the essay text intact and says how many are left', async () => {
  await mount(delivered());
  const notes = await screen.findByRole('list', { name: 'Chú thích' });
  expect(within(notes).getAllByRole('listitem')).toHaveLength(2);
  expect(within(notes).getByText(/Nên viết: He goes/)).toBeTruthy();
  expect(screen.getByText(/Còn 1 lỗi chưa gắn được/)).toBeTruthy();
  const essay = notes.previousElementSibling!.cloneNode(true) as HTMLElement;
  essay.querySelectorAll('sup').forEach((node) => node.remove());
  expect(essay.textContent).toBe('He go to school and make a research daily.');
  const first = within(notes).getByRole('button', { name: /Chú thích 1/ });
  fireEvent.click(first);
  expect(first.getAttribute('aria-pressed')).toBe('true');
  fireEvent.click(first);
  expect(first.getAttribute('aria-pressed')).toBe('false');
});

it('keeps the essay readable when the matcher breaks', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  (window as any).WritingHighlight = { computeSpans: () => { throw new Error('boom'); } };
  await mount(delivered());
  expect(screen.getByText('He go to school and make a research daily.')).toBeTruthy();
});

it('switches tabs, keeps every panel in the page for printing, and goes back to the essay from "Xem lại"', async () => {
  await mount(delivered());
  const active = () => document.querySelector('[role=tabpanel][data-active=true]')!.getAttribute('data-panel');
  expect(document.querySelectorAll('[role=tabpanel]')).toHaveLength(4);
  expect(active()).toBe('essay');
  fireEvent.click(screen.getByRole('tab', { name: 'Lỗi cần sửa (3)' }));
  expect(active()).toBe('mistakes');
  fireEvent.keyDown(screen.getByRole('tab', { name: 'Lỗi cần sửa (3)' }), { key: 'ArrowRight' });
  expect(active()).toBe('analysis');
  fireEvent.click(await screen.findByRole('link', { name: 'Xem lại' }));
  expect(active()).toBe('essay');
  fireEvent.click(screen.getByRole('button', { name: 'In' }));
  expect(window.print).toHaveBeenCalledOnce();
});

it('draws stored analysis escaped and leaves empty sections out', async () => {
  await mount(delivered());
  const analysis = document.querySelector('[data-panel=analysis]') as HTMLElement;
  expect(within(analysis).getByText('beneficial')).toBeTruthy();
  expect(analysis.querySelector('b')).toBeNull();
  expect(within(analysis).getByRole('heading', { name: 'Diễn biến band', hidden: true })).toBeTruthy();
  expect(within(analysis).queryByRole('heading', { name: 'Điều cần nhớ', hidden: true })).toBeNull();
  expect(within(analysis).queryByRole('heading', { name: 'Mạch lạc', hidden: true })).toBeNull();
});

it('hides every band when the teacher hides scores', async () => {
  await mount(delivered({ hide_subbands: true }));
  expect(screen.queryByTestId('overall')).toBeNull();
  expect(screen.queryByRole('region', { name: 'Band theo tiêu chí' })).toBeNull();
  expect(screen.queryByText('Diễn biến band')).toBeNull();
  expect(screen.getByText(/phiếu không hiện band/)).toBeTruthy();
  expect(screen.getByRole('region', { name: '2 việc nên sửa trước' })).toBeTruthy();
  expect(document.title).toBe('Phân tích bài viết');
});

it('shows the teacher note, the Task 1 chart and the grammar links of a Task 1 essay', async () => {
  await mount(delivered({ task_type: 'task1_academic', prompt_image_url: 'https://img.test/c.png' }, { instructor_note: 'Em viết tốt.' }));
  expect(within(screen.getByRole('region', { name: 'Lời giáo viên' })).getByText('Em viết tốt.')).toBeTruthy();
  const open = vi.fn();
  (window as any).AvImageLightbox = { open };
  fireEvent.click(screen.getByRole('button', { name: /Hình đề Task 1/ }));
  expect(open).toHaveBeenCalledWith('https://img.test/c.png', 'Hình đề Task 1 của bài viết');
  expect(screen.getByRole('navigation', { name: 'Ngôn ngữ cho Task 1' })).toBeTruthy();
});

it('says that a Task 1 chart could not load and reads the essay again', async () => {
  await mount(delivered({ task_type: 'task1_academic', prompt_image_url: null, prompt_image_lookup_failed: true }));
  const reads = () => get.mock.calls.filter(([path]) => path === ESSAY_PATH).length;
  expect(reads()).toBe(1);
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Thử lại' })); });
  expect(reads()).toBe(2);
});

it('waiting essay: ordered steps, no band, no feedback requests, and a way to look again', async () => {
  await mount({ essay: { id: 'essay-1', status: 'graded', review_mode: 'teacher_review', task_type: 'task2', prompt_text: 'Discuss both views.', created_at: '2026-10-30T05:00:00Z' }, feedback: null });
  const steps = screen.getByRole('list', { name: 'Tiến trình bài viết' });
  expect(within(steps).getAllByRole('listitem').map((item) => item.textContent)).toEqual(['Đã nộp · xong', 'AI đã chấm · xong', 'Giáo viên đang duyệt', 'Trả kết quả']);
  expect(steps.querySelector('[aria-current=step]')!.textContent).toBe('Giáo viên đang duyệt');
  expect(screen.queryByTestId('overall')).toBeNull();
  expect(get.mock.calls.map(([path]) => path)).toEqual([ESSAY_PATH]);
  replies[ESSAY_PATH] = delivered();
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Xem lại trạng thái' })); });
  expect(screen.getByTestId('overall')).toBeTruthy();
});

it('does not claim a teacher is reviewing when the grading failed', async () => {
  await mount({ essay: { id: 'essay-1', status: 'failed', task_type: 'task2' }, feedback: null });
  expect(screen.getByRole('region', { name: 'Chưa mở được phiếu kết quả' })).toBeTruthy();
  expect(screen.queryByText(/Giáo viên đang/)).toBeNull();
});

it('held essay: says so with its reason and offers other work', async () => {
  await mount({ essay: { id: 'essay-1', is_flagged: true, status: 'graded', task_type: 'task2', error_message: 'Bài quá ngắn.' }, feedback: null });
  expect(screen.getByRole('alert').textContent).toContain('Bài quá ngắn.');
  expect(screen.getByRole('link', { name: 'Xem Kho đề' }).getAttribute('href')).toBe('/writing/dashboard?tab=prompt-bank');
});

it('failed read: names it and retries; from a class the way back is the class', async () => {
  await mount(new Error('Mất kết nối'), 'essay_id=essay-1&from=my-class');
  expect(screen.getByText(/Mất kết nối/)).toBeTruthy();
  for (const link of screen.getAllByRole('link', { name: 'Lớp học của tôi' })) expect(link.getAttribute('href')).toBe('/course/assigned');
  replies[ESSAY_PATH] = delivered();
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Thử lại' })); });
  expect(screen.getByTestId('overall')).toBeTruthy();
});

it('never shows an essay once the session belongs to someone else', async () => {
  const view = await mount(delivered());
  auth.value = { status: 'signed-in', user: { id: 'learner-2' } };
  await act(async () => { view.rerender(<WritingResultPageV2 accountId="learner-1" />); });
  expect(screen.queryByTestId('overall')).toBeNull();
  expect(screen.getByRole('status').textContent).toBe('Đang tải bài viết…');
});

it('regrade: warns that the sheet hides, needs 50 characters, sends once, then shows the status', async () => {
  await mount(delivered({ review_mode: null }));
  const opener = screen.getByRole('button', { name: 'Yêu cầu chấm lại' });
  fireEvent.click(opener);
  const form = screen.getByRole('form', { name: 'Yêu cầu chấm lại' });
  expect(form.textContent).toContain('phiếu kết quả hiện tại sẽ tạm ẩn');
  const area = within(form).getByLabelText('Lý do');
  expect(document.activeElement).toBe(area);
  const send = within(form).getByRole('button', { name: 'Gửi yêu cầu' }) as HTMLButtonElement;
  fireEvent.change(area, { target: { value: ' '.repeat(60) } });
  expect(send.disabled).toBe(true);
  const reason = 'Phần Task Response chưa tính đoạn thân bài thứ hai của tôi.';
  fireEvent.change(area, { target: { value: `  ${reason}  ` } });
  await act(async () => { fireEvent.submit(form); fireEvent.submit(form); });
  expect(post.mock.calls).toEqual([[REGRADE_PATH, { reason }]]);
  await waitFor(() => expect(screen.getByText(/Đã gửi yêu cầu chấm lại/)).toBeTruthy());
  expect(screen.queryByRole('form')).toBeNull();
});

it('regrade: keeps the words when sending fails; an online essay asks Aver', async () => {
  post.mockRejectedValue(new Error('Máy chủ bận'));
  await mount(delivered());
  expect(screen.getByText('Trả lời trong 3 ngày · Mỗi bài được gửi 1 lần')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Gửi thắc mắc về điểm cho Aver' }));
  const area = screen.getByLabelText('Lý do') as HTMLTextAreaElement;
  fireEvent.change(area, { target: { value: 'x'.repeat(50) } });
  await act(async () => { fireEvent.submit(screen.getByRole('form')); });
  expect(screen.getByText('Máy chủ bận')).toBeTruthy();
  expect(area.value).toBe('x'.repeat(50));
});

it('regrade: offers nothing while the earlier request is unknown', async () => {
  replies[REGRADE_PATH] = new Error('503');
  await mount(delivered());
  expect(screen.queryByRole('region', { name: 'Thắc mắc về điểm' })).toBeNull();
});

it('reports a refused .docx export on the page', async () => {
  (window as any).getSupabase = () => ({ auth: { getSession: async () => ({ data: { session: { access_token: 't' } } }) } });
  const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{}', { status: 500 }));
  await mount(delivered());
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Tải .docx' })); });
  expect(fetchMock.mock.calls[0][0]).toBe('http://api.test/api/writing/my-essays/essay-1/export.docx');
  expect(await screen.findByRole('alert')).toBeTruthy();
});
