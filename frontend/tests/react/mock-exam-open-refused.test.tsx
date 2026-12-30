// Item 869 (D-1106): the server does not seat the learner. The page names the
// test still in progress and leads back to it, or shows the server's own reason.
// The real runner in both frames; only the network is fake.
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('next/navigation', () => ({ useSearchParams: () => new URLSearchParams('code=MOCK-NEW') }));
vi.mock('next/link', () => ({
  default: ({ href, children, ...rest }: any) => <a href={href} {...rest}>{children}</a>,
}));
const auth = vi.hoisted(() => ({ status: 'signed-in', user: { id: 'learner-1', email: 'learner@example.test' } }));
vi.mock('@/lib/auth/auth-provider', () => ({ useAuth: () => auth }));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));
vi.mock('@/styles/av2/fonts', () => ({ av2FontClass: 'av2-fonts' }));

import { MockExamRunner } from '@/app/(authed-mock-exam)/mock-exam/mock-exam-runner';

const CREATE = '/api/mock-exams/MOCK-NEW/sittings';
const LIST = '/api/mock-exams/my-sittings';
const DENIED = 'This test cannot be opened right now. If you need help, contact your invigilator.';
const IN_PROGRESS = 'You have another test in progress';
const BUSY = 'Bạn đang có một bài thi chưa hoàn thành.';

const refuse = (status: number, detail: unknown, code: string | null = null) => (
  Object.assign(new Error('refused'), { status, detail, code })
);
const row = (over: Record<string, unknown> = {}) => (
  { sitting_id: 'sit-old', code: 'MOCK-OLD', title: 'Mock Exam 01', status: 'lrw_in_progress', ...over }
);

const post = vi.fn();
const get = vi.fn();
const reads = () => get.mock.calls.map(([path]) => path);
const creates = () => post.mock.calls.filter(([path]) => path === CREATE).length;

const settle = async () => {
  for (let i = 0; i < 4; i += 1) {
    await act(async () => { await vi.advanceTimersByTimeAsync(50); });
    await act(async () => { await vi.dynamicImportSettled(); });
  }
};
async function open(refusal: unknown, sittings: unknown) {
  post.mockImplementation(async () => { throw refusal; });
  get.mockImplementation(async (path: string) => {
    if (path !== LIST) throw new Error(`unexpected GET ${path}`);
    if (sittings instanceof Error) throw sittings;
    return typeof sittings === 'function' ? sittings() : { sittings };
  });
  render(<MockExamRunner />);
  await settle();
}
const link = (name: string) => screen.getByRole('link', { name }).getAttribute('href');

function expectDenied(note: string | null) {
  expect(screen.getByRole('heading', { level: 1 }).textContent).toContain('Unable to open the test');
  expect(document.body.textContent).toContain(DENIED);
  expect(document.body.textContent).not.toMatch(/Synchronising|Attempt not found|no longer have access/);
  if (note) expect(screen.getByText(note).getAttribute('lang')).toBe('vi');
  expect(link('Back to Mock Tests')).toBe('/tests');
  expect(screen.getByRole('button', { name: 'Retry' })).toBeTruthy();
  expect(screen.queryByRole('link', { name: 'Continue that test' })).toBeNull();
}

describe.each([['old frame', false], ['new frame', true]] as const)('mock exam not opened, %s', (_name, room) => {
  beforeEach(() => {
    vi.useFakeTimers();
    Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: 1280 });
    (window as any).__AVER_RUNTIME_CONFIG__ = { environment: 'production', examRoomSurfaces: room ? ['mock'] : [] };
    (window as any).api = { get, getWith: get, post, postWith: post };
  });
  afterEach(() => {
    cleanup();
    post.mockReset();
    get.mockReset();
    delete (window as any).__AVER_RUNTIME_CONFIG__;
    vi.useRealTimers();
  });
  const frame = () => expect(Boolean(document.querySelector('[data-mock-exam-room]'))).toBe(room);

  it('409 with another live test: names it and leads to that sitting, with no Retry', async () => {
    await open(refuse(409, BUSY), [row({ sitting_id: 'sit-done', code: 'MOCK-DONE', title: 'Done', status: 'released' }), row()]);
    frame();
    expect(screen.getByRole('heading', { level: 1 }).textContent).toContain(IN_PROGRESS);
    expect(document.body.textContent).toContain('Finish "Mock Exam 01" before you start this one. If you cannot continue it, contact your invigilator.');
    expect(screen.getByText('Bạn còn một kỳ thi chưa xong. Làm xong kỳ đó rồi mới mở được kỳ này.').getAttribute('lang')).toBe('vi');
    expect(link('Continue that test')).toBe('/mock-exam?sitting=sit-old');
    expect(link('Back to Mock Tests')).toBe('/tests');
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
    expect(creates()).toBe(1);
  });

  it.each([
    ['this test was already taken', refuse(409, 'Bạn đã hoàn thành kỳ thi này.'), [row({ code: 'mock-new', status: 'registered' })], 'Bạn đã hoàn thành kỳ thi này.'],
    ['this test was already taken while another one is live', refuse(409, 'Bạn đã làm kỳ thi này.'),
      [row(), row({ sitting_id: 'sit-done', code: 'mock-new', status: 'released' })], 'Bạn đã làm kỳ thi này.'],
    ['Listening is not ready', refuse(409, 'Phần Listening chưa sẵn sàng.'), [], 'Phần Listening chưa sẵn sàng.'],
    ['the other test only waits for Speaking', refuse(409, BUSY), [row({ status: 'speaking_pending' })], BUSY],
    ['the list cannot be read', refuse(409, BUSY), new TypeError('Failed to fetch'), BUSY],
    ['the list has an unknown shape', refuse(409, BUSY), () => null, BUSY],
  ])('409 and %s: the server reason, with Retry', async (_case, refusal, sittings, note) => {
    await open(refusal, sittings);
    frame();
    expectDenied(note);
    expect(creates()).toBe(1);
  });

  it.each([
    [403, 'Kỳ thi chưa mở. Vui lòng chờ giám khảo mở kỳ.'],
    [404, 'Không tìm thấy kỳ thi.'],
  ])('%i: the server reason, and the list is not read', async (status, note) => {
    await open(refuse(status, note), [row()]);
    expectDenied(note);
    expect(reads()).toEqual([]);
  });

  it('a list that never answers does not hold the page', async () => {
    await open(refuse(409, BUSY), () => new Promise(() => {}));
    await act(async () => { await vi.advanceTimersByTimeAsync(7_000); });
    await settle();
    expectDenied(BUSY);
  });

  it.each([
    ['an object detail', refuse(409, { error: 'exam_locked', debug: 'raw-payload' })],
    ['a coded error', refuse(403, 'raw-payload', 'device_displaced')],
  ])('%s keeps the usual message and shows nothing raw', async (_case, refusal) => {
    await open(refusal, [row()]);
    expect(document.body.textContent).not.toMatch(/raw-payload|exam_locked|\[object/);
    expect(document.body.textContent).not.toContain(DENIED);
    expect(document.body.textContent).toMatch(/The test status has changed|You no longer have access/);
    expect(screen.getByRole('button', { name: 'Retry' })).toBeTruthy();
    expect(reads()).toEqual([]);
  });

  it('a test without a name is still reachable', async () => {
    await open(refuse(409, BUSY), [row({ title: null, code: null })]);
    expect(document.body.textContent).toContain('Finish that test before you start this one.');
    expect(link('Continue that test')).toBe('/mock-exam?sitting=sit-old');
  });

  it('409 later in the test keeps its own message', async () => {
    post.mockImplementation(async (path: string) => {
      if (path === CREATE) return { id: 'sit-new', created: true };
      if (path.endsWith('/start')) throw refuse(409, BUSY);
      return {};
    });
    get.mockImplementation(async () => structuredClone({
      sitting: { id: 'sit-new', user_id: 'learner-1', status: 'registered', reading_attempt_id: null, writing_submission: {} },
      exam: { reading_title: 'Mock Exam 02', reading_test_code: 'rt', writing_minutes: 60, review_sla_days: 3 },
      exam_mode: 'retake', assigned_skills: ['reading'], active_section: 'not_started', collected_section: null,
      section_time_left_seconds: null, section_duration_seconds: 3600, self_paced: null,
    }));
    render(<MockExamRunner />);
    await settle();
    fireEvent.click(screen.getByRole('button', { name: /^Start .*Reading/ }));
    await settle();
    expect(document.body.textContent).toContain('The test status has changed. Synchronising');
    expect(document.body.textContent).not.toContain(DENIED);
    expect(reads()).not.toContain(LIST);
  });

  it('Retry asks again, and the page then follows the new answer', async () => {
    await open(refuse(403, 'Kỳ thi chưa mở.'), [row()]);
    post.mockImplementation(async () => { throw refuse(409, BUSY); });
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await settle();
    expect(creates()).toBe(2);
    expect(link('Continue that test')).toBe('/mock-exam?sitting=sit-old');
    expect(document.body.textContent).not.toContain('Kỳ thi chưa mở.');
  });
});
