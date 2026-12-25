// Item 1031 A (PHONEGATE-0081 Q28, FR-050): a mock test that has started opens again
// on a narrow screen from the address it was opened with, and nothing new is started
// there. The real runner in both frames; only the network and the router are fake.
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { useSyncExternalStore } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// As in Next: useSearchParams follows history.replaceState.
vi.mock('next/navigation', () => ({
  useSearchParams: () => {
    const query = useSyncExternalStore(
      (changed) => { window.addEventListener('test-url', changed); return () => window.removeEventListener('test-url', changed); },
      () => window.location.search,
    );
    return new URLSearchParams(query);
  },
}));
vi.mock('next/link', () => ({
  default: ({ href, children, ...rest }: any) => <a href={href} {...rest}>{children}</a>,
}));
const auth = vi.hoisted(() => ({ status: 'signed-in', user: { id: 'learner-1', email: 'learner@example.test' } as { id: string; email: string } }));
vi.mock('@/lib/auth/auth-provider', () => ({ useAuth: () => ({ ...auth }) }));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));
vi.mock('@/styles/av2/fonts', () => ({ av2FontClass: 'av2-fonts' }));

import { MockExamRunner } from '@/app/(authed-mock-exam)/mock-exam/mock-exam-runner';

const LIST = '/api/mock-exams';
const BLOCKED = 'Full tests cannot be taken on a phone';
const NEEDS_WIDE = 'Use a computer or a tablet held sideways to start this section.';
const T = '2026-12-22T10:00:00Z';

const get = vi.fn();
const post = vi.fn();
const listReads = () => get.mock.calls.filter(([path]) => path === LIST).length;
const sent = (re: RegExp) => post.mock.calls.filter(([path]) => re.test(path)).length;
const exam = (over: Record<string, unknown> = {}) => ({ code: 'MOCK-1', title: 'Mock Exam 01', exam_mode: 'sequential', my_sitting_id: null, ...over });
const sitting = (over: Record<string, unknown> = {}, own: Record<string, unknown> = {}) => ({
  sitting: {
    id: 'sit-1', user_id: auth.user.id, status: 'lrw_in_progress',
    writing_submission: { task1: { text: '' }, task2: { text: '' } }, ...own,
  },
  exam: { exam_title: 'Mock Exam 01', reading_title: 'Mock Exam 01', reading_test_code: 'rt', listening_test_id: 'lt', writing_minutes: 60, review_sla_days: 3 },
  exam_mode: 'sequential', assigned_skills: null, active_section: 'not_started', collected_section: null,
  section_time_left_seconds: null, section_duration_seconds: null, self_paced: null, ...over,
});
const settle = async () => {
  for (let i = 0; i < 4; i += 1) {
    await act(async () => { await vi.advanceTimersByTimeAsync(50); });
    await act(async () => { await vi.dynamicImportSettled(); });
  }
};
const width = (px: number) => { (window as any).innerWidth = px; window.dispatchEvent(new Event('resize')); };
const text = () => document.body.textContent || '';

let replaced: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  vi.useFakeTimers();
  Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: 744 });
  auth.user = { id: 'learner-1', email: 'learner@example.test' };
  const real = window.history.replaceState.bind(window.history);
  real(null, '', '/mock-exam?code=mock-1&from=class');
  replaced = vi.spyOn(window.history, 'replaceState').mockImplementation((...args) => {
    real(...(args as Parameters<History['replaceState']>));
    window.dispatchEvent(new Event('test-url'));
  });
  post.mockImplementation(async () => ({}));
  (window as any).api = { get, getWith: get, post, postWith: post };
});
afterEach(() => {
  cleanup();
  get.mockReset(); post.mockReset();
  vi.restoreAllMocks();
  delete (window as any).__AVER_RUNTIME_CONFIG__;
  vi.useRealTimers();
});

describe.each([['old frame', false], ['new frame', true]] as const)('mock exam on a narrow screen, %s', (_name, room) => {
  beforeEach(() => {
    (window as any).__AVER_RUNTIME_CONFIG__ = { environment: 'production', examRoomSurfaces: room ? ['mock'] : [] };
  });

  it('goes to the sitting that is open, once and without a step in the history', async () => {
    const steps = window.history.length;
    get.mockImplementation(async (path: string) => (path === LIST ? { exams: [exam({ my_sitting_id: 'sit-1' })] } : sitting()));
    render(<MockExamRunner />);
    // Until the list answers, neither the block nor its claim that nothing has started.
    expect(text()).not.toContain(BLOCKED);
    await settle();
    expect(text()).not.toContain(BLOCKED);
    expect(text()).toContain('Mock Exam 01');
    expect(window.location.search).toBe('?from=class&sitting=sit-1');
    expect(replaced).toHaveBeenCalledTimes(1);
    expect(window.history.length).toBe(steps);
    expect(listReads()).toBe(1);
    expect(sent(/\/sittings$/)).toBe(0);
  });

  it('no sitting: the block stays, and "Try again" asks the list again', async () => {
    const exams = [exam()];
    get.mockImplementation(async (path: string) => (path === LIST ? { exams } : sitting()));
    render(<MockExamRunner />);
    await settle();
    expect(text()).toContain(BLOCKED);
    expect(text()).toContain('This exam is already running.');
    // The server reports "no sitting" also when it failed to look for one.
    exams[0] = exam({ my_sitting_id: 'sit-1' });
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(text()).not.toContain(BLOCKED);
    await settle();
    expect(window.location.search).toContain('sitting=sit-1');
    expect(listReads()).toBe(2);
    expect(sent(/\/sittings$/)).toBe(0);
  });

  it.each([
    ['the read fails', () => { throw new TypeError('Failed to fetch'); }],
    ['the reply has no list', () => ({})],
    ['the read never answers', () => new Promise(() => {})],
  ])('%s: the block does not say that nothing has started', async (_case, reply) => {
    get.mockImplementation(async (path: string) => (path === LIST ? reply() : sitting()));
    render(<MockExamRunner />);
    await settle();
    await act(async () => { await vi.advanceTimersByTimeAsync(31_000); });
    expect(text()).toContain(BLOCKED);
    expect(text()).not.toContain('Nothing has started');
    expect(screen.getByRole('button', { name: 'Try again' })).toBeTruthy();
    expect(sent(/\/sittings$/)).toBe(0);
  });

  it('another account signs in while the list is read: its answer is dropped', async () => {
    const waiting: ((value: unknown) => void)[] = [];
    get.mockImplementation((path: string) => (path === LIST ? new Promise((resolve) => { waiting.push(resolve); }) : Promise.resolve(sitting())));
    const view = render(<MockExamRunner />);
    await settle();
    auth.user = { id: 'learner-2', email: 'second@example.test' };
    view.rerender(<MockExamRunner />);
    await settle();
    expect(waiting).toHaveLength(2);
    await act(async () => { waiting[0]({ exams: [exam({ my_sitting_id: 'sit-1' })] }); });
    await settle();
    expect(replaced).not.toHaveBeenCalled();
    await act(async () => { waiting[1]({ exams: [exam({ exam_mode: 'retake' })] }); });
    await settle();
    expect(text()).toContain('Nothing has started');
  });

  it('a retake with no section taken cannot be started here, and can on a wider screen', async () => {
    get.mockImplementation(async (path: string) => (path === LIST
      ? { exams: [exam({ exam_mode: 'retake', my_sitting_id: 'sit-1' })] }
      : sitting({ exam_mode: 'retake', assigned_skills: ['reading', 'writing'] })));
    render(<MockExamRunner />);
    await settle();
    const start = () => screen.getByRole('button', { name: /^Start .*Reading/ });
    expect((start() as HTMLButtonElement).disabled).toBe(true);
    expect(text()).toContain(NEEDS_WIDE);
    fireEvent.click(start());
    await settle();
    expect(sent(/\/start$/)).toBe(0);
    await act(async () => { width(1024); });
    expect(text()).not.toContain(NEEDS_WIDE);
    fireEvent.click(start());
    await settle();
    expect(sent(/\/sections\/reading\/start$/)).toBe(1);
  });

  it('a retake with one section taken goes on at this width', async () => {
    window.history.replaceState(null, '', '/mock-exam?sitting=sit-1');
    get.mockImplementation(async () => sitting({ exam_mode: 'retake', assigned_skills: ['reading', 'writing'] }, { reading_submitted_at: T }));
    render(<MockExamRunner />);
    await settle();
    expect(text()).not.toContain(NEEDS_WIDE);
    fireEvent.click(screen.getByRole('button', { name: /^Start .*Writing/ }));
    await settle();
    expect(sent(/\/sections\/writing\/start$/)).toBe(1);
  });
});
