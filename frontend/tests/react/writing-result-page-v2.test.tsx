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

let getWith: ReturnType<typeof vi.fn>;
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
  getWith = vi.fn(reply);
  post = vi.fn(async () => ({}));
  const sandbox: any = { window: {} };
  for (const file of ['writing-renderers', 'writing-highlight']) {
    runInNewContext(readFileSync(resolve(process.cwd(), `public/js/${file}.js`), 'utf8'), sandbox);
  }
  const set = (key: string, value: unknown) => Object.defineProperty(window, key, { configurable: true, writable: true, value });
  set('api', { base: 'http://api.test', get: vi.fn(reply), getWith, post });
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
  expect(document.title).toBe('Phân tích bài viết — Band 6.0');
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
  const reads = () => getWith.mock.calls.filter(([path]) => path === ESSAY_PATH).length;
  expect(reads()).toBe(1);
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Thử lại' })); });
  expect(reads()).toBe(2);
});

it('waiting essay: ordered steps, no band, no feedback requests, and a way to look again', async () => {
  await mount({ essay: { id: 'essay-1', status: 'graded', review_mode: 'teacher_review', task_type: 'task2', prompt_text: 'Discuss both views.', created_at: '2026-10-30T05:00:00Z' }, feedback: null });
  const steps = screen.getByRole('list', { name: 'Tiến trình bài viết' });
  expect(within(steps).getAllByRole('listitem').map((item) => item.textContent)).toEqual(['Đã nộp · xong', 'AI đã chấm · xong', 'Giáo viên đang duyệt', 'Trả kết quả']);
  expect(steps.querySelector('[aria-current=step]')!.textContent).toBe('Giáo viên đang duyệt');
  expect(screen.getByText('Kết quả sẽ hiện ở mục "Vừa có kết quả" trên trang Hôm nay.')).toBeTruthy();
  expect(screen.queryByTestId('overall')).toBeNull();
  expect(getWith.mock.calls.map(([path]) => path)).toEqual([ESSAY_PATH]);
  replies[ESSAY_PATH] = delivered();
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Xem lại trạng thái' })); });
  expect(screen.getByTestId('overall')).toBeTruthy();
});

const waiting = (essay: Record<string, unknown>) => ({
  essay: { id: 'essay-1', status: 'pending', review_mode: null, delivered_at: null, task_type: 'task2', prompt_text: 'Discuss both views.', ...essay }, feedback: null,
});

it.each(['pending', 'grading', 'graded', 'reviewed'])('released mock essay left at %s: no steps, a way to the mock result sheet', async (status) => {
  await mount(waiting({ status, mock_sitting_id: 'sit 1' }));
  expect(screen.getByRole('region', { name: 'Bài thi thử này chưa có phần chữa' })).toBeTruthy();
  expect(screen.getByText('Kỳ thi đã công bố kết quả. Bạn xem kết quả từng phần ở phiếu kết quả thi thử.')).toBeTruthy();
  expect(screen.getByRole('link', { name: 'Mở phiếu kết quả thi thử' }).getAttribute('href')).toBe('/tests/mock/result?sitting=sit%201');
  expect(screen.queryByRole('list', { name: 'Tiến trình bài viết' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'Xem lại trạng thái' })).toBeNull();
  expect(screen.queryByText(/AI đang chấm|Vừa có kết quả/)).toBeNull();
  expect(screen.getByText('Discuss both views.')).toBeTruthy();
  expect(screen.getByRole('region', { name: 'Luyện thêm' })).toBeTruthy();
});

it.each([
  ['self-practice', { mock_sitting_id: null }],
  ['a server without the field', {}],
  ['a returned mock essay being marked again', { status: 'grading', mock_sitting_id: 'sit-1', delivered_at: '2026-12-20T05:00:00Z' }],
])('still shows the steps for %s', async (_name, essay) => {
  await mount(waiting(essay));
  expect(screen.getByRole('list', { name: 'Tiến trình bài viết' })).toBeTruthy();
  expect(screen.getByText('AI đang chấm bài, thường xong trong vài phút.')).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Xem lại trạng thái' })).toBeTruthy();
});

it('a returned mock essay back with the teacher: steps, without the sentence about Hôm nay', async () => {
  await mount(waiting({ status: 'graded', mock_sitting_id: 'sit-1', delivered_at: '2026-12-20T05:00:00Z' }));
  expect(screen.getByRole('list', { name: 'Tiến trình bài viết' })).toBeTruthy();
  expect(screen.queryByText(/Vừa có kết quả/)).toBeNull();
});

it('a failed mock essay keeps the old words', async () => {
  await mount(waiting({ status: 'failed', mock_sitting_id: 'sit-1' }));
  expect(screen.getByRole('region', { name: 'Chưa mở được phiếu kết quả' })).toBeTruthy();
  expect(screen.getByText(/phiếu kết quả chưa sẵn sàng/)).toBeTruthy();
});

it('does not claim a teacher is reviewing when the grading failed', async () => {
  await mount({ essay: { id: 'essay-1', status: 'failed', task_type: 'task2' }, feedback: null });
  expect(screen.getByRole('region', { name: 'Chưa chấm được' })).toBeTruthy();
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

// ── opened from "Lớp học của tôi" while the class still has work (D-091) ──────

const A1 = '22222222-2222-4222-8222-222222222222';
function classRow(id: string, title: string, skill: string, over: Record<string, unknown> = {}) {
  return {
    item_id: `item-${id}`, state: 'assigned', submitted_at: null, score: null, passed_at: null, course_action: null,
    writing_expected: skill === 'writing' ? false : null, is_late: false, is_missing: false, review_state: null, band: null, result_path: null,
    assignment: { id, cohort_id: 'c-1', title, skill, due_at: null, content_config: {} }, ...over,
  };
}
function classReply(rows: Array<ReturnType<typeof classRow>>) {
  const submitted = rows.filter((row) => row.submitted_at).length;
  return {
    has_class: true, class: { id: 'c-1', name: 'IELTS', status: 'active' }, classes: [{ id: 'c-1', name: 'IELTS', status: 'active' }],
    assignments: rows, lessons: [], degraded: [],
    progress: { total: rows.length, submitted, todo: rows.length - submitted, missing: 0, late: 0, on_time_pct: submitted ? 100 : null },
  };
}
const THIS_ESSAY = classRow('asg-now', 'Bài đang xem', 'writing', {
  state: 'submitted', submitted_at: '2026-10-30T05:00:00Z', review_state: 'returned', band: 6, result_path: '/writing/result?essay_id=essay-1',
});
const stubLocation = () => {
  const assign = vi.fn();
  vi.stubGlobal('location', { assign, href: 'http://app.test/writing/result', origin: 'http://app.test', pathname: '/writing/result', search: '', hash: '' });
  return assign;
};
afterEach(() => { vi.unstubAllGlobals(); delete (window as any).__AVER_RUNTIME_CONFIG__; delete (window as any).getSupabase; });

it('from the class: the next assignment is the main button, "Luyện tiếp" the second one', async () => {
  replies['/api/class/me'] = classReply([THIS_ESSAY, classRow(A1, 'Essay on Public Transport', 'writing')]);
  const assign = stubLocation();
  await mount(delivered(), 'id=essay-1&from=my-class');
  const button = await screen.findByRole('button', { name: 'Bài giao tiếp theo' });
  const next = screen.getByRole('region', { name: 'Làm gì tiếp' });
  expect(within(next).getByText('Essay on Public Transport')).toBeTruthy();
  expect(within(next).getByRole('link', { name: 'Luyện tiếp' }).getAttribute('href')).toBe('/writing/dashboard');
  expect(within(next).getByRole('link', { name: 'Xem lại' })).toBeTruthy();
  await act(async () => { fireEvent.click(button); });
  expect(assign.mock.calls).toEqual([[`/writing/dashboard?assignment_id=${A1}`]]);
});

it('from the class: with admission on, a refused start stays on the sheet and says why', async () => {
  (window as any).__AVER_RUNTIME_CONFIG__ = { writingAdmissionEnabled: true };
  (window as any).getSupabase = () => ({ auth: { getSession: async () => ({ data: { session: { user: { id: 'learner-1' }, access_token: 't' } } }) } });
  replies['/api/class/me'] = classReply([THIS_ESSAY, classRow(A1, 'Essay on Public Transport', 'writing')]);
  const assign = stubLocation();
  await mount(delivered(), 'id=essay-1&from=my-class');
  const postWith = vi.fn(async () => ({ renderer_affinity: 'legacy' }));
  (window as any).api.postWith = postWith;
  await act(async () => { fireEvent.click(await screen.findByRole('button', { name: 'Bài giao tiếp theo' })); });
  expect(await screen.findByText(/chưa chuyển sang cách bắt đầu khác/)).toBeTruthy();
  expect(postWith).toHaveBeenCalledWith(`/api/writing/my-assignments/${A1}/renderer-affinity`, { renderer_affinity: 'next' }, { Authorization: 'Bearer t' }, { noRedirect: true });
  expect(assign).not.toHaveBeenCalled();
});

it('from the class: with admission on, the attempt is started before the editor opens', async () => {
  const me = '11111111-1111-4111-8111-111111111111';
  const command = '33333333-3333-4333-8333-333333333333';
  auth.value = { status: 'signed-in', user: { id: me } };
  (window as any).__AVER_RUNTIME_CONFIG__ = { writingAdmissionEnabled: true };
  (window as any).getSupabase = () => ({ auth: { getSession: async () => ({ data: { session: { user: { id: me }, access_token: 't' } } }) } });
  replies['/api/class/me'] = classReply([THIS_ESSAY, classRow(A1, 'Essay on Public Transport', 'writing')]);
  const ack = (bound: boolean) => ({
    assignment_id: A1, started: bound,
    command: {
      command_id: command, episode_id: '44444444-4444-4444-8444-444444444444', activity_epoch_id: '55555555-5555-4555-8555-555555555555',
      phase: bound ? 'bound' : 'accepted', generation: 0, execute_before: '2026-12-15T12:02:00Z',
    },
    timer: {
      status: bound ? 'in_progress' : 'pending', is_timed: false, time_limit_minutes: null, started_at: bound ? '2026-12-11T12:00:00Z' : null,
      expires_at: null, time_remaining_seconds: null, is_expired: false, auto_submitted: false,
    },
  });
  const base = `/api/writing/my-assignments/${A1}`;
  const { command: _command, ...entry } = ack(false);
  replies[`${base}/entry`] = { ...entry, kind: 'eligible' };
  const assign = stubLocation();
  nav.params = new URLSearchParams('id=essay-1&from=my-class');
  replies[ESSAY_PATH] = delivered();
  const postWith = vi.fn(async (path: string) => (path.endsWith('/renderer-affinity') ? { renderer_affinity: 'next' } : ack(path.endsWith('/execute'))));
  (window as any).api.postWith = postWith;
  render(<WritingResultPageV2 accountId={me} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Bài giao tiếp theo' }));
  await waitFor(() => expect(assign.mock.calls).toEqual([[`/writing/dashboard?assignment_id=${A1}`]]));
  expect(postWith.mock.calls.map(([path]) => path)).toEqual([`${base}/renderer-affinity`, `${base}/admissions`, `${base}/admissions/${command}/execute`]);
  window.sessionStorage.clear();
});

it('from the class: another skill opens through the class start request', async () => {
  replies['/api/class/me'] = classReply([THIS_ESSAY, classRow(A1, 'Reading 5', 'reading')]);
  await mount(delivered(), 'id=essay-1&from=my-class');
  await act(async () => { fireEvent.click(await screen.findByRole('button', { name: 'Bài giao tiếp theo' })); });
  expect(post).toHaveBeenCalledWith(`/api/class/assignments/item-${A1}/start`);
});

it.each([
  ['the class has nothing left', 'id=essay-1&from=my-class', classReply([THIS_ESSAY])],
  ['the class read failed', 'id=essay-1&from=my-class', new Error('down')],
  ['not opened from the class', 'id=essay-1', classReply([THIS_ESSAY, classRow(A1, 'Next', 'writing')])],
])('%s: the usual exits', async (_name, query, reply) => {
  replies['/api/class/me'] = reply;
  await mount(delivered(), query);
  expect(await screen.findByRole('link', { name: 'Luyện tiếp' })).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Bài giao tiếp theo' })).toBeNull();
});

// Mục 1178 · D-1537: failed essay waiting copy distinguishes self-practice,
// teacher-reviewed/null review_mode, and missing review_mode (secondary read failed).
it.each([
  [
    'self-practice failed',
    { id: 'essay-1', status: 'failed', is_self_practice: true, review_mode: 'ai_instant', prompt_text: 'Prompt' },
    'Lần chấm này bị lỗi, không phải do bài của bạn. Nếu lượt chấm đã bị tính, hệ thống sẽ hoàn lại. Bạn có thể chọn đề khác trong Kho đề.',
  ],
  [
    'assigned failed with teacher_review',
    { id: 'essay-1', status: 'failed', is_self_practice: false, review_mode: 'teacher_review', prompt_text: 'Prompt' },
    'Lần chấm này bị lỗi, không phải do bài của bạn. Hãy nhắn giáo viên của bạn để được chấm lại.',
  ],
  [
    'assigned failed with null review_mode',
    { id: 'essay-1', status: 'failed', is_self_practice: false, review_mode: null, prompt_text: 'Prompt' },
    'Lần chấm này bị lỗi, không phải do bài của bạn. Hãy nhắn giáo viên của bạn để được chấm lại.',
  ],
  [
    'failed with is_self_practice false and missing review_mode falls back to generic',
    { id: 'essay-1', status: 'failed', is_self_practice: false, prompt_text: 'Prompt' },
    'Bài của bạn đã được lưu, nhưng phiếu kết quả chưa sẵn sàng. Bạn thử xem lại sau ít phút; nếu vẫn chưa có, hãy nhắn giáo viên.',
  ],
])('Waiting renders "Chưa chấm được" for %s', async (_name, essay, expectedNote) => {
  await mount({ essay, feedback: null }, 'id=essay-1');
  expect(await screen.findByRole('heading', { name: 'Chưa chấm được' })).toBeTruthy();
  expect(screen.getByText(expectedNote)).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Xem lại trạng thái' })).toBeTruthy();
});

it('a returned essay whose feedback could not be read offers a retry, not "not ready" (859)', async () => {
  await mount(delivered({}, { feedback: null, feedback_unavailable: true }));
  expect(screen.getByText(/Chưa tải được nhận xét của bài này/)).toBeTruthy();
  replies[ESSAY_PATH] = delivered();
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: /[Tt]hử lại|Tải lại/ })); });
  expect(screen.getByTestId('overall')).toBeTruthy();
});
